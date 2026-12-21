import { randomUUID } from "node:crypto";
import type { Handoff, HandoffItem, Request, Session, SetDelegationTools, SetSessionPlugins } from "@tenonade/protocol";
import { requireCapability, requireConfig } from "../runtime/registry.js";
import type { Replay } from "../storage/collaboration.js";
import type { NewEvent } from "../storage/store.js";
import { permission, transition, update, type Delegations } from "./delegation.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import { estimate, selectReplay } from "./history.js";
import type { LiveRun, Runs } from "./runs.js";

// 原生端成功打开后才切换投影。旧会话在提交前一直可用。
export async function changeRun(
  runs: Runs, links: Delegations, origin: Session, command: Handoff | SetDelegationTools | SetSessionPlugins,
  signal: AbortSignal, request?: Request,
) {
  const { store, registry } = runs;
  const { id, runtimeId: fromRuntimeId } = origin;
  const current = runs.live.get(id);
  const previous = store.lastRun(id);
  const handoff = command.type === "Handoff";
  const binding = command.type === "SetSessionPlugins";
  const preference = command.type === "SetDelegationTools" ? command.enabled : runs.preference(id);
  const tools = runs.enabled(origin, preference);
  const toRuntimeId = handoff ? command.toRuntimeId : fromRuntimeId;
  if (handoff && toRuntimeId === fromRuntimeId) fail("InvalidHandoffTarget", "Choose a different runtime");
  const session = { ...origin, runtimeId: toRuntimeId };
  if (binding) session.plugins = command.plugins;
  const target = await registry.discover(toRuntimeId);
  requireConfig(target, session.config);
  // 全局开关变化也走此路径，只有用户本次显式开启会话开关才强制要求注入。
  const requireTools = command.type === "SetDelegationTools" && !!request && tools;
  const refresh = current ? runs.toolsChanged(session, current, origin) ||
    ((requireTools || current.tools !== "unavailable") && (current.tools === "on") !== tools) : requireTools;
  if (requireTools) requireCapability(target, "sessionMcp", current?.native);
  if (handoff && store.work.hasActiveSteer(id) && !target.capabilities.steer) requireCapability(target, "steer");
  const drafts: NewEvent[] = [];
  let live: LiveRun | undefined;
  let replay: Omit<Replay, "runId"> | undefined;
  let item: HandoffItem | undefined;
  try {
    if (handoff) {
      const source = current?.runtime ?? previousRuntime(runs, fromRuntimeId);
      const sameAccount = source?.harness === target.harness && source.accountId === target.accountId;
      if (sameAccount && target.capabilities.resume) {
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
      if (saved?.runId === previous.id && (current || !saved.sent)) replay = saved;
      // 未发过输入的 Claude/Codex 可能没有原生历史文件，直接重开空会话。
      const resume = store.work.hasHistory(id, previous.nativeSessionId);
      live = await runs.open(session, signal, { runtime: target, previous: resume ? previous : undefined, preference, replay, requireTools });
    }
    if (handoff && live && store.work.hasActiveSteer(id)) requireCapability(target, "steer", live.native);
    checkCancelled(signal);
    const groups = [{ sessionId: id, drafts }];
    if (live) {
      if (current) drafts.push({ type: "RunEnded", runId: current.run.id, status: "completed" });
      drafts.push({ type: "RunStarted", run: live.run });
      if (item) drafts.push({ type: "ItemAdded", item });
      const link = links.incoming(id);
      if (link) {
        const next = transition(link, link.delegation.state, {
          runtimeId: toRuntimeId, deviceId: target.deviceId, permissionMode: permission(target, session.config, live.native),
        });
        groups.push({ sessionId: next.delegation.parentSessionId, drafts: [update(next)] });
      }
    }
    const result = handoff ? { type: "Ok" as const } : binding ? session : runs.injections(origin, preference, live ?? current, replay);
    store.commitBatch(groups, request && { request, result }, () => {
      if (live && origin.delegatedFrom?.peerId) store.remote.change(id, {
        runtimeId: toRuntimeId, permissionMode: permission(target, session.config, live.native),
      });
      if (live && origin.delegatedFrom && !origin.delegatedFrom.peerId) links.treeChanged(origin.delegatedFrom.sessionId);
      if (binding) store.setPlugins(id, command.plugins);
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
