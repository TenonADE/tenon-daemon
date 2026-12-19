// 事务提交后发布的语义参考 t3code EventSink.ts，独立实现。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import {
  decodeEntity, decodeEvent, decodeMessage,
  type CommandResult, type Request, type Run, type Session, type SessionEvent, type Snapshot,
} from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { checkEventSize, maxFrameBytes } from "../wire.js";
import { openDatabase, transaction } from "./database.js";

type Draft<T> = T extends SessionEvent ? Omit<T, "seq" | "sessionId"> : never;
export type NewEvent = Draft<SessionEvent>;
type Listener = (seq: number) => void;

function entity(row: { payload?: unknown }) {
  return decodeEntity(JSON.parse(String(row.payload))) ?? fail("InvalidEntity", "Invalid stored entity");
}

function storedEvent(row: { payload?: unknown }) {
  return decodeEvent(JSON.parse(String(row.payload))) ?? fail("InvalidEvent", "Invalid stored event");
}

export class Store {
  private readonly db;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  close() {
    this.db.close();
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

  snapshot(sessionId: string): Snapshot {
    // 单写者，读取期间没有异步间隙。实体、事件和 cursor 属于同一水位。
    const session = this.session(sessionId);
    const cursor = this.highWater(sessionId);
    const snapshot: Snapshot = { type: "Snapshot", sessionId, cursor, entities: [session], events: [] };
    let size = Buffer.byteLength(JSON.stringify(snapshot));
    function include(row: { payload?: unknown }) {
      size += Buffer.byteLength(String(row.payload));
      if (size > maxFrameBytes) fail("FrameTooLarge", "Snapshot exceeds 1 MiB");
    }
    const runs = this.db.prepare("SELECT payload FROM runs WHERE session_id = ? ORDER BY rowid");
    const turns = this.db.prepare(`
      SELECT t.payload FROM turns t JOIN runs r ON r.id = t.run_id
      WHERE r.session_id = ? ORDER BY t.rowid
    `);
    for (const query of [runs, turns]) {
      for (const row of query.iterate(sessionId)) {
        include(row);
        snapshot.entities.push(entity(row));
      }
    }
    // 倒序扫描，跳过已有最终消息的增量。过大的会话在超限时就停止读取。
    const complete = new Set<string>();
    const rows = this.db.prepare("SELECT payload FROM events WHERE session_id = ? AND seq <= ? ORDER BY seq DESC");
    for (const row of rows.iterate(sessionId, cursor)) {
      const event = storedEvent(row);
      if (event.type === "MessageFinal") complete.add(event.turnId + ":" + event.messageId);
      if (event.type === "TextDelta" && complete.has(event.turnId + ":" + event.messageId)) continue;
      include(row);
      snapshot.events.push(event);
    }
    snapshot.events.reverse();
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

  receipt(request: Request): CommandResult | undefined {
    const row = this.db.prepare("SELECT command, response FROM commands WHERE request_id = ?")
      .get(request.requestId);
    if (!row) return;
    if (row.command !== JSON.stringify(request.command)) fail("RequestConflict", "Request ID already used");
    const message = decodeMessage(JSON.parse(String(row.response)));
    if (message?.type !== "Response") throw new Error("Invalid stored response");
    return message.result;
  }

  commit(sessionId: string, drafts: NewEvent[], receipt?: { request: Request; result: CommandResult }) {
    let last = 0;
    const result = transaction(this.db, () => {
      if (receipt) {
        const previous = this.receipt(receipt.request);
        if (previous) return previous;
      }
      let seq = this.highWater(sessionId);
      for (const draft of drafts) {
        const event = decodeEvent({ ...draft, sessionId, seq: ++seq });
        if (!event) fail("InvalidEvent", "Invalid event");
        const payload = JSON.stringify(event);
        checkEventSize(payload);
        this.project(event);
        this.db.prepare("INSERT INTO events(session_id, seq, payload) VALUES (?, ?, ?)")
          .run(sessionId, seq, payload);
        last = seq;
      }
      if (receipt) {
        const { request: { requestId, command }, result } = receipt;
        this.db.prepare("INSERT INTO commands(request_id, command, response) VALUES (?, ?, ?)")
          .run(requestId, JSON.stringify(command), JSON.stringify({ type: "Response", requestId, result }));
        return result;
      }
    });
    if (last) this.listeners.get(sessionId)?.forEach(notify => notify(last));
    return result;
  }

  // 上一进程异常退出。旧 turn 的外部副作用可能已发生，绝不重发。
  recover() {
    const open = this.db.prepare(`
      SELECT r.session_id, r.id AS run_id, t.id AS turn_id FROM runs r
      LEFT JOIN turns t ON t.run_id = r.id AND t.status IS NULL WHERE r.status IS NULL
    `).all();
    for (const row of open) {
      const reason = "Daemon interrupted";
      const events: NewEvent[] = [];
      if (row.turn_id) events.push({ type: "TurnEnded", turnId: String(row.turn_id), status: "failed", reason });
      events.push({ type: "RunEnded", runId: String(row.run_id), status: "failed", reason });
      this.commit(String(row.session_id), events);
    }
  }

  private project(event: SessionEvent) {
    const { sessionId } = event;
    const db = this.db;
    switch (event.type) {
      case "SessionCreated":
        db.prepare("INSERT INTO sessions(id, project_id, payload) VALUES (?, ?, ?)")
          .run(sessionId, event.session.projectId, JSON.stringify(event.session));
        break;
      case "RunStarted":
        db.prepare("INSERT INTO runs(id, session_id, payload) VALUES (?, ?, ?)")
          .run(event.run.id, sessionId, JSON.stringify(event.run));
        break;
      case "TurnStarted":
        db.prepare("INSERT INTO turns(id, run_id, payload) VALUES (?, ?, ?)")
          .run(event.turn.id, event.turn.runId, JSON.stringify(event.turn));
        break;
      case "RunEnded":
        if (!db.prepare("UPDATE runs SET status = ? WHERE id = ? AND session_id = ? AND status IS NULL")
          .run(event.status, event.runId, sessionId).changes) fail("RunClosed", "Run is not active");
        break;
      case "TurnEnded":
        if (!db.prepare("UPDATE turns SET status = ? WHERE id = ? AND status IS NULL")
          .run(event.status, event.turnId).changes) fail("TurnClosed", "Turn is not active");
        db.prepare("UPDATE approvals SET closed = 1 WHERE turn_id = ? AND closed = 0").run(event.turnId);
        break;
      case "ApprovalRequested":
      case "QuestionAsked": {
        const id = event.type === "ApprovalRequested" ? event.approvalId : event.questionId;
        db.prepare("INSERT INTO approvals(id, session_id, turn_id, kind, request) VALUES (?, ?, ?, ?, ?)")
          .run(id, sessionId, event.turnId, event.type, JSON.stringify(event));
        break;
      }
      case "ApprovalDecided":
      case "QuestionAnswered": {
        const approval = event.type === "ApprovalDecided";
        const id = approval ? event.approvalId : event.questionId;
        const reply = approval ? event.decision : event.answer;
        const kind = approval ? "ApprovalRequested" : "QuestionAsked";
        if (!db.prepare(`
          UPDATE approvals SET reply = ?, closed = 1
          WHERE id = ? AND session_id = ? AND kind = ? AND closed = 0
        `).run(reply, id, sessionId, kind).changes) fail("NotPending", "Request is not pending");
      }
    }
  }
}
