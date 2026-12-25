import { randomUUID } from "node:crypto";
import type { Handoff, HandoffItem, RefreshContext, Request, Session, SetDelegationTools, SetSessionPlugins } from "@tenonade/protocol";
import { requireCapability, requireConfig } from "../runtime/registry.js";
import type { Replay } from "../storage/collaboration.js";
import type { NewEvent } from "../storage/store.js";
import type { NewContext } from "./context.js";
import { permission, transition, update, type Delegations } from "./delegation.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import { estimate, selectReplay } from "./history.js";
import type { LiveRun, Runs } from "./runs.js";

// 原生端成功打开后才切换投影。旧会话在提交前一直可用。
export async function changeRun(
  runs: Runs, links: Delegations, origin: Session, command: Handoff | RefreshContext | SetDelegationTools | SetSessionPlugins,
  signal: AbortSignal, request?: Request, references = false, context?: NewContext,
) {
  const { store } = runs;
  const { id, runtimeId: fromRuntimeId } = origin;
  const current = runs.live.get(id);
  const previous = store.lastRun(id);
  const handoff = command.type === "Handoff";
  const binding = command.type === "SetSessionPlugins";
  const preference = command.type === "SetDelegationTools" ? command.enabled : runs.preference(id);
  const tools = runs.enabled(origin, preference);
  const toRuntimeId = handoff ? command.toRuntimeId : fromRuntimeId;
  const remote = handoff ? command.remote : origin.remote;
  const sameTarget = remote?.peerId === origin.remote?.peerId && remote?.workspaceProvider === origin.remote?.workspaceProvider;
  if (handoff && sameTarget && toRuntimeId === fromRuntimeId) fail("InvalidHandoffTarget", "Choose a different runtime");
  const session = { ...origin, runtimeId: toRuntimeId };
  if (remote) session.remote = remote;
  else delete session.remote;
  if (binding) session.plugins = command.plugins;
  const target = await runs.discover(session, signal);
  requireConfig(target, session.config);
  // 全局开关变化也走此路径，只有用户本次显式开启会话开关才强制要求注入。
  const requireTools = command.type === "SetDelegationTools" && !!request && tools;
  const refresh = current ? (references && !current.references) || runs.toolsChanged(session, current) ||
    ((requireTools || current.tools !== "unavailable") && (current.tools === "on") !== tools) : requireTools;
  if (requireTools) requireCapability(target, "sessionMcp", current?.native);
  if (handoff && store.work.hasActiveSteer(id) && !target.capabilities.steer) requireCapability(target, "steer");
  const drafts: NewEvent[] = [];
  let live: LiveRun | undefined;
  let replay: Omit<Replay, "runId"> | undefined;
  let item: HandoffItem | undefined;
  try {
    if (context) {
      replay = context.replay;
      live = await runs.open(session, signal, { runtime: target, preference, replay });
    } else
    if (handoff) {
      const source = current?.runtime ?? (!origin.remote ? previousRuntime(runs, fromRuntimeId) : undefined);
      const sameAccount = source?.harness === target.harness && source.accountId === target.accountId;
      if (sameTarget && !remote && sameAccount && target.capabilities.resume) {
        try {
          live = await runs.open(session, signal, { runtime: target, previous, preference });
        } catch (error) {
          checkCancelled(signal);
          if (error instanceof RequestError && error.detail.type === "UnsupportedCapability" &&
            error.detail.capability !== "resume") throw error;
          // 原生记录不可访问或无法续接，改用预算内的主线回放。
        }
      }
      item = { type: "handoff", id: randomUUID(), status: "completed", fromRuntimeId, toRuntimeId,
        method: live ? "native" : "replay", replayedTokens: 0 };
      if (!live) {
        const budget = command.replayBudgetTokens ?? 16_000;
        replay = selectReplay(store.work.messages(id, true), budget);
        item.replayBudgetTokens = budget;
        item.replayedTokens = estimate(replay.prompt);
        live = await runs.open(session, signal, { runtime: target, preference, replay });
      }
    } else if (refresh) {
      const saved = store.work.replay(id);
      if (saved?.runId === previous.id) replay = saved;
      // 未发过输入的 Claude/Codex 可能没有原生历史文件，直接重开空会话。
      const resume = store.work.hasHistory(id, previous.nativeSessionId);
      live = await runs.open(session, signal, { runtime: target, previous: resume ? previous : undefined, preference, replay, requireTools, references });
    }
    if (handoff && live && store.work.hasActiveSteer(id)) requireCapability(target, "steer", live.native);
    checkCancelled(signal);
    if (store.session(id).unattended !== origin.unattended) fail("SessionBusy", "Unattended mode changed during Run setup");
    const groups = [{ sessionId: id, drafts }];
    if (live) {
      if (current) drafts.push({ type: "RunEnded", runId: current.run.id, status: "completed" });
      drafts.push({ type: "RunStarted", run: live.run });
      // v4 handoff 条目要求两个 Runtime ID 不同。同名跨机交接的位置由前后 Run.peerId 表达。
      if (item) drafts.push({ type: "ItemAdded", item: fromRuntimeId !== toRuntimeId ? item : {
        type: "notice", id: item.id, status: "completed", text: `Handoff to ${remote?.peerId ?? "this machine"}. Replayed about ${item.replayedTokens} tokens.`,
      } });
      if (context) drafts.push({ type: "ItemAdded", item: context.item });
      const link = links.incoming(id);
      if (link) {
        const next = transition(link, link.delegation.state, {
          runtimeId: toRuntimeId, deviceId: remote ? link.delegation.deviceId : target.deviceId,
          permissionMode: permission(target, session.config, live.native),
        });
        groups.push({ sessionId: next.delegation.parentSessionId, drafts: [update(next)] });
      }
    }
    store.keepListFields(session);
    session.background = (live ?? current)?.native.background || undefined;
    if (binding || handoff) drafts.push({ type: "SessionUpdated", session });
    const result = handoff || context ? { type: "Ok" as const } : binding ? session : runs.injections(origin, preference, live ?? current, replay);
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

function previousRuntime(runs: Runs, id: string) {
  try {
    return runs.registry.get(id).runtime;
  } catch (error) {
    // 原 harness 可能已经卸载，仍可把本地历史交接给可用的目标。
    if (error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "RuntimeNotFound") return;
    throw error;
  }
}
