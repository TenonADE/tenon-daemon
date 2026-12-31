import { PassThrough } from "node:stream";
import { once } from "node:events";
import { mkdirSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { decodeMessage, type PluginToolArguments, type SharedCommand, type ResourceReferences, type TodoSummary } from "@tenonade/protocol";
import { encodePairingLink, parsePairingLink } from "@tenonade/protocol/connection";
import { startDaemon } from "../src/api/server.js";
import { Client } from "../src/api/client.js";
import { resourceHistory } from "../src/api/resource-history.js";
import { ArtifactUploads } from "../src/core/artifact-uploads.js";
import { call } from "../src/mcp/server.js";
import { requireFeatures } from "../src/peers/features.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, testCore } from "./helpers.js";
import { launch, phone, sparePort } from "./socket.js";

const toggle = { type: "SetPluginEnabled", pluginId: "workbench", enabled: true } as const;
const denied = (code: string) => ({ detail: { code } });
const get = { type: "GetTodo", todoId: "t" } as const;
const signal = new AbortController().signal;

async function link(from: Awaited<ReturnType<typeof launch>>, to: Awaited<ReturnType<typeof launch>>) {
  const lan = to.daemon.peers.lan.config;
  const port = lan.enabled ? lan.port : await sparePort();
  if (!lan.enabled) await to.client.request({ type: "SetLanEnabled", enabled: true, port });
  const { link } = await to.client.request({ type: "CreatePairingOffer" });
  const { peerId } = await from.client.request({ type: "PairPeer",
    link: encodePairingLink({ ...parsePairingLink(link), addresses: ["127.0.0.1:" + port] }) });
  return vi.waitFor(() => {
    const client = from.daemon.peers.client(peerId);
    expect(client?.features.resourceAccess).toBe(true);
    return client!;
  });
}

async function pair(reverse = false) {
  const a = await launch(), b = await launch();
  const { deviceId } = b.daemon.peers.lan.identity;
  await a.client.request({ type: "UpdateDevice", name: "来源" });
  const { peerId, deviceId: id, name } = a.daemon.peers.lan.identity;
  const source = { deviceId: id, name };
  const session = { deviceId, sessionId: "s", title: "讨论", usedAt: 123 };
  await a.client.request(toggle);
  await a.client.request({ type: "CreateTodo", todoId: "t", title: "检查", projectId: "work" });
  const connection = reverse ? await link(a, b) : await link(b, a);
  const use = (command: SharedCommand, abort = signal) => b.daemon.peers.resources!.call(peerId, command, abort);
  return { a, b, connection, use, peerId, session, source };
}

const read = { type: "ReadPeerWorkbench", tool: "list_todos", arguments: { todoId: "t" } } as const;

it.each([false, true])("单条连接双向读写，重复开始保留完成状态，反向连接 %s", async reverse => {
  const { a, b, use, session, source, peerId } = await pair(reverse);
  await expect(a.client.request(read)).rejects.toMatchObject(denied("PermissionDenied"));
  await expect(use({ ...read, arguments: { projectId: "current" } })).rejects.toMatchObject(denied("InvalidArguments"));
  await expect(use({ ...read, arguments: { unknown: true } })).rejects.toMatchObject(denied("InvalidArguments"));
  const start = { type: "StartTodo", todoId: "t", session } as const;
  const changed = once(a.client, "todo");
  expect(await use(start)).toMatchObject({ type: "TodoResult", todo: { title: "检查" } });
  expect(await changed).toMatchObject([{ todo: { status: "inProgress", projectId: "work", sessions: [session] } }]);
  await b.client.request(toggle);
  const { invoke } = await agent(b.files.socket, (await b.create()).id);
  for (const name of ["list_todos", "list_artifacts"]) {
    expect(await invoke(name, {})).toMatchObject({ computers: [source.name] });
  }
  await b.client.request({ type: "CreateTodo", todoId: "t", title: "本机" });
  expect(await invoke("list_todos", { computer: session.deviceId, todoId: "t" })).toMatchObject({ title: "本机" });
  expect(await invoke("list_todos", { computer: source.name })).toMatchObject({ todos: [{ id: "t" }] });
  expect(await invoke("list_todos", { computer: peerId, todoId: "t" })).toMatchObject({ status: "inProgress" });
  await invoke("update_todo", { computer: source.deviceId, todoId: "t", projectId: null, status: "completed" });
  expect(await use(start)).toMatchObject({ todo: { status: "completed", sessions: [session] } });
  expect(await a.client.request({ type: "UpdateTodo", todoId: "t", title: "改名" })).toMatchObject({ previousStatus: "completed" });
  await expect(invoke("list_todos", { computer: "unknown" })).rejects.toMatchObject({
    detail: { code: "PeerNotLinked", message: expect.stringContaining(source.name) },
  });
  await b.client.request({ type: "UpdateDevice", name: source.name });
  const ambiguous = invoke("list_todos", { computer: source.name });
  for (const id of [session.deviceId, source.deviceId]) await expect(ambiguous).rejects.toThrow(id);
  await a.client.request({ ...toggle, enabled: false });
  await expect(use(read)).rejects.toMatchObject(denied("PluginUnavailable"));
});

it("只有入站连接时能 @ 并回读无项目会话，不提供反向派活和项目管理", async () => {
  const { a, b, peerId, source } = await pair(true);
  await a.client.request({ ...toggle, enabled: false });
  expect(await b.client.request({ type: "ListRemoteProjects", linked: true })).toMatchObject({
    computers: [{ peerId, name: source.name, state: "online", projects: [] }],
  });
  expect(await b.client.request({ type: "ListRemoteProjects" })).toMatchObject({ computers: [] });
  expect(() => b.daemon.peers.online(peerId)).toThrow();
  const { id } = await a.client.request({ type: "CreateSession", runtimeId: a.runtime.id });
  await a.client.request({ type: "SendTurn", sessionId: id, text: "原对话" });
  const { id: sessionId } = await b.create();
  await b.client.request({ type: "SendTurn", sessionId, text: "wait", remoteReferences: [{ peerId, sessionId: id }] });
  await b.driver.ready.promise;
  const client = await Client.connect(b.files.socket, { sessionId });
  onTestFinished(() => client.close());
  expect(await call(client, sessionId, "session_reference", { sessionId: id })).toMatchObject({
    messages: [{ text: "原对话" }, { role: "assistant" }],
  });
  await expect(call(client, sessionId, "send_message", { sessionId: id, text: "不能发" })).rejects.toMatchObject(denied("ReadOnlySession"));
  for (const command of [{ type: "ResolveDelegationTarget" }, { type: "ListPeerProjects" }, { type: "ListRemoteRuntimes" }, { type: "DeleteTodo", todoId: "t" }]) {
    expect(decodeMessage({ type: "PeerCall", callId: "invalid", command })).toBeUndefined();
  }
});

it("不接受未知答复，反向超限报错，切换时等在途答复", async () => {
  const { a, use, connection } = await pair(true);
  await expect(connection.request({ type: "PeerReply", callId: "unknown", result: { type: "Ok" } }))
    .rejects.toMatchObject(denied("PermissionDenied"));
  const calls = vi.spyOn(a.daemon.peers.resources!.access, "execute");
  calls.mockResolvedValueOnce({ type: "Ok" });
  await expect(use(read)).rejects.toMatchObject(denied("InvalidResponse"));
  calls.mockResolvedValueOnce({ type: "PluginToolResult", text: "x".repeat(1024 * 1024) });
  await expect(use(read)).rejects.toMatchObject(denied("FrameTooLarge"));
  calls.mockClear();
  connection.once("peerCall", () => connection.retire());
  const closed = once(connection, "close");
  expect(await use({ type: "UpdateTodo", todoId: "t", status: "completed" })).toMatchObject({ previousStatus: "pending" });
  await closed;
  expect(calls).toHaveBeenCalledTimes(1);
});

it("反向取消后不收迟到的答复，发出后断线报结果不明，重连不重发", async () => {
  const { a, b, use, connection } = await pair(true);
  const abort = new AbortController();
  connection.once("peerCall", () => abort.abort());
  await expect(use(read, abort.signal)).rejects.toMatchObject(denied("Cancelled"));
  const calls = vi.spyOn(a.daemon.peers.resources!.access, "execute");
  connection.once("peerCall", () => connection.close());
  await expect(use({ type: "UpdateTodo", todoId: "t", status: "completed" })).rejects.toMatchObject({
    detail: { code: "TargetOffline", message: expect.stringContaining("outcome is unknown") },
  });
  const id = b.daemon.peers.lan.identity.peerId;
  await vi.waitFor(() => {
    const next = a.daemon.peers.client(id);
    expect(next && next !== connection).toBe(true);
  }, { timeout: 4000 });
  expect(await use(read)).toMatchObject({ text: expect.stringContaining("completed") });
  expect(calls.mock.calls.map(c => c[2].type)).toEqual(["UpdateTodo", "ReadPeerWorkbench"]);
});

it("daemon 间上传必须双向协商工作台和资源权限，只能向现有产物发布版本", async () => {
  const { a, connection } = await pair();
  const ids = { artifactId: "new", uploadId: "u" };
  const chunk = { type: "UploadArtifactFile", ...ids, path: "note.md", offset: 0, size: 1, data: "YQ==" } as const;
  for (const features of [{ unifiedWorkbench: true }, { resourceAccess: true }]) {
    expect(() => requireFeatures(chunk, features, undefined, true)).toThrow();
  }
  await a.client.request(chunk);
  await expect(connection.request(chunk)).rejects.toMatchObject(denied("NotFound"));
  const command = { type: "ImportArtifact", ...ids, title: "A", entry: "note.md" } as const;
  await expect(connection.request(command)).rejects.toMatchObject(denied("PermissionDenied"));
  await a.client.request(command);
  await a.client.request(chunk);
  await expect(connection.request({ type: "PublishArtifactVersion", ...ids, entry: "note.md" }))
    .rejects.toMatchObject(denied("InvalidArguments"));
});

it("反向分段发布产物，保留版本和归属，只通知 A，不在 A 写卡片", async () => {
  const { a, use, connection } = await pair(true);
  const { id: sessionId } = await a.create();
  await a.client.request({ type: "SendTurn", sessionId, text: "wait" });
  await a.driver.ready.promise;
  const agent = await Client.connect(a.files.socket, { sessionId });
  onTestFinished(() => agent.close());
  expect(agent.features.resourceAccess).toBe(false);
  writeFileSync(join(a.home, "index.html"), "v1");
  const initial = await call(agent, sessionId, "publish_artifact", { path: "index.html", title: "页面" });
  if (!("type" in initial) || initial.type !== "PluginToolResult") throw new Error("Expected artifact");
  const { artifactId } = JSON.parse(initial.text);
  const upload = { type: "UploadArtifactFile", artifactId, uploadId: "batch", path: "index.html", size: 2, offset: 0, data: "dg==" } as const;
  const publish = { type: "PublishArtifactVersion", artifactId, uploadId: "batch", entry: upload.path } as const;
  await expect(use({ ...upload, path: "../bad" })).rejects.toMatchObject(denied("InvalidArguments"));
  await use(upload);
  await expect(use(upload)).rejects.toMatchObject(denied("InvalidArguments"));
  await expect(use(publish)).rejects.toMatchObject(denied("InvalidArguments"));
  await use({ ...upload, offset: 1, data: "Mg==" });
  await use({ ...upload, path: "empty", size: 0, data: "" });
  const changed = once(a.client, "artifact");
  expect(await use(publish)).toMatchObject({ type: "ArtifactPublished",
    artifact: { latestVersion: 2, fileCount: 2, totalBytes: 2, title: "页面", sourceSessionId: sessionId } });
  expect(await changed).toMatchObject([{ artifact: { latestVersion: 2 } }]);
  await expect(use(publish)).rejects.toMatchObject(denied("InvalidArguments"));
  expect(await use({ type: "ReadPeerWorkbench", tool: "read_artifact", arguments: { artifactId, path: upload.path } }))
    .toMatchObject({ text: expect.stringContaining("v2") });
  const snapshot = await a.client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.items.filter(i => i.type === "artifact")).toHaveLength(1);
  const staged = () => readdirSync(a.files.artifacts).filter(name => name.startsWith(".upload-"));
  expect(staged()).toEqual([]);
  await use(upload);
  expect(staged()).toHaveLength(1);
  connection.close();
  await vi.waitFor(() => expect(staged()).toEqual([]));
});

