import { randomUUID } from "node:crypto";
import type {
  CreateTodo, DeleteTodo, ImportTodo, Request, WorkbenchSession, Session, TodoCard, TodoCompletedItem, TodosCreatedItem, TodoStatus, TodoSummary, UpdateTodo,
} from "@tenonade/protocol";
import type { Core } from "./core.js";
import { resourceSource, useResource } from "./remote-resources.js";
import { fail } from "./errors.js";

function project(core: Core, id: string) {
  return core.runs.projects().find(p => p.kind !== "scratch" && p.id === id);
}

function current(session: Session) {
  return session.projectId.startsWith("scratch:") ? undefined : session.projectId;
}

function validate(input: CreateTodo | UpdateTodo) {
  if (input.title !== undefined && !input.title.trim()) fail("InvalidArguments", "Expected a todo title");
  if (input.dueDate) {
    const date = new Date(input.dueDate);
    if (isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== input.dueDate) fail("InvalidArguments", "Invalid due date");
  }
}

function edit(core: Core, input: CreateTodo | UpdateTodo, before?: TodoSummary): TodoSummary {
  const now = Date.now();
  const todo: TodoSummary = before ? { ...before } : {
    id: input.todoId, title: "", status: "pending", sessions: [], createdAt: now, updatedAt: now,
  };
  if (input.projectId && !project(core, input.projectId)) fail("NotFound", "Unknown project");
  validate(input);
  if (input.title !== undefined) todo.title = input.title.trim();
  if (input.description !== undefined) todo.description = input.description ?? undefined;
  if (input.projectId !== undefined) todo.projectId = input.projectId ?? undefined;
  if (input.quadrant !== undefined) todo.quadrant = input.quadrant ?? undefined;
  if (input.dueDate !== undefined) todo.dueDate = input.dueDate ?? undefined;
  if (input.noteId === null) delete todo.note;
  else if (input.noteId) todo.note = core.store.workbench.note(input.noteId) ?? fail("NotFound", "Unknown note");
  if (input.type === "UpdateTodo" && input.status) todo.status = input.status;
  if (todo.status === "completed") todo.completedAt ??= now;
  else delete todo.completedAt;
  todo.updatedAt = now;
  return todo;
}

export function notifyTodo(core: Core, todo: TodoSummary) {
  core.store.lists.emit("todos", { type: "TodoUpdated", todoId: todo.id, todo });
}

export function importTodo(core: Core, request: Request, input: ImportTodo["todo"]) {
  const { store } = core;
  const db = store.workbench;
  const before = db.find(input.id);
  if (before) return { type: "TodoResult" as const, todo: before };
  if (input.projectId && !project(core, input.projectId)) fail("NotFound", "Unknown project");
  const todo = { ...input };
  if (todo.note && (!todo.note.deviceId || todo.note.deviceId === core.deviceId)) {
    todo.note = db.note(todo.note.id) ?? fail("NotFound", "Unknown note");
  }
  const result = { type: "TodoResult" as const, todo };
  store.commitBatch([], { request, result }, () => {
    db.save(todo);
    for (const session of input.sessions.toReversed()) db.used("todo", todo.id, session);
    todo.sessions = db.sessions("todo", todo.id);
  });
  notifyTodo(core, todo);
  return result;
}

export function changeTodo(core: Core, request: Request, command: CreateTodo | UpdateTodo | DeleteTodo) {
  const { store } = core;
  const { todoId } = command;
  if (command.type === "DeleteTodo") {
    const result = { type: "Ok" } as const;
    store.commitBatch([], { request, result }, () => store.workbench.delete(todoId));
    store.lists.emit("todos", { type: "TodoUpdated", todoId });
    return result;
  }
  if (command.type === "UpdateTodo") return updateTodo(core, command, request);
  const before = store.workbench.find(todoId);
  if (before) return { type: "TodoResult" as const, todo: before };
  const todo = edit(core, command);
  const result = { type: "TodoResult" as const, todo };
  store.commitBatch([], { request, result }, () => store.workbench.save(todo));
  notifyTodo(core, todo);
  return result;
}

export function updateTodo(core: Core, command: UpdateTodo, request?: Request) {
  const { store } = core;
  const before = store.workbench.get(command.todoId);
  const todo = edit(core, command, before);
  const result = { type: "TodoResult" as const, todo, ...(!request && { previousStatus: before.status }) };
  store.commitBatch([], request && { request, result }, () => store.workbench.save(todo));
  notifyTodo(core, todo);
  return result;
}

