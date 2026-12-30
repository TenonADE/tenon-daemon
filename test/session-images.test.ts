import { DatabaseSync } from "node:sqlite";
import { hash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import type { ReadSessionImage, SessionImageData, SessionItem, ToolItem } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { fail } from "../src/core/errors.js";
import { imageReferences } from "../src/core/session-images.js";
import { clientFeatures, peerFeatures, requireFeatures } from "../src/peers/features.js";
import { launch, phone } from "./socket.js";
import { historicalImage } from "../src/runtime/codex/history.js";
import { imageVersion } from "../src/storage/image-version.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore, testProject } from "./helpers.js";

function picture() {
  const img = new PhotonImage(new Uint8Array(randomBytes(600 * 320 * 4)), 600, 320);
  const data = Buffer.from(img.get_bytes());
  img.free();
  return data;
}

async function setup(harness = "codex") {
  const project = testProject();
  const driver = Object.assign(new FakeRuntime(), { harness });
  const { call, store, create, core } = testCore(driver, project, join(tempHome(), "session-test.sqlite"));
  const { id: sessionId } = await create();
  const read = (options: Partial<ReadSessionImage>) => call({ type: "ReadSessionImage", sessionId, ...options }) as Promise<SessionImageData>;
  const nextTurn = async (id = sessionId) => {
    const turn = await call({ type: "SendTurn", sessionId: id, text: "ok" });
    if (turn.type !== "Turn") throw new Error("Expected turn");
    await vi.waitFor(() => expect(core.runs.live.get(id)?.active).toBeUndefined());
    return { sessionId: id, turnId: turn.id };
  };
  const add = async (path: string, extra: Partial<ToolItem> = {}) => {
    const { turnId } = await nextTurn();
    const item: ToolItem = { type: "tool", id: turnId + ":view", turnId, kind: "read", title: "image_view",
      locations: [{ path }], rawInput: path, imageVersion: imageVersion(path), status: "completed", content: [], ...extra };
    store.commit(sessionId, [{ type: "ItemAdded", item }]);
    return item;
  };
  const reply = (view: ToolItem, turn = { sessionId, turnId: view.turnId }) => {
    const id = randomUUID();
    store.commit(turn.sessionId, [{ type: "ItemAdded", item: { type: "agentMessage", id, turnId: turn.turnId,
      status: "completed", text: `![效果](${view.locations[0]!.path})` } }]);
    return id;
  };
  return { sessionId, root: project.path, read, add, reply, nextTurn, create, store, core };
}

it("只先传缩略图，原图按相同版本分块，拒绝文件替换、越界、伪装格式和超限尺寸", async () => {
  const { root, read } = await setup();
  const bytes = picture();
  const path = join(root, "图 1.png");
  writeFileSync(path, bytes);
  const thumb = await read({ path: "./图 1.png" });
  expect(thumb.size).toBeLessThan(512 * 1024);
  const preview = PhotonImage.new_from_byteslice(Buffer.from(thumb.data, "base64"));
  expect(preview.get_width()).toBe(340);
  expect(preview.get_height()).toBe(181);
  preview.free();
  const version = thumb.version;
  const first = await read({ path, version, offset: 0 });
  const last = await read({ path, version, offset: 512 * 1024 });
  expect(first.size).toBe(bytes.length);
  expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(last.data, "base64")]).equals(bytes)).toBe(true);
  await expect(read({ path, version, offset: bytes.length })).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  writeFileSync(path, "not an image");
  await expect(read({ path, version })).rejects.toMatchObject({ detail: { code: "ImageChanged" } });
  await expect(read({ path })).rejects.toMatchObject({ detail: { code: "InvalidImage" } });
  const large = bytes.subarray(0, 32);
  large.writeUInt32BE(500000, 16);
  writeFileSync(path, large);
  await expect(read({ path })).rejects.toMatchObject({ detail: { code: "ImageTooLarge" } });
});

it("目录外只认同一会话真实完成的 Codex 读图，拒绝普通路径、换图和链接跳转", async () => {
  const { root, read, add, create } = await setup();
  const path = join(tempHome(), "external.png");
  const bytes = picture();
  writeFileSync(path, bytes);
  const link = join(root, "redirect.png");
  symlinkSync(path, link);
  const denied = { detail: { code: "PermissionDenied" } };
  await expect(read({ path })).rejects.toMatchObject(denied);
  await expect(read({ path: link })).rejects.toMatchObject(denied);
  for (const item of [await add(path, { status: "failed" }), await add(path, { title: "Read" }), await add(link)]) {
    await expect(read({ itemId: item.id })).rejects.toMatchObject(denied);
  }
  const { id: itemId } = await add(path);
  await expect(read({ itemId, sessionId: (await create()).id })).rejects.toMatchObject(denied);
  const thumb = await read({ itemId });
  expect(thumb.size).toBeLessThan(bytes.length);
  writeFileSync(path, picture());
  await expect(read({ itemId })).rejects.toMatchObject({ detail: { code: "ImageChanged" } });
});