it("按调用者、产物和批次隔离文件，限制单段、单文件、总量和数量", () => {
  const { core } = testCore(new FakeRuntime());
  const uploads = new ArtifactUploads(core);
  const closed = new AbortController();
  const base = { type: "UploadArtifactFile", artifactId: "a", uploadId: "u", path: "f", offset: 0, size: 2, data: "YQ==" } as const;
  const append = (changes = {}) => uploads.append("b", closed.signal, { ...base, ...changes });
  append();
  uploads.append("c", closed.signal, base);
  append({ artifactId: "b" });
  append({ uploadId: "v" });
  expect(() => append({ offset: 1, size: 3 })).toThrow("offset");
  expect(() => append({ size: 20 * 1024 * 1024 + 1 })).toThrow("too large");
  expect(() => append({ size: 600000, data: Buffer.alloc(524289).toString("base64") })).toThrow("too large");
  for (let i = 0; i < 3; i++) append({ path: "file" + i, size: 20 * 1024 * 1024 });
  expect(() => append({ path: "large", size: 5 * 1024 * 1024 })).toThrow("64 MiB");
  for (let i = 0; i < 252; i++) append({ path: "empty" + i, size: 0, data: "" });
  expect(() => append({ path: "more" })).toThrow("256");
  closed.abort();
  const root = join(core.runs.config, "..", "artifacts");
  expect(readdirSync(root)).toEqual([]);
  uploads.append("b", signal, base);
  expect(readdirSync(root)).toHaveLength(1);
  new ArtifactUploads(core);
  expect(readdirSync(root)).toEqual([]);
});

