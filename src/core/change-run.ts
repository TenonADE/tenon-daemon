import type { Handoff, RefreshContext, Request, Session, SetDelegationTools, SetSessionPlugins } from "@tenonade/protocol";
import { requireCapability, requireConfig } from "../runtime/registry.js";
import type { Replay } from "../storage/collaboration.js";
import type { NewEvent } from "../storage/store.js";
import type { NewContext } from "./context.js";
import { permission, transition, update, type Delegations } from "./delegation.js";
import { checkCancelled, fail } from "./errors.js";
import type { LiveRun, Runs } from "./runs.js";

// 原生端成功打开后才切换投影。旧会话在提交前一直可用。传 context 时开全新的原生会话，没有 item 就不留整理记录。
export async function changeRun(
  runs: Runs, links: Delegations, origin: Session, command: Handoff | RefreshContext | SetDelegationTools | SetSessionPlugins,
  signal: AbortSignal, request?: Request, references = false, context?: Partial<NewContext>, partners?: string[],
) {
  const { store } = runs;
  const { id } = origin;
  const current = runs.live.get(id);
  const previous = store.lastRun(id);
  const handoff = command.type === "Handoff";
  const binding = command.type === "SetSessionPlugins";
  const preference = command.type === "SetDelegationTools" ? command.enabled : runs.preference(id);
  const tools = runs.delegation(origin, preference, partners);
  const toRuntimeId = handoff ? command.toRuntimeId : origin.runtimeId;
  const remote = handoff ? command.remote : origin.remote;
  const session = { ...origin, runtimeId: toRuntimeId };
  if (handoff && command.config) session.config = command.config;
  if (remote) session.remote = remote;
  else delete session.remote;
  if (binding) session.plugins = command.plugins;
  const target = await runs.discover(session, signal);
  requireConfig(target, session.config);
  // 全局开关变化也走此路径，只有用户本次显式开启会话开关或 @ 搭档才强制要求注入。
  const requireTools = command.type === "SetDelegationTools" && !!request && tools === "on" || !!partners;
  const refresh = current ? (references && !current.references) || runs.toolsChanged(session, current) ||
    ((requireTools || current.tools !== "unavailable") && current.tools !== tools) : requireTools;
  if (requireTools) requireCapability(target, "sessionMcp", current?.native);
  const drafts: NewEvent[] = [];
  let live: LiveRun | undefined;
  let replay: Omit<Replay, "runId"> | undefined;
  try {
    if (context) {
      replay = context.replay;
      live = await runs.open(session, signal, { runtime: target, preference, replay });
    } else if (refresh) {
      const saved = store.work.replay(id);
      if (saved?.runId === previous.id) replay = saved;
      // 未发过输入的 Claude/Codex 可能没有原生历史文件，直接重开空会话。
      const resume = store.work.hasHistory(id, previous.nativeSessionId);
      live = await runs.open(session, signal, { runtime: target, previous: resume ? previous : undefined, preference, replay, requireTools, references, partners });
    }
    checkCancelled(signal);
    if (store.session(id).unattended !== origin.unattended) fail("SessionBusy", "Unattended mode changed during Run setup");
    const groups = [{ sessionId: id, drafts }];
    if (live) {
      if (current) drafts.push({ type: "RunEnded", runId: current.run.id, status: "completed" });
      drafts.push({ type: "RunStarted", run: live.run });
      if (context?.item) drafts.push({ type: "ItemAdded", item: context.item });
      const link = links.incoming(id);
      if (link) {
        const next = transition(link, link.delegation.state, {
          runtimeId: toRuntimeId, deviceId: target.deviceId,
          permissionMode: permission(target, session.config, live.native),
        });
        groups.push({ sessionId: next.delegation.parentSessionId, drafts: [update(next)] });
      }
    }
    store.keepListFields(session);
    session.background = (live ?? current)?.native.background || undefined;
    session.backgroundTasks = live ? undefined : store.session(id).backgroundTasks;
    if (binding || handoff) drafts.push({ type: "SessionUpdated", session });
    const result = handoff || binding ? session : context ? { type: "Ok" as const } : runs.injections(origin, preference, live ?? current, replay);
    store.commitBatch(groups, request && { request, result }, () => {
      if (live && origin.delegatedFrom?.peerId) store.remote.change(id, {
        runtimeId: toRuntimeId, permissionMode: permission(target, session.config, live.native),
      });
      if (live && origin.delegatedFrom && !origin.delegatedFrom.peerId) links.treeChanged(origin.delegatedFrom.sessionId);
      if (command.type === "SetDelegationTools" && request) store.work.setTools(id, preference);
      if (live) store.work.saveReplay(id, replay && { ...replay, runId: live.run.id });
    });
    if (live) runs.live.set(id, live);
    return { result, replaced: live && current };
  } catch (error) {
    await live?.native.close();
    throw error;
  }
}
