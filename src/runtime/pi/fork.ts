import type { NativeFork } from "../driver.js";
import { object, string, untilAbort, type Fields, type Stdio } from "../stdio.js";

// Pi 1.10 的 get_entries 也包含已放弃的分支。从当前叶子沿 parentId 回到指定的原生水位。
function nextEntry(history: Fields, boundaryId: string) {
  if (!Array.isArray(history.entries)) return;
  const entries = new Map(history.entries.map(row => [row.id, row]));
  let id = history.leafId;
  let next: Fields | null = null;
  while (id !== boundaryId) {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    if (!["model_change", "thinking_level_change", "session_info", "label"].includes(entry.type)) next = entry;
    id = entry.parentId;
  }
  return next;
}

export async function forkPi(rpc: Stdio, signal: AbortSignal, { nativeSessionId, boundaryId }: NativeFork) {
  const original = await untilAbort(rpc.request("get_state"), signal).catch(() => undefined);
  signal.throwIfAborted();
  if (original?.sessionId !== nativeSessionId) return;
  const read = () => untilAbort(rpc.request("get_entries", { since: boundaryId }), signal);
  const history = await read().catch(() => undefined);
  signal.throwIfAborted();
  if (!history) return;
  const next = nextEntry(history, boundaryId);
  if (next === undefined) return;
  // fork 排除指定的用户消息，clone 则包含整条当前分支。两者都在独立进程切换会话。
  if (next && (next.type !== "message" || object(next.message).role !== "user" || !string(next.id))) return;
  const result = await untilAbort(next ? rpc.request("fork", { entryId: next.id }) : rpc.request("clone"), signal);
  if (result.cancelled !== false) throw new Error("Pi fork cancelled or unconfirmed");
  const state = await untilAbort(rpc.request("get_state"), signal);
  if (!string(state.sessionId) || state.sessionId === nativeSessionId || nextEntry(await read(), boundaryId) !== null) {
    throw new Error("Pi fork did not confirm the requested boundary");
  }
  return state;
}
