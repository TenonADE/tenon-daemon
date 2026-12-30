import type { DatabaseSync } from "node:sqlite";
import type { TodoList, TodoNote, TodoStatus, TodoSummary, WorkbenchSession } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { maxFrameBytes } from "../wire.js";

const summary = `SELECT id, title, description, project_id AS projectId, quadrant, due_date AS dueDate,
  note_id AS noteId, status, created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt FROM todos`;

export class WorkbenchStore {
  constructor(private readonly db: DatabaseSync) {}

  sessions(kind: "todo" | "note", id: string) {
    return this.db.prepare(`SELECT device_id AS deviceId, session_id AS sessionId, title, used_at AS usedAt
      FROM workbench_sessions WHERE kind = ? AND resource_id = ? ORDER BY used_at DESC, rowid DESC`)
      .all(kind, id) as unknown as WorkbenchSession[];
  }

  // 与轮次一起提交，同毫秒内最后一次使用的排在最前。
  used(kind: "todo" | "note", id: string, session: WorkbenchSession) {
    this.db.prepare(`INSERT OR REPLACE INTO workbench_sessions (kind, resource_id, device_id, session_id, title, used_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(kind, id, session.deviceId, session.sessionId, session.title, session.usedAt);
    this.db.prepare(`DELETE FROM workbench_sessions WHERE rowid IN (SELECT rowid FROM workbench_sessions
      WHERE kind = ? AND resource_id = ? ORDER BY used_at DESC, rowid DESC LIMIT -1 OFFSET 128)`).run(kind, id);
  }

  forget(kind: "todo" | "note", id: string) {
    this.db.prepare("DELETE FROM workbench_sessions WHERE kind = ? AND resource_id = ?").run(kind, id);
  }

  // 待办只保存外部 ID。笔记表建好后直接读最新标题。
  note(id: string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='notes'").get()) return;
    return this.db.prepare("SELECT id, title FROM notes WHERE id = ?").get(id) as TodoNote | undefined;
  }

  private todo(row: Record<string, unknown>): TodoSummary {
    const { noteId, ...fields } = row;
    const todo = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null)) as unknown as TodoSummary;
    if (typeof noteId === "string") todo.note = this.note(noteId);
    todo.sessions = this.sessions("todo", todo.id);
    return todo;
  }

  find(id: string) {
    const row = this.db.prepare(summary + " WHERE id = ?").get(id);
    return row && this.todo(row);
  }

  get(id: string) {
    return this.find(id) ?? fail("NotFound", "Unknown todo");
  }

  list(requestId: string, cursor = "", filter?: { projectId?: string | null; status?: TodoStatus }): TodoList {
    const rows = this.db.prepare(`${summary} WHERE id > $cursor AND ($allProjects OR project_id IS $project)
      AND ($allStatuses OR status = $status OR ($status IS NULL AND status != 'completed')) ORDER BY id LIMIT 201`)
      .iterate({ cursor, allProjects: Number(filter?.projectId === undefined), project: filter?.projectId ?? null,
        allStatuses: Number(!filter), status: filter?.status ?? null });
    const result: TodoList = { type: "TodoList", todos: [] };
    // 预留下一页游标最坏的 JSON 转义长度，并计入实际请求 ID。
    let bytes = Buffer.byteLength(JSON.stringify({ type: "Response", requestId, result: { ...result, nextCursor: "\0".repeat(128) } }));
    for (const row of rows) {
      const todo = this.todo(row);
      bytes += Buffer.byteLength(JSON.stringify(todo)) + 1;
      if (result.todos.length === 200 || bytes > maxFrameBytes) {
        if (!result.todos.length) fail("FrameTooLarge", "Todo exceeds frame limit");
        result.nextCursor = result.todos.at(-1)!.id;
        break;
      }
      result.todos.push(todo);
    }
    return result;
  }

  save(todo: TodoSummary) {
    this.db.prepare(`INSERT INTO todos (id, title, description, project_id, quadrant, due_date, note_id, status,
      created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, description=excluded.description, project_id=excluded.project_id,
      quadrant=excluded.quadrant, due_date=excluded.due_date, note_id=excluded.note_id, status=excluded.status,
      updated_at=excluded.updated_at, completed_at=excluded.completed_at`)
      .run(todo.id, todo.title, todo.description ?? null, todo.projectId ?? null, todo.quadrant ?? null,
        todo.dueDate ?? null, todo.note?.id ?? null, todo.status, todo.createdAt, todo.updatedAt, todo.completedAt ?? null);
  }

  delete(id: string) {
    if (!this.db.prepare("DELETE FROM todos WHERE id = ?").run(id).changes) fail("NotFound", "Unknown todo");
    this.forget("todo", id);
  }
}
