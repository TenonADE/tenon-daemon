import type { DatabaseSync } from "node:sqlite";
import type { ArtifactList, TodoList, TodoArtifact, TodoStatus, TodoSummary, WorkbenchSession } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { maxFrameBytes } from "../wire.js";

const summary = `SELECT id, title, description, project_id AS projectId, quadrant, due_date AS dueDate,
  artifact_id AS artifactId, status, created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt FROM todos`;

// 计入实际请求 ID，预留下一页游标最坏的 JSON 转义长度。
export function page<T extends { id: string }>(requestId: string, result: TodoList | ArtifactList, items: T[],
  rows: Iterable<Record<string, unknown>>, read: (row: Record<string, unknown>) => T, limit = 200) {
  let bytes = Buffer.byteLength(JSON.stringify({ type: "Response", requestId, result: { ...result, nextCursor: "\0".repeat(128) } }));
  for (const row of rows) {
    const item = read(row);
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (items.length >= limit || bytes > maxFrameBytes) {
      if (!items.length) fail("FrameTooLarge", "Resource exceeds frame limit");
      result.nextCursor = items.at(-1)!.id;
      break;
    }
    items.push(item);
  }
}

export class WorkbenchStore {
  constructor(private readonly db: DatabaseSync) {}

  sessions(kind: "todo" | "artifact", id: string) {
    return this.db.prepare(`SELECT device_id AS deviceId, session_id AS sessionId, title, used_at AS usedAt
      FROM workbench_sessions WHERE kind = ? AND resource_id = ? ORDER BY used_at DESC, rowid DESC`)
      .all(kind, id) as unknown as WorkbenchSession[];
  }

  // 与轮次一起提交，同毫秒内最后一次使用的排在最前。
  used(kind: "todo" | "artifact", id: string, session: WorkbenchSession) {
    this.db.prepare(`INSERT OR REPLACE INTO workbench_sessions (kind, resource_id, device_id, session_id, title, used_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(kind, id, session.deviceId, session.sessionId, session.title, session.usedAt);
    this.db.prepare(`DELETE FROM workbench_sessions WHERE rowid IN (SELECT rowid FROM workbench_sessions
      WHERE kind = ? AND resource_id = ? ORDER BY used_at DESC, rowid DESC LIMIT -1 OFFSET 128)`).run(kind, id);
  }

  forget(kind: "todo" | "artifact", id: string) {
    this.db.prepare("DELETE FROM workbench_sessions WHERE kind = ? AND resource_id = ?").run(kind, id);
  }

  artifact(id: string) {
    return this.db.prepare("SELECT id, title FROM artifacts WHERE id = ?").get(id) as TodoArtifact | undefined;
  }

  private todo(row: Record<string, unknown>): TodoSummary {
    const { artifactId, ...fields } = row;
    const todo = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null)) as unknown as TodoSummary;
    if (typeof artifactId === "string") {
      // 本机只存 ID，标题随产物变化。异机产物保留搬家时的摘要，不能按同名本机 ID 关联。
      const artifact: string | TodoArtifact = JSON.parse(artifactId);
      todo.artifact = typeof artifact === "string" ? this.artifact(artifact) : artifact;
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
    this.db.prepare(`INSERT INTO todos (id, title, description, project_id, quadrant, due_date, artifact_id, status,
      created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, description=excluded.description, project_id=excluded.project_id,
      quadrant=excluded.quadrant, due_date=excluded.due_date, artifact_id=excluded.artifact_id, status=excluded.status,
      updated_at=excluded.updated_at, completed_at=excluded.completed_at`)
      .run(todo.id, todo.title, todo.description ?? null, todo.projectId ?? null, todo.quadrant ?? null,
        todo.dueDate ?? null, todo.artifact ? JSON.stringify(todo.artifact.deviceId ? todo.artifact : todo.artifact.id) : null,
        todo.status, todo.createdAt, todo.updatedAt, todo.completedAt ?? null);
  }

  delete(id: string) {
    if (!this.db.prepare("DELETE FROM todos WHERE id = ?").run(id).changes) fail("NotFound", "Unknown todo");
    this.forget("todo", id);
  }

  relatedTodos(id: string) {
    return this.db.prepare("SELECT id FROM todos WHERE artifact_id = ?").all(JSON.stringify(id)).map(row => String(row.id));
  }

  unlinkArtifact(id: string) {
    this.db.prepare("UPDATE todos SET artifact_id = NULL WHERE artifact_id = ?").run(JSON.stringify(id));
  }
}