it("搬家保留对话和异机笔记，先按 ID 查重，旧端看不到异机关联", async () => {
  const { client, files } = await launch();
  await client.request(toggle);
  const old = await phone(files.socket, { unifiedWorkbench: true });
  const todo: TodoSummary = { id: "t", title: "检查", status: "completed", createdAt: 1, updatedAt: 3, completedAt: 3,
    sessions: [{ deviceId: "A", sessionId: "s", title: "记录", usedAt: 2 }], projectId: "work",
    artifact: { deviceId: "A", id: "note", title: "原件" } };
  const command = { type: "ImportTodo", todo } as const;
  const wrong = { ...command, todo: { ...todo, projectId: "missing" } };
  await expect(client.request(wrong)).rejects.toMatchObject(denied("NotFound"));
  expect(await client.request(command)).toEqual({ type: "TodoResult", todo });
  await client.request({ type: "SaveNote", artifactId: "note", markdown: "本机" });
  await client.request({ type: "DeleteArtifact", artifactId: "note" });
  expect(await client.request(get)).toEqual({ type: "TodoResult", todo });
  const changed = await client.request({ type: "UpdateTodo", todoId: "t", title: "新标题" });
  expect(await client.request(wrong)).toEqual({ type: "TodoResult", todo: changed.todo });
  expect(JSON.stringify(await old.call({ type: "ListTodos" }))).not.toContain("原件");
  expect(JSON.stringify(old.frames)).not.toContain("原件");
  await expect(old.call(get)).rejects.toThrow("PeerUnsupported");
});

