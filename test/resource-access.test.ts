import { once } from "node:events";
import { mkdirSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { decodeMessage, type PluginToolArguments, type ResourceCommand, type ResourceKind, type ResourceReferences, type TodoSummary } from "@tenonade/protocol";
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
  const deviceId = b.daemon.peers.lan.device.id;
  const origin = a.daemon.peers.lan.device;
  const session = { deviceId, sessionId: "s", title: "讨论", usedAt: 123 };
  const grant = async (kind: ResourceKind, id: string) =>
    (await a.client.request({ type: "GrantResource", kind, id, deviceId })).source;
  await a.client.request(toggle);
  await a.client.request({ type: "CreateTodo", todoId: "t", title: "检查", projectId: "work" });
  await expect(grant("todo", "t")).rejects.toMatchObject(denied("PeerNotLinked"));
  const connection = reverse ? await link(a, b) : await link(b, a);
  const source = await grant("todo", "t");
  expect(source).toMatchObject({ deviceId: origin.id, name: origin.name });
  const use = (command: ResourceCommand, token = source.grant, abort = signal) =>
    b.daemon.peers.resources!.use(source.deviceId, token, command, abort);
  return { a, b, connection, use, grant, session, source };
}

it("正向只允许获得授权的电脑读写原件，重复开始不覆盖后来的完成状态", async () => {
  const { a, b, use, grant, session, source } = await pair();
  await expect(grant("note", "missing")).rejects.toMatchObject(denied("NotFound"));
  await expect(a.client.request({ type: "UseResource", command: get, grant: source.grant }))
    .rejects.toMatchObject(denied("PermissionDenied"));
  await expect(use({ ...get, todoId: "other" })).rejects.toMatchObject(denied("PermissionDenied"));
  await expect(use({ type: "UpdateTodo", todoId: "t", projectId: null })).rejects.toMatchObject(denied("PermissionDenied"));
  const other = await launch();
  await link(other, a);
  await expect(other.daemon.peers.resources!.use(source.deviceId, source.grant, get, signal))
    .rejects.toMatchObject(denied("PermissionDenied"));
  const start = { type: "StartTodo", todoId: "t", session } as const;
  await expect(use({ ...start, session: { ...session, deviceId: source.deviceId } })).rejects.toMatchObject(denied("PermissionDenied"));
  const changed = once(a.client, "todo");
  expect(await use(start)).toEqual({ type: "Ok" });
  expect(await changed).toMatchObject([{ todo: { status: "inProgress", projectId: "work", sessions: [session] } }]);
  expect(await use({ type: "UpdateTodo", todoId: "t", status: "completed" }))
    .toMatchObject({ previousStatus: "inProgress", todo: { status: "completed" } });
  await use(start);
  const todo = await use(get);
  expect(todo).toMatchObject({ todo: { status: "completed", sessions: [session] } });
  expect(await a.client.request(get)).toEqual(todo);
  await expect(b.client.request(get)).rejects.toMatchObject(denied("PluginUnavailable"));
  await a.client.request({ ...toggle, enabled: false });
  await expect(use(get)).rejects.toMatchObject(denied("PluginUnavailable"));
  await expect(grant("todo", "t")).rejects.toMatchObject(denied("PluginUnavailable"));
  await a.client.request(toggle);
  await a.client.request({ type: "DeleteTodo", todoId: "t" });
  await expect(use(get)).rejects.toMatchObject(denied("NotFound"));
});

