import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttachmentUpload, Command } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { clientFeatures, requireFeatures } from "../src/peers/features.js";
import type { RuntimeSession } from "../src/runtime/driver.js";
import { untilAbort } from "../src/runtime/stdio.js";
import { Store } from "../src/storage/store.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore, testProject } from "./helpers.js";
import { launch } from "./socket.js";

const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), randomBytes(100)]);
const chunk = 512 * 1024;

function setup(imageInput = true) {
  const driver = new FakeRuntime();
  driver.capabilities.imageInput = imageInput;
  const project = testProject();
  const database = join(project.path, "tenon.db");
  const context = testCore(driver, project, database);
  const { call } = context;
  const put = (attachmentId: string, name: string, content: Buffer, offset = 0, end = offset + chunk) =>
    call({ type: "UploadAttachment", attachmentId, name, size: content.length, offset,
      data: content.subarray(offset, end).toString("base64") }) as Promise<AttachmentUpload>;
  async function upload(name: string, content: Buffer) {
    const id = randomUUID();
    let result = await put(id, name, content);
    while (!result.attachment) result = await put(id, name, content, result.received);
    return result.attachment;
  }
  const path = (id: string, name: string) => join(project.path, "attachments", id, name);
  return { ...context, driver, database, root: join(project.path, "attachments"), put, upload, path };
}

it("20 MiB 文件分段上传，重发和续传不重复写入，回读逐字节相同", async () => {
  const { put, call, path } = setup();
  const content = randomBytes(20 * 1024 * 1024);
  const id = randomUUID();
  expect(await put(id, "a.bin", content)).toEqual({ type: "AttachmentUpload", received: chunk });
  expect(await put(id, "a.bin", content)).toEqual({ type: "AttachmentUpload", received: chunk });
  await expect(put(id, "a.bin", content, chunk * 3)).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  let result = await put(id, "a.bin", content);
  while (!result.attachment) result = await put(id, "a.bin", content, result.received);
  expect(result.attachment).toEqual({ id, name: "a.bin", mimeType: "application/octet-stream", size: content.length });
  expect(await put(id, "a.bin", content)).toEqual(result);
  expect(statSync(path(id, "a.bin")).mode & 0o077).toBe(0);
  const parts: Buffer[] = [];
  for (let offset = 0; offset < content.length;) {
    const part = await call({ type: "ReadAttachment", attachmentId: id, offset });
    if (part.type !== "AttachmentData") throw new Error("Expected data");
    parts.push(Buffer.from(part.data, "base64"));
    offset += parts.at(-1)!.length;
  }
  expect(Buffer.concat(parts).equals(content)).toBe(true);
});

it("按内容识别类型，文件名去掉目录和换行并限制长度", async () => {
  const { upload, path, root } = setup();
  for (const [name, content, mimeType] of [
    ["a.txt", png, "image/png"], ["b.jpg", Buffer.from("\xff\xd8\xff\xe0", "latin1"), "image/jpeg"],
    ["c", Buffer.from("GIF89a"), "image/gif"], ["d", Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"), "image/webp"],
    ["e", Buffer.from("%PDF-1.7"), "application/pdf"], ["f.png", Buffer.from("a" + "中".repeat(5000)), "text/plain"],
    ["g", Buffer.from([0xe4, 0xb8]), "application/octet-stream"], ["h", Buffer.alloc(0), "text/plain"],
  ] as const) expect(await upload(name, content)).toMatchObject({ name, mimeType, size: content.length });
  for (const [name, safe] of [["../../etc/passwd", "passwd"], ["C:\\x\\截图.png", "截图.png"], ["..", "attachment"], ["a\nb].txt", "a b].txt"]]) {
    const saved = await upload(name!, png);
    expect(saved.name).toBe(safe);
    expect(existsSync(path(saved.id, safe!))).toBe(true);
  }
  const long = await upload("长".repeat(300) + ".png", png);
  expect(Buffer.byteLength(long.name)).toBeLessThanOrEqual(220);
  expect(long.name.endsWith(".png")).toBe(true);
  expect(existsSync(join(root, "..", "etc"))).toBe(false);
});

it("只发图片也能开始一轮，模型收到图片和路径，时间线只留附件", async () => {
  const { create, call, store, driver, upload, path } = setup();
  const { id: sessionId } = await create();
  const image = await upload("shot.png", png);
  const note = await upload("note.txt", Buffer.from("hello"));
  const huge = await upload("huge.png", Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]));
  await call({ type: "SendTurn", sessionId, text: "", attachments: [image.id, note.id, huge.id] });
  await vi.waitFor(() => expect(driver.turns).toHaveLength(1));
  const lines = [image, note, huge].map(a => `[Attached: ${a.name}, saved at ${path(a.id, a.name)}]`).join("\n");
  expect(driver.turns[0]).toMatchObject({ text: lines, images: [{ path: path(image.id, "shot.png"), mimeType: "image/png" }] });
  const [message] = store.snapshot(sessionId).items;
  expect(message).toMatchObject({ type: "userMessage", text: "", attachments: [image, note, huge] });
  expect([...store.work.messages(sessionId)][0]!.message).toMatchObject({ role: "user", text: lines });
});

