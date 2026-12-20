import type { Command, CommandResult, McpContext, Session } from "@tenonade/protocol";
import type { Core } from "../core/core.js";
import { fail } from "../core/errors.js";

function deny(): never {
  fail("PermissionDenied", "Tool or session outside the current MCP scope");
}

// Unix socket 是信任边界。身份来自进程启动时的连接，不能由模型在工具参数中指定。
export function bindMcp(core: Core, { sessionId, runId }: McpContext) {
  return { sessionId, runId: runId ?? core.store.lastRun(sessionId).id };
}

export function authorizeMcp(core: Core, caller: Required<McpContext>, command: Command): CommandResult | undefined {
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
  const inside = (session: Session) => {
    if (session.projectId !== parent.projectId) return false;
    while (session.parentSessionId) session = store.session(session.parentSessionId);
    return core.links.path(session).includes(sessionId);
  };
  switch (command.type) {
    case "ListRuntimes":
    case "Unsubscribe": return;
    case "ListSessions":
      if (command.projectId && command.projectId !== parent.projectId) deny();
      return { type: "ListSessionsResult", sessions: store.listSessions(parent.projectId).filter(inside) };
    case "Delegate":
      if (command.projectId && command.projectId !== parent.projectId) deny();
      if (command.sessionId !== sessionId) deny();
      return;
    case "CancelDelegation":
    case "GetDelegationTree":
      if (command.sessionId !== sessionId) deny();
      return;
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