it("仅有反向连接时关联笔记，不接受伪造来源，切换时等在途答复", async () => {
  const { a, use, grant, session, connection } = await pair(true);
  await a.client.request({ type: "SaveNote", noteId: "n", markdown: "正文" });
  const { grant: token } = await grant("note", "n");
  const project = { deviceId: session.deviceId, projectId: "p", name: "项目" };
  const note = { type: "UseNote", noteId: "n", session, project } as const;
  await expect(use({ ...note, project: { ...project, deviceId: "wrong" } }, token)).rejects.toMatchObject(denied("PermissionDenied"));
  await expect(use(get, token)).rejects.toMatchObject(denied("PermissionDenied"));
  await use(note, token);
  await use(note, token);
  expect(await use({ type: "GetNote", noteId: "n" }, token)).toMatchObject({ note: { markdown: "正文", projects: [project], sessions: [session] } });
  await expect(connection.request({ type: "ResourceReply", callId: "unknown", data: { type: "ResourceResult", result: { type: "Ok" } } }))
    .rejects.toMatchObject(denied("PermissionDenied"));
  const version = { version: 1, entry: "a".repeat(4096), fileCount: 1, totalBytes: 1, createdAt: 1 };
  const calls = vi.spyOn(a.daemon.peers.resources!.access, "execute");
  calls.mockResolvedValueOnce({ type: "ResourceResult", result: { type: "ArtifactDetailResult", artifact: {
    id: "a", title: "页面", kind: "html", latestVersion: 256, updatedAt: 1, ...version, versions: Array(256).fill(version),
  } } });
  await expect(use({ type: "GetArtifact", artifactId: "a" })).rejects.toMatchObject(denied("FrameTooLarge"));
  calls.mockClear();
  connection.once("resourceCall", () => connection.retire());
  const closed = once(connection, "close");
  expect(await use({ type: "UpdateTodo", todoId: "t", status: "completed" })).toMatchObject({ previousStatus: "pending" });
  await closed;
  expect(calls).toHaveBeenCalledTimes(1);
});

it("反向取消后不收迟到的答复，发出后断线报结果不明，重连不重发", async () => {
  const { a, b, use, connection } = await pair(true);
  const abort = new AbortController();
  connection.once("resourceCall", () => abort.abort());
  await expect(use(get, undefined, abort.signal)).rejects.toMatchObject(denied("Cancelled"));
  const calls = vi.spyOn(a.daemon.peers.resources!.access, "execute");
  connection.once("resourceCall", () => connection.close());
  await expect(use({ type: "UpdateTodo", todoId: "t", status: "completed" })).rejects.toMatchObject({
    detail: { code: "TargetOffline", message: expect.stringContaining("outcome is unknown") },
  });
  const id = b.daemon.peers.lan.identity.peerId;
  await vi.waitFor(() => {
    const next = a.daemon.peers.client(id);
    expect(next && next !== connection).toBe(true);
  }, { timeout: 4000 });
  expect(await use(get)).toMatchObject({ todo: { status: "completed" } });
  expect(calls.mock.calls.map(c => c[3].command.type)).toEqual(["UpdateTodo", "GetTodo"]);
});