it("插话带附件，Agent 不支持图片时只给路径", async () => {
  const { create, call, store, driver, upload, path } = setup(false);
  const { id: sessionId } = await create();
  const open = vi.spyOn(driver, "startSession");
  const { id: other } = await create();
  const steer = vi.spyOn(Object.getPrototypeOf(await open.mock.results[0]!.value), "steerTurn");
  const image = await upload("shot.png", png);
  const line = `[Attached: shot.png, saved at ${path(image.id, "shot.png")}]`;
  await call({ type: "SendTurn", sessionId: other, text: "look", attachments: [image.id] });
  await vi.waitFor(() => expect(driver.turns).toHaveLength(1));
  expect(driver.turns[0]).toMatchObject({ text: line + "\n\nlook", images: undefined });
  const turn = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await driver.ready.promise;
  await call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "more", attachments: [image.id] });
  expect(steer).toHaveBeenLastCalledWith(turn.id, line + "\n\nmore", expect.anything(), undefined);
  expect(store.snapshot(sessionId).items).toContainEqual(expect.objectContaining({ type: "userMessage", text: "more", attachments: [image] }));
});

it("带附件的插话在原生确认前断开 socket，重连接续同一条命令", async () => {
  const { client, driver, create, connect } = await launch();
  const open = vi.spyOn(driver, "startSession");
  const { id: sessionId } = await create();
  const native: RuntimeSession = await open.mock.results[0]!.value;
  const confirm = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  const submit = vi.spyOn(native, "steerTurn").mockImplementation(async (_turn, _text, signal) => {
    received.resolve();
    await untilAbort(confirm.promise, signal);
  });
  const attachmentId = randomUUID();
  const { attachment } = await client.request({ type: "UploadAttachment", attachmentId, name: "a", size: 1, offset: 0, data: "YQ==" });
  const turn = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await driver.ready.promise;
  const command = { type: "SteerTurn", sessionId, turnId: turn.id, text: "", attachments: [attachmentId] } satisfies Command;
  const requestId = randomUUID();
  const lost = expect(client.request(command, requestId)).rejects.toThrow(/disconnect/i);
  await received.promise;
  client.close();
  await lost;
  const next = await connect();
  const retry = next.request(command, requestId);
  // 同一连接上后发的读请求已返回，说明重试已抵达。
  await next.request({ type: "GetSnapshot", sessionId });
  confirm.resolve();
  expect(await retry).toEqual({ type: "Ok" });
  expect(await next.request(command, requestId)).toEqual({ type: "Ok" });
  expect(submit).toHaveBeenCalledOnce();
  const snapshot = await next.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.items.filter(i => i.type === "userMessage")).toMatchObject([{ text: "wait" }, { text: "", attachments: [attachment] }]);
});