it("跨机工作台要求两项能力，旧端补空文、过滤整张卡片并保留序号", () => {
  const source = { deviceId: "A", name: "来源" };
  const ref = { pluginId: "workbench", kind: "todo", id: "t", title: "检查" };
  const start = { ...ref, source, start: true };
  const command = read;
  expect(() => requireFeatures(command, {})).toThrow();
  const send = { type: "SendTurn", text: "", sessionId: "s", resourceReferences: [start] } as const;
  for (const features of [{ resourceAccess: true }, { unifiedWorkbench: true }]) {
    expect(() => requireFeatures(command, features)).toThrow();
    expect(() => requireFeatures({ type: "UpdateTodo", todoId: "t", artifactId: "a" }, features, undefined, true)).toThrow();
    expect(() => requireFeatures({ ...send, resourceReferences: [start] }, features)).toThrow();
    expect(() => requireFeatures(get, features)).toThrow();
  }
  requireFeatures(command, { resourceAccess: true, unifiedWorkbench: true });
  requireFeatures({ ...send, resourceReferences: [start] }, { resourceAccess: true, unifiedWorkbench: true });
  requireFeatures({ type: "ReadPeerSession", sessionId: "s" }, { remoteProjects: true });
  const base = { type: "StreamData", streamId: "live" } as const;
  const event = { type: "ItemAdded", sessionId: "s", seq: 4 } as const;
  const item = { id: "i", status: "completed", turnId: "turn" } as const;
  const message = resourceHistory({ ...base, event: { ...event, item: { ...item, type: "userMessage",
    text: "", resourceReferences: [start, ref] } } }, { unifiedWorkbench: true }, "B");
  expect(message).toMatchObject({ event: { item: { text: "检查", resourceReferences: [ref] } } });
  expect(JSON.stringify(message)).not.toContain("来源");
  const card = { deviceId: "A", todoId: "t", title: "检查" };
  const hidden = resourceHistory({ ...base, event: { ...event, item: { ...item, type: "todoCompleted", todo: card, previousStatus: "pending" } } },
    { resourceAccess: true }, "B");
  expect(decodeMessage(hidden)).toMatchObject({ event: { type: "unknown-event", seq: 4 } });
  const local = { ...card, deviceId: "B" };
  expect(resourceHistory({ ...base, event: { ...event, item: { ...item, type: "todosCreated", todos: [card, local] } } },
    { unifiedWorkbench: true }, "B")).toMatchObject({ event: { item: { todos: [local] } } });
});

