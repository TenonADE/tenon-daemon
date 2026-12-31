// 事务提交后发布的语义参考 t3code EventSink.ts，独立实现。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { logging } from "../logging/index.js";
import { stateChange } from "../logging/state.js";
import { setImmediate } from "node:timers/promises";
import { dirname, join } from "node:path";
import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { hash, randomUUID } from "node:crypto";
import {
  applyItemDelta, decodeEntity, decodeEvent, decodeMessage, decodeItem, type SessionItem, type Command,
  type CommandResult, type OpenRemoteRun, type RemoteRun, type PermissionMode, type Project, type QuotaSnapshot, type Request, type Run, type Session, type SessionEvent, type Snapshot,
  type AgentMessageItem, type MessageMatches, type QuestionBatchItem, type SearchMessages, type UserMessageItem,
  type ActivityNotice, type ActivitySummary, type ArtifactUpdated, type TodoUpdated, type Group, type ListChanged, type SavedGroup, type ListUsageRequests, type SessionDeleted, type UpdateGroup, type UpdateSession, type UsageRequestPage, type UsageUpdated, type Partner,
} from "@tenonade/protocol";
import { checkCancelled, fail } from "../core/errors.js";
import { checkEventSize, maxFrameBytes } from "../wire.js";
import { WorkbenchStore } from "./workbench.js";
import { ArtifactStore } from "./artifacts.js";
import { Attachments } from "./attachments.js";
import { Avatars } from "./avatars.js";
import { fits, segments } from "./segments.js";
import { snapshotPage } from "./snapshot-page.js";
import { openDatabase, transaction } from "./database.js";
import { CollaborationStore } from "./collaboration.js";
import { RemoteStore, type RemoteResult } from "./remote.js";
import { UsageStore } from "./usage.js";
import { recentSamples, totalOf, turnOf } from "@tenonade/protocol/usage";
import type { WorkspaceRecord } from "../workspaces/index.js";
import { workspace } from "../workspaces/metadata.js";

type Draft<T> = T extends SessionEvent ? Omit<T, "seq" | "sessionId"> : never;
export type NewEvent = Draft<SessionEvent>;
type Receipt = { request: Request; result: CommandResult };
type Listener = (seq: number) => void;