it("目录外预览只认回复前的读图记录，拒绝裸路径、其他会话及失败的读图", async () => {
  const { sessionId, store, read, add, reply, nextTurn, create, root } = await setup();
  const path = join(tempHome(), "shot.png");
  const bytes = picture();
  writeFileSync(path, bytes);
  const view = await add(path);
  const target = { path, replyId: reply(view) };
  const denied = { detail: { code: "PermissionDenied" } };
  await expect(read({ path })).rejects.toMatchObject(denied);
  const otherChat = await nextTurn((await create()).id);
  await expect(read({ sessionId: otherChat.sessionId, path, replyId: reply(view, otherChat) })).rejects.toMatchObject(denied);
  await expect(read({ path, replyId: view.id })).rejects.toMatchObject(denied);
  await expect(read({ ...target, path: relative(root, path) })).rejects.toMatchObject(denied);
  await expect(read({ ...target, path: join(tempHome(), "shot.png") })).rejects.toMatchObject(denied);
  const other = await add(path, { status: "failed" });
  await expect(read({ path, replyId: reply(other) })).rejects.toMatchObject(denied);

  // 更晚的同名截图不能改掉前一条回复的来源。
  store.commit(sessionId, [{ type: "ItemAdded", item: { ...view, id: view.id + "-later", imageVersion: "another" } }]);
  const { version } = await read(target);
  expect(version).toBe(hash("sha256", bytes));
  const first = await read({ ...target, version, offset: 0 });
  const last = await read({ ...target, version, offset: 512 * 1024 });
  expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(last.data, "base64")]).equals(bytes)).toBe(true);
  writeFileSync(path, picture());
  await expect(read(target)).rejects.toMatchObject({ detail: { code: "ImageChanged" } });
});

it("同一对话后续回复可复用目录外原图，同名新图只影响之后的回复", async () => {
  const { read, add, reply, nextTurn } = await setup();
  const path = join(tempHome(), "invitation-entry.png");
  const first = picture();
  writeFileSync(path, first);
  const view = await add(path);
  const target = { path, replyId: reply(view, await nextTurn()) };
  const { version } = await read(target);
  expect(version).toBe(hash("sha256", first));
  const head = await read({ ...target, version });
  const tail = await read({ ...target, version, offset: 512 * 1024 });
  expect(Buffer.concat([Buffer.from(head.data, "base64"), Buffer.from(tail.data, "base64")]).equals(first)).toBe(true);

  const second = picture();
  writeFileSync(path, second);
  const newer = await add(path);
  await expect(read(target)).rejects.toMatchObject({ detail: { code: "ImageChanged" } });
  expect((await read({ path, replyId: reply(newer, await nextTurn()) })).version).toBe(hash("sha256", second));
});

it("其他驱动只用读图工具明确返回的唯一图片，不能凭路径读盘", async () => {
  const { read, add, reply, nextTurn, core } = await setup("claude");
  const path = join(tempHome(), "private.png");
  writeFileSync(path, picture());
  const denied = { detail: { code: "PermissionDenied" } };
  await expect(read({ path, replyId: reply(await add(path)) })).rejects.toMatchObject(denied);
  const png = new PhotonImage(new Uint8Array([20, 80, 90, 255]), 1, 1);
  const data = Buffer.from(png.get_bytes()).toString("base64");
  png.free();
  const block = { type: "ref" as const, title: "shot", mimeType: "image/png", uri: "data:image/png;base64," + data };
  const view = await add(path, { title: "Read", content: [{ type: "markdown", text: "image" }, block] });
  const target = { path, replyId: reply(view) };
  const { version } = await read(target);
  expect((await read({ ...target, version })).data).toBe(data);
  const reused = { path, replyId: reply(view, await nextTurn()) };
  expect((await read({ ...reused, version })).data).toBe(data);
  const multiple = await add(path, { title: "Read", content: [block, block] });
  await expect(read({ path, replyId: reply(multiple) })).rejects.toMatchObject(denied);
  vi.spyOn(core.runs, "projectRoot").mockImplementation(() => fail("WorkspaceUnavailable", "archived"));
  expect((await read({ ...target, version })).data).toBe(data);
});