async function agent(socket: string, sessionId: string) {
  const client = await Client.connect(socket, { sessionId });
  onTestFinished(() => client.close());
  const tools = async () => (await client.request({ type: "ListPlugins" })).plugins
    .find(p => p.manifest.id === "workbench")?.manifest.contributes.session?.tools?.map(t => t.name);
  const invoke = async (name: string, args: PluginToolArguments) =>
    JSON.parse((await client.request({ type: "CallPluginTool", name, arguments: args })).text);
  return { tools, invoke };
}

const ref = { pluginId: "workbench", kind: "todo", id: "t", title: "旧标题" };

it("工作台未开时从异机最新待办开始，完整工具、完成出卡，重启后仍能用", async () => {
  const { a, b, source } = await pair();
  const { id: sessionId } = await b.create();
  await a.client.request({ type: "SaveNote", artifactId: "n", title: "关联笔记", markdown: "笔记正文" });
  await a.client.request({ type: "UpdateTodo", todoId: "t", description: "补充说明", artifactId: "n", projectId: null });
  const resourceReferences: ResourceReferences = [{ ...ref, source, start: true }];
  const send = { type: "SendTurn", sessionId, text: "", resourceReferences } as const;
  const calls = vi.spyOn(b.daemon.peers.resources!, "call");
  // 原生端可能在消息保存前就来取工具。
  const early: unknown[] = [];
  const open = b.driver.startSession.bind(b.driver);
  vi.spyOn(b.driver, "startSession").mockImplementationOnce(async input => Object.assign(await open(input), {
    configure: async () => { early.push(await (await agent(b.files.socket, sessionId)).tools()); },
  }));
  const turn = await b.client.request(send, "begin");
  expect(early).toMatchObject([{ length: 6 }]);
  expect(await b.client.request(send, "begin")).toEqual(turn);
  expect(calls.mock.calls.map(c => c[1].type)).toEqual(["StartTodo"]);
  await vi.waitFor(() => expect(b.driver.turns).toHaveLength(1));
  const prompt = b.driver.turns[0]!;
  for (const s of ["检查", "补充说明", "关联笔记", "update_todo"]) expect(prompt.text).toContain(s);
  expect(prompt.text).toContain(source.name);
  expect(prompt.text).toContain('"computer":"' + source.deviceId + '"');
  expect(prompt.text).not.toContain("笔记正文");
  const { tools, invoke } = await agent(b.files.socket, sessionId);
  const registered = await tools();
  expect(registered).toHaveLength(6);
  const computer = source.deviceId;
  const todo = await invoke("list_todos", { computer, todoId: "t" });
  expect(todo).toMatchObject({ status: "inProgress", sessions: [{ sessionId }] });
  expect(todo.projectId).toBeUndefined();
  expect(await invoke("read_artifact", { computer, artifactId: "n", path: "note.md" })).toMatchObject({ text: "笔记正文" });
  await expect(invoke("list_todos", {})).rejects.toMatchObject(denied("PluginUnavailable"));
  await expect(invoke("create_todos", { todos: [{ title: "新建" }] })).rejects.toMatchObject(denied("PluginUnavailable"));
  await invoke("update_todo", { computer, todoId: "t", title: "验收" });
  for (let i = 0; i < 2; i++) await invoke("update_todo", { computer, todoId: "t", status: "completed" });
  expect((await a.client.request(get)).todo.status).toBe("completed");
  const snapshot = await b.client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.entities.find(e => e.type === "Session")).toMatchObject({ title: "检查" });
  expect(snapshot.items.filter(i => i.type === "todoCompleted")).toMatchObject([
    { previousStatus: "inProgress", todo: { deviceId: source.deviceId, todoId: "t", title: "验收" } },
  ]);
  const other = await agent(b.files.socket, (await b.create()).id);
  await expect(other.invoke("list_todos", { todoId: "t" })).rejects.toMatchObject(denied("PermissionDenied"));
  await b.daemon.close();
  const next = await startDaemon({ home: b.home, drivers: [b.driver] });
  onTestFinished(() => next.close());
  const client = await b.connect();
  await vi.waitFor(() => expect(next.peers.client(a.daemon.peers.lan.identity.peerId)?.features.resourceAccess).toBe(true), 4000);
  await client.request({ type: "SendTurn", sessionId, text: "wait" });
  const again = await agent(b.files.socket, sessionId);
  expect(await again.tools()).toEqual(registered);
  expect(await again.invoke("list_todos", { computer, todoId: "t" })).toMatchObject({ title: "验收", status: "completed" });
});

