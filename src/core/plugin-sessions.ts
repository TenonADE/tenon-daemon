import { randomUUID } from "node:crypto";
import type { EndStatus, GetDelegationTree, GetSnapshot, OpenPluginPanel, PluginContext, PluginManifest, StreamData, Subscribe, PluginActivityItem } from "@tenonade/protocol";
import { fail } from "./errors.js";
import type { Store } from "../storage/store.js";
import type { Core } from "./core.js";
import type { ActiveTurn } from "./runs.js";

/** 插件看到的任务和目录只由宿主填写。子会话沿用上级任务的工作目录。 */
export function pluginContext({ store, runs }: Core,
  { sessionId, projectId, locale }: Pick<OpenPluginPanel, "sessionId" | "projectId" | "locale">): PluginContext {
  if (sessionId) {
    let owner = store.session(sessionId);
    while (owner.parentSessionId) owner = store.session(owner.parentSessionId);
    projectId = owner.projectId;
    const projectRoot = runs.projects().find(project => project.id === projectId)?.path;
    return { sessionId, projectId, projectRoot, cwd: runs.projectRoot(owner), locale };
  }
  if (!projectId) return { locale };
  const project = runs.projects().find(project => project.id === projectId);
  if (!project) fail("NotFound", "Unknown project");
  return { projectId, projectRoot: project.path, cwd: project.path, locale };
}

export async function readSession(core: Core, pluginId: string, command: GetSnapshot | GetDelegationTree | Subscribe,
  signal: AbortSignal) {
  const { store, links } = core;
  const { sessionId } = command;
  const check = () => {
    const session = store.find(sessionId);
    if (!session) fail("PermissionDenied", "Session outside plugin scope");
    let owner = session;
    while (owner.parentSessionId) owner = store.session(owner.parentSessionId);
    const path = links.path(owner);
    const root = path.length === 1 ? owner : store.session(path[0]!);
    // 只有主对话当前绑定的协调插件能跨到话题。用任务 ID 查树时仍以话题为根。
    if (root.topicOf) {
      const binding = store.session(root.topicOf).plugins?.find(p => p.pluginId === pluginId);
      if (binding && core.plugins.coordinates([binding])) return root;
    }
    // 用户打开了这个任务的面板或视图时，插件可以读它和它派出的任务。
    if (!core.plugins.viewing(pluginId, sessionId) && !path.some(id =>
      core.plugins.bound(store.session(id), pluginId) || core.plugins.viewing(pluginId, id))) {
      fail("PermissionDenied", "Session outside plugin scope");
    }
    return session;
  };
  const treeRoot = check();
  if (command.type === "GetSnapshot") {
    return command.limit ? store.snapshotPage(sessionId, command.limit, command.before) : store.snapshot(sessionId);
  }
  if (command.type === "GetDelegationTree") {
    const tree = links.tree(treeRoot, core.deviceId);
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
  signal: AbortSignal, call: (progress: (message: string) => void) => Promise<T>, turnId: string) {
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
  if (failure) return { type: "TurnEnded" as const, status: "failed" as const, error: { kind: "plugin" as const }, reason: failure };
}
