import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  type AgentMessageItem, type ToolItem,
  decodeItem, receiptSummary, type AcceptRemoteDelegation, type Delegate, type Delegation, type DelegationItem, type DelegationReceipt,
  type HistoryMessage, type Partner, type QuestionBatchItem, type ResultSummary, type TopicResultItem, type Turn, type UserMessageItem,
} from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import type { Instructions } from "../core/instructions.js";
import type { Attachments } from "./attachments.js";

export interface Notification {
  id: string;
  parentSessionId: string;
  notification: "steer" | "after_turn";
  receipt: DelegationReceipt;
}

export interface SessionMessage {
  messageId: number;
  pluginId?: string;
  /** 话题交回时，主对话里对应的条目。 */
  topicItem?: string;
  /** 另一个会话写来、排队等这边空闲的消息。 */
  sender?: string;
  text: string;
}

export interface Replay {
  runId: string;
  omittedThrough: number;
  prompt: string;
  sent: boolean;
}

const cards = `SELECT i.payload, k.command FROM delegation_keys k
  JOIN items i ON i.session_id = k.session_id AND i.id = k.item_id`;

const owned = " JOIN delegation_owners o ON o.session_id = k.session_id AND o.id = k.id";
const pendingReports = "reports r JOIN delegation_owners o USING(session_id,id) WHERE r.pending IS NOT NULL";

const unfinished = "json_extract(i.payload, '$.delegation.state') NOT IN ('completed', 'failed', 'cancelled')";

// 用户亲自发的消息，不含总管写的第一句、其他会话的消息和 Tenon 的自动消息。
const byUser = `session_id = ? AND json_extract(payload, '$.type') = 'userMessage' AND json_extract(payload, '$.replyFrom') IS NULL
  AND json_extract(payload, '$.text') NOT LIKE '<tenon-event %'
  AND NOT EXISTS (SELECT 1 FROM agent_messages WHERE session_id = items.session_id AND item_id = items.id)`;

const mentionedResources = `FROM items, json_each(payload, '$.resourceReferences') ref
  WHERE ${byUser} AND json_extract(payload, '$.origin') IS NULL
  AND json_extract(ref.value, '$.pluginId') = 'workbench' AND json_extract(ref.value, '$.source') IS NOT NULL`;

function card(row: { payload?: unknown }) {
  const item = decodeItem(JSON.parse(String(row.payload)));
  if (item?.type !== "delegation") fail("InvalidItem", "Missing delegation card");
  return item;
}

export function checkRequest(saved: Delegate | AcceptRemoteDelegation, command: Delegate | AcceptRemoteDelegation) {
  // JSON 往返去掉未提供的可选项，比较不依赖嵌套对象的键顺序。
  if (!isDeepStrictEqual({ fetch: false, ...saved }, JSON.parse(JSON.stringify({ ...command, fetch: command.fetch ?? false })))) {
    fail("DelegationConflict", "Delegation ID already used with different parameters");
  }
}

// 这里的写入由 Store.commitBatch 和对应事件在同一事务内完成。
export class CollaborationStore {
  constructor(private readonly db: DatabaseSync, private readonly attachments: Attachments) {}

  /** partner 是派出时的搭档，和请求存在一起，不进卡片。等用户授权后按它启动。 */
  register(command: Delegate, item: DelegationItem, partner?: Partner) {
    this.db.prepare("INSERT INTO delegation_keys(session_id, id, item_id, command) VALUES (?, ?, ?, ?)")
      .run(command.sessionId, command.delegationId, item.id, JSON.stringify({ ...command, partner }));
  }

  find(sessionId: string, id: string, command?: Delegate) {
    const row = this.db.prepare(cards + " WHERE k.session_id = ? AND k.id = ?").get(sessionId, id);
    if (!row) return;
    if (command) {
      const { partner: _partner, ...saved } = JSON.parse(String(row.command));
      checkRequest(saved, command);
    }
    return card(row);
  }

  get(sessionId: string, id: string) {
    return this.find(sessionId, id) ?? fail("NotFound", "Unknown delegation");
  }

  inherited(sessionId: string, id: string) {
    const row = this.db.prepare("SELECT parent_id FROM delegation_handoffs WHERE session_id = ? AND id = ?").get(sessionId, id);
    return row && String(row.parent_id);
  }