it("反向分段发布产物，保留版本和归属，只通知 A，不在 A 写卡片", async () => {
  const { a, use, grant, connection } = await pair(true);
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
  const { grant: token } = await grant("artifact", artifactId);
  const upload = { type: "UploadArtifactFile", artifactId, uploadId: "batch", path: "index.html", size: 2, offset: 0, data: "dg==" } as const;
  const publish = { type: "PublishArtifactVersion", artifactId, uploadId: "batch", entry: upload.path } as const;
  await expect(use({ ...upload, path: "../bad" }, token)).rejects.toMatchObject(denied("InvalidArguments"));
  await use(upload, token);
  await expect(use(upload, token)).rejects.toMatchObject(denied("InvalidArguments"));
  await expect(use(publish, token)).rejects.toMatchObject(denied("InvalidArguments"));
  await use({ ...upload, offset: 1, data: "Mg==" }, token);
  await use({ ...upload, path: "empty", size: 0, data: "" }, token);
  const changed = once(a.client, "artifact");
  expect(await use(publish, token)).toMatchObject({ type: "ArtifactPublished",
    artifact: { latestVersion: 2, fileCount: 2, totalBytes: 2, title: "页面", sourceSessionId: sessionId } });
  expect(await changed).toMatchObject([{ artifact: { latestVersion: 2 } }]);
  await expect(use(publish, token)).rejects.toMatchObject(denied("InvalidArguments"));
  expect(await use({ type: "ReadArtifactFile", artifactId, artifactVersion: 2, path: upload.path, source: "artifact" }, token))
    .toMatchObject({ data: "djI=" });
  const snapshot = await a.client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.items.filter(i => i.type === "artifact")).toHaveLength(1);
  const staged = () => readdirSync(a.files.artifacts).filter(name => name.startsWith(".upload-"));
  expect(staged()).toEqual([]);
  await use(upload, token);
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
  const old = await phone(files.socket, { workbench: true });
  const todo: TodoSummary = { id: "t", title: "检查", status: "completed", createdAt: 1, updatedAt: 3, completedAt: 3,
    sessions: [{ deviceId: "A", sessionId: "s", title: "记录", usedAt: 2 }], projectId: "work",
    note: { deviceId: "A", id: "note", title: "原件" } };
  const command = { type: "ImportTodo", todo } as const;
  const wrong = { ...command, todo: { ...todo, projectId: "missing" } };
  await expect(client.request(wrong)).rejects.toMatchObject(denied("NotFound"));
  expect(await client.request(command)).toEqual({ type: "TodoResult", todo });
  await client.request({ type: "SaveNote", noteId: "note", markdown: "本机" });
  await client.request({ type: "DeleteNote", noteId: "note" });
  expect(await client.request(get)).toEqual({ type: "TodoResult", todo });
  const changed = await client.request({ type: "UpdateTodo", todoId: "t", title: "新标题" });
  expect(await client.request(wrong)).toEqual(changed);
  expect(JSON.stringify(await old.call({ type: "ListTodos" }))).not.toContain("原件");
  expect(JSON.stringify(old.frames)).not.toContain("原件");
  await expect(old.call(get)).rejects.toThrow("PeerUnsupported");
});

