import type { Store } from "../storage/store.js";
import { clipText, receiptSummary, type Delegation, type DelegationItem, type DelegationPage, type HistoryPage, type ReadDelegation, type SessionItem } from "@tenonade/protocol";
import { fail, RequestError } from "../core/errors.js";

const maxTurns = 5;
const maxCharacters = 24_000;
const maxMatches = 20;

type Entry = { id: string; turnId?: string; text?: string; body: string; view: object };

export function mainline(item: SessionItem) {
  return !item.parentItemId && ["userMessage", "agentMessage", "delegation", "subagent", "handoff", "handoffTo", "notice", "error"].includes(item.type);
}

// 子任务的完整内容在各自会话里，这里只留能判断是否继续读的部分。
export function sessionEntries(items: SessionItem[]): Entry[] {
  return items.filter(mainline).map(item => {
    const { id, turnId, type, status } = item;
    const base = { id, turnId };
    if (item.type === "userMessage" || item.type === "agentMessage") {
      const text = item.text ?? "";
      return { ...base, text, body: text, view: item };
    }
    if (item.type === "handoff") {
      const { fromSessionId, estimatedTokens } = item;
      return { ...base, body: fromSessionId, view: { ...base, type, status, fromSessionId, estimatedTokens } };
    }
    if (item.type === "delegation") {
      const { delegation: { id: delegationId, childSessionId, state, revision }, task, receipt, reason } = item;
      return { ...base, body: [task, receipt?.text].join("\n"), view: { type, id, turnId, status, delegationId, childSessionId, state, revision,
        reason, task: clipText(task, 300), ...(receipt && { summary: receiptSummary(receipt) }) } };
    }
    if (item.type === "subagent") {
      const { childSessionId, result = "", reason } = item;
      const task = item.taskPending ? "" : item.task;
      return { ...base, body: [task, result].join("\n"), view: { type, id, turnId, status, childSessionId, reason,
        task: clipText(task, 300), result: clipText(result, 1200) } };
    }
    return { ...base, body: JSON.stringify(item), view: item };
  });
}

type ReadPeer = (delegation: Delegation, cursor?: string) => Promise<HistoryPage>;

// MCP 只能取这一张卡的回执，不能借接手权限读取原会话的其他消息。
export async function readDelegation(store: Store, sessionId: string, { delegationId, revision, cursor, query }: ReadDelegation,
  readPeer: ReadPeer): Promise<DelegationPage> {
  const card = store.work.resolve(sessionId, delegationId) ?? fail("NotFound", "Unknown delegation");
  const { parentSessionId, childSessionId, targetPeerId } = card.delegation;
  const page = { type: "DelegationPage" as const, localSessionId: targetPeerId ? undefined : childSessionId };
  if (card.notification === "none") {
    if (targetPeerId) return { ...page, ...await remoteReply(card, revision, cursor, query, readPeer) };
    return { ...page, ...sessionPage(silentReply(store, card, revision), cursor, query) };
  }
  const item = revision !== undefined && card.receipt?.revision !== revision
    ? store.delegationRevision(parentSessionId, card.id, revision) : card;
  return { ...page, ...sessionPage(replyEntries(item), cursor, query) };
}

// 不通知的任务没有回执，回复从子会话里读。
function silentReply({ work }: Store, { delegation, reason }: DelegationItem, revision = delegation.revision): Entry[] {
  if (!revision) return [];
  const { id, parentSessionId } = delegation;
  const turn = work.reportedTurn(parentSessionId, id, revision) ?? fail("NotFound", "Unknown revision");
  const text = turn.status === "completed" ? work.finalReply(turn.id) : "";
  return [{ id: id + "@" + revision, text, body: text,
    view: { type: "reply", revision, status: turn.status, ...(revision === delegation.revision && { reason }) } }];
}