it("普通提及不预查，离线时拒收开始待办和关联笔记，缺工具的插话报忙", async () => {
  const { a, b, source, peerId } = await pair();
  const { id: sessionId } = await b.create();
  const path = bossPlugin();
  const { digest } = await b.client.request({ type: "InspectPlugin", path });
  await b.client.request({ type: "InstallPlugin", path, digest });
  await b.client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const main = await b.client.request({ type: "CreateSession", runtimeId: b.runtime.id, plugins: [{ pluginId: "boss" }] });
  const resourceReferences: ResourceReferences = [{ ...ref, source }];
  const message = { text: "提及", resourceReferences };
  const open = { type: "OpenTopic", sessionId: main.id, message } as const;
  const topic = await b.client.request(open, "topic");
  expect((await b.client.request(open, "topic")).id).toBe(topic.id);
  expect(await (await agent(b.files.socket, topic.id)).tools()).toContain("read_artifact");
  await a.daemon.close();
  await vi.waitFor(() => expect(b.daemon.peers.client(peerId)).toBeUndefined());
  const opened = b.driver.started.length;
  for (const resource of [{ ...ref, source, start: true }, { ...ref, source, kind: "artifact" }]) {
    await expect(b.client.request({ type: "SendTurn", sessionId, text: "做", resourceReferences: [resource] }))
      .rejects.toMatchObject(denied("TargetOffline"));
  }
  expect(b.driver.started).toHaveLength(opened);
  const snapshot = await b.client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.items.some(i => i.type === "userMessage")).toBe(false);
  await b.client.request({ type: "SendTurn", sessionId: topic.id, ...message });
  const turn = await b.client.request({ type: "SendTurn", sessionId, text: "wait" });
  await b.driver.ready.promise;
  await expect(b.client.request({ type: "SteerTurn", sessionId, turnId: turn.id, ...message })).rejects.toMatchObject(denied("TurnBusy"));
});

it("反向引用笔记不改变项目，更新保留来源，同种插话立即可用", async () => {
  const { a, b, source } = await pair(true);
  const { id: sessionId } = await b.create();
  const note = async (id: string) => {
    await a.client.request({ type: "SaveNote", artifactId: id, markdown: "🦊".repeat(16001) });
    return { ...ref, kind: "artifact", id, source };
  };
  const first = await note("first"), second = await note("second");
  await b.client.request({ type: "SendTurn", sessionId, text: "读文章", resourceReferences: [first] });
  const { tools, invoke } = await agent(b.files.socket, sessionId);
  expect(await tools()).toContain("read_artifact");
  const computer = source.name;
  expect(await invoke("list_artifacts", { computer })).toMatchObject({ artifacts: [{ id: second.id }, { id: first.id }] });
  const read = await invoke("read_artifact", { computer, artifactId: first.id, path: "note.md" });
  expect(read.text).toBe("🦊".repeat(16000));
  expect(read.nextOffset).toBe(16000);
  expect(await invoke("read_artifact", { computer, artifactId: first.id, path: "note.md", offset: read.nextOffset }))
    .toMatchObject({ text: "🦊", truncated: false });
  const url = "https://example.org/";
  await invoke("publish_artifact", { computer, artifactId: first.id, url, markdown: "Changed" });
  await invoke("publish_artifact", { computer, artifactId: first.id, markdown: "Changed again" });
  const detail = (await a.client.request({ type: "GetArtifact", artifactId: first.id })).artifact;
  expect(detail).toMatchObject({ url, latestVersion: 3, sessions: [{ sessionId, title: "读文章" }] });
  expect(detail.projectId).toBeUndefined();
  const turn = await b.client.request({ type: "SendTurn", sessionId, text: "wait" });
  await b.driver.ready.promise;
  await b.client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "下一篇", resourceReferences: [second] });
  expect((await a.client.request({ type: "GetArtifact", artifactId: second.id })).artifact.sessions).toMatchObject([{ sessionId }]);
});