  // 仅在工具入口按当前会话解析。内部持久化和用户从原卡片取消始终用原键。
  resolve(sessionId: string, id: string) {
    const item = this.find(this.inherited(sessionId, id) ?? sessionId, id);
    if (item?.takenOverBy && item.takenOverBy !== sessionId) {
      fail("PermissionDenied", `Task ${id} was taken over by session ${item.takenOverBy}`, item.takenOverBy);
    }
    return item;
  }

  transferable(sessionId: string) {
    return this.db.prepare(`${cards}${owned} WHERE o.owner = ? AND (${unfinished}
      OR EXISTS (SELECT 1 FROM reports WHERE session_id = k.session_id AND id = k.id AND pending IS NOT NULL)
      OR EXISTS (SELECT 1 FROM session_messages WHERE session_id = o.owner AND delegation_id = k.id
        AND plugin_id IS NULL AND state = 'pending')) ORDER BY k.rowid`).all(sessionId).map(card);
  }

  takeOver(from: string, to: string, { parentSessionId, id }: Delegation) {
    this.db.prepare("INSERT INTO delegation_handoffs(session_id,id,parent_id) VALUES (?,?,?)").run(to, id, parentSessionId);
    this.db.prepare(`UPDATE session_messages SET session_id = ? WHERE session_id = ? AND delegation_id = ?
      AND plugin_id IS NULL AND state = 'pending'`).run(to, from, id);
  }

  command(sessionId: string, id: string): { command: Delegate; partner?: Partner } {
    const row = this.db.prepare("SELECT command FROM delegation_keys WHERE session_id = ? AND id = ?").get(sessionId, id);
    if (!row) fail("NotFound", "Unknown delegation");
    const { partner, ...command } = JSON.parse(String(row.command));
    return { command, partner };
  }

  // 授权记录随委派卡持久化。会话换 Run 后仍有效，分叉和子会话各有自己的 ID。
  allowsHigherPermission(sessionId: string) {
    return !!this.db.prepare(`SELECT 1 FROM delegation_keys k JOIN items i ON i.session_id = k.session_id
      AND i.id = k.item_id WHERE k.session_id = ?
      AND json_extract(i.payload, '$.delegation.permissionRequest.decision') = 'allowSession' LIMIT 1`).get(sessionId);
  }

  children(sessionId: string): Delegation[] {
    return this.db.prepare(`SELECT json_extract(i.payload, '$.delegation') AS node
      FROM delegation_keys k JOIN items i ON i.session_id = k.session_id AND i.id = k.item_id
      ${owned} WHERE o.owner = ? ORDER BY k.rowid`).all(sessionId).map(row => JSON.parse(String(row.node)));
  }

  unfinished() {
    return this.db.prepare(cards + ` WHERE ${unfinished}
      AND NOT EXISTS (SELECT 1 FROM remote_links l WHERE l.session_id = k.session_id AND l.id = k.id)`).all().map(card);
  }

  /** 这个会话派出、尚未结束的委派，含其他电脑上的。 */
  unfinishedIn(sessionId: string) {
    return this.db.prepare(`${cards} WHERE k.session_id = ? AND ${unfinished} ORDER BY k.rowid`).all(sessionId).map(card);
  }

  unreported({ parentSessionId, id, childSessionId }: Delegation): Turn[] {
    if (!childSessionId) return [];
    return this.db.prepare(`SELECT t.payload FROM turns t JOIN runs r ON r.id = t.run_id
      LEFT JOIN task_results w ON w.turn_id = t.id
      WHERE r.session_id = ? AND t.status IS NOT NULL AND NOT EXISTS (SELECT 1 FROM task_results WHERE work_turn = t.id)
        AND NOT EXISTS (
          SELECT 1 FROM reports WHERE session_id = ? AND id = ? AND turn_id = coalesce(w.work_turn, t.id)
        ) ORDER BY t.rowid`).all(childSessionId, parentSessionId, id).map(row => JSON.parse(String(row.payload)));
  }

  savePoint(turnId: string, nativeId: string, item?: "input" | { id: string }) {
    const id = item === "input" ? this.db.prepare(`SELECT id FROM items WHERE turn_id = ?
      AND json_extract(payload, '$.type') = 'userMessage' ORDER BY rowid LIMIT 1`).get(turnId)?.id : item?.id ?? "";
    if (id === undefined || !nativeId) return;
    // 同一条目只取首次落定的版本。原生 ID 不进入客户端日志或快照。
    this.db.prepare("INSERT OR IGNORE INTO native_points(turn_id, item_id, native_id) VALUES (?, ?, ?)")
      .run(turnId, id, nativeId);
  }

