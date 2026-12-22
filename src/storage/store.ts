// 事务提交后发布的语义参考 t3code EventSink.ts，独立实现。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import {
  applyItemDelta, decodeEntity, decodeEvent, decodeMessage, decodeItem, type SessionItem, type Command,
  type CommandResult, type OpenRemoteRun, type RemoteRun, type PermissionMode, type Project, type Request, type Run, type Session, type SessionEvent, type Snapshot,
} from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { checkEventSize, maxFrameBytes } from "../wire.js";
import { Attachments } from "./attachments.js";
import { segments } from "./segments.js";
import { openDatabase, transaction } from "./database.js";
import { CollaborationStore } from "./collaboration.js";
import { RemoteStore, type RemoteResult } from "./remote.js";
import type { WorkspaceRecord } from "../workspaces/index.js";

type Draft<T> = T extends SessionEvent ? Omit<T, "seq" | "sessionId"> : never;
export type NewEvent = Draft<SessionEvent>;
type Receipt = { request: Request; result: CommandResult };
type Listener = (seq: number) => void;

function entity(row: { payload?: unknown }) {
  return decodeEntity(JSON.parse(String(row.payload))) ?? fail("InvalidEntity", "Invalid stored entity");
}

function storedEvent(row: { payload?: unknown }) {
  return decodeEvent(JSON.parse(String(row.payload))) ?? fail("InvalidEvent", "Invalid stored event");
}

export type HostedRecord = Pick<OpenRemoteRun,
  "sessionId" | "runtimeId" | "workspaceProvider" | "workspaceKey" | "config" | "unattended"> &
  Pick<RemoteRun, "nativeSessionId" | "permissionMode"> & { cwd: string };

export class Store {
  private readonly db;
  readonly attachments: Attachments;
  readonly work: CollaborationStore;
  readonly remote: RemoteStore;
  private readonly listeners = new Map<string, Set<Listener>>();
  private recovering = false;

  constructor(path: string) {
    this.db = openDatabase(path);
    this.attachments = new Attachments(this.db, join(dirname(path), "attachments"));
    this.work = new CollaborationStore(this.db, this.attachments);
    this.remote = new RemoteStore(this.db, this);
  }

  close() {
    this.db.close();
  }

  createWorkspace(record: WorkspaceRecord): void {
    this.db.prepare("INSERT INTO workspaces(id, payload) VALUES (?, ?)").run(record.id, JSON.stringify(record));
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
  }

  listSessions(projectId?: string): Session[] {
    const rows = this.db.prepare(
      "SELECT payload FROM sessions WHERE (? IS NULL OR project_id = ?) ORDER BY rowid DESC",
    ).all(projectId ?? null, projectId ?? null);
    return rows.map(entity).filter((item) => item.type === "Session");
  }

  session(id: string): Session {
    const row = this.db.prepare("SELECT payload FROM sessions WHERE id = ?").get(id);
    const session = row && entity(row);
    if (session?.type !== "Session") fail("SessionNotFound", `Unknown session: ${id}`);
    return session;
  }

  delegationPath(session: Session) {
    const path = [session.id];
    while (session.delegatedFrom && !session.delegatedFrom.peerId) {
      const { sessionId, delegationId } = session.delegatedFrom;
      if (path.includes(sessionId)) fail("DelegationCycle", "Cyclic delegation path");
      const { delegation } = this.work.get(sessionId, delegationId);
      if (delegation.childSessionId !== session.id) fail("PermissionDenied", "Invalid delegation link");
      path.unshift(sessionId);
      session = this.session(sessionId);
    }
    return path;
  }

  permissionBeforePlan(run: Run) {
    const { sessionId, nativeSessionId } = run;
    const { config } = this.session(sessionId);
    if (!config.planMode || config.permissionMode) return config.permissionMode;
    // 仅跨过没有重选权限的计划轮次。普通轮次的空配置表示已恢复本机默认，不能再向前找。
    const row = this.db.prepare(`SELECT t.payload FROM turns t JOIN runs r ON r.id = t.run_id
      WHERE r.session_id = ? AND json_extract(r.payload, '$.nativeSessionId') = ?
        AND (json_extract(t.payload, '$.config.planMode') IS NOT 1 OR json_extract(t.payload, '$.config.permissionMode') IS NOT NULL)
      ORDER BY t.rowid DESC LIMIT 1`).get(sessionId, nativeSessionId);
    if (row) {
      const turn = entity(row);
      if (turn.type === "Turn") return turn.config.permissionMode;
    }
    const [created, opened] = this.events(sessionId, 0, 2);
    if (created?.type === "SessionCreated" && opened?.type === "RunStarted" &&
        opened.run.nativeSessionId === nativeSessionId && opened.run.runtimeId === run.runtimeId) {
      return created.session.config.permissionMode;
    }
  }

  exitPlanMode(sessionId: string, permissionMode?: PermissionMode) {
    const session = this.session(sessionId);
    session.config.planMode = false;
    if (permissionMode) session.config.permissionMode = permissionMode;
    this.commit(sessionId, [{ type: "SessionUpdated", session }]);
  }

  hosted(source: string, runId: string) {
    const row = this.db.prepare("SELECT payload FROM hosted_runs WHERE source = ? AND id = ?").get(source, runId);
    return row && JSON.parse(String(row.payload)) as HostedRecord;
  }