export function startTodo(core: Core, todo: TodoSummary, session: Session) {
  todo.projectId ??= current(session);
  recordStart(core, todo, { deviceId: core.deviceId, sessionId: session.id,
    title: Array.from(session.title || todo.title).slice(0, 200).join(""), usedAt: Date.now() });
}

// 在调用方的 commitBatch 内记录。跨机开始不改变待办的项目。
export function recordStart(core: Core, todo: TodoSummary, session: WorkbenchSession) {
  const store = core.store.workbench;
  todo.status = "inProgress";
  delete todo.completedAt;
  todo.updatedAt = Date.now();
  store.used("todo", todo.id, session);
  todo.sessions = store.sessions("todo", todo.id);
  store.save(todo);
}

function card(core: Core, todo: TodoSummary, deviceId?: string): TodoCard {
  const p = !deviceId && todo.projectId && project(core, todo.projectId);
  return { ...(deviceId && { deviceId }), todoId: todo.id, title: todo.title, quadrant: todo.quadrant,
    ...(p && { project: { deviceId: core.deviceId, projectId: p.id, name: Array.from(p.name).slice(0, 200).join("") } }) };
}

export async function todoTool(core: Core, session: Session, name: string, args: object, signal: AbortSignal) {
  const { store } = core;
  const sessionId = session.id;
  const resolve = (id?: string | null) => id === "current" ? current(session) ?? null : id;
  if (name === "list_todos") {
    const { todoId, projectId, status, cursor } = args as { todoId?: string; projectId?: string; status?: TodoStatus; cursor?: string };
    const source = resourceSource(core, sessionId, "todo", todoId);
    if (todoId) return source ? (await useResource(core, source, { type: "GetTodo", todoId }, signal)).todo : store.workbench.get(todoId);
    const selected = resolve(projectId);
    if (selected && !project(core, selected)) fail("NotFound", "Unknown project");
    const page = store.workbench.list("", cursor, { projectId: selected, status });
    return { todos: page.todos.map(({ id, title, status, projectId, quadrant, dueDate }) =>
      ({ id, title, status, projectId, quadrant, dueDate })), nextCursor: page.nextCursor };
  }

  const base = { id: randomUUID(), turnId: core.runs.live.get(sessionId)?.active?.turn.id, status: "completed" as const };
  let todos: TodoSummary[];
  let item: TodosCreatedItem | TodoCompletedItem | undefined;
  if (name === "create_todos") {
    const inputs = (args as { todos: Omit<CreateTodo, "type" | "todoId">[] }).todos;
    todos = inputs.map(input => edit(core, { ...input, type: "CreateTodo", todoId: randomUUID(),
      projectId: resolve(input.projectId) ?? undefined }));
    const [first, ...rest] = todos.map(todo => card(core, todo));
    item = { ...base, type: "todosCreated", todos: [first!, ...rest] };
  } else if (name === "update_todo") {
    const input = args as Omit<UpdateTodo, "type">;
    const source = resourceSource(core, sessionId, "todo", input.todoId);
    const command = { ...input, type: "UpdateTodo" } as const;
    let todo: TodoSummary, previousStatus: TodoStatus;
    if (source) {
      if (input.projectId !== undefined || input.noteId !== undefined) {
        fail("InvalidArguments", "Cannot change projectId or noteId on a todo stored on another computer");
      }
      validate(command);
      const result = await useResource(core, source, command, signal);
      todo = result.todo;
      previousStatus = result.previousStatus!;
    } else {
      const before = store.workbench.get(input.todoId);
      todo = edit(core, { ...command, projectId: resolve(input.projectId) }, before);
      previousStatus = before.status;
    }
    if (todo.status === "completed" && previousStatus !== "completed") {
      item = { ...base, type: "todoCompleted", todo: card(core, todo, source?.deviceId), previousStatus };
    }
    if (source) {
      if (item) store.commit(sessionId, [{ type: "ItemAdded", item }]);
      return todo;
    }
    todos = [todo];
  } else fail("InvalidArguments", "Unknown todo tool");
  store.commitBatch(item ? [{ sessionId, drafts: [{ type: "ItemAdded", item }] }] : [], undefined, () => {
    for (const todo of todos) store.workbench.save(todo);
  });
  for (const todo of todos) notifyTodo(core, todo);
  return item?.type === "todosCreated" ? item.todos : todos[0];
}
