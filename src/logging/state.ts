import type { Session, SessionEvent, SessionItem } from "@tenonade/protocol";

function sessionState(session: Session) {
  const { runtimeId, projectId, kind, parentSessionId, readOnly, archived, pinned, canDelegate, unattended, config } = session;
  return { runtimeId, projectId, kind, parentSessionId, readOnly, archived, pinned, canDelegate, unattended,
    permissionMode: config.permissionMode, planMode: config.planMode, delegationId: session.delegatedFrom?.delegationId };
}

function itemState(item: SessionItem) {
  const { type: itemType, id: itemId, turnId, status } = item;
  const base = { itemType, itemId, turnId, status };
  if (item.type === "approval") return { ...base, decision: item.decision, decidedBy: item.decidedBy };
  if (item.type === "question") return base;
  if (item.type === "delegation") {
    const { id: delegationId, childSessionId, state, revision, permissionRequest } = item.delegation;
    return { ...base, delegationId, childSessionId, state, revision, decision: permissionRequest?.decision };
  }
}

// 事务内只摘取状态，提交成功后才交给日志队列。
export function stateChange(event: SessionEvent, previous?: Session | SessionItem) {
  const { sessionId, type, seq } = event;
  const before = event.type === "RunEnded" || event.type === "TurnEnded" ? { status: "running" }
    : previous?.type === "Session" ? sessionState(previous) : previous && itemState(previous);
  let after;
  switch (event.type) {
    case "SessionCreated": case "SessionUpdated": after = sessionState(event.session); break;
    case "UnattendedChanged": after = { enabled: event.enabled }; break;
    case "RunStarted": after = { runId: event.run.id, runtimeId: event.run.runtimeId, status: event.run.status }; break;
    case "RunEnded": after = { runId: event.runId, status: event.status }; break;
    case "TurnStarted": after = { turnId: event.turn.id, runId: event.turn.runId, status: event.turn.status }; break;
    case "TurnEnded": after = { turnId: event.turnId, status: event.status, kind: event.error?.kind }; break;
    case "ItemAdded": case "ItemUpdated": after = itemState(event.item); break;
  }
  if (after) return { type, sessionId, seq, before, after };
}