it("异机产物用本机快照规则分段发新版，空文件、旧版本、截断和更新卡一致", async () => {
  const { a, b, source } = await pair();
  const owner = await agent(a.files.socket, (await a.create()).id);
  writeFileSync(join(a.home, "index.html"), "v1");
  const { artifactId } = await owner.invoke("publish_artifact", { path: "index.html", title: "原件" });
  const computer = source.deviceId;
  const { id: sessionId } = await b.create();
  await b.client.request({ type: "SendTurn", sessionId, text: "改页面",
    resourceReferences: [{ ...ref, kind: "artifact", id: artifactId, source }] });
  const { tools, invoke } = await agent(b.files.socket, sessionId);
  expect(await tools()).toContain("publish_artifact");
  expect(await invoke("list_artifacts", { computer })).toMatchObject({ artifacts: [{ id: artifactId }] });
  const dir = join(b.home, "site");
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), "新".repeat(180000));
  writeFileSync(join(dir, "empty"), "");
  writeFileSync(join(dir, ".hidden"), "skip");
  symlinkSync("../config.json", join(dir, "outside"));
  const calls = vi.spyOn(b.daemon.peers.resources!, "call");
  await expect(invoke("publish_artifact", { computer, path: "site", title: "新建" })).rejects.toMatchObject(denied("InvalidArguments"));
  await expect(invoke("publish_artifact", { computer, path: "site", artifactId })).rejects.toMatchObject(denied("PermissionDenied"));
  expect(calls).not.toHaveBeenCalled();
  await expect(invoke("read_artifact", { computer, artifactId, path: "../bad" })).rejects.toMatchObject(denied("InvalidArguments"));
  unlinkSync(join(dir, "outside"));
  const updated = await invoke("publish_artifact", { computer, path: "site", artifactId });
  expect(updated).toMatchObject({ artifactId, version: 2, title: "原件", fileCount: 2 });
  expect(calls.mock.calls.filter(c => c[1].type === "UploadArtifactFile")).toHaveLength(3);
  const get = { type: "GetArtifact", artifactId } as const;
  const { files } = (await a.client.request({ ...get, version: 2 })).artifact;
  expect(files).toHaveLength(2);
  expect(files?.[0]).not.toHaveProperty("sha256");
  await expect(a.client.request({ ...get, version: 3 })).rejects.toMatchObject(denied("NotFound"));
  const reads: PluginToolArguments[] = [{}, { version: 1 }, { path: "index.html" }, { path: "empty" }, { version: 1, path: "index.html" }];
  for (const args of reads) {
    const input = { artifactId, ...args };
    expect(await invoke("read_artifact", { computer, ...input })).toEqual(await owner.invoke("read_artifact", input));
  }
  const snapshot = await b.client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.items.filter(i => i.type === "artifact")).toMatchObject([{ ...updated, deviceId: source.deviceId, action: "updated" }]);
});

it("仅声明 resourceAccess 的旧端收不到反向工作台命令，仍能反向回看", async () => {
  const { daemon } = await launch();
  const resources = daemon.peers.resources!;
  const output = new PassThrough();
  const send = vi.fn();
  const sink = { output, send };
  resources.accept("old", sink, { resourceAccess: true });
  await expect(resources.call("old", read, signal)).rejects.toMatchObject(denied("PeerUnsupported"));
  expect(send).not.toHaveBeenCalled();
  const pending = resources.call("old", { type: "ReadPeerSession", sessionId: "s" }, signal);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "PeerCall", command: { type: "ReadPeerSession", sessionId: "s" } }));
  await resources.receive("old", sink, { type: "PeerReply", callId: send.mock.calls[0]![0].callId,
    result: { type: "CommandError", code: "NotFound", message: "Missing" } }, signal);
  await expect(pending).rejects.toMatchObject(denied("NotFound"));
  output.destroy();
});