  nativePoint(runId: string, turnId: string, itemId = "") {
    const row = this.db.prepare(`SELECT p.native_id, NOT EXISTS (
        SELECT 1 FROM turns t2 JOIN runs r2 ON t2.run_id = r2.id
        WHERE r2.session_id = r.session_id AND t2.rowid > t.rowid
      ) AS latest FROM native_points p JOIN turns t ON p.turn_id = t.id JOIN runs r ON r.id = t.run_id
      WHERE r.id = ? AND p.turn_id = ? AND p.item_id = ? AND t.status IS NOT NULL`).get(runId, turnId, itemId);
    if (row) return { boundaryId: String(row.native_id), latest: !!row.latest };
  }

  markUnsent(turnId: string) {
    this.db.prepare("INSERT OR IGNORE INTO unsent_turns VALUES (?)").run(turnId);
  }

  markSent(turnId: string) {
    this.db.prepare("DELETE FROM unsent_turns WHERE turn_id = ?").run(turnId);
  }

  hasHistory(sessionId: string, nativeSessionId: string) {
    return !!this.db.prepare(`SELECT 1 FROM runs r JOIN sessions s ON s.id = r.session_id
      WHERE r.session_id = ? AND json_extract(r.payload,'$.nativeSessionId') = ? AND (
        EXISTS (SELECT 1 FROM turns t WHERE t.run_id = r.id AND NOT EXISTS (SELECT 1 FROM unsent_turns WHERE turn_id = t.id)) OR
        (json_extract(s.payload, '$.forkedFrom.method') = 'native' AND
         r.rowid = (SELECT min(rowid) FROM runs WHERE session_id = s.id))
      ) LIMIT 1`).get(sessionId, nativeSessionId);
  }

  /** 这一轮里主线的回复和对账本的操作。 */
  ledgerItems(turnId: string): (AgentMessageItem | ToolItem)[] {
    return this.db.prepare(`SELECT payload FROM items WHERE turn_id = ? AND status = 'completed' AND json_extract(payload, '$.parentItemId') IS NULL
      AND (json_extract(payload, '$.type') = 'agentMessage' OR json_extract(payload, '$.type') = 'tool' AND json_extract(payload, '$.title') LIKE '%task'
        AND json_extract(payload, '$.rawInput.op') IN ('add', 'update', 'close', 'cancel')) ORDER BY rowid`).all(turnId)
      .map(row => JSON.parse(String(row.payload)));
  }

  finalReply(turnId: string) {
    const row = this.db.prepare(`SELECT json_extract(payload, '$.text') AS text FROM items
      WHERE turn_id = ? AND json_extract(payload, '$.type') = 'agentMessage'
      AND json_extract(payload, '$.parentItemId') IS NULL AND status = 'completed'
      ORDER BY rowid DESC LIMIT 1`).get(turnId);
    return String(row?.text ?? "");
  }

  submitResult(turnId: string, result: ResultSummary) {
    this.db.prepare(`INSERT INTO task_results(turn_id, result) VALUES (?, ?)
      ON CONFLICT(turn_id) DO UPDATE SET result = excluded.result`).run(turnId, JSON.stringify(result));
  }

  submitted(turnId: string) {
    return !!this.db.prepare("SELECT 1 FROM task_results WHERE turn_id = ? AND result IS NOT NULL").get(turnId);
  }

  saveReminder(turnId: string, workTurn: string, text: string) {
    this.db.prepare("INSERT INTO task_results(turn_id, work_turn, work_text) VALUES (?, ?, ?)").run(turnId, workTurn, text);
  }

  // 提醒轮只补交摘要，回执描述的仍是原来那一轮，与提醒轮自身的结局无关。
  settle(end: Pick<DelegationReceipt, "turnId" | "status" | "reason" | "text">, summarize: boolean):
    Pick<DelegationReceipt, "turnId" | "status" | "reason" | "text" | "summary"> {
    const row = this.db.prepare("SELECT result, work_turn, work_text FROM task_results WHERE turn_id = ?").get(end.turnId);
    const work = row?.work_turn ? { turnId: String(row.work_turn), status: "completed" as const, text: String(row.work_text) } : end;
    if (!summarize) return work;
    return { ...work, summary: row?.result ? JSON.parse(String(row.result)) : receiptSummary(work) };
  }

