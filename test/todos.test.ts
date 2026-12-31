import { once } from "node:events";
import { expect, it, onTestFinished, vi } from "vitest";
import type { PluginToolArguments, ResourceReferences } from "@tenonade/protocol";
import { Client } from "../src/api/client.js";
import { peerFeatures, requireFeatures } from "../src/peers/features.js";
import { allowedNames } from "../src/runtime/tenon-tools.js";
import { maxFrameBytes } from "../src/wire.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, testCore } from "./helpers.js";
import { launch, phone } from "./socket.js";

const toggle = { type: "SetPluginEnabled", pluginId: "workbench", enabled: true } as const;
const todoId = "t1";
const createTodo = { type: "CreateTodo", todoId, title: "检查离线阅读", description: "断网后打开指南" } as const;
const update = { type: "UpdateTodo", todoId } as const;
const ref = { pluginId: "workbench", kind: "todo", id: todoId, title: createTodo.title };
const start: ResourceReferences = [{ ...ref, start: true }];
const denied = (code: string) => ({ detail: { code } });

async function setup() {
  const driver = new FakeRuntime();
  const env = testCore(driver);
  await env.core.plugins.setEnabled(toggle);
  return { ...env, driver };
}

it("离线重发先按 ID 查重，保留修改，完成时间只在进入完成时设置，支持显式清空", async () => {
  const { call, store } = await setup();
  const changed = vi.fn();
  store.lists.on("todos", changed);
  await expect(call({ ...createTodo, projectId: "missing" })).rejects.toMatchObject(denied("NotFound"));
  await expect(call({ ...createTodo, artifactId: "missing" })).rejects.toMatchObject(denied("NotFound"));
  vi.spyOn(store.workbench, "artifact").mockReturnValue({ id: "n1", title: "指南" });
  const initial = { ...createTodo, projectId: "work", artifactId: "n1", quadrant: "importantUrgent", dueDate: "2027-01-01" } as const;
  await call(initial, "create");
  await expect(call({ ...update, projectId: "missing" })).rejects.toMatchObject(denied("NotFound"));
  await call({ ...update, title: "已检查", status: "completed" }, "finish");
  const done = store.workbench.get(todoId);
  expect(done.completedAt).toBe(done.updatedAt);
  expect(await call(initial, "create")).toEqual({ type: "TodoResult", todo: done });
  expect(await call({ ...createTodo, projectId: "missing" })).toEqual({ type: "TodoResult", todo: done });
  expect(changed).toHaveBeenCalledTimes(2);
  await call({ ...update, description: null, projectId: null, quadrant: null, dueDate: null, artifactId: null });
  expect(store.workbench.get(todoId)).toEqual({ id: todoId, title: "已检查", status: "completed", sessions: [],
    createdAt: done.createdAt, updatedAt: expect.any(Number), completedAt: done.completedAt });
  await call({ ...update, status: "pending" });
  await call({ ...update, title: "已检查", status: "completed" }, "finish");
  expect(store.workbench.get(todoId)).not.toHaveProperty("completedAt");
  await call({ type: "DeleteTodo", todoId });
  expect(changed).toHaveBeenLastCalledWith({ type: "TodoUpdated", todoId });
  expect(store.workbench.find(todoId)).toBeUndefined();
});

it("按单帧字节和条数分页，跨页无遗漏，使用记录按电脑和会话去重并只留最近 128 条", async () => {
  const { store, call } = await setup();
  const db = store.workbench;
  for (let i = 0; i < 210; i++) db.save({ id: String(i), title: "事项", description: "中".repeat(4000),
    status: "pending", createdAt: 1, updatedAt: 1, sessions: [] });
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const requestId = "x".repeat(5000);
    const result = await call({ type: "ListTodos", cursor }, requestId);
    if (result.type !== "TodoList") throw new Error("Expected TodoList");
    expect(Buffer.byteLength(JSON.stringify({ type: "Response", requestId, result }))).toBeLessThanOrEqual(maxFrameBytes);
    expect(result.todos.length).toBeLessThanOrEqual(200);
    ids.push(...result.todos.map(t => t.id));
    cursor = result.nextCursor;
  } while (cursor);
  expect(new Set(ids).size).toBe(210);
  expect(ids).toHaveLength(210);
  for (let i = 0; i < 129; i++) db.used("todo", "1", { deviceId: "a", sessionId: String(i), title: "任务", usedAt: i });
  db.used("todo", "1", { deviceId: "a", sessionId: "1", title: "改名", usedAt: 130 });
  db.used("todo", "1", { deviceId: "b", sessionId: "1", title: "另一个", usedAt: 131 });
  expect(db.get("1").sessions).toHaveLength(128);
  expect(db.get("1").sessions.slice(0, 2).map(s => s.title)).toEqual(["另一个", "改名"]);
  expect(db.sessions("artifact", "1")).toEqual([]);
});

