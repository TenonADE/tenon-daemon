import { randomUUID } from "node:crypto";
import type { EndStatus, PluginManifest, Session, StreamData, PluginActivityItem } from "@tenonade/protocol";
import type { HostRequest } from "@tenonade/protocol/plugin-rpc";
import { fail } from "./errors.js";
import type { Store } from "../storage/store.js";
import type { Core } from "./core.js";
import type { ActiveTurn } from "./runs.js";

export function bound(session: Session, pluginId: string) {
  return session.plugins?.find(p => p.pluginId === pluginId) ??
    (session.remote?.workspaceProvider === pluginId ? { pluginId } : undefined);
}

export async function readSession(core: Core, pluginId: string, { params: { command } }: HostRequest, signal: AbortSignal) {
  const { store, links } = core;
  const { sessionId } = command;
  const session = store.session(sessionId);
  const check = () => {
    let owner = session;
    while (owner.parentSessionId) owner = store.session(owner.parentSessionId);
    if (!links.path(owner).some(id => bound(store.session(id), pluginId))) {
      fail("PermissionDenied", "Session outside plugin scope");
    }
  };
  check();
  if (command.type === "GetSnapshot") return store.snapshot(sessionId);
  if (command.type === "GetDelegationTree") {
    const tree = links.tree(session, core.deviceId);
    return core.remote ? core.remote.merge(tree) : tree;
  }

  const { cursor } = command;
  let latest = store.highWater(sessionId);
  if (cursor > latest) fail("InvalidCursor", "Cursor is ahead of the session");
  if (cursor === latest) {
    const next = Promise.withResolvers<number>();
    const stop = store.subscribe(sessionId, next.resolve);
    const cancel = () => next.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      latest = await next.promise;
    } finally {
      signal.removeEventListener("abort", cancel);
      stop();
    }
    check();
  }
  const event = store.events(sessionId, cursor, latest, 1)[0] ?? { type: "SnapshotRequired" as const, sessionId, seq: latest };
  return { type: "StreamData", streamId: randomUUID(), event } satisfies StreamData;
}

export async function activity<T>(store: Store, sessionId: string, pluginId: string, phase: PluginActivityItem["phase"],
  signal: AbortSignal, call: (progress: (message: string) => void) => Promise<T>, turnId?: string) {
  const item: PluginActivityItem = { type: "pluginActivity", id: randomUUID(), pluginId, phase, turnId, status: "running" };
  store.commit(sessionId, [{ type: "ItemAdded", item }]);
  const update = () => store.commit(sessionId, [{ type: "ItemUpdated", item }]);
  try {
    const result = await call(message => {
      item.message = message;
      update();
    });
    item.status = "completed";
    return result;
  } finally {
    if (signal.aborted) item.status = "cancelled";
    else if (item.status === "running") item.status = "failed";
    if (store.item(sessionId, item.id)?.status === "running") update();
  }
}

export async function runHooks(core: Core, active: ActiveTurn, plugins: PluginManifest[], status?: EndStatus) {
  const { sessionId, turnId } = active.timeline.target();
  const controller = active.hook = new AbortController();
  const method = status ? "turn.ending" : "turn.starting";
  let failure: string | undefined;
  for (const { id } of plugins) {
    try {
      await activity(core.store, sessionId, id, status ? "turnEnding" : "turnStarting", controller.signal, progress =>
        core.plugins.running(id).rpc.request(status ? { method: "turn.ending", params: { sessionId, turnId, status } }
          : { method: "turn.starting", params: { sessionId, turnId } }, controller.signal, progress), turnId);
    } catch (error) {
      failure ??= id + " · " + method + ": " + (error as Error).message.slice(0, 512);
    }
    if (core.runs.live.get(sessionId)?.active !== active) return;
    if (controller.signal.aborted || (failure && !status)) break;
  }
  if (controller.signal.aborted) return { type: "TurnEnded" as const, status: "cancelled" as const };
  if (failure) return { type: "TurnEnded" as const, status: "failed" as const, error: { kind: "plugin" as const }, reason: status && core.store.session(sessionId).remote ? "Model finished but writeback is incomplete. Do not rerun. " + failure : failure };
}