  // 后台子任务、派出的下级或待送达的消息都会让会话稍后再开一轮。
  hasBackground(sessionId: string) {
    return !!this.db.prepare(`SELECT 1 FROM items WHERE session_id = ? AND status IN ('pending', 'running')
        AND json_extract(payload, '$.type') = 'subagent'
      UNION ALL SELECT 1 FROM delegation_keys k JOIN items i ON i.session_id = k.session_id AND i.id = k.item_id
        ${owned} WHERE o.owner = ? AND i.status IN ('pending', 'running') AND json_extract(i.payload, '$.delegation.state') IS NOT 'unknown'
      UNION ALL SELECT 1 FROM ${pendingReports} AND o.owner = ?
      UNION ALL SELECT 1 FROM session_messages WHERE session_id = ? AND state = 'pending' LIMIT 1`).get(sessionId, sessionId, sessionId, sessionId);
  }

  /** 仍在等用户授权的委派，或还在原生会话里运行的子 agent。 */
  hasPendingWork(sessionId: string) {
    return !!this.db.prepare(`SELECT 1 FROM items WHERE session_id = ? AND status IN ('pending', 'running')
        AND json_extract(payload, '$.type') = 'subagent'
      UNION ALL SELECT 1 FROM delegation_keys k JOIN items i ON i.session_id = k.session_id AND i.id = k.item_id
        ${owned} WHERE o.owner = ? AND json_extract(i.payload, '$.delegation.state') = 'queued'
        AND json_extract(i.payload, '$.delegation.permissionRequest') IS NOT NULL
        AND json_extract(i.payload, '$.delegation.permissionRequest.decision') IS NULL LIMIT 1`).get(sessionId, sessionId);
  }

  addMessage(sessionId: string, text: string, pluginId?: string, delegation?: Delegation) {
    this.db.prepare(`INSERT OR IGNORE INTO session_messages(session_id, plugin_id, text, delegation_id, revision) VALUES (?, ?, ?, ?, ?)`)
      .run(sessionId, pluginId ?? null, text, delegation?.id ?? null, delegation?.revision ?? null);
  }

  /** 会话间的消息和来信方一起存，送达时再包标签。 */
  addLetter(sessionId: string, sender: string, text: string) {
    this.addMessage(sessionId, JSON.stringify({ sender, text }));
  }

  trackQuestions(turnId: string, itemId: string) {
    this.db.prepare("INSERT INTO turn_questions VALUES (?, ?)").run(turnId, itemId);
  }

  hasTurnQuestions(turnId: string) {
    return !!this.db.prepare("SELECT 1 FROM turn_questions WHERE turn_id = ?").get(turnId);
  }

  pendingQuestions(sessionId: string) {
    const row = this.db.prepare(`SELECT payload FROM items WHERE session_id = ? AND status = 'pending'
      AND json_extract(payload, '$.type') = 'questionBatch' LIMIT 1`).get(sessionId);
    return row && JSON.parse(String(row.payload)) as QuestionBatchItem;
  }

  /** 话题最近一次交回。 */
  topicResult(topicId: string) {
    const row = this.db.prepare(`SELECT payload FROM items WHERE session_id = ? AND json_extract(payload, '$.type') = 'topicResult'
      ORDER BY rowid DESC LIMIT 1`).get(topicId);
    return row && JSON.parse(String(row.payload)) as TopicResultItem;
  }

  addTopicMessage(sessionId: string, topicId: string, itemId: string, text: string) {
    const { lastInsertRowid } = this.db.prepare("INSERT INTO session_messages(session_id, text) VALUES (?, ?)").run(sessionId, text);
    this.db.prepare("INSERT INTO topic_messages VALUES (?, ?, ?)").run(lastInsertRowid, topicId, itemId);
  }

  hasTopicMessage(sessionId: string) {
    return !!this.db.prepare(`SELECT 1 FROM session_messages JOIN topic_messages ON message_id = id
      WHERE session_id = ? AND state = 'pending' LIMIT 1`).get(sessionId);
  }

  userSpoke(sessionId: string) {
    return !!this.db.prepare(`SELECT 1 FROM items WHERE ${byUser} LIMIT 1`).get(sessionId);
  }