it("协商只要求 resourceAccess，旧端补空文、过滤整张卡片并保留序号", () => {
  const source = { deviceId: "A", name: "来源", grant: "secret" };
  const ref = { pluginId: "workbench", kind: "todo", id: "t", title: "检查" };
  const start = { ...ref, source, start: true };
  const command = { type: "UseResource", command: get, grant: source.grant } as const;
  expect(() => requireFeatures(command, {})).toThrow();
  requireFeatures(command, { resourceAccess: true });
  requireFeatures({ type: "SendTurn", text: "", sessionId: "s", resourceReferences: [start] }, { resourceAccess: true });
  const base = { type: "StreamData", streamId: "live" } as const;
  const event = { type: "ItemAdded", sessionId: "s", seq: 4 } as const;
  const item = { id: "i", status: "completed", turnId: "turn" } as const;
  const message = resourceHistory({ ...base, event: { ...event, item: { ...item, type: "userMessage",
    text: "", resourceReferences: [start, ref] } } }, { workbench: true }, "B");
  expect(message).toMatchObject({ event: { item: { text: "检查", resourceReferences: [ref] } } });
  expect(JSON.stringify(message)).not.toContain("secret");
  const card = { deviceId: "A", todoId: "t", title: "检查" };
  const hidden = resourceHistory({ ...base, event: { ...event, item: { ...item, type: "todoCompleted", todo: card, previousStatus: "pending" } } },
    { workbench: true }, "B");
  expect(decodeMessage(hidden)).toMatchObject({ event: { type: "unknown-event", seq: 4 } });
  const local = { ...card, deviceId: "B" };
  expect(resourceHistory({ ...base, event: { ...event, item: { ...item, type: "todosCreated", todos: [card, local] } } },
    { workbench: true }, "B")).toMatchObject({ event: { item: { todos: [local] } } });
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

it("工作台未开时从异机最新待办开始，按条读写、完成出卡，重启仍能用且不外借", async () => {
  const { a, b, source } = await pair();
  const { id: sessionId } = await b.create();
  await a.client.request({ type: "SaveNote", noteId: "n", title: "关联笔记", markdown: "不可借此读取" });
  await a.client.request({ type: "UpdateTodo", todoId: "t", description: "补充说明", noteId: "n", projectId: null });
  const resourceReferences: ResourceReferences = [{ ...ref, source, start: true }];
  const send = { type: "SendTurn", sessionId, text: "", resourceReferences } as const;
  const calls = vi.spyOn(b.daemon.peers.resources!, "use");
  const turn = await b.client.request(send, "begin");
  expect(await b.client.request(send, "begin")).toEqual(turn);
  expect(calls.mock.calls.map(c => c[2].type)).toEqual(["GetTodo", "StartTodo"]);
  await vi.waitFor(() => expect(b.driver.turns).toHaveLength(1));
  const prompt = b.driver.turns[0]!;
  for (const s of ["检查", "补充说明", "关联笔记", "update_todo"]) expect(prompt.text).toContain(s);
  expect(JSON.stringify(prompt)).not.toContain(source.grant);
  expect(prompt.text).not.toContain("不可借此读取");
  const { tools, invoke } = await agent(b.files.socket, sessionId);
  expect(await tools()).toEqual(["list_todos", "update_todo"]);
  const todo = await invoke("list_todos", { todoId: "t" });
  expect(todo).toMatchObject({ status: "inProgress", sessions: [{ sessionId, title: "检查" }] });
  expect(todo.projectId).toBeUndefined();
  const before = calls.mock.calls.length;
  const deniedReads: PluginToolArguments[] = [{}, { todoId: "other" }];
  for (const args of deniedReads) {
    await expect(invoke("list_todos", args)).rejects.toMatchObject(denied("PermissionDenied"));
  }
  await expect(invoke("read_note", { noteId: "n" })).rejects.toMatchObject(denied("PermissionDenied"));
  await expect(invoke("create_todos", { todos: [{ title: "新建" }] })).rejects.toMatchObject(denied("PermissionDenied"));
  const invalid: PluginToolArguments[] = [{ projectId: null }, { noteId: "n" }, { dueDate: "2026-02-30" }, { title: " " }];
  for (const fields of invalid) {
    await expect(invoke("update_todo", { todoId: "t", ...fields })).rejects.toMatchObject(denied("InvalidArguments"));
  }
  expect(calls).toHaveBeenCalledTimes(before);
  await invoke("update_todo", { todoId: "t", title: "验收" });
  for (let i = 0; i < 2; i++) await invoke("update_todo", { todoId: "t", status: "completed" });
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
  expect(await again.tools()).toEqual(["list_todos", "update_todo"]);
  expect(await again.invoke("list_todos", { todoId: "t" })).toMatchObject({ title: "验收", status: "completed" });
});

it("本机开启优先同 ID，关闭立即只认本对话引用，原件关闭时不重试", async () => {
  const { a, b, source } = await pair();
  await b.client.request(toggle);
  await b.client.request({ type: "CreateTodo", todoId: "t", title: "本机" });
  const { id: sessionId } = await b.create();
  const { tools, invoke } = await agent(b.files.socket, sessionId);
  const all = await tools();
  const calls = vi.spyOn(b.daemon.peers.resources!, "use");
  const send = { type: "SendTurn", sessionId, text: "检查" } as const;
  await expect(b.client.request({ ...send, resourceReferences: [
    { ...ref, source, start: true }, { ...ref, source, id: "wrong" },
  ] })).rejects.toMatchObject(denied("PermissionDenied"));
  expect((await a.client.request(get)).todo.status).toBe("pending");
  await b.client.request({ ...send, resourceReferences: [{ ...ref, source }] });
  expect(await tools()).toEqual(all);
  expect(await invoke("list_todos", { todoId: "t" })).toMatchObject({ title: "本机" });
  await b.client.request({ ...toggle, enabled: false });
  expect(await tools()).toEqual(["list_todos", "update_todo"]);
  expect(await invoke("list_todos", { todoId: "t" })).toMatchObject({ title: "检查" });
  await expect(b.client.request({ ...send, resourceReferences: [ref] })).rejects.toMatchObject(denied("PluginUnavailable"));
  await a.client.request({ ...toggle, enabled: false });
  calls.mockClear();
  await expect(invoke("list_todos", { todoId: "t" })).rejects.toMatchObject(denied("PluginUnavailable"));
  expect(calls).toHaveBeenCalledTimes(1);
});

it("离线拒绝整条消息和话题，换工具不留 Run，插话缺工具先报忙", async () => {
  const { a, b, source } = await pair();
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
  expect(await (await agent(b.files.socket, topic.id)).tools()).toEqual(["list_todos", "update_todo"]);
  await a.daemon.close();
  const snapshot = () => b.client.request({ type: "GetSnapshot", sessionId });
  const before = await snapshot();
  await expect(b.client.request({ type: "SendTurn", sessionId, ...message })).rejects.toMatchObject(denied("TargetOffline"));
  expect(await snapshot()).toEqual(before);
  const sessions = () => b.client.request({ type: "ListSessions" });
  const list = await sessions();
  await expect(b.client.request(open)).rejects.toMatchObject(denied("TargetOffline"));
  expect(await sessions()).toEqual(list);
  const turn = await b.client.request({ type: "SendTurn", sessionId, text: "wait" });
  await b.driver.ready.promise;
  await expect(b.client.request({ type: "SteerTurn", sessionId, turnId: turn.id, ...message })).rejects.toMatchObject(denied("TurnBusy"));
});

it("反向引用笔记仅首句带项目，按字符续读，同种插话立即可用", async () => {
  const { a, b, grant } = await pair(true);
  const { id: sessionId } = await b.create();
  const note = async (id: string) => {
    await a.client.request({ type: "SaveNote", noteId: id, markdown: "🦊".repeat(16001) });
    return { ...ref, kind: "note", id, source: await grant("note", id) };
  };
  const first = await note("first"), second = await note("second");
  await b.client.request({ type: "SendTurn", sessionId, text: "读文章", resourceReferences: [first] });
  const { tools, invoke } = await agent(b.files.socket, sessionId);
  expect(await tools()).toEqual(["read_note"]);
  const read = await invoke("read_note", { noteId: first.id });
  expect(read.warning).toContain("External content");
  expect(read.nextOffset).toBe(16000);
  expect(await invoke("read_note", { noteId: first.id, offset: read.nextOffset })).toMatchObject({ markdown: "🦊" });
  expect((await a.client.request({ type: "GetNote", noteId: first.id })).note)
    .toMatchObject({ projects: [{ deviceId: b.daemon.peers.lan.device.id, projectId: "work" }], sessions: [{ title: "读文章" }] });
  const turn = await b.client.request({ type: "SendTurn", sessionId, text: "wait" });
  await b.driver.ready.promise;
  await b.client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "下一篇", resourceReferences: [second] });
  expect(await invoke("read_note", { noteId: second.id, offset: 16000 })).toMatchObject({ markdown: "🦊" });
  expect((await a.client.request({ type: "GetNote", noteId: second.id })).note.projects).toEqual([]);
});

