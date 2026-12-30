import type { DatabaseSync } from "node:sqlite";
import type { NoteList, NoteSummary, TodoList, TodoNote, TodoStatus, TodoSummary, WorkbenchProject, WorkbenchSession } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { maxFrameBytes } from "../wire.js";

const summary = `SELECT id, title, description, project_id AS projectId, quadrant, due_date AS dueDate,
  note_id AS noteId, status, created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt FROM todos`;

const noteSummary = `SELECT id, title, kind, url, site, author, published_date AS publishedDate, summary,
  cover_path AS coverPath, image_count AS imageCount, total_bytes AS totalBytes,
  created_at AS createdAt, updated_at AS updatedAt FROM notes`;

// 计入实际请求 ID，预留下一页游标最坏的 JSON 转义长度。
function page<T extends { id: string }>(requestId: string, result: TodoList | NoteList, items: T[],
  rows: Iterable<Record<string, unknown>>, read: (row: Record<string, unknown>) => T) {
  let bytes = Buffer.byteLength(JSON.stringify({ type: "Response", requestId, result: { ...result, nextCursor: "\0".repeat(128) } }));
  for (const row of rows) {
    const item = read(row);
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (items.length === 200 || bytes > maxFrameBytes) {
      if (!items.length) fail("FrameTooLarge", "Resource exceeds frame limit");
      result.nextCursor = items.at(-1)!.id;
      break;
    }
    items.push(item);
  }
}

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

  note(id: string) {
    return this.db.prepare("SELECT id, title FROM notes WHERE id = ?").get(id) as TodoNote | undefined;
  }

  private todo(row: Record<string, unknown>): TodoSummary {
    const { noteId, ...fields } = row;
    const todo = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null)) as unknown as TodoSummary;
    if (typeof noteId === "string") {
      // 本机只存 ID，标题随笔记变化。异机笔记保留搬家时的摘要，不能按同名本机 ID 关联。
      const note: string | TodoNote = JSON.parse(noteId);
      todo.note = typeof note === "string" ? this.note(note) : note;
    }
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
    page(requestId, result, result.todos, rows, row => this.todo(row));
    return result;
  }

  save(todo: TodoSummary) {
    this.db.prepare(`INSERT INTO todos (id, title, description, project_id, quadrant, due_date, note_id, status,
      created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, description=excluded.description, project_id=excluded.project_id,
      quadrant=excluded.quadrant, due_date=excluded.due_date, note_id=excluded.note_id, status=excluded.status,
      updated_at=excluded.updated_at, completed_at=excluded.completed_at`)
      .run(todo.id, todo.title, todo.description ?? null, todo.projectId ?? null, todo.quadrant ?? null,
        todo.dueDate ?? null, todo.note ? JSON.stringify(todo.note.deviceId ? todo.note : todo.note.id) : null,
        todo.status, todo.createdAt, todo.updatedAt, todo.completedAt ?? null);
  }

  delete(id: string) {
    if (!this.db.prepare("DELETE FROM todos WHERE id = ?").run(id).changes) fail("NotFound", "Unknown todo");
    this.forget("todo", id);
  }

  private summary(row: Record<string, unknown>) {
    const note = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)) as unknown as NoteSummary;
    note.projects = this.db.prepare(`SELECT device_id AS deviceId, project_id AS projectId, name
      FROM note_projects WHERE note_id = ? ORDER BY rowid`).all(note.id) as unknown as NoteSummary["projects"];
    note.sessions = this.sessions("note", note.id);
    return note;
  }

  findNote(id: string) {
    const row = this.db.prepare(noteSummary + " WHERE id = ?").get(id);
    return row && this.summary(row);
  }

  getNote(id: string) {
    return this.findNote(id) ?? fail("NotFound", "Unknown note");
  }

  listNotes(requestId: string, cursor = "", query = "", project?: { deviceId: string; projectId: string } | null) {
    const rows = this.db.prepare(`${noteSummary} WHERE id > $cursor AND instr(lower(title), lower($query)) > 0
      AND ($all OR ($project IS NULL AND NOT EXISTS (SELECT 1 FROM note_projects WHERE note_id = notes.id))
      OR EXISTS (SELECT 1 FROM note_projects WHERE note_id = notes.id AND device_id = $device AND project_id = $project))
      ORDER BY id LIMIT 201`).iterate({ cursor, query: query.trim(), all: Number(project === undefined),
        device: project?.deviceId ?? null, project: project?.projectId ?? null });
    const result: NoteList = { type: "NoteList", notes: [] };
    page(requestId, result, result.notes, rows, row => this.summary(row));
    return result;
  }

  fileId(id: string) {
    return this.db.prepare("SELECT file_id FROM notes WHERE id = ?").get(id)?.file_id as string | null | undefined;
  }

  fileIds() {
    return new Set(this.db.prepare("SELECT file_id FROM notes WHERE file_id IS NOT NULL").all().map(row => row.file_id));
  }

  saveNote(n: NoteSummary, fileId?: string | null) {
    this.db.prepare(`INSERT INTO notes (id, title, kind, url, site, author, published_date, summary, cover_path, image_count,
      total_bytes, file_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, kind=excluded.kind, total_bytes=excluded.total_bytes,
      summary=excluded.summary, file_id=excluded.file_id, updated_at=excluded.updated_at`)
      .run(n.id, n.title, n.kind, n.url ?? null, n.site ?? null, n.author ?? null, n.publishedDate ?? null,
        n.summary ?? null, n.coverPath ?? null, n.imageCount, n.totalBytes, fileId ?? null, n.createdAt, n.updatedAt);
    this.db.prepare("DELETE FROM note_projects WHERE note_id = ?").run(n.id);
    for (const p of n.projects) this.addNoteProject(n.id, p);
  }

  addNoteProject(id: string, p: WorkbenchProject) {
    this.db.prepare("INSERT INTO note_projects (note_id, device_id, project_id, name) VALUES (?, ?, ?, ?)")
      .run(id, p.deviceId, p.projectId, p.name);
  }

  relatedTodos(id: string) {
    return this.db.prepare("SELECT id FROM todos WHERE note_id = ?").all(JSON.stringify(id)).map(row => String(row.id));
  }

  deleteNote(id: string) {
    this.db.prepare("UPDATE todos SET note_id = NULL WHERE note_id = ?").run(JSON.stringify(id));
    this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
    this.forget("note", id);
  }

  firstTurn(sessionId: string, turnId?: string) {
    return !this.db.prepare(`SELECT 1 FROM turns t JOIN runs r ON r.id = t.run_id
      WHERE r.session_id = ? AND t.id IS NOT ? LIMIT 1`).get(sessionId, turnId ?? null);
  }
}