it("普通引用做成页面不启动待办，存笔记重试只创建一份且关联不改变状态", async () => {
  const { create, call, store } = await setup();
  const { id: sessionId } = await create();
  await call({ ...createTodo, projectId: "work" });
  await call({ type: "SendTurn", sessionId, text: "做成页面", resourceReferences: [ref] });
  expect(store.workbench.get(todoId)).toMatchObject({ status: "pending", sessions: [] });
  const note = { type: "SaveNote", artifactId: "note", title: createTodo.title, markdown: createTodo.description, projectId: "work" } as const;
  const saved = await call(note);
  expect(await call(note)).toEqual(saved);
  await call({ ...update, artifactId: note.artifactId });
  expect(store.workbench.get(todoId)).toMatchObject({ status: "pending", artifact: { id: "note", title: note.title } });
  expect(store.artifacts.detail("note")).toMatchObject({ projectId: "work", latestVersion: 1 });
});

it("开始做随轮次原子提交，失败回滚，重发和重读历史不重复改变待办", async () => {
  const { create, call, store, driver } = await setup();
  const { id: sessionId } = await create();
  vi.spyOn(store.workbench, "artifact").mockReturnValue({ id: "n1", title: "离线指南" });
  await call({ ...createTodo, artifactId: "n1" });
  const changed = vi.fn();
  store.lists.on("todos", changed);
  const command = { type: "SendTurn", sessionId, text: "", resourceReferences: start } as const;
  const seq = store.highWater(sessionId);
  vi.spyOn(store.workbench, "save").mockImplementationOnce(() => { throw new Error("Database full"); });
  await expect(call(command, "start")).rejects.toThrow("Database full");
  expect(store.highWater(sessionId)).toBe(seq);
  expect(store.workbench.get(todoId)).toMatchObject({ status: "pending", sessions: [] });
  expect(changed).not.toHaveBeenCalled();
  const result = await call(command, "start");
  expect(store.session(sessionId).title).toBe(createTodo.title);
  expect(store.workbench.get(todoId)).toMatchObject({ projectId: "work", status: "inProgress",
    sessions: [{ sessionId, title: createTodo.title, deviceId: "test" }] });
  expect(changed).toHaveBeenCalledTimes(1);
  await call({ ...update, status: "completed" });
  expect(await call(command, "start")).toEqual(result);
  expect(store.snapshot(sessionId).items.find(i => i.type === "userMessage")).toMatchObject({ text: "", resourceReferences: start });
  expect(changed).toHaveBeenCalledTimes(2);
  expect(store.workbench.get(todoId).status).toBe("completed");
  await vi.waitFor(() => expect(driver.turns).toHaveLength(1));
  for (const s of [createTodo.title, createTodo.description, "离线指南", "n1", "update_todo"]) expect(driver.turns[0]!.text).toContain(s);
});

it("普通提及只传元信息，未协商不能发送待办，产物共用同一能力", async () => {
  const { create, call, driver, store } = await setup();
  await call(createTodo);
  const { id: sessionId } = await create();
  const refs: ResourceReferences = [ref];
  const send = { type: "SendTurn", sessionId, text: "查看", resourceReferences: refs } as const;
  for (const features of [{}, { resourceAccess: true }]) {
    expect(() => requireFeatures(send, features)).toThrow("Workbench unavailable");
    expect(() => requireFeatures(createTodo, features)).toThrow("Workbench unavailable");
  }
  expect(() => requireFeatures({ type: "RemoteRunInput", runId: "run", input: { type: "send", turn: {
    type: "Turn", id: "turn", runId: "run", text: "", resourceReferences: start, config: {}, status: "running",
  } } }, { ...peerFeatures, unifiedWorkbench: false })).toThrow("Workbench unavailable");
  expect(() => requireFeatures({ ...send, resourceReferences: [{ ...ref, kind: "artifact" }] }, { resourceAccess: true }))
    .toThrow("Workbench unavailable");
  await call(send);
  await vi.waitFor(() => expect(driver.turns).toHaveLength(1));
  const text = driver.turns[0]!.text;
  expect(text).toContain("list_todos");
  expect(text).toContain(createTodo.title);
  expect(text).not.toContain(createTodo.description);
  expect(store.workbench.get(todoId)).toMatchObject({ sessions: [], status: "pending" });
});

it("移除项目保留待办及归属，可再清空项目", async () => {
  const { client } = await launch();
  await client.request(toggle);
  await client.request({ ...createTodo, projectId: "work" });
  await client.request({ type: "RemoveProject", projectId: "work" });
  expect((await client.request({ type: "ListTodos" })).todos).toMatchObject([{ id: todoId, projectId: "work" }]);
  expect((await client.request({ ...update, projectId: null })).todo.projectId).toBeUndefined();
});