  /** 插件开轮时只在 Turn 上标来源，第一条之后仍可能有用户插话。 */
  lastUserMessageAt(sessionId: string) {
    const row = this.db.prepare(`SELECT json_extract(payload, '$.startedAt') AS at FROM items
      WHERE ${byUser} AND json_extract(payload, '$.origin') IS NULL AND json_extract(payload, '$.parentItemId') IS NULL
      AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = items.turn_id AND json_extract(t.payload, '$.origin') IS NOT NULL
        AND items.rowid = (SELECT i.rowid FROM items i WHERE i.session_id = items.session_id AND i.turn_id = t.id
          AND json_extract(i.payload, '$.type') = 'userMessage' ORDER BY i.rowid LIMIT 1))
      ORDER BY rowid DESC LIMIT 1`).get(sessionId);
    return typeof row?.at === "number" ? row.at : undefined;
  }

  /** 用户在这个会话里亲自 @ 过的搭档 ID，按搭档派活的授权只认它。 */
  mentionedPartners(sessionId: string) {
    return this.db.prepare(`SELECT DISTINCT json_extract(p.value, '$.id') AS partner FROM items, json_each(payload, '$.partners') p
      WHERE ${byUser}`).all(sessionId).map(row => String(row.partner));
  }

  mentionedWorkbench(sessionId: string) {
    return !!this.db.prepare("SELECT 1 " + mentionedResources + " LIMIT 1").get(sessionId);
  }

  /** 用户在这里 @ 过的和给这里来过信的本机会话，含换 Agent 之前的。值是最近一次的位置。 */
  correspondents(sessionId: string) {
    const rows = this.db.prepare(`SELECT id, max(seq) AS seq FROM (
      SELECT r.value AS id, items.rowid AS seq FROM items, json_each(payload, '$.references') r WHERE ${byUser}
      UNION ALL SELECT coalesce(json_extract(payload, '$.replyFrom'), json_extract(payload, '$.origin.sessionId')), rowid FROM items
        WHERE session_id = ? AND json_extract(payload, '$.type') = 'userMessage' AND json_extract(payload, '$.origin.remote') IS NULL)
      WHERE id IS NOT NULL AND seq < ? GROUP BY id`);
    const found = new Map<string, number>();
    let before = Number.MAX_SAFE_INTEGER;
    for (let id: string | undefined = sessionId; id;) {
      for (const row of rows.all(id, id, before)) if (!found.has(String(row.id))) found.set(String(row.id), Number(row.seq));
      const from: unknown = this.db.prepare(`SELECT json_extract(payload, '$.fromSessionId') AS id FROM items
        WHERE session_id = ? AND json_extract(payload, '$.type') = 'handoff'`).get(id)?.id;
      if (!from) break;
      before = Number(this.db.prepare(`SELECT rowid FROM items WHERE session_id = ? AND json_extract(payload, '$.type') = 'handoffTo'
        AND json_extract(payload, '$.toSessionId') = ?`).get(String(from), id)?.rowid);
      id = String(from);
    }
    return found;
  }

  /** 认识之后对方换过 Agent 的，跟到最新的会话。 */
  successor(sessionId: string, after: number): string {
    const row = this.db.prepare(`SELECT rowid, json_extract(payload, '$.toSessionId') AS id FROM items WHERE session_id = ? AND rowid > ?
      AND json_extract(payload, '$.type') = 'handoffTo' ORDER BY rowid DESC LIMIT 1`).get(sessionId, after);
    return row ? this.successor(String(row.id), Number(row.rowid)) : sessionId;
  }

  /** 本轮的事该问谁。用户在本轮说过话就是用户，返回空；否则是最近来信的会话，最初的任务不带来源。 */
  speaker(sessionId: string, turnId: string): { sessionId?: string; remote?: boolean } | undefined {
    if (this.db.prepare(`SELECT 1 FROM items WHERE ${byUser} AND turn_id = ? LIMIT 1`).get(sessionId, turnId)) return;
    const row = this.db.prepare(`SELECT payload FROM items WHERE session_id = ? AND json_extract(payload, '$.type') = 'userMessage'
      AND json_extract(payload, '$.text') NOT LIKE '<tenon-event %' ORDER BY rowid DESC LIMIT 1`).get(sessionId);
    if (!row) return;
    const item = JSON.parse(String(row.payload)) as UserMessageItem;
    if (!this.byAgent(sessionId, item)) return;
    return item.origin?.kind === "session" ? item.origin : { sessionId: item.replyFrom };
  }