it("未传完或已丢失的附件整条拒绝，不产生轮次", async () => {
  const { create, call, driver, put, upload, path, store } = setup();
  const { id: sessionId } = await create();
  const partial = randomUUID();
  await put(partial, "a.bin", randomBytes(chunk * 2));
  const lost = await upload("a.txt", Buffer.from("a"));
  rmSync(path(lost.id, "a.txt"));
  for (const id of [partial, lost.id, randomUUID()]) {
    await expect(call({ type: "SendTurn", sessionId, text: "one", attachments: [id] }))
      .rejects.toMatchObject({ detail: { code: "AttachmentNotFound" } });
  }
  expect(driver.turns).toHaveLength(0);
  expect(store.snapshot(sessionId).items).toEqual([]);
});

it("重启时清理过期未发送的附件，保留已发送、近期和无关文件", async () => {
  const { create, call, driver, put, upload, root, path, core, database } = setup();
  const { id: sessionId } = await create();
  const sent = await upload("sent.png", png);
  const stale = await upload("stale.png", png);
  const recent = await upload("recent.png", png);
  const partial = randomUUID();
  await put(partial, "a.bin", randomBytes(chunk * 2));
  await call({ type: "SendTurn", sessionId, text: "one", attachments: [sent.id] });
  await vi.waitFor(() => expect(driver.turns).toHaveLength(1));
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  const foreign = join(root, "keep.txt");
  writeFileSync(foreign, "keep");
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  for (const name of [sent.id, stale.id, partial + ".part", "keep.txt"]) utimesSync(join(root, name), old, old);
  await core.close();
  const next = new Store(database);
  try {
    next.recover();
    expect(next.attachments.resolve([sent.id, recent.id])).toEqual([sent, recent]);
    expect(() => next.attachments.resolve([stale.id])).toThrow();
  } finally {
    next.close();
  }
  expect(existsSync(path(sent.id, "sent.png")) && existsSync(foreign)).toBe(true);
  expect(existsSync(join(root, stale.id)) || existsSync(join(root, partial + ".part"))).toBe(false);
});

it("分叉和引用回放附件的名字与路径", async () => {
  const { create, call, driver, core, upload, path, store } = setup();
  const { id: sessionId } = await create();
  const image = await upload("shot.png", png);
  const turn = await call({ type: "SendTurn", sessionId, text: "look", attachments: [image.id] });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await vi.waitFor(() => expect(driver.turns).toHaveLength(1));
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  const fork = await call({ type: "ForkSession", sessionId, at: { kind: "turn", id: turn.id } });
  if (fork.type !== "Session") throw new Error("Expected session");
  const text = `look\n\n[Attached: shot.png, saved at ${path(image.id, "shot.png")}]`;
  expect([...store.work.messages(fork.id)][0]!.message.text).toBe(text);
});

it("CLI 发送附件，会话 MCP 和旧端不能使用", async () => {
  const { client, driver, files, runtime, home } = await launch();
  const session = await client.request({ type: "CreateSession", runtimeId: runtime.id, projectId: "work", delegationTools: false });
  const file = join(tempHome(), "note.txt");
  writeFileSync(file, "hello");
  await useCli(home)("send", session.id, "read", "--attach", file);
  await vi.waitFor(() => expect(driver.turns).toHaveLength(1));
  const saved = /saved at (.+)\]\n\nread$/.exec(driver.turns[0]!.text)![1]!;
  expect(saved.startsWith(join(files.data, "attachments"))).toBe(true);
  expect(readFileSync(saved, "utf8")).toBe("hello");

  const attachmentId = saved.split("/").at(-2)!;
  const mcp = await Client.connect(files.socket, { sessionId: session.id });
  onTestFinished(() => mcp.close());
  for (const command of [
    { type: "ReadAttachment", attachmentId }, { type: "UploadAttachment", attachmentId, name: "a", size: 0, offset: 0, data: "" },
  ] as const) await expect(mcp.request(command)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  const commands: Command[] = [{ type: "ReadAttachment", attachmentId },
    { type: "SendTurn", sessionId: "s", text: "", attachments: [attachmentId] }];
  for (const command of commands) {
    expect(() => requireFeatures(command, { ...clientFeatures, attachments: false })).toThrow();
    expect(() => requireFeatures(command, clientFeatures)).not.toThrow();
  }
});