it("话题首句无正文时保持全局，旧端快照和回放用标题，不会再次执行", async () => {
  const { client, files, runtime } = await launch();
  const old = await phone(files.socket, { resourceAccess: true });
  await client.request(toggle);
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const main = await client.request({ type: "CreateSession", runtimeId: runtime.id, plugins: [{ pluginId: "boss" }] });
  await client.request(createTodo);
  const open = { type: "OpenTopic", sessionId: main.id, message: { text: "", resourceReferences: start } } as const;
  const { id: sessionId } = await client.request(open, "open");
  expect((await client.request(open, "open")).id).toBe(sessionId);
  const todo = (await client.request({ type: "ListTodos" })).todos[0]!;
  expect(todo).toMatchObject({ status: "inProgress", sessions: [{ sessionId }] });
  expect(todo.projectId).toBeUndefined();
  const snapshot = await old.call({ type: "GetSnapshot", sessionId });
  if (snapshot.type !== "Snapshot") throw new Error("Expected snapshot");
  const user = snapshot.items.find(i => i.type === "userMessage");
  expect(user?.text).toBe(createTodo.title);
  expect(user?.resourceReferences).toBeUndefined();
  expect(snapshot.entities.find(e => e.type === "Turn")?.resourceReferences).toBeUndefined();
  const sub = await old.call({ type: "Subscribe", sessionId, cursor: 1 });
  if (sub.type !== "Subscribed") throw new Error("Expected subscription");
  old.send({ type: "Credit", streamId: sub.streamId, credit: 20 });
  await vi.waitFor(() => expect(old.frames.some(f => f.type === "StreamData" && f.event.type === "ItemAdded" &&
    f.event.item.type === "userMessage" && !f.event.item.resourceReferences && f.event.item.text === createTodo.title)).toBe(true));
  expect(old.frames.some(f => f.type === "TodoUpdated")).toBe(false);
  expect((await client.request({ type: "ListTodos" })).todos).toEqual([todo]);
});

it("开关、MCP 权限、批量原子写入、筛选、完成卡片和通知", async () => {
  const { client, create, files, driver } = await launch();
  const opened = vi.spyOn(driver, "startSession");
  expect(client.features.unifiedWorkbench).toBe(true);
  await expect(client.request(createTodo)).rejects.toMatchObject(denied("PluginUnavailable"));
  await client.request(toggle);
  const { id: sessionId } = await create();
  const names = ["create_todos", "list_todos", "update_todo"];
  expect(allowedNames(opened.mock.calls[0]![0].tenonTools)).toEqual(expect.arrayContaining(names));
  const mcp = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => mcp.close());
  expect(mcp.features.unifiedWorkbench).toBe(false);
  await expect(mcp.request(createTodo)).rejects.toMatchObject(denied("PeerUnsupported"));
  const tool = async (name: string, args: PluginToolArguments) =>
    JSON.parse((await mcp.request({ type: "CallPluginTool", name, arguments: args })).text);
  await expect(tool("create_todos", { todos: [{ title: "A" }, { title: "B", projectId: "missing" }] })).rejects.toMatchObject(denied("NotFound"));
  expect((await client.request({ type: "ListTodos" })).todos).toEqual([]);
  await expect(tool("create_todos", { todos: [{ title: "A", sessionId: "forged" }] })).rejects.toMatchObject(denied("InvalidArguments"));
  const added = once(client, "todo");
  const cards = await tool("create_todos", { todos: [{ title: "A", description: "body", projectId: "current" }, { title: "B" }] });
  expect(cards).toMatchObject([{ title: "A", project: { projectId: "work" } }, { title: "B" }]);
  const id = cards[0].todoId;
  expect(await added).toMatchObject([{ type: "TodoUpdated", todoId: id, todo: { status: "pending" } }]);
  expect((await tool("list_todos", { projectId: "work" })).todos).toMatchObject([{ id }]);
  expect(await tool("list_todos", { todoId: id })).toMatchObject({ description: "body" });
  await tool("update_todo", { todoId: id, status: "inProgress" });
  await tool("update_todo", { todoId: id, status: "completed" });
  await tool("update_todo", { todoId: id, status: "completed" });
  expect((await tool("list_todos", {})).todos).toMatchObject([{ title: "B" }]);
  expect((await tool("list_todos", { status: "completed" })).todos).toMatchObject([{ id }]);
  const { items } = await client.request({ type: "GetSnapshot", sessionId });
  expect(items.filter(i => i.type === "todosCreated" || i.type === "todoCompleted")).toMatchObject([
    { type: "todosCreated", todos: cards }, { type: "todoCompleted", previousStatus: "inProgress", todo: cards[0] },
  ]);
  await client.request({ ...toggle, enabled: false });
  await expect(tool("list_todos", {})).rejects.toMatchObject(denied("PermissionDenied"));
  await expect(client.request({ type: "ListTodos" })).rejects.toMatchObject(denied("PluginUnavailable"));
});