  /** 用户在这个会话里亲自输入的原文。 */
  quotes(sessionId: string) {
    return this.db.prepare(`SELECT json_extract(payload, '$.text') AS text, json_extract(payload, '$.startedAt') AS time FROM items
      WHERE ${byUser} AND trim(json_extract(payload, '$.text')) != '' ORDER BY rowid`).all(sessionId).map(row => ({ text: String(row.text), time: row.time === null ? undefined : Number(row.time) }));
  }

  nextMessage(sessionId: string): SessionMessage | undefined {
    // 话题在送达前又交回过，只送最新一版。
    this.db.prepare(`UPDATE session_messages SET state = 'sent' WHERE session_id = ? AND state = 'pending' AND id IN (
      SELECT old.message_id FROM topic_messages old JOIN topic_messages new
        ON new.topic_id = old.topic_id AND new.message_id > old.message_id)`).run(sessionId);
    // 排队期间已恢复联系的委派会照常交回执，不再为它单独唤醒一次。
    this.db.prepare(`DELETE FROM session_messages WHERE session_id = ? AND state = 'pending' AND delegation_id IS NOT NULL AND plugin_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM delegation_keys k JOIN items i ON i.session_id = k.session_id AND i.id = k.item_id
        WHERE k.session_id = session_messages.session_id AND k.id = delegation_id
        AND json_extract(i.payload, '$.delegation.state') = 'unknown')`).run(sessionId);
    const row = this.db.prepare(`SELECT id, plugin_id, text, item_id FROM session_messages LEFT JOIN topic_messages ON message_id = id
      WHERE session_id = ? AND state = 'pending' ORDER BY id LIMIT 1`).get(sessionId);
    // 其余没有插件和话题的消息都是渲染好的标签。
    if (row && row.plugin_id === null && row.item_id === null && String(row.text).startsWith("{")) {
      return { messageId: Number(row.id), ...JSON.parse(String(row.text)) as { sender: string; text: string } };
    }
    return row && { messageId: Number(row.id), text: String(row.text), ...(row.plugin_id !== null && { pluginId: String(row.plugin_id) }),
      ...(row.item_id !== null && { topicItem: String(row.item_id) }) };
  }

  steeringMessage({ messageId }: SessionMessage, steering: boolean) {
    this.db.prepare("UPDATE session_messages SET state = ? WHERE id = ?").run(steering ? "steering" : "pending", messageId);
  }

  finishMessage({ messageId }: SessionMessage) {
    if (this.db.prepare("DELETE FROM session_messages WHERE id = ? AND (delegation_id IS NULL OR plugin_id IS NULL)").run(messageId).changes) return;
    this.db.prepare("UPDATE session_messages SET state = 'sent' WHERE id = ?").run(messageId);
  }

  // 插话确认前进程退出时无法判断是否送达，不重发。
  recoverMessages() {
    this.db.prepare("UPDATE session_messages SET state = 'sent' WHERE state = 'steering'").run();
  }

  waitingSessions() {
    return this.db.prepare(`SELECT o.owner AS session_id FROM ${pendingReports}
      UNION SELECT session_id FROM session_messages WHERE state = 'pending'`).all().map(row => String(row.session_id));
  }

  reported({ parentSessionId, id }: Delegation, turnId: string) {
    return !!this.db.prepare("SELECT 1 FROM reports WHERE session_id = ? AND id = ? AND turn_id = ?")
      .get(parentSessionId, id, turnId);
  }

  reportedTurn(parentSessionId: string, id: string, revision: number) {
    const row = this.db.prepare(`SELECT t.payload FROM reports r JOIN turns t ON t.id = r.turn_id
      WHERE r.session_id = ? AND r.id = ? AND r.revision = ?`).get(parentSessionId, id, revision);
    return row && JSON.parse(String(row.payload)) as Turn;
  }

  report({ parentSessionId, id, revision }: Delegation, turnId: string, pending?: Omit<Notification, "parentSessionId">) {
    this.db.prepare("INSERT INTO reports(session_id,id,revision,turn_id,pending) VALUES (?,?,?,?,?)")
      .run(parentSessionId, id, revision, turnId, pending ? JSON.stringify(pending) : null);
  }