it("异机产物用本机快照规则分段发新版，空文件、旧版本、截断和更新卡一致", async () => {
  const { a, b, grant } = await pair();
  const owner = await agent(a.files.socket, (await a.create()).id);
  writeFileSync(join(a.home, "index.html"), "v1");
  const { artifactId } = await owner.invoke("publish_artifact", { path: "index.html", title: "原件" });
  const source = await grant("artifact", artifactId);
  const { id: sessionId } = await b.create();
  await b.client.request({ type: "SendTurn", sessionId, text: "改页面",
    resourceReferences: [{ ...ref, kind: "artifact", id: artifactId, source }] });
  const { tools, invoke } = await agent(b.files.socket, sessionId);
  expect(await tools()).toEqual(["publish_artifact", "read_artifact"]);
  const dir = join(b.home, "site");
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), "新".repeat(180000));
  writeFileSync(join(dir, "empty"), "");
  writeFileSync(join(dir, ".hidden"), "skip");
  symlinkSync("../config.json", join(dir, "outside"));
  const calls = vi.spyOn(b.daemon.peers.resources!, "use");
  await expect(invoke("publish_artifact", { path: "site", title: "新建" })).rejects.toMatchObject(denied("PermissionDenied"));
  await expect(invoke("publish_artifact", { path: "site", artifactId })).rejects.toMatchObject(denied("PermissionDenied"));
  await expect(invoke("read_artifact", { artifactId, path: "../bad" })).rejects.toMatchObject(denied("InvalidArguments"));
  expect(calls).not.toHaveBeenCalled();
  unlinkSync(join(dir, "outside"));
  const updated = await invoke("publish_artifact", { path: "site", artifactId });
  expect(updated).toMatchObject({ artifactId, version: 2, title: "原件", fileCount: 2 });
  expect(calls.mock.calls.filter(c => c[2].type === "UploadArtifactFile")).toHaveLength(3);
  const get = { type: "GetArtifact", artifactId } as const;
  const { files } = (await a.client.request({ ...get, version: 2 })).artifact;
  expect(files).toHaveLength(2);
  expect(files?.[0]).not.toHaveProperty("sha256");
  await expect(a.client.request({ ...get, version: 3 })).rejects.toMatchObject(denied("NotFound"));
  const reads: PluginToolArguments[] = [{}, { version: 1 }, { path: "index.html" }, { path: "empty" }, { version: 1, path: "index.html" }];
  for (const args of reads) {
    const input = { artifactId, ...args };
    expect(await invoke("read_artifact", input)).toEqual(await owner.invoke("read_artifact", input));
  }
  const snapshot = await b.client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.items.filter(i => i.type === "artifact")).toMatchObject([{ ...updated, deviceId: source.deviceId, action: "updated" }]);
});