// 跨机的不通知任务也没有回执，和 @ 其他电脑的对话一样去那边读，只取最后一条。一次读一页，长回复用游标接着读。
async function remoteReply({ delegation, reason }: DelegationItem, revision = delegation.revision, cursor: string | undefined,
  query: string | undefined, readPeer: ReadPeer): Promise<Omit<DelegationPage, "type">> {
  if (query !== undefined) fail("InvalidArguments", "Search is unavailable for this task. Omit query and page with cursor");
  const { state: status } = delegation;
  if (status === "unknown" && reason === "Remote connection lost") {
    return { items: [], note: "The connection to the other computer was lost. The task outcome is currently unknown." };
  }
  if (status !== "completed" && status !== "failed" && status !== "cancelled") return { items: [], note: "The reply can be read when the task ends." };
  if (revision !== delegation.revision) return { items: [], note: "Only the latest reply can be read from another computer." };
  if (!revision) return { items: [] };
  const reply = { type: "reply" as const, revision, status, reason };
  if (status !== "completed") return { items: [{ ...reply, text: "" }] };
  try {
    const { messages, nextCursor } = await readPeer(delegation, cursor);
    // 游标以 0 结尾时，下一页已是更早的消息。
    const more = messages.length === 1 && nextCursor && !nextCursor.endsWith(":0");
    return { items: [{ ...reply, text: messages.at(-1)?.text ?? "" }],
      ...(more && { nextCursor, note: "Earlier content omitted. Pass nextCursor to continue." }) };
  } catch (error) {
    // 发消息前也会查这张卡，读不到正文时只说明原因。
    if (!(error instanceof RequestError && error.detail.type === "CommandError") || error.detail.code === "InvalidHistoryCursor") throw error;
    return { items: [], note: "Reply unavailable: " + error.detail.message };
  }
}

export function replyEntries({ delegation, receipt }: DelegationItem): Entry[] {
  if (!receipt) return [];
  const { revision, status, reason, text } = receipt;
  return [{ id: delegation.id + "@" + revision, text, body: text, view: { type: "reply", revision, status, reason } }];
}

// 从最近的内容向前翻。游标是下一条要读的条目及其尚未读取的长度。
export function sessionPage(entries: Entry[], cursor?: string, query?: string) {
  let index = entries.length - 1;
  let unread: number | undefined;
  if (cursor !== undefined) {
    const split = cursor.lastIndexOf(":");
    index = entries.findIndex(entry => entry.id === cursor.slice(0, split));
    unread = Number(cursor.slice(split + 1));
    if (index < 0 || !Number.isSafeInteger(unread) || unread < 0) fail("InvalidHistoryCursor", "Invalid or expired cursor");
  }
  const at = ({ id, text = "" }: Entry, length = text.length) => id + ":" + length;
  const items: object[] = [];
  const page = () => ({ items: items.reverse(), ...(index >= 0 && {
    nextCursor: at(entries[index]!, unread), note: "Earlier content omitted. Pass nextCursor to continue or query to search.",
  }) });
  if (query !== undefined) {
    const needle = query.toLowerCase();
    for (; index >= 0 && items.length < maxMatches; index--, unread = undefined) {
      const entry = entries[index]!;
      const found = entry.body.toLowerCase().indexOf(needle);
      if (found < 0) continue;
      const start = Math.max(0, found - 120);
      items.push({ turnId: entry.turnId, cursor: at(entry), excerpt: entry.body.slice(start, found + needle.length + 180) });
    }
    return page();
  }
  const turns = new Set<string | undefined>();
  let room = maxCharacters;
  for (; index >= 0; index--, unread = undefined) {
    const { text, turnId, view } = entries[index]!;
    if (!turns.has(turnId) && turns.size === maxTurns) break;
    const rest = text?.slice(0, unread);
    const size = rest?.length ?? JSON.stringify(view).length;
    if (size > room) {
      if (items.length) break;
      if (rest !== undefined) {
        // 单条正文超过一页时先给末段，不拆开代理对。
        let start = size - room;
        if (rest.codePointAt(start - 1)! > 0xffff) start--;
        items.push({ ...view, text: rest.slice(start) });
        unread = start;
        break;
      }
    }
    turns.add(turnId);
    room -= size;
    items.push(rest === undefined ? view : { ...view, text: rest });
  }
  return page();
}