  saveHosted(source: string, runId: string, record: HostedRecord) {
    this.db.prepare("INSERT INTO hosted_runs VALUES (?, ?, ?) ON CONFLICT(source,id) DO UPDATE SET payload=excluded.payload")
      .run(source, runId, JSON.stringify(record));
  }

  lastRun(id: string): Run {
    const row = this.db.prepare(
      "SELECT payload FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1",
    ).get(id);
    const run = row && entity(row);
    if (run?.type !== "Run") fail("RunNotFound", "No native session to resume");
    return run;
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

  item(sessionId: string, id: string) {
    const row = this.db.prepare("SELECT payload FROM items WHERE session_id = ? AND id = ?").get(sessionId, id);
    return row && decodeItem(JSON.parse(String(row.payload)));
  }

  snapshot(sessionId: string): Snapshot {
    // 单写者，读取期间没有异步间隙。所有投影与 cursor 对应同一水位。
    const session = this.session(sessionId);
    const cursor = this.highWater(sessionId);
    const snapshot: Snapshot = { type: "Snapshot", sessionId, cursor, entities: [session], items: [] };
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
  commandKey(command: Command) {
    if (command.type === "AnswerQuestion") {
      const item = this.item(command.sessionId, command.questionId);
      if (item?.type === "question" && item.secret) {
        return JSON.stringify({ type: command.type, sessionId: command.sessionId, questionId: command.questionId });
      }
    }
    return JSON.stringify(command);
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
  commitBatch(groups: { sessionId: string; drafts: NewEvent[]; remoteResult?: RemoteResult }[], receipt?: Receipt, persist?: () => void) {
    const committed = new Map<string, number>();
    const result = transaction(this.db, () => {
      if (receipt) {
        const previous = this.receipt(receipt.request);
        if (previous) return previous;
      }
      for (const { sessionId, drafts, remoteResult } of groups) {
        let attentionChanged = false;
        let seq = this.highWater(sessionId);
        const append = (draft: NewEvent) => {
          draft = this.stamp(sessionId, draft);
          for (const part of segments(sessionId, draft, id => this.item(sessionId, id))) {
            const event = decodeEvent({ ...part, sessionId, seq: ++seq });
            if (!event || event.type !== part.type) fail("InvalidEvent", "Invalid event");
            const payload = JSON.stringify(event);
            checkEventSize(payload);
            if (this.project(event)) attentionChanged = true;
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
          append(draft);
        }
        if (attentionChanged) this.remote.syncAttention(sessionId);
      }
      persist?.();
      if (receipt) {
        const { request: { requestId, command }, result } = receipt;
        this.db.prepare("INSERT INTO commands(request_id, command, response) VALUES (?, ?, ?)")
          .run(requestId, this.commandKey(command), JSON.stringify({ type: "Response", requestId, result }));
        return result;
      }
    });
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
        const open = (status?: string) => status === "pending" || status === "running";
        return { ...draft, item: { ...draft.item, startedAt: before?.startedAt,
          endedAt: open(draft.item.status) ? undefined : open(before?.status) ? endedAt : before?.endedAt } };
      }
      default: return draft;
    }
  }

  private finishItems(sessionId: string, end: Extract<NewEvent, { type: "TurnEnded" }>, append: (event: NewEvent) => void) {
    const { turnId, status, reason } = end;
    const open = this.db.prepare(`
      SELECT payload FROM items WHERE session_id = ? AND turn_id = ? AND status IN ('pending', 'running')
      ORDER BY rowid DESC
    `).all(sessionId, turnId);
    for (const row of open) {
      const item = decodeItem(JSON.parse(String(row.payload)))!;
      if (item.type === "delegation" || item.type === "handoff") continue; // 生命周期独立于发起轮次。
      if (item.type === "approval" || item.type === "question") {
        append({ type: "ItemUpdated", item: { ...item, status: "expired", ...(item.type === "approval" && { reviewingSession: undefined }) } });
      } else if (item.type === "subagent") {
        if (status === "completed") continue; // 同步任务由 Timeline 收尾，原生后台任务可跨轮返回。
        append({ type: "ItemUpdated", item: { ...item, status: status === "cancelled" ? status : "failed",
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
            this.commit(source.parentSessionId, [{ type: "ItemUpdated", item: { ...card, status: "failed", reason } }]);
          }
        }
        // 原生任务尚未取得 prompt 时，父卡片不能用占位文本提前发布。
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
      events.push({ type: "RunEnded", runId: String(row.run_id), status: "failed", reason });
      this.commit(String(row.session_id), events);
    }
    for (const row of this.db.prepare(`SELECT session_id, payload FROM items WHERE status = 'running'
      AND json_extract(payload, '$.type') = 'pluginActivity'`).all()) {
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
        if (item.type === "userMessage") this.attachments.markSent(item.attachments);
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
        return (before.status === "pending") !== (item.status === "pending") &&
          ["approval", "question", "tool"].includes(item.type);
      }
      case "UsageUpdated":
        db.prepare("INSERT OR REPLACE INTO usage(session_id, payload) VALUES (?, ?)").run(sessionId, JSON.stringify(event));
        break;
    }
  }
}