it("授权只取本对话用户最近一次引用，忽略来信、插件、提议首句和自动消息", async () => {
  const { store, create, core } = testCore(new FakeRuntime());
  const { id } = await create();
  const turn = await core.request({ type: "Request", requestId: "begin",
    command: { type: "SendTurn", sessionId: id, text: "wait" } }, signal);
  if (turn.type !== "Turn") throw new Error("Expected turn");
  const add = (grant: string, fields = {}) => {
    const source = { deviceId: "a", name: "电脑", grant };
    const resourceReferences: ResourceReferences = [{ ...ref, source }];
    store.commit(id, [{ type: "ItemAdded", item: {
      type: "userMessage", id: grant, turnId: turn.id, text: "内容", status: "completed", resourceReferences, ...fields,
    } }]);
  };
  add("agent");
  store.work.markAgent(id, "agent");
  add("plugin", { origin: { kind: "plugin", pluginId: "p" } });
  add("session", { origin: { kind: "session", sessionId: "other" } });
  add("topic", { replyFrom: "parent" });
  add("auto", { text: '<tenon-event kind="x">' });
  expect(store.work.resourceKinds(id)).toEqual([]);
  expect(store.work.resourceSource(id, "todo", ref.id)).toBeUndefined();
  add("old");
  add("new");
  expect(store.work.resourceSource(id, "todo", ref.id)?.grant).toBe("new");
  expect(core.runs.pluginTools(store.session(id)).map(m => m.id)).toEqual(["workbench"]);
});