function messageText(item: UserMessageItem | AgentMessageItem | QuestionBatchItem) {
  if (item.type === "questionBatch") {
    return item.results?.map(({ option, text }, index) =>
      option === undefined ? text : item.questions[index]!.options[option]!.label).filter(Boolean).join("\n");
  }
  if (item.type === "userMessage") {
    if (item.origin) return;
    // 早期审批唤醒没标 origin，只识别当时的完整通知格式。
    if (/^<tenon-event kind="approval">\n[^\n]+\nUse approve or escalate\.[^\n]*\n\{"delegationId":.*\n<\/tenon-event>$/u.test(item.text)) return;
    if (item.answersTo) return item.answersTo.text;
  }
  return item.text;
}

function messageSnippet(text: string, hit: RegExpExecArray) {
  let start = Math.max(0, hit.index - 48), end = hit.index + hit[0].length + 48;
  // 匹配位置和客户端的 slice 都按 UTF-16 计数，截断时避开代理对中间。
  if (text.codePointAt(start - 1)! > 0xffff) start++;
  if (text.codePointAt(end - 1)! > 0xffff) end--;
  const matchStart = hit.index - start;
  return { snippet: text.slice(start, end), matchStart, matchEnd: matchStart + hit[0].length };
}

function entity(row: { payload?: unknown }) {
  return decodeEntity(JSON.parse(String(row.payload))) ?? fail("InvalidEntity", "Invalid stored entity");
}

function storedEvent(row: { payload?: unknown }) {
  return decodeEvent(JSON.parse(String(row.payload))) ?? fail("InvalidEvent", "Invalid stored event");
}

/** 正在等用户处理：审批、提问、提问卡和派活授权。上级会话正在判断的审批不算。口径与桌面端的 needOf 一致。 */
function awaitsUser(item?: SessionItem) {
  switch (item?.type) {
    case "approval": return item.status === "pending" && !item.reviewingSession;
    case "question": return item.status === "pending" && !item.submission;
    case "questionBatch": return item.status === "pending";
    case "delegation": {
      const { state, permissionRequest } = item.delegation;
      return state === "queued" && !!permissionRequest && !permissionRequest.decision;
    }
    default: return false;
  }
}

export type HostedRecord = Pick<OpenRemoteRun, "sessionId" | "runtimeId" | "config" | "unattended"> &
  Pick<RemoteRun, "nativeSessionId" | "permissionMode"> & { cwd: string };

const localParent = (session: Session) =>
  session.parentSessionId ?? session.topicOf ?? (session.delegatedFrom?.peerId ? undefined : session.delegatedFrom?.sessionId);

const restored = (session: Session): { sessionId: string; drafts: NewEvent[] } => ({
  sessionId: session.id, drafts: [{ type: "SessionUpdated", session: { ...session, archived: undefined } }],
});

export class Store {
  readonly backgroundTools = new Set<string>();
  private readonly logs = logging.getStore();
  private readonly db;
  private readonly lastTurnEnded;
  private readonly userMessageTimes = new Map<string, number | undefined>();
  readonly artifacts: ArtifactStore;
  readonly workbench: WorkbenchStore;
  readonly attachments: Attachments;
  readonly work: CollaborationStore;
  readonly remote: RemoteStore;
  readonly requests: UsageStore;
  readonly avatars: Avatars;
  readonly projectAvatars: Avatars;
  /** 列表内容、某个会话的活动摘要或它的回复和工具有变化，只作提示，由连接重新读取。 */
  readonly lists = new EventEmitter<{ changed: [ListChanged["list"]]; activity: [sessionId: string, notices?: ActivityNotice[]]; overview: [sessionId: string]; progress: [sessionId: string]; artifacts: [ArtifactUpdated]; todos: [TodoUpdated]; partners: [partners: Partner[]]; deleted: [sessionIds: string[]] }>().setMaxListeners(0);
  private readonly listeners = new Map<string, Set<Listener>>();
  private recovering = false;

  constructor(path: string) {
    this.db = openDatabase(path);
    // 快照和列表共用，按 (session_id, seq) 主键倒查到第一条就停。
    this.lastTurnEnded = this.db.prepare(`SELECT seq FROM events WHERE session_id = ? AND json_extract(payload, '$.type') = 'TurnEnded'
      ORDER BY seq DESC LIMIT 1`);
    this.workbench = new WorkbenchStore(this.db);
    this.artifacts = new ArtifactStore(this.db, this.workbench);
    this.attachments = new Attachments(this.db, join(dirname(path), "attachments"));
    this.work = new CollaborationStore(this.db, this.attachments);
    this.remote = new RemoteStore(this.db, this);
    this.requests = new UsageStore(this.db);
    this.avatars = new Avatars(this.db, "avatars", "session_id");
    this.projectAvatars = new Avatars(this.db, "project_avatars", "project_id");
  }

  close() {
    this.db.close();
  }

  quota(id: string, accountKey?: string): QuotaSnapshot | undefined {
    const row = this.db.prepare("SELECT payload FROM runtime_quota WHERE runtime_id = ? AND account_hash = ?")
      .get(id, hash("sha256", accountKey ?? ""));
    return row && JSON.parse(String(row.payload));
  }

  saveQuota(id: string, accountKey?: string, quota?: QuotaSnapshot) {
    if (!quota) this.db.prepare("DELETE FROM runtime_quota WHERE runtime_id = ?").run(id);
    else this.db.prepare("INSERT OR REPLACE INTO runtime_quota VALUES (?, ?, ?)")
      .run(id, hash("sha256", accountKey ?? ""), JSON.stringify(quota));
  }

  createWorkspace(record: WorkspaceRecord): void {
    this.db.prepare("INSERT INTO workspaces(id, payload) VALUES (?, ?)").run(record.id, JSON.stringify(record));
  }

  discardWorkspace(id: string) {
    this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
  }

  getWorkspace(id: string): WorkspaceRecord | undefined {
    const row = this.db.prepare("SELECT payload FROM workspaces WHERE id = ?").get(id);
    return row && JSON.parse(String(row.payload));
  }

  scratchProjects(): Project[] {
    return this.db.prepare("SELECT payload FROM scratch_projects ORDER BY rowid").all()
      .map(entity).filter(item => item.type === "Project");
  }

  saveScratch(project: Project) {
    this.db.prepare("INSERT INTO scratch_projects(id, payload) VALUES (?, ?)").run(project.id, JSON.stringify(project));
    this.lists.emit("changed", "projects");
  }

  listSessions(projectId?: string, includeArchived = false): Session[] {
    const sessions = this.db.prepare("SELECT payload FROM sessions ORDER BY rowid DESC").all()
      .map(entity).filter((item) => item.type === "Session");
    const byId = new Map(sessions.map(session => [session.id, session]));
    const hidden = (session?: Session): boolean =>
      !!session && (!!session.archived || hidden(byId.get(localParent(session) ?? "")));
    return sessions.filter(session => (!projectId || session.projectId === projectId) && (includeArchived || !hidden(session)));
  }

  async searchMessages({ query, limit, sessionId: target }: SearchMessages, projects: Set<string>, signal: AbortSignal): Promise<MessageMatches> {
    const result: MessageMatches = { type: "MessageMatches", matches: [], hasMore: false };
    query = query.trim();
    if (!query) return result;
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
    const perSession = target ? limit : Math.min(3, Math.ceil(limit / 2));
    const counts = new Map<string, number>();
    const more = new Set<string>();
    // 分叉前缀和回放提示在别的表。条目按首次写入顺序分配 rowid，同毫秒也有先后。
    const rows = this.db.prepare(`SELECT session_id, CASE WHEN json_extract(payload, '$.type') IN ('userMessage', 'agentMessage', 'questionBatch')
      THEN payload END AS message FROM items ${target ? "WHERE session_id = ?" : ""} ORDER BY rowid DESC`);
    // 插件唤醒标在轮次上。同一轮后续的用户插话仍可搜。
    const wake = this.db.prepare(`SELECT 1 FROM turns WHERE id = ? AND json_extract(payload, '$.origin') IS NOT NULL
      AND json_extract(payload, '$.text') = ?`);
    let next = 0;
    for (const row of rows.iterate(...(target ? [target] : []))) {
      // 连续的工具输出也要让出事件循环，不能只在命中时检查取消。
      if (performance.now() >= next) {
        await setImmediate();
        checkCancelled(signal);
        next = performance.now() + 4;
      }
      if (!row.message) continue;
      const sessionId = String(row.session_id);
      const count = counts.get(sessionId) ?? 0;
      if (more.has(sessionId) || (!count && result.hasMore && result.matches.length === limit)) continue;
      const item = JSON.parse(String(row.message)) as UserMessageItem | AgentMessageItem | QuestionBatchItem;
      if (item.parentItemId) continue;
      const body = messageText(item);
      if (!body) continue;
      const text = this.remote.redact(item.turnId, body);
      const hit = pattern.exec(text);
      if (!hit) continue;
      const session = this.session(sessionId);
      if (!projects.has(session.projectId)) continue;
      if (item.type === "userMessage" && (session.kind === "subagent" ||
          this.work.byAgent(sessionId, item) || wake.get(item.turnId, item.text))) continue;
      if (count >= perSession || result.matches.length === limit) {
        result.hasMore = true;
        if (target) break;
        if (count) more.add(sessionId);
      } else {
        counts.set(sessionId, count + 1);
        result.matches.push({
          sessionId, itemId: item.id, role: item.type === "agentMessage" ? "assistant" : "user",
          ...(item.startedAt !== undefined && { startedAt: item.startedAt }),
          ...messageSnippet(text, hit),
          ...(this.archived(session).length && { archived: true, projectId: session.projectId, title: session.title }),
        });
      }
      // 总数已满时，仍需确认已展示的哪些对话还有更早的命中。
      if (result.matches.length === limit && more.size === counts.size) break;
    }
    if (more.size) result.moreSessionIds = [...more];
    return result;
  }

  activities(sessionIds: string[], overview = false): ActivitySummary[] {
    // 先用索引找出最近一轮，再读这一行。运行中的轮次 status 为空，导入的历史不算有轮次。
    const latest = this.db.prepare(`SELECT json_extract(s.payload, '$.updatedAt') AS updated,
      iif(t.run_id = json_extract(s.payload, '$.importedRunId'), NULL, t.id) AS turn, t.status FROM sessions s
      LEFT JOIN turns t ON t.rowid = (SELECT max(t.rowid) FROM runs r JOIN turns t ON t.run_id = r.id WHERE r.session_id = s.id)
      WHERE s.id = ?`);
    const pending = this.db.prepare("SELECT payload FROM items WHERE session_id = ? AND status = 'pending'");
    // 只看当前原生会话的用量和仍未关闭的条目，不为侧栏回放正文。
    const details = overview && this.db.prepare(`SELECT
      (SELECT u.payload FROM usage u JOIN runs r ON r.id = json_extract(u.payload, '$.runId')
        WHERE u.session_id = ?1 AND json_extract(r.payload, '$.nativeSessionId') =
          (SELECT json_extract(payload, '$.nativeSessionId') FROM runs WHERE session_id = ?1 ORDER BY rowid DESC LIMIT 1)) AS usage,
      EXISTS(SELECT 1 FROM items WHERE session_id = ?1 AND status IN ('pending','running')
        AND json_extract(payload, '$.type') = 'delegation'
        AND json_extract(payload, '$.delegation.state') IN ('queued','accepted','running','awaiting_input','reported')) AS delegating`);
    return sessionIds.map(sessionId => {
      const { updated, turn, status } = latest.get(sessionId)!;
      const last = turn !== null && status !== null ? this.lastTurnEnded.get(sessionId) : undefined;
      const extra = details ? details.get(sessionId) : undefined;
      const usage: UsageUpdated | undefined = extra?.usage ? JSON.parse(String(extra.usage)) : undefined;
      return {
        sessionId,
        ...(extra?.delegating && { delegating: true }),
        ...(usage?.lastRequestAt !== undefined && {
          lastRequestAt: usage.lastRequestAt,
          ...(usage.cacheTtlSeconds && { cacheTtlSeconds: usage.cacheTtlSeconds }),
          ...(usage.request?.model && !usage.request.subagent && { requestModel: usage.request.model }),
        }),
        ...(turn !== null && { status: (status ?? "running") as ActivitySummary["status"] }),
        ...(last && { endedSeq: Number(last.seq) }),
        waitingCount: pending.all(sessionId).filter(item => awaitsUser(JSON.parse(String(item.payload)))).length,
        ...(updated !== null && { updatedAt: Number(updated) }),
      };
    });
  }

  activity(sessionId: string, overview = false) {
    return this.activities([sessionId], overview)[0]!;
  }

  /** 正在等用户处理的条目里最早的一条。 */
  waitingItem(sessionId: string) {
    return this.db.prepare("SELECT payload FROM items WHERE session_id = ? AND status = 'pending' ORDER BY rowid").all(sessionId)
      .map(row => decodeItem(JSON.parse(String(row.payload)))).find(awaitsUser);
  }

  /** 最近一条这种条目，用于总管的短文字。没有内容的回复不算。 */
  latestItem(sessionId: string, type: "tool" | "agentMessage" | "error", currentTurn: boolean) {
    const row = this.db.prepare(`SELECT payload FROM items WHERE session_id = ?1
      ${currentTurn ? "AND turn_id = (SELECT t.id FROM turns t JOIN runs r ON r.id = t.run_id WHERE r.session_id = ?1 ORDER BY t.rowid DESC LIMIT 1)" : ""}
      AND json_extract(payload, '$.type') = ?2 AND json_extract(payload, '$.parentItemId') IS NULL
      AND (?2 != 'agentMessage' OR trim(json_extract(payload, '$.text'), char(9, 10, 13, 32)) != '')
      ORDER BY rowid DESC LIMIT 1`).get(sessionId, type);
    return row && decodeItem(JSON.parse(String(row.payload)));
  }

  /** Domo 的进度每秒都可能刷新，只有新增消息后才需要重新查时间。 */
  lastUserMessageAt(sessionId: string) {
    if (!this.userMessageTimes.has(sessionId)) this.userMessageTimes.set(sessionId, this.work.lastUserMessageAt(sessionId));
    return this.userMessageTimes.get(sessionId);
  }

  private changesActivity(sessionId: string, event: SessionEvent) {
    switch (event.type) {
      case "TurnStarted": case "TurnEnded": return true;
      case "ItemAdded": return awaitsUser(event.item) ||
        event.item.type === "userMessage" && !event.item.origin && !event.item.replyFrom && !event.item.parentItemId;
      case "ItemUpdated": return ["approval", "question", "questionBatch", "delegation"].includes(event.item.type) &&
        awaitsUser(event.item) !== awaitsUser(this.item(sessionId, event.item.id));
      default: return false;
    }
  }

  /** 会话自身和本机上级里已归档的，不在本库的上级到此为止。 */
  private archived(session: Session): Session[] {
    const parent = this.find(localParent(session) ?? "");
    return [...(session.archived ? [session] : []), ...(parent ? this.archived(parent) : [])];
  }

  /** 打开 Run 期间用户仍可修改列表属性和总管设置，写回整个会话前取当前值。 */
  keepListFields(session: Session) {
    const current = this.find(session.id);
    if (!current) return;
    const { title, titleSource, archived, pinned, pin, snoozedUntil, readSeq, group, superAgentSettings } = current;
    Object.assign(session, { title, titleSource, archived, pinned, pin, snoozedUntil, readSeq, group, superAgentSettings });
  }

  updateSession(request: Request, { sessionId, title, archived, pinned, pin, snoozedUntil, readSeq, group }: UpdateSession) {
    const session = this.session(sessionId);
    if (title !== undefined) {
      session.title = title.trim();
      session.titleSource = "user";
    }
    if (archived !== undefined) session.archived = archived || undefined;
    // 旧客户端只会写 pinned。旧数据只有 pinned，都是全局置顶，没有置顶时间。
    const scope = pinned === undefined ? pin : pinned ? "global" : null;
    if (scope !== undefined && scope !== (session.pin?.scope ?? (session.pinned ? "global" : null))) {
      session.pin = scope ? { scope, at: Date.now() } : undefined;
      session.pinned = scope === "global" || undefined;
    }
    if (snoozedUntil !== undefined) session.snoozedUntil = snoozedUntil ?? undefined;
    if (readSeq !== undefined) session.readSeq = readSeq ?? undefined;
    if (group !== undefined) {
      session.group = group ? this.savedGroup(group) : undefined;
    }
    const parents = archived === false ? this.archived(session) : [];
    this.commitBatch([{ sessionId, drafts: [{ type: "SessionUpdated", session }] }, ...parents.map(restored)],
      { request, result: session });
    return session;
  }

  /** 加入分组时写进会话的内容。这台电脑上已有成员时沿用它们的名字。 */
  savedGroup({ id, name }: Group): SavedGroup {
    return this.members(id)[0]?.group ?? { id, name: name.trim(), updatedAt: Date.now() };
  }

  private members(groupId: string) {
    return this.listSessions(undefined, true).filter(session => session.group?.id === groupId);
  }

  updateGroup(request: Request, { groupId, name }: UpdateGroup) {
    const result = { type: "Ok" } as const;
    const updatedAt = Date.now();
    this.commitBatch(this.members(groupId).filter(session => session.group!.name !== name?.trim()).map(session => ({
      sessionId: session.id,
      drafts: [{ type: "SessionUpdated", session: { ...session, group: name === null ? undefined : { id: groupId, name: name.trim(), updatedAt } } }],
    })), { request, result });
    return result;
  }

  /** 取消会话的稍后提醒，没有设置时为空。 */
  unsnooze(sessionId: string): NewEvent[] {
    const session = this.session(sessionId);
    return session.snoozedUntil === undefined ? [] : [{ type: "SessionUpdated", session: { ...session, snoozedUntil: undefined } }];
  }

  /** 任意会话有未结束的轮次，包括父轮结束后仍在跑的原生子会话。 */
  get running() {
    return !!this.db.prepare("SELECT 1 FROM turns WHERE status IS NULL LIMIT 1").get();
  }

  // 包含全部本机下级和话题。对方离线时委派停在 unknown，不能因此永远无法归档。
  sessionTree(sessionId: string, stoppable: string[] = []) {
    // 只有归档可以确认停止原生后台工作。只读子线程随宿主结束，委派和话题仍独立检查。
    return this.db.prepare(`WITH RECURSIVE hosts(id) AS (SELECT value FROM json_each(?)),
      tree(id, backgroundChild) AS (
        SELECT ?, 0 UNION SELECT s.id,
          json_extract(s.payload, '$.kind') = 'subagent' AND (tree.backgroundChild OR tree.id IN hosts)
        FROM sessions s JOIN tree ON tree.id = coalesce(
          json_extract(s.payload, '$.parentSessionId'), json_extract(s.payload, '$.topicOf'),
          CASE WHEN json_extract(s.payload, '$.delegatedFrom.peerId') IS NULL
            THEN json_extract(s.payload, '$.delegatedFrom.sessionId') END)
      ) SELECT id, NOT backgroundChild AND EXISTS (SELECT 1 FROM runs r JOIN turns t ON t.run_id = r.id
          WHERE r.session_id = tree.id AND t.status IS NULL)
        OR EXISTS (SELECT 1 FROM items WHERE session_id = tree.id AND status IN ('pending', 'running')
          AND json_extract(payload, '$.type') != 'questionBatch' AND json_extract(payload, '$.delegation.state') IS NOT 'unknown'
          AND CASE
            WHEN status = 'pending' OR json_extract(payload, '$.type') = 'delegation' THEN 1
            WHEN tree.backgroundChild THEN 0
            WHEN tree.id NOT IN hosts THEN 1
            ELSE json_extract(payload, '$.type') != 'subagent' AND items.id NOT IN (SELECT value FROM json_each(?))
          END) AS busy FROM tree`)
      .all(JSON.stringify(stoppable), sessionId, JSON.stringify([...this.backgroundTools]))
      .map(row => ({ id: String(row.id), busy: !!row.busy }));
  }

  busy(sessionId: string) {
    return this.sessionTree(sessionId).some(row => row.busy);
  }

  /** 在单一事务中永久删除目标会话集合及其全部级联数据、头像与不再被引用的附件和元数据。 */
  deleteSessions(request: Request, ids: string[]): { result: SessionDeleted; removedScratchIds: Set<string> } {
    let deletedAttachments: string[] = [];
    const removedScratchIds = new Set<string>();
    const result = transaction(this.db, () => {
      const existing = [...new Set(ids)].filter(id => this.find(id));
      const [first, ...rest] = existing;
      if (!first) fail("SessionNotFound", "Unknown session");
      const idJson = JSON.stringify(existing);
      const inIds = "SELECT value FROM json_each(?)";

      // 收集待删会话引用的附件 ID（用户消息附件 + 工具内嵌落盘图片）与工作区元数据 ID。
      const attachmentIds = new Set<string>();
      for (const row of this.db.prepare(`SELECT payload FROM items WHERE session_id IN (${inIds})`).all(idJson)) {
        const item = JSON.parse(String(row.payload)) as SessionItem;
        if (item.type === "userMessage" && item.attachments) {
          for (const attachment of item.attachments) attachmentIds.add(attachment.id);
        } else if (item.type === "tool") {
          for (const block of item.content) {
            if (block.type === "ref" && block.uri.startsWith("tenon-image:stored:")) {
              attachmentIds.add(block.uri.slice("tenon-image:stored:".length));
            }
          }
        }
      }
      const workspaceIds = new Set<string>();
      for (const id of existing) {
        const workspaceId = this.find(id)?.workspaceId;
        if (workspaceId) workspaceIds.add(workspaceId);
      }

      const runIds = this.db.prepare(`SELECT id FROM runs WHERE session_id IN (${inIds})`).all(idJson).map(r => String(r.id));
      const runJson = JSON.stringify(runIds);
      const turnIds = runIds.length
        ? this.db.prepare(`SELECT id FROM turns WHERE run_id IN (${inIds})`).all(runJson).map(r => String(r.id))
        : [];
      const turnJson = JSON.stringify(turnIds);

      // 按外键依赖从叶子表到根表逐层删除。
      this.db.prepare(`DELETE FROM remote_cancel_requests WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM remote_received WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM remote_links WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM remote_changes WHERE child_id IN (${inIds}) OR turn_id IN (${inIds})`).run(idJson, turnJson);
      this.db.prepare(`DELETE FROM remote_messages WHERE child_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM remote_cancels WHERE child_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM remote_delegations WHERE child_id IN (${inIds})`).run(idJson);

      this.db.prepare(`DELETE FROM delegation_handoffs WHERE session_id IN (${inIds}) OR parent_id IN (${inIds})`).run(idJson, idJson);
      this.db.prepare(`DELETE FROM reports WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM delegation_keys WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM agent_messages WHERE session_id IN (${inIds})`).run(idJson);

      if (turnIds.length) {
        this.db.prepare(`DELETE FROM task_results WHERE turn_id IN (${inIds}) OR work_turn IN (${inIds})`).run(turnJson, turnJson);
        this.db.prepare(`DELETE FROM unsent_turns WHERE turn_id IN (${inIds})`).run(turnJson);
        this.db.prepare(`DELETE FROM turn_questions WHERE turn_id IN (${inIds})`).run(turnJson);
        this.db.prepare(`DELETE FROM native_points WHERE turn_id IN (${inIds})`).run(turnJson);
      }

      this.db.prepare(`DELETE FROM items WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM topic_messages WHERE topic_id IN (${inIds}) OR message_id IN (SELECT id FROM session_messages WHERE session_id IN (${inIds}))`).run(idJson, idJson);
      this.db.prepare(`DELETE FROM session_messages WHERE session_id IN (${inIds})`).run(idJson);

      this.db.prepare(`DELETE FROM replay WHERE session_id IN (${inIds}) OR run_id IN (${inIds})`).run(idJson, runJson);
      if (runIds.length) this.db.prepare(`DELETE FROM turns WHERE run_id IN (${inIds})`).run(runJson);
      this.db.prepare(`DELETE FROM runs WHERE session_id IN (${inIds})`).run(idJson);

      this.db.prepare(`DELETE FROM events WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM usage WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM usage_requests WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM avatars WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM session_tools WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM fork_messages WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM native_instructions WHERE session_id IN (${inIds})`).run(idJson);
      this.db.prepare(`DELETE FROM sessions WHERE id IN (${inIds})`).run(idJson);

      // 仅清理不再被任何剩余会话（如独立分叉对话）引用的 scratch_projects 记录。
      for (const id of existing) {
        const scratchId = "scratch:" + id;
        if (this.db.prepare("SELECT 1 FROM sessions WHERE json_extract(payload, '$.projectId') = ? LIMIT 1").get(scratchId)) continue;
        const removed = this.db.prepare("DELETE FROM scratch_projects WHERE id = ?").run(scratchId);
        if (Number(removed.changes) > 0) removedScratchIds.add(scratchId);
      }

      // 仅清理不再被任何剩余会话引用的工作区元数据，绝不删除磁盘上的 git worktree。
      for (const workspaceId of workspaceIds) {
        if (!this.db.prepare("SELECT 1 FROM sessions WHERE json_extract(payload, '$.workspaceId') = ? LIMIT 1").get(workspaceId)) {
          this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(workspaceId);
        }
      }

      // 仅删除不再被任何剩余会话引用的附件记录。
      if (attachmentIds.size) {
        const unused: string[] = [];
        for (const attachmentId of attachmentIds) {
          const stillUsed = this.db.prepare("SELECT 1 FROM items WHERE instr(payload, ?) > 0 LIMIT 1").get(attachmentId);
          if (!stillUsed) {
            this.db.prepare("DELETE FROM attachments WHERE id = ?").run(attachmentId);
            unused.push(attachmentId);
          }
        }
        deletedAttachments = unused;
      }

      const deleted: SessionDeleted = { type: "SessionDeleted", sessionIds: [first, ...rest] };
      const { requestId, command } = request;
      this.db.prepare("INSERT INTO commands(request_id, command, response) VALUES (?, ?, ?)")
        .run(requestId, this.commandKey(command), JSON.stringify({ type: "Response", requestId, result: deleted }));
      return deleted;
    });

    this.attachments.remove(deletedAttachments);
    // 唤醒并清理所有被删会话的事件监听（如内置协调插件的订阅）。
    for (const id of result.sessionIds) {
      this.userMessageTimes.delete(id);
      const listeners = this.listeners.get(id);
      this.listeners.delete(id);
      listeners?.forEach(notify => notify(Number.MAX_SAFE_INTEGER));
    }
    this.lists.emit("deleted", result.sessionIds);
    this.lists.emit("changed", "sessions");
    if (removedScratchIds.size) this.lists.emit("changed", "projects");
    return { result, removedScratchIds };
  }

  nativeSessions(runtimeId: string) {
    const sessions = new Map<string, { id: string; archived: boolean; imported: boolean }>();
    const rows = this.db.prepare(`SELECT s.id, json_extract(r.payload, '$.nativeSessionId') AS native,
        json_extract(s.payload, '$.archived') AS archived, max(r.id = json_extract(s.payload, '$.importedRunId')) AS imported
      FROM runs r JOIN sessions s ON s.id = r.session_id
      WHERE json_extract(r.payload, '$.runtimeId') = ? AND json_extract(r.payload, '$.peerId') IS NULL
      AND json_extract(s.payload, '$.kind') != 'subagent' GROUP BY s.id, native`).all(runtimeId);
    for (const row of rows) {
      sessions.set(String(row.native), { id: String(row.id), archived: !!row.archived, imported: !!row.imported });
    }
    return sessions;
  }

  session(id: string): Session {
    return this.find(id) ?? fail("SessionNotFound", `Unknown session: ${id}`);
  }

  find(id: string) {
    const row = this.db.prepare("SELECT payload FROM sessions WHERE id = ?").get(id);
    const session = row && entity(row);
    return session?.type === "Session" ? session : undefined;
  }

  delegationPath(session: Session, current = false, caller?: string) {
    const path = [session.id];
    while (session.delegatedFrom && !session.delegatedFrom.peerId) {
      const { sessionId, delegationId } = session.delegatedFrom;
      const { delegation, takenOverBy } = this.work.get(sessionId, delegationId);
      if (delegation.childSessionId !== session.id) fail("PermissionDenied", "Invalid delegation link");
      const parent = current && takenOverBy || sessionId;
      if (caller && takenOverBy && caller !== parent &&
          (caller === sessionId || this.work.inherited(caller, delegationId) === sessionId)) {
        fail("PermissionDenied", `Task ${delegationId} was taken over by session ${takenOverBy}`, takenOverBy);
      }
      if (path.includes(parent)) fail("DelegationCycle", "Cyclic delegation path");
      path.unshift(parent);
      session = this.session(parent);
    }
    return path;
  }

  exitPlanMode(sessionId: string, permissionMode?: PermissionMode) {
    const session = this.session(sessionId);
    session.config.planMode = false;
    if (permissionMode) session.config.permissionMode = permissionMode;
    this.commit(sessionId, [{ type: "SessionUpdated", session }]);
  }

  remoteExecution(peerId: string, runtimeId: string) {
    return !!this.db.prepare("SELECT 1 FROM remote_execution WHERE peer_id = ? AND runtime_id = ?").get(peerId, runtimeId);
  }

  setRemoteExecution(peerId: string, runtimeId: string, enabled: boolean) {
    this.db.prepare(enabled ? "INSERT OR IGNORE INTO remote_execution VALUES (?, ?)" :
      "DELETE FROM remote_execution WHERE peer_id = ? AND runtime_id = ?").run(peerId, runtimeId);
  }

  forgetRemoteExecution(peerId: string) {
    this.db.prepare("DELETE FROM remote_execution WHERE peer_id = ?").run(peerId);
  }

  hosted(source: string, runId: string) {
    const row = this.db.prepare("SELECT payload FROM hosted_runs WHERE source = ? AND id = ?").get(source, runId);
    return row && JSON.parse(String(row.payload)) as HostedRecord;
  }

  saveHosted(source: string, runId: string, record: HostedRecord) {
    this.db.prepare("INSERT INTO hosted_runs VALUES (?, ?, ?) ON CONFLICT(source,id) DO UPDATE SET payload=excluded.payload")
      .run(source, runId, JSON.stringify(record));
  }

  /** 一个工具条目对应一次调用，流式更新不重复计入，也不含下级子 Agent。 */
  toolCount(sessionId: string) {
    return Number(this.db.prepare("SELECT count(*) AS n FROM items WHERE session_id = ? AND json_extract(payload, '$.type') = 'tool'").get(sessionId)!.n);
  }

  childRun(parent: string, item: string, child: string) {
    const row = this.db.prepare(`SELECT r.payload FROM sessions s JOIN runs r ON r.session_id = s.id
      WHERE s.id = ? AND json_extract(s.payload, '$.parentSessionId') = ? AND json_extract(s.payload, '$.parentItemId') = ?
      ORDER BY r.rowid DESC LIMIT 1`).get(child, parent, item);
    const run = row && entity(row);
    return run?.type === "Run" ? run : undefined;
  }

  lastRun(id: string): Run {
    const row = this.db.prepare(
      "SELECT payload FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1",
    ).get(id);
    const run = row && entity(row);
    if (run?.type !== "Run") fail("RunNotFound", "No native session to resume");
    return run;
  }

  /** 只查当前 Run 的最后一轮，换 Agent 后也不能把旧对话自动发给新 Agent。 */
  canSuggest(sessionId: string, turnId: string) {
    const row = this.db.prepare(`SELECT id, status, json_extract(payload, '$.origin.kind') AS origin FROM turns
      WHERE run_id = (SELECT id FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1)
      ORDER BY rowid DESC LIMIT 1`).get(sessionId);
    return row?.id === turnId && row.status === "completed" && row.origin !== "plugin" && !this.work.pendingQuestions(sessionId);
  }

  /** 直接取用户条目的原文，避免带入回放、插件指令、引用详情或附件路径。 */
  lastInput(turnId: string) {
    const row = this.db.prepare(`SELECT substr(json_extract(payload, '$.text'), 1, 2000) AS text FROM items
      WHERE turn_id = ? AND json_extract(payload, '$.type') = 'userMessage'
      AND json_extract(payload, '$.replyFrom') IS NULL ORDER BY rowid DESC LIMIT 1`).get(turnId);
    return String(row?.text ?? "");
  }

  /** 当前原生会话最近一次报告的用量。刚换过原生会话时没有。 */
  usage(sessionId: string): UsageUpdated | undefined {
    const row = this.db.prepare(`SELECT u.payload FROM usage u JOIN runs r ON r.id = json_extract(u.payload, '$.runId')
      WHERE u.session_id = ? AND json_extract(r.payload, '$.nativeSessionId') = ?`)
      .get(sessionId, this.lastRun(sessionId).nativeSessionId);
    return row && JSON.parse(String(row.payload));
  }

  /** 原生子会话所属的会话，其余返回自身。 */
  private owner(sessionId: string): string {
    const { parentSessionId } = this.session(sessionId);
    return parentSessionId ? this.owner(parentSessionId) : sessionId;
  }

  private recordRequest({ sessionId, runId, request }: UsageUpdated) {
    if (!request) return;
    const root = this.session(this.owner(sessionId));
    const child = root.id !== sessionId;
    const turn = this.db.prepare("SELECT id FROM turns WHERE run_id = ? AND status IS NULL").get(runId);
    this.requests.add({ sessionId: root.id, ...(child && { childSessionId: sessionId }), runtimeId: root.runtimeId, runId,
      ...(turn && { turnId: String(turn.id) }), request: child ? { ...request, subagent: true } : request });
  }

  /** 附上原生会话 ID 和项目目录，便于和 harness 自己的记录对应。paths 不含无项目会话的私有目录。 */
  usageRequests(command: ListUsageRequests, paths: Map<string, string>): UsageRequestPage {
    const { sessionId, overview, cursor, since, until } = command;
    if (overview && (!sessionId || cursor !== undefined || since !== undefined || until !== undefined)) {
      fail("InvalidUsageOverview", "Usage overview needs one session without a range or cursor");
    }
    const page = overview ? this.requests.sessionPage(sessionId!) : this.requests.list(command);
    // 旧记录只保存了子会话 ID。沿原生子会话的父卡片查归属，不能按并发时间推断。
    const owners = new Map<string, string | undefined>();
    const parentTurn = (child: string, root: string): string | undefined => {
      if (owners.has(child)) return owners.get(child);
      const { parentSessionId: parent, parentItemId } = this.session(child);
      const id = parent && parentItemId && (parent === root ? this.item(parent, parentItemId)?.turnId : parentTurn(parent, root));
      owners.set(child, id);
      return id;
    };
    for (const record of page.requests) {
      if (record.childSessionId) record.parentTurnId = parentTurn(record.childSessionId, record.sessionId);
    }
    if (overview) {
      const row = this.db.prepare(`SELECT t.id FROM turns t JOIN runs r ON r.id = t.run_id
        WHERE r.session_id = ? ORDER BY t.rowid DESC LIMIT 1`).get(sessionId!);
      const turnId = row ? String(row.id) : undefined;
      const turn = turnId ? totalOf(page.requests.filter(record => turnOf(record) === turnId)) : undefined;
      return { type: "UsageRequestPage", requests: recentSamples(page.requests).slice(0, command.limit ?? 12),
        overview: { total: totalOf(page.requests), turnId, turn, limited: page.requests.length >= this.requests.capacity } };
    }
    const run = this.db.prepare(`SELECT json_extract(r.payload, '$.nativeSessionId') AS native, s.project_id AS project
      FROM runs r JOIN sessions s ON s.id = r.session_id WHERE r.id = ?`);
    return { ...page, requests: page.requests.map(record => {
      const { native, project } = run.get(record.runId)!;
      const projectPath = paths.get(String(project));
      return { ...record, nativeSessionId: String(native), ...(projectPath && { projectPath }) };
    }) };
  }

  highWater(id: string): number {
    const row = this.db.prepare("SELECT max(seq) AS seq FROM events WHERE session_id = ?").get(id);
    return Number(row!.seq ?? 0);
  }

  events(id: string, after: number, through: number, limit = -1): SessionEvent[] {
    return this.db.prepare(`
      SELECT payload FROM events WHERE session_id = ? AND seq > ? AND seq <= ?
      ORDER BY seq LIMIT ?
    `).all(id, after, through, limit).map(storedEvent);
  }

  /** 只用于工具以分片结束的普通中转。不能读到 seq 之后的事件。 */
  toolAt(sessionId: string, id: string, through: number) {
    const rows = this.db.prepare(`SELECT payload FROM events WHERE session_id=? AND seq<=?
      AND coalesce(json_extract(payload, '$.item.id'),json_extract(payload, '$.itemId'))=? ORDER BY seq DESC`);
    const suffix: string[] = [];
    for (const row of rows.iterate(sessionId, through, id)) {
      const event = storedEvent(row);
      if (event.type === "ItemDelta" && event.field === "output") suffix.push(event.delta);
      if ((event.type === "ItemAdded" || event.type === "ItemUpdated") && event.item.type === "tool") {
        const last = this.events(sessionId, through - 1, through)[0];
        if (last?.type === "ItemDelta") return applyItemDelta(event.item, { ...last, delta: suffix.reverse().join("") });
        break;
      }
    }
  }

  // 只重放这一张卡。大回执的末段由 ItemDelta 结束。
  delegationRevision(sessionId: string, id: string, revision: number) {
    const rows = this.db.prepare(`SELECT payload FROM events WHERE session_id = ?
      AND coalesce(json_extract(payload, '$.item.id'), json_extract(payload, '$.itemId')) = ? ORDER BY seq`);
    let item: SessionItem | undefined;
    for (const row of rows.iterate(sessionId, id)) {
      const event = storedEvent(row);
      if ("item" in event) item = event.item;
      if (event.type === "ItemDelta" && item) item = applyItemDelta(item, event);
      if (item?.type === "delegation" && item.receipt?.revision === revision && !item.receipt.partial) return item;
    }
    fail("NotFound", "Unknown revision");
  }

  turnRun(sessionId: string, turnId: string) {
    const row = this.db.prepare("SELECT r.payload FROM runs r JOIN turns t ON t.run_id = r.id WHERE r.session_id = ? AND t.id = ?")
      .get(sessionId, turnId);
    const run = row && entity(row);
    return run?.type === "Run" ? run : undefined;
  }

  /** 只看回复之前的记录。先保留本轮成功读到的图，跨轮时不跳过最近一次失败。 */
  imageReadForReply(sessionId: string, replyId: string, path: string, external: boolean) {
    const find = this.db.prepare(`
      SELECT t.status, t.payload FROM items m JOIN items t
        ON t.session_id = m.session_id AND t.rowid < m.rowid
      WHERE m.session_id = ? AND m.id = ? AND json_extract(m.payload, '$.type') = 'agentMessage'
        AND (? OR (t.turn_id = m.turn_id AND t.status = 'completed'))
        AND json_extract(t.payload, '$.type') = 'tool'
        AND json_extract(t.payload, '$.kind') = 'read' AND json_array_length(t.payload, '$.locations') = 1
        AND json_extract(t.payload, '$.locations[0].path') = ?
      ORDER BY t.rowid DESC LIMIT 1
    `);
    const row = find.get(sessionId, replyId, 0, path) ?? (external ? find.get(sessionId, replyId, 1, path) : undefined);
    return row?.status === "completed" ? decodeItem(JSON.parse(String(row.payload))) : undefined;
  }

  item(sessionId: string, id: string) {
    const row = this.db.prepare("SELECT payload FROM items WHERE session_id = ? AND id = ?").get(sessionId, id);
    return row && decodeItem(JSON.parse(String(row.payload)));
  }

  // 单写者，读取期间没有异步间隙。所有投影与 cursor 对应同一水位。
  private emptySnapshot(sessionId: string, before?: string): Snapshot {
    const session = this.session(sessionId);
    if (session.workspace) session.workspace = workspace(session.workspace.path, session.projectId);
    const snapshot: Snapshot = { type: "Snapshot", sessionId, cursor: this.highWater(sessionId), entities: [session], items: [] };
    if (before === undefined) {
      const last = this.lastTurnEnded.get(sessionId);
      if (last) snapshot.lastTurnEndedSeq = Number(last.seq);
    }
    return snapshot;
  }

  /** 最近一页，或 before 之前的一页。往前翻时会话和用量已经有了，不再带。 */
  snapshotPage(sessionId: string, limit: number, before?: string, project?: (item: SessionItem) => SessionItem): Snapshot {
    const base = this.emptySnapshot(sessionId, before);
    if (before !== undefined) return snapshotPage(this.db, { ...base, entities: [] }, limit, before, project);
    const usage = this.db.prepare("SELECT payload FROM usage WHERE session_id = ?").get(sessionId);
    if (usage) base.usage = JSON.parse(String(usage.payload));
    return snapshotPage(this.db, base, limit, before, project);
  }

  snapshot(sessionId: string): Snapshot {
    const snapshot = this.emptySnapshot(sessionId);
    let size = Buffer.byteLength(JSON.stringify(snapshot));
    function include(row: { payload?: unknown }) {
      size += Buffer.byteLength(String(row.payload));
      if (size > maxFrameBytes) fail("FrameTooLarge", "Snapshot exceeds 1 MiB");
      return JSON.parse(String(row.payload));
    }
    const runs = this.db.prepare("SELECT payload FROM runs WHERE session_id = ? ORDER BY rowid");
    const turns = this.db.prepare(`
      SELECT t.payload FROM turns t JOIN runs r ON r.id = t.run_id
      WHERE r.session_id = ? ORDER BY t.rowid
    `);
    for (const query of [runs, turns]) {
      for (const row of query.iterate(sessionId)) snapshot.entities.push(include(row));
    }
    const items = this.db.prepare("SELECT payload FROM items WHERE session_id = ? ORDER BY rowid");
    for (const row of items.iterate(sessionId)) snapshot.items.push(include(row));
    const usage = this.db.prepare("SELECT payload FROM usage WHERE session_id = ?").get(sessionId);
    if (usage) snapshot.usage = include(usage);
    if (Buffer.byteLength(JSON.stringify(snapshot)) > maxFrameBytes) fail("FrameTooLarge", "Snapshot exceeds 1 MiB");
    return snapshot;
  }

  subscribe(id: string, notify: Listener): () => void {
    const listeners = this.listeners.get(id) ?? new Set<Listener>();
    this.listeners.set(id, listeners);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
      if (!listeners.size) this.listeners.delete(id);
    };
  }

  // 密文问题只能核对会话和题目 ID。回执不保存答案、摘要或可离线猜测的散列。
  // 头像只留内容标识，换掉的图片不会留在回执里。
  commandKey(command: Command) {
    if ((command.type === "SaveNote" || command.type === "UpdateArtifact") && command.markdown !== undefined) {
      return JSON.stringify({ ...command, markdown: hash("sha256", command.markdown) });
    }
    if (command.type === "SetSuperAgentSettings" && command.avatar?.type === "image") {
      return JSON.stringify({ ...command, avatar: { type: "image", id: hash("sha256", command.avatar.data) } });
    }
    if (command.type === "AnswerQuestion") {
      const item = this.item(command.sessionId, command.questionId);
      if (item?.type === "question" && item.secret) {
        return JSON.stringify({ type: command.type, sessionId: command.sessionId, questionId: command.questionId });
      }
    }
    return JSON.stringify(command);
  }

  // 交给原生端前占住请求键。只存指纹，不保存正文和原生错误。
  steering(request: Request, active: boolean) {
    if (active) this.db.prepare("INSERT INTO unconfirmed_steers VALUES (?, ?)")
      .run(request.requestId, hash("sha256", this.commandKey(request.command)));
    else this.db.prepare("DELETE FROM unconfirmed_steers WHERE request_id = ?").run(request.requestId);
  }

  checkSteer(requestId: string, key: string) {
    const row = this.db.prepare("SELECT fingerprint FROM unconfirmed_steers WHERE request_id = ?").get(requestId);
    if (!row) return;
    if (row.fingerprint !== hash("sha256", key)) fail("RequestConflict", "Request ID already used");
    fail("SteerUnconfirmed", "Input delivery not confirmed");
  }

  receipt(request: Request): CommandResult | undefined {
    const row = this.db.prepare("SELECT command, response FROM commands WHERE request_id = ?")
      .get(request.requestId);
    if (!row) return;
    if (row.command !== this.commandKey(request.command)) fail("RequestConflict", "Request ID already used");
    const message = decodeMessage(JSON.parse(String(row.response)));
    if (message?.type !== "Response") throw new Error("Invalid stored response");
    return message.result;
  }

  commit(sessionId: string, drafts: NewEvent[], receipt?: Receipt) {
    return this.commitBatch([{ sessionId, drafts }], receipt);
  }

  // 父卡片和子会话的正反向链接必须一起可见。
  commitBatch(groups: { sessionId: string; drafts: NewEvent[]; remoteResult?: RemoteResult; history?: boolean }[], receipt?: Receipt, persist?: () => void) {
    const committed = new Map<string, number>();
    const logs = this.logs;
    const changes: NonNullable<ReturnType<typeof stateChange>>[] = [];
    const active = new Map<string, ActivityNotice[]>();
    const overview = new Set<string>();
    const progress = new Set<string>();
    const needsUser = new Set<string>();
    let listed = false;
    const result = transaction(this.db, () => {
      if (receipt) {
        const previous = this.receipt(receipt.request);
        if (previous) return previous;
      }
      const write = ({ sessionId, drafts, remoteResult, history }: (typeof groups)[number]) => {
        let attentionChanged = false;
        let seq = this.highWater(sessionId);
        const append = (draft: NewEvent) => {
          if (!history) draft = this.stamp(sessionId, draft);
          if ((draft.type === "ItemAdded" || draft.type === "ItemUpdated") && draft.item.type === "tool" &&
              draft.item.content.some(b => b.type === "ref" && b.uri.startsWith("data:image/")) && !fits(sessionId, draft)) {
            draft = { ...draft, item: this.attachments.preserveImages(sessionId, draft.item) };
          }
          for (const part of segments(sessionId, draft, id => this.item(sessionId, id))) {
            const event = decodeEvent({ ...part, sessionId, seq: ++seq });
            if (!event || event.type !== part.type) fail("InvalidEvent", "Invalid event");
            const payload = JSON.stringify(event);
            checkEventSize(payload);
            if (logs) {
              let previous;
              if (logs.testing && event.type === "SessionUpdated") previous = this.session(sessionId);
              if (logs.testing && event.type === "ItemUpdated" && ["approval", "question", "delegation"].includes(event.item.type)) {
                previous = this.item(sessionId, event.item.id);
              }
              const change = stateChange(event, previous);
              if (change) changes.push(change);
            }
            if (!history && this.changesActivity(sessionId, event)) {
              const notices = active.get(sessionId) ?? [];
              active.set(sessionId, notices);
              if (event.type === "TurnEnded" && event.status !== "cancelled") notices.push({ seq });
              if (event.type === "TurnEnded" && event.status === "failed") needsUser.add(sessionId);
              if ("item" in event && awaitsUser(event.item)) {
                needsUser.add(this.owner(sessionId));
                notices.push({ seq, itemId: event.item.id });
              }
            }
            if (!history && (event.type === "RunStarted" || event.type === "UsageUpdated" && event.lastRequestAt !== undefined ||
                "item" in event && event.item.type === "delegation")) overview.add(sessionId);
            if (!history && (event.type === "ItemDelta" || "item" in event && ["tool", "agentMessage"].includes(event.item.type))) progress.add(sessionId);
            if (this.project(event)) attentionChanged = true;
            listed ||= event.type === "SessionCreated" || event.type === "SessionUpdated";
            this.db.prepare("INSERT INTO events(session_id, seq, payload) VALUES (?, ?, ?)").run(sessionId, seq, payload);
            // 正常结束和 recover 补写的中断轮次走同一条事务路径。
            if (event.type === "TurnEnded") this.remote.recordTurn(event, remoteResult);
            committed.set(sessionId, seq);
          }
        };
        for (const draft of drafts) {
          if (draft.type === "SessionUpdated") this.keepTimes(sessionId, draft.session);
          if (draft.type === "SessionUpdated" && isDeepStrictEqual(this.session(sessionId), JSON.parse(JSON.stringify(draft.session)))) continue;
          if (draft.type === "TurnEnded") this.finishItems(sessionId, draft, append);
          if (draft.type === "RunEnded") {
            // 包括 daemon 重启后补写的终态，重连回放也要看到清除。
            const session = this.session(sessionId);
            if (session.background) append({ type: "SessionUpdated", session: { ...session, background: undefined, backgroundTasks: undefined } });
          }
          append(draft);
        }
        if (attentionChanged) this.remote.syncAttention(sessionId);
      };
      groups.forEach(write);
      // 隐藏的会话开始新一轮时回到列表，不在看不见的地方运行。
      for (const { sessionId, drafts } of groups) {
        if (drafts.some(draft => draft.type === "TurnStarted")) this.archived(this.session(sessionId)).map(restored).forEach(write);
      }
      for (const sessionId of needsUser) write({ sessionId, drafts: this.unsnooze(sessionId) });
      persist?.();
      if (receipt) {
        const { request: { requestId, command }, result } = receipt;
        this.db.prepare("INSERT INTO commands(request_id, command, response) VALUES (?, ?, ?)")
          .run(requestId, this.commandKey(command), JSON.stringify({ type: "Response", requestId, result }));
        return result;
      }
    });
    if (logs) for (const { before, after, ...event } of changes) {
      const context = { ...event, requestId: receipt?.request.requestId };
      logs.logger.info({ ...context, ...after }, "State changed");
      logs.detail("State transition", { ...context, before, after });
    }
    if (listed) this.lists.emit("changed", "sessions");
    for (const [id, notices] of active) this.lists.emit("activity", id, notices);
    for (const id of overview) if (!active.has(id)) this.lists.emit("overview", id);
    for (const id of progress) this.lists.emit("progress", id);
    for (const [id, seq] of committed) this.listeners.get(id)?.forEach(notify => notify(seq));
    return result;
  }

  // 会话快照可能在写入前取得，时间只认库里的值。
  private keepTimes(sessionId: string, session: Session) {
    const { createdAt, updatedAt } = this.session(sessionId);
    Object.assign(session, { createdAt, updatedAt });
  }

  // 时间只在这里写。会话和轮次直接改原对象，它们随后会作为命令结果返回。
  private stamp(sessionId: string, draft: NewEvent): NewEvent {
    const now = Date.now();
    // 重启时间不是中断的轮次和条目的结束时间。
    const endedAt = this.recovering ? undefined : now;
    switch (draft.type) {
      case "SessionCreated":
        Object.assign(draft.session, { createdAt: now, updatedAt: now });
        return draft;
      case "TurnStarted":
        draft.turn.startedAt = now;
        return draft;
      case "TurnEnded": return { ...draft, endedAt };
      case "ItemDelta": return draft.endStatus ? { ...draft, endedAt } : draft;
      case "ItemAdded": return { ...draft, item: { ...draft.item, startedAt: now, endedAt: undefined } };
      case "ItemUpdated": {
        const before = this.item(sessionId, draft.item.id);
        // 打开子会话期间可能已交接。启动时留存的卡片不能覆盖新的归属。
        if (draft.item.type === "delegation" && before?.type === "delegation" && before.takenOverBy) {
          draft.item.takenOverBy ??= before.takenOverBy;
        }
        const open = (status?: string) => status === "pending" || status === "running";
        return { ...draft, item: { ...draft.item, startedAt: before?.startedAt,
          endedAt: open(draft.item.status) ? undefined : open(before?.status) ? endedAt : before?.endedAt } };
      }
      default: return draft;
    }
  }

  private finishItems(sessionId: string, end: Extract<NewEvent, { type: "TurnEnded" }>, append: (event: NewEvent) => void) {
    const { turnId, status, reason } = end;
    const batch = this.db.prepare("DELETE FROM turn_questions WHERE turn_id = ? RETURNING item_id").get(turnId);
    if (batch && this.db.prepare("SELECT 1 FROM unsent_turns WHERE turn_id = ?").get(turnId)) {
      const item = this.item(sessionId, String(batch.item_id));
      if (item?.type === "questionBatch") append({ type: "ItemUpdated", item: { ...item, status: "pending", results: undefined } });
    }
    const open = this.db.prepare(`
      SELECT payload FROM items WHERE session_id = ? AND turn_id = ? AND status IN ('pending', 'running')
      ORDER BY rowid DESC
    `).all(sessionId, turnId);
    for (const row of open) {
      const item = decodeItem(JSON.parse(String(row.payload)))!;
      if (status === "completed" && item.type === "tool" && this.backgroundTools.has(item.id)) continue;
      if (item.type === "delegation" || item.type === "handoff" || item.type === "handoffTo" || item.type === "contextRefresh" ||
          item.type === "artifact" || item.type === "todosCreated" || item.type === "todoCompleted" ||
          item.type === "questionBatch" || item.type === "topicProposal" || item.type === "topicResult") continue; // 生命周期独立于发起轮次。
      if (item.type === "approval" || item.type === "question") {
        append({ type: "ItemUpdated", item: { ...item, status: "expired", ...(item.type === "approval" && { reviewingSession: undefined }) } });
      } else if (item.type === "subagent") {
        if (status === "completed") continue; // 同步任务由 Timeline 收尾，原生后台任务可跨轮返回。
        append({ type: "ItemUpdated", item: { ...item, ...(item.taskPending && { task: "", taskPending: undefined }),
          status: !item.taskPending && status === "cancelled" ? status : "failed",
          reason: reason ?? "Subtask returned an incomplete result" } });
      } else if (item.type !== "userMessage" && item.type !== "notice" && item.type !== "error") {
        const completedText = status === "completed" && ["agentMessage", "reasoning", "plan"].includes(item.type);
        append({ type: "ItemUpdated", item: { ...item, status: completedText ? "completed" : "cancelled" } });
      }
    }
    if (status === "failed" && !this.db.prepare(
      "SELECT 1 FROM items WHERE turn_id = ? AND json_extract(payload, '$.type') = 'error'",
    ).get(turnId)) append({ type: "ItemAdded", item: {
      type: "error", id: randomUUID(), status, turnId, message: reason || "Run failed", retryable: true,
    } });
  }

  recover(links?: () => void) {
    this.attachments.clean();
    this.recovering = true;
    try {
      this.interrupt();
      links?.();
    } finally {
      this.recovering = false;
    }
  }

  // 上一进程异常退出。旧 turn 的外部副作用可能已发生，绝不重发。
  private interrupt() {
    const open = this.db.prepare(`
      SELECT r.session_id, r.id AS run_id, t.id AS turn_id FROM runs r
      LEFT JOIN turns t ON t.run_id = r.id AND t.status IS NULL WHERE r.status IS NULL
    `).all();
    for (const row of open) {
      const reason = "Daemon interrupted";
      const events: NewEvent[] = [];
      if (row.turn_id) {
        const turnId = String(row.turn_id);
        const source = this.session(String(row.session_id));
        if (source.parentSessionId && source.parentItemId) {
          const card = this.item(source.parentSessionId, source.parentItemId);
          if (card?.type === "subagent" && card.status === "running") {
            this.commit(source.parentSessionId, [{ type: "ItemUpdated", item: { ...card, ...(card.taskPending && { task: "", taskPending: undefined }), status: "failed", reason } }]);
          }
        }
        // 旧版本可能尚未给缺少任务原文的子会话建卡。
        const pending = this.db.prepare(`
          SELECT id, json_extract(payload, '$.parentItemId') AS card FROM sessions
          WHERE json_extract(payload, '$.parentSessionId') = ?
        `).all(String(row.session_id));
        for (const child of pending) {
          const id = String(child.card);
          if (id.startsWith(turnId + ":child:") && !this.item(String(row.session_id), id)) {
            events.push({ type: "ItemAdded", item: { type: "subagent", id, childSessionId: String(child.id),
              status: "failed", task: "", turnId, reason: "Process interrupted before retrieving the original native subtask text" } });
          }
        }
        events.push({ type: "TurnEnded", turnId, status: "failed", reason, error: { kind: "transport" } });
      }
      events.push({ type: "RunEnded", runId: String(row.run_id), status: row.turn_id ? "failed" : "completed",
        reason: row.turn_id ? reason : undefined });
      this.commit(String(row.session_id), events);
    }
    for (const row of this.db.prepare(`SELECT session_id, payload FROM items WHERE status = 'running'
      AND json_extract(payload, '$.type') IN ('pluginActivity', 'tool')`).all()) {
      this.commit(String(row.session_id), [{ type: "ItemUpdated", item: { ...JSON.parse(String(row.payload)), status: "failed" } }]);
    }
    this.remote.rebuildAttention();
  }

  private touch(sessionId: string, updatedAt?: number) {
    if (updatedAt !== undefined) this.db.prepare("UPDATE sessions SET payload = json_set(payload, '$.updatedAt', ?) WHERE id = ?")
      .run(updatedAt, sessionId);
  }

  // 返回本次投影是否改变待办，整组事件落库后再发全量，避免工具和挂接对话重复计数。
  private project(event: SessionEvent) {
    const { sessionId } = event;
    const db = this.db;
    switch (event.type) {
      case "SessionCreated":
        db.prepare("INSERT INTO sessions(id, project_id, payload) VALUES (?, ?, ?)")
          .run(sessionId, event.session.projectId, JSON.stringify(event.session));
        break;
      case "SessionUpdated":
        if (event.session.id !== sessionId) fail("InvalidEvent", "Session ID mismatch");
        db.prepare("UPDATE sessions SET project_id = ?, payload = ? WHERE id = ?")
          .run(event.session.projectId, JSON.stringify(event.session), sessionId);
        break;
      case "RunStarted":
        db.prepare("INSERT INTO runs(id, session_id, payload) VALUES (?, ?, ?)")
          .run(event.run.id, sessionId, JSON.stringify(event.run));
        break;
      case "TurnStarted": {
        if (!db.prepare(`
          INSERT INTO turns(id, run_id, payload)
          SELECT ?, id, ? FROM runs WHERE id = ? AND session_id = ? AND status IS NULL
        `).run(event.turn.id, JSON.stringify(event.turn), event.turn.runId, sessionId).changes) {
          fail("RunClosed", "Run is not active");
        }
        this.touch(sessionId, event.turn.startedAt);
        break;
      }
      case "RunEnded":
      case "TurnEnded": {
        const run = event.type === "RunEnded";
        const table = run ? "runs" : "turns";
        const owner = run ? "session_id = ?" : "run_id IN (SELECT id FROM runs WHERE session_id = ?)";
        if (!db.prepare(`
          UPDATE ${table} SET status = ?, payload = json_patch(payload, ?)
          WHERE id = ? AND ${owner} AND status IS NULL
        `).run(event.status, JSON.stringify({ status: event.status, reason: event.reason, error: run ? undefined : event.error,
          endedAt: run ? undefined : event.endedAt }),
          run ? event.runId : event.turnId, sessionId).changes) {
          fail(run ? "RunClosed" : "TurnClosed", "Execution is not active");
        }
        if (!run) this.touch(sessionId, event.endedAt);
        break;
      }
      case "ItemAdded": {
        const { item } = event;
        if (item.type === "approval" || item.type === "question") {
          const tool = this.item(sessionId, item.parentItemId);
          if (tool?.type !== "tool" || tool.turnId !== item.turnId) fail("InvalidItem", "Missing parent tool");
        }
        if (item.type === "userMessage") {
          this.userMessageTimes.delete(sessionId);
          this.attachments.markSent(item.attachments);
        }
        db.prepare("INSERT INTO items(session_id, id, turn_id, status, payload) VALUES (?, ?, ?, ?, ?)")
          .run(sessionId, item.id, item.turnId ?? null, item.status, JSON.stringify(item));
        return item.status === "pending" && ["approval", "question", "tool"].includes(item.type);
      }
      case "ItemDelta":
      case "ItemUpdated": {
        const id = event.type === "ItemDelta" ? event.itemId : event.item.id;
        const before = this.item(sessionId, id);
        if (!before) fail("InvalidItem", "Missing item");
        const item: SessionItem = event.type === "ItemDelta" ? applyItemDelta(before, event) : event.item;
        if (item.type !== before.type || item.turnId !== before.turnId || item.parentItemId !== before.parentItemId) {
          fail("InvalidItem", "Cannot change item identity");
        }
        if ((before.type === "approval" || before.type === "question") && before.status !== "pending") {
          fail("NotPending", "Request is not pending");
        }
        db.prepare("UPDATE items SET status = ?, payload = ? WHERE session_id = ? AND id = ?")
          .run(item.status, JSON.stringify(item), sessionId, id);
        if (item.type === "delegation" && before.type === "delegation" && item.takenOverBy && item.takenOverBy !== before.takenOverBy) {
          this.work.takeOver(before.takenOverBy ?? sessionId, item.takenOverBy, item.delegation);
        }
        if (item.type === "question") return awaitsUser(before) !== awaitsUser(item);
        return (before.status === "pending") !== (item.status === "pending") &&
          ["approval", "tool"].includes(item.type);
      }
      case "UsageUpdated":
        db.prepare("INSERT OR REPLACE INTO usage(session_id, payload) VALUES (?, ?)").run(sessionId, JSON.stringify(event));
        this.recordRequest(event);
        break;
    }
  }
}