  *notifications(sessionId: string, steerOnly: boolean): Generator<Notification> {
    // 插话不被其它委派的轮后通知挡住。按需读取，放不下的回执留在队列里。
    const rows = this.db.prepare(`SELECT r.session_id, pending FROM ${pendingReports} AND o.owner = ?
      AND json_extract(pending, '$.steeringTo') IS NULL
      AND (? = 0 OR json_extract(pending, '$.notification') = 'steer') ORDER BY r.rowid`)
      .iterate(sessionId, Number(steerOnly));
    for (const row of rows) yield { ...JSON.parse(String(row.pending)), parentSessionId: String(row.session_id) };
  }

  next(sessionId: string, steerOnly: boolean) {
    for (const notice of this.notifications(sessionId, steerOnly)) return notice;
  }

  acknowledge(sessionId: string, { id, receipt }: Notification, turnId: string) {
    if (!this.db.prepare(`UPDATE reports SET pending = NULL, delivered_to = ?
      WHERE session_id = ? AND id = ? AND revision = ? AND pending IS NOT NULL`)
      .run(turnId, sessionId, id, receipt.revision).changes) fail("Cancelled", "Notification is no longer pending");
  }

  reopen(sessionId: string, notice: Notification, turnId: string) {
    // 只撤回本轮已登记的送达，不能把开轮期间取消的回执重新排队。
    this.db.prepare(`UPDATE reports SET pending = ?, delivered_to = NULL
      WHERE session_id = ? AND id = ? AND revision = ? AND delivered_to = ?`)
      .run(JSON.stringify(notice), sessionId, notice.id, notice.receipt.revision, turnId);
  }

  muteReports({ parentSessionId, id }: Delegation) {
    this.db.prepare("UPDATE reports SET pending = NULL WHERE session_id = ? AND id = ? AND pending IS NOT NULL")
      .run(parentSessionId, id);
  }

  mute(sessionId: string) {
    this.db.prepare(`UPDATE reports SET pending = NULL WHERE rowid IN (
      SELECT r.rowid FROM ${pendingReports} AND o.owner = ?)`).run(sessionId);
    // 话题的结论是和用户商定的，停止任务时保留待送。
    this.db.prepare(`DELETE FROM session_messages WHERE session_id = ? AND state = 'pending'
      AND NOT EXISTS (SELECT 1 FROM topic_messages WHERE message_id = id)`).run(sessionId);
  }

  override(sessionId: string) {
    const row = this.db.prepare("SELECT enabled FROM session_tools WHERE session_id = ?").get(sessionId);
    return row && Boolean(row.enabled);
  }

  setTools(sessionId: string, enabled: boolean) {
    this.db.prepare("INSERT OR REPLACE INTO session_tools(session_id,enabled) VALUES (?,?)")
      .run(sessionId, Number(enabled));
  }

  // 冻结截止水位内的主线。后续回放、再次分叉和交接均不再读取上游会话。
  savePrefix(id: string, messages: HistoryMessage[]) {
    const insert = this.db.prepare("INSERT INTO fork_messages(session_id,position,item_id,role,text) VALUES(?,?,?,?,?)");
    for (const [offset, msg] of messages.entries()) insert.run(id, offset + 1, msg.itemId, msg.role, msg.text);
  }

  *prefix(id: string, reverse = false, after = 0, through = Number.MAX_SAFE_INTEGER) {
    const rows = this.db.prepare(`SELECT position, item_id, role, text FROM fork_messages
      WHERE session_id = ? AND position > ? AND position <= ? ORDER BY position ${reverse ? "DESC" : "ASC"}`)
      .iterate(id, after, through);
    for (const row of rows) {
      const message: HistoryMessage = { itemId: String(row.item_id), role: row.role === "user" ? "user" : "assistant",
        text: String(row.text) };
      yield { index: Number(row.position), message };
    }
  }

  *messages(sessionId: string, reverse = false, after = 0, through = Number.MAX_SAFE_INTEGER) {
    // 前缀位置从 1 开始，后续消息按本库 rowid 排序。不把上游行号暴露为可寻址的游标。
    const count = Number(this.db.prepare("SELECT max(position) AS n FROM fork_messages WHERE session_id = ?")
      .get(sessionId)?.n ?? 0);
    if (count && !reverse) yield* this.prefix(sessionId, false, after, through);
    if (through > count) yield* this.localMessages(sessionId, reverse, after, through, count);
    if (count && reverse) yield* this.prefix(sessionId, true, after, through);
  }

