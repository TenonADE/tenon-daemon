import type { CommandResult, McpContext, Request, Session } from "@tenonade/protocol";
import type { Core } from "../core/core.js";
import { fail } from "../core/errors.js";
import { remoteTargets } from "../core/remote-targets.js";
import { remoteIntent } from "../peers/features.js";

function deny(): never {
  fail("PermissionDenied", "Tool or session outside the current MCP scope");
}

// Unix socket 是信任边界。身份来自进程启动时的连接，不能由模型在工具参数中指定。
export function bindMcp(core: Core, { sessionId, runId }: McpContext) {
  return { sessionId, runId: runId ?? core.store.lastRun(sessionId).id };
}

export function authorizeMcp(core: Core, caller: Required<McpContext>, request: Request, signal: AbortSignal):
  CommandResult | Promise<CommandResult> | undefined {
  const { command } = request;
  const { store, runs } = core;
  const { sessionId, runId } = caller;
  const catalog = command.type === "GetSessionInjections" && command.sessionId === sessionId;
  const preparing = runs.preparing.get(runId);
  if (preparing) {
    const current = preparing.catalog();
    if (catalog && current.sessionId === sessionId) {
      preparing.ready();
      return current;
    }
    return deny();
  }
  const live = runs.live.get(sessionId);
  if (live?.run.id !== runId || live.native.alive === false) deny();
  const parent = store.session(sessionId);
  if (parent.readOnly) deny();
  if (catalog) return runs.injections(parent);
  if (command.type === "ReadHistory") {
    if (command.sessionId !== sessionId || runs.replay(sessionId)?.runId !== runId) deny();
    return;
  }
  if (live.tools !== "on" || !runs.enabled(parent)) deny();
  const matches = async (peerId?: string) => {
    const result = await remoteTargets(core, { type: "ListDelegationTargets", sessionId, peerId }, signal, true);
    if (runs.live.get(sessionId) !== live || live.native.alive === false || !runs.enabled(parent)) deny();
    return result;
  };
  const inside = (session: Session) => {
    if (session.projectId !== parent.projectId) return false;
    while (session.parentSessionId) session = store.session(session.parentSessionId);
    return core.links.path(session).includes(sessionId);
  };
  switch (command.type) {
    case "ListDelegationTargets":
      if (command.sessionId !== sessionId) deny();
      return matches(command.peerId);
    case "ListRuntimes":
    case "Unsubscribe": return;
    case "ListSessions":
      if (command.projectId && command.projectId !== parent.projectId) deny();
      return { type: "ListSessionsResult", sessions: store.listSessions(parent.projectId).filter(inside) };
    case "Delegate": {
      if (command.sessionId !== sessionId) deny();
      if (remoteIntent(command, core.deviceId)) {
        if (command.fetch || !(command.targetDeviceId || command.targetPeerId)) deny();
        const { delegationId, projectId, targetDeviceId, targetRuntimeId } = command;
        // 本 Run 已派出的键直接走内核查重，离线重试也不再解析项目或基线。
        if (live.remoteDelegations.has(delegationId)) return;
        const dispatch = async () => {
          // 省略项目时 launch 自行按来源仓库解析。显式项目须先验证匹配。
          if (projectId) {
            const { targets } = await matches(command.targetPeerId);
            if (!targets.some(t => (!targetDeviceId || t.deviceId === targetDeviceId) &&
              t.runtime.id === targetRuntimeId && t.projectId === projectId)) deny();
          }
          // 项目查询期间可能已有并发重试，不能认领用户或其他 Run 的键。
          if (live.remoteDelegations.has(delegationId)) return core.request(request, signal);
          if (store.work.find(sessionId, delegationId) || core.pendingDelegation(sessionId, delegationId)) deny();
          live.remoteDelegations.add(delegationId);
          try {
            return await core.request(request, signal);
          } catch (error) {
            if (!store.work.find(sessionId, delegationId)) live.remoteDelegations.delete(delegationId);
            throw error;
          }
        };
        return dispatch();
      }
      if (command.projectId && command.projectId !== parent.projectId) deny();
      return;
    }
    case "CancelDelegation":
      if (command.sessionId !== sessionId) deny();
      if (!live.remoteDelegations.has(command.delegationId)) {
        const item = store.work.find(sessionId, command.delegationId);
        const pending = core.pendingDelegation(sessionId, command.delegationId);
        if (item?.delegation.targetPeerId || (pending && remoteIntent(pending, core.deviceId))) deny();
      }
      return;
    case "GetDelegationTree": {
      if (command.sessionId !== sessionId) deny();
      const tree = core.links.tree(parent, live.runtime);
      tree.delegations = tree.delegations.filter(d => !d.targetPeerId ||
        (d.parentSessionId === sessionId && live.remoteDelegations.has(d.id)));
      return core.remote ? core.remote.merge(tree) : tree;
    }
    case "GetSnapshot":
    case "Subscribe":
      if (!inside(store.session(command.sessionId))) deny();
      return;
    case "SendTurn":
    case "SteerTurn":
    case "CancelSession":
      if (core.links.path(parent).includes(command.sessionId)) {
        if (command.type === "CancelSession") deny();
        fail("DelegationCycle", "Cannot send work back to yourself or an ancestor");
      }
      if ((command.type === "SendTurn" && command.config) || !inside(store.session(command.sessionId))) deny();
      return;
    default: deny();
  }
}