it("同轮读图成功后重试失败仍能用已保存的图，下一轮不能跳过失败记录", async () => {
  const { sessionId, read, add, reply, nextTurn, store } = await setup("claude");
  const path = join(tempHome(), "preview.png");
  const bytes = picture();
  const uri = "data:image/png;base64," + bytes.toString("base64");
  const view = await add(path, { title: "Read", content: [{ type: "ref", title: "preview", mimeType: "image/png", uri }] });
  store.commit(sessionId, [{ type: "ItemAdded", item: { ...view, id: view.id + "-retry", status: "failed", content: [] } }]);
  expect((await read({ path, replyId: reply(view) })).version).toBe(hash("sha256", bytes));
  await expect(read({ path, replyId: reply(view, await nextTurn()) })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
});

it("不接受其他驱动同名工具冒充 Codex，内嵌图在快照和事件中均只给引用", async () => {
  const { sessionId, read, add, store } = await setup("other");
  const path = join(tempHome(), "external.png");
  const png = new PhotonImage(new Uint8Array([20, 80, 90, 255]), 1, 1);
  const bytes = Buffer.from(png.get_bytes());
  png.free();
  writeFileSync(path, bytes);
  const uri = "data:image/png;base64," + bytes.toString("base64");
  const item = await add(path, { content: [{ type: "ref", mimeType: "image/png", uri, title: uri }] });
  await expect(read({ itemId: item.id })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  const check = (value: SessionItem) => expect(value).toMatchObject({ content: [{ uri: "tenon-image:0", title: "image" }] });
  const frame = imageReferences({ type: "StreamData", streamId: "s", event: { type: "ItemAdded", item, sessionId, seq: 2 } });
  if (frame.type !== "StreamData" || frame.event.type !== "ItemAdded") throw new Error("Wrong frame");
  check(frame.event.item);
  const reply = imageReferences({ type: "Response", requestId: "r", result: store.snapshot(sessionId) });
  if (reply.type !== "Response" || reply.result.type !== "Snapshot") throw new Error("Wrong response");
  check(reply.result.items.at(-1)!);
  const target = { itemId: item.id, contentIndex: 0 };
  const thumb = await read(target);
  expect((await read({ ...target, version: thumb.version })).data).toBe(bytes.toString("base64"));
});

function rollout(thread: string) {
  const root = tempHome();
  vi.stubEnv("CODEX_HOME", root);
  vi.stubEnv("CODEX_SQLITE_HOME", root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  mkdirSync(join(root, "sessions"));
  const path = join(root, "sessions", "rollout-test-" + thread + ".jsonl");
  const db = new DatabaseSync(join(root, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES (?, ?)").run(thread, path);
  db.close();
  return path;
}

async function savedReply({ inProject = false, returned }: { inProject?: boolean; returned?: Buffer } = {}) {
  const { sessionId, store, add, reply, nextTurn, read, root, core } = await setup();
  const path = join(inProject ? root : tempHome(), "图 1.png");
  const bytes = picture();
  writeFileSync(path, bytes);
  const view = await add(path);
  const target = { path, replyId: reply(view) };
  const thread = store.turnRun(sessionId, view.turnId)!.nativeSessionId;
  const image = { type: "ImageView", id: "view", path: pathToFileURL(path).href };
  const output = [{ type: "input_image", image_url: "data:image/png;base64," + (returned ?? bytes).toString("base64") }];
  writeFileSync(rollout(thread), [
    { type: "session_meta", payload: { id: thread } },
    { type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "shot" } },
    { type: "event_msg", payload: { type: "item_completed", thread_id: thread, item: image } },
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "shot", output } },
  ].map(row => JSON.stringify(row)).join("\n"));
  return { read, path, target, bytes, core, view, later: async () => ({ path, replyId: reply(view, await nextTurn()) }) };
}

it("缩略图和首段来自磁盘，临时文件清理或被覆盖后仍能按同一内容版本读原图", async () => {
  const { read, path, target, bytes, later } = await savedReply();
  const { version } = await read(target);
  const first = await read({ ...target, version, offset: 0 });
  renameSync(path, path + ".old");
  const last = await read({ ...target, version, offset: 512 * 1024 });
  expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(last.data, "base64")]).equals(bytes)).toBe(true);
  expect((await read(target)).version).toBe(version);
  writeFileSync(path, picture());
  expect((await read({ ...target, version })).data).toBe(first.data);
  const reused = await later();
  expect((await read({ ...reused, version })).data).toBe(first.data);
  await expect(read({ ...target, version: "different", offset: 512 * 1024 })).rejects.toMatchObject({ detail: { code: "ImageChanged" } });
});

it("原生工具返回的内容经过转换，不能把它拼进磁盘版本的后半段", async () => {
  const returned = picture();
  const { read, path, target } = await savedReply({ returned });
  const { version } = await read(target);
  renameSync(path, path + ".old");
  await expect(read({ ...target, version, offset: 512 * 1024 })).rejects.toMatchObject({ detail: { code: "ImageChanged" } });
  expect((await read(target)).version).toBe(hash("sha256", returned));
});