  private *localMessages(sessionId: string, reverse: boolean, after: number, through: number, count: number) {
    const rows = this.db.prepare(`SELECT rowid, id, json_extract(payload, '$.type') AS type,
      json_extract(payload, '$.text') AS text, (json_extract(payload, '$.replyFrom') IS NOT NULL OR EXISTS
        (SELECT 1 FROM agent_messages WHERE session_id = items.session_id AND item_id = items.id)) AS by_agent,
      json_extract(payload, '$.attachments') AS attachments FROM items
      WHERE session_id = ? AND rowid > ? AND rowid <= ? AND json_extract(payload, '$.parentItemId') IS NULL
      AND json_extract(payload, '$.type') IN ('userMessage', 'agentMessage')
      ORDER BY rowid ${reverse ? "DESC" : "ASC"}`).iterate(sessionId, after - count, through - count);
    for (const row of rows) {
      const message: HistoryMessage = {
        // 会话间的任务、消息和回复是模型产生的内容，不能归到用户发言。
        role: row.type === "userMessage" && !row.by_agent ? "user" : "assistant", itemId: String(row.id),
        text: this.attachments.describe(String(row.text), row.attachments ? JSON.parse(String(row.attachments)) : undefined),
      };
      yield { index: count + Number(row.rowid), message };
    }
  }

  // 主线已经由 savePrefix 冻结。工具和任务按每次交接的去向条目截断，原对话后来开的轮次不带过来。
  *handoffItems(sessionId: string) {
    const rows = this.db.prepare(`SELECT payload FROM items WHERE session_id = ? AND rowid < ?
      AND json_extract(payload, '$.parentItemId') IS NULL
      AND json_extract(payload, '$.type') IN ('handoff', 'tool', 'delegation', 'compaction', 'userMessage')
      ORDER BY rowid DESC`);
    const cutoff = this.db.prepare(`SELECT rowid FROM items WHERE session_id = ?
      AND json_extract(payload, '$.type') = 'handoffTo' AND json_extract(payload, '$.toSessionId') = ?`);
    let before = Number.MAX_SAFE_INTEGER;
    while (before) {
      let source: string | undefined;
      for (const row of rows.iterate(sessionId, before)) {
        const item = decodeItem(JSON.parse(String(row.payload)));
        if (item?.type === "handoff") source = item.fromSessionId;
        else if (item) yield item;
      }
      if (!source) break;
      before = Number(cutoff.get(source, sessionId)?.rowid);
      sessionId = source;
    }
  }

  markAgent(sessionId: string, itemId: string) {
    this.db.prepare("INSERT INTO agent_messages VALUES (?, ?)").run(sessionId, itemId);
  }

  byAgent(sessionId: string, { id, replyFrom }: UserMessageItem) {
    return !!replyFrom || !!this.db.prepare("SELECT 1 FROM agent_messages WHERE session_id = ? AND item_id = ?").get(sessionId, id);
  }

  /** 省略 nativeId 时取最近一次 Run 的原生会话。 */
  instructions(sessionId: string, nativeId?: string): Instructions | undefined {
    const row = this.db.prepare(`SELECT payload FROM native_instructions WHERE session_id = ? AND native_id = coalesce(?,
      (SELECT json_extract(payload, '$.nativeSessionId') FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1))`)
      .get(sessionId, nativeId ?? null, sessionId);
    return row && JSON.parse(String(row.payload));
  }

  saveInstructions(sessionId: string, nativeId: string, value: Instructions) {
    this.db.prepare("INSERT OR REPLACE INTO native_instructions(session_id,native_id,payload) VALUES (?,?,?)")
      .run(sessionId, nativeId, JSON.stringify(value));
  }

  replay(sessionId: string): Replay | undefined {
    const row = this.db.prepare("SELECT * FROM replay WHERE session_id = ?").get(sessionId);
    return row && { runId: String(row.run_id), omittedThrough: Number(row.omitted_through),
      prompt: String(row.prompt), sent: Boolean(row.sent) };
  }

  saveReplay(sessionId: string, replay?: Replay) {
    if (!replay) {
      this.db.prepare("DELETE FROM replay WHERE session_id = ?").run(sessionId);
      return;
    }
    this.db.prepare("INSERT OR REPLACE INTO replay(session_id,run_id,omitted_through,prompt,sent) VALUES (?,?,?,?,?)")
      .run(sessionId, replay.runId, replay.omittedThrough, replay.prompt, Number(replay.sent));
  }
}