it("项目内的同名图片被覆盖，旧回复仍显示当轮读到的图，没有记录的路径照常预览", async () => {
  const { read, path, target, later } = await savedReply({ inProject: true });
  const { version } = await read(target);
  writeFileSync(path, picture());
  expect((await read(target)).version).toBe(version);
  expect((await read({ ...target, path: "./图 1.png" })).version).toBe(version);
  expect((await read({ path, replyId: "other" })).version).toBe((await read({ path })).version);
  expect((await read(await later())).version).toBe((await read({ path })).version);
});

it("归档后隔离工作区不在了，回复和原生工具详情仍能读取已保存的图片", async () => {
  const { read, target, core, view } = await savedReply();
  vi.spyOn(core.runs, "projectRoot").mockImplementation(() => fail("WorkspaceUnavailable", "archived"));
  const { version } = await read(target);
  expect((await read({ itemId: view.id })).version).toBe(version);
  await expect(read({ path: target.path })).rejects.toMatchObject({ detail: { code: "WorkspaceUnavailable" } });
});

it("旧 Codex 图片只按本机已登记线程、事件 ID、路径和对应的原生输出回读", async () => {
  const thread = randomUUID();
  const path = rollout(thread);
  const call = (call_id: string) => ({ type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id } });
  const image = (id: string) => ({ type: "event_msg", payload: { type: "item_completed", thread_id: thread,
    item: { type: "ImageView", id, path: "file:///tmp/" + id + ".png" } } });
  const result = (call_id: string, urls: string[]) => ({ type: "response_item", payload: { type: "custom_tool_call_output", call_id,
    output: urls.map(image_url => ({ type: "input_image", image_url })) } });
  const input = "data:image/png;base64,";
  writeFileSync(path, [{ type: "session_meta", payload: { id: thread } }, call("one"), image("first"), image("second"),
    result("one", [input + "YQ==", input + "Yg=="]), call("two"), image("third"), result("other", [input + "Yw=="])]
    .map(item => JSON.stringify(item)).join("\n"));
  const read = (id: string, file = id, native = thread) => historicalImage(native, id, "/tmp/" + file + ".png", new AbortController().signal);
  expect((await read("second"))?.toString()).toBe("b");
  expect(await read("first", "second")).toBeUndefined();
  expect(await read("first", "first", randomUUID())).toBeUndefined();
  expect(await read("third")).toBeUndefined();
});

it("大于事件上限的内嵌图写库前保存，历史消息仍能分段还原", async () => {
  const { read, add, store, sessionId } = await setup("claude");
  const bytes = Buffer.concat([picture(), Buffer.alloc(100_000)]);
  const uri = "data:image/png;base64," + bytes.toString("base64");
  const item = await add("work.png", { title: "Read", content: [{ type: "ref", uri, title: "work.png", mimeType: "image/png" }] });
  const saved = store.item(sessionId, item.id);
  expect(saved).toMatchObject({ content: [{ type: "ref", uri: expect.stringMatching(/^tenon-image:stored:/) }] });
  const target = { itemId: item.id, contentIndex: 0 };
  const { version } = await read(target);
  const first = await read({ ...target, version, offset: 0 });
  const last = await read({ ...target, version, offset: 512 * 1024 });
  expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(last.data, "base64")]).equals(bytes)).toBe(true);
});

it("整体替换父目录不能使旧文件继承目录外图片的授权", async () => {
  const { read, add } = await setup();
  const root = tempHome();
  for (const dir of ["old", "other"]) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, "same.png"), picture());
  }
  const { id: itemId } = await add(join(root, "old", "same.png"));
  renameSync(join(root, "old"), join(root, "previous"));
  renameSync(join(root, "other"), join(root, "old"));
  await expect(read({ itemId })).rejects.toMatchObject({ detail: { code: "ImageChanged" } });
});

it("MCP 不能协商用户取图能力", async () => {
  const { client, files, create } = await launch();
  const session = await create();
  const command = { type: "ReadSessionImage" as const, sessionId: session.id, path: "a.png" };
  expect(client.features.sessionImages).toBe(false);
  const mcp = await phone(files.socket, { sessionImages: true }, { sessionId: session.id });
  expect(mcp.features.sessionImages).toBe(false);
  await expect(mcp.call(command)).rejects.toThrow("PeerUnsupported");
});

it("远程委派与未协商的用户连接不能读图", () => {
  const command = { type: "ReadSessionImage" as const, sessionId: "s", path: "a.png" };
  expect(() => requireFeatures(command, peerFeatures)).toThrow();
  expect(() => requireFeatures(command, clientFeatures)).toThrow();
  expect(() => requireFeatures(command, { ...clientFeatures, sessionImages: true })).not.toThrow();
});
