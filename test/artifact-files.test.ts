import { once } from "node:events";
import { appendFileSync, mkdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactFileData, ReadArtifactFile } from "@tenonade/protocol";
import { generateKeyPair } from "@tenonade/protocol/connection";
import { expect, it, vi } from "vitest";
import { artifactMimeType } from "../src/core/artifact-files.js";
import { clientFeatures, peerFeatures, requireFeatures } from "../src/peers/features.js";
import { fakeRelay } from "./fake-relay.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, tempHome, testCore, testProject } from "./helpers.js";
import { secureClient } from "./secure-client.js";
import { launch, phone } from "./socket.js";

async function setup() {
  const project = testProject();
  const { call, create, store } = testCore(new FakeRuntime(), project);
  const session = await create();
  const read = (path: string, options: Partial<ReadArtifactFile> = {}) => call({
    type: "ReadArtifactFile", sessionId: session.id, source: "file", path, ...options,
  }) as Promise<ArtifactFileData>;
  return { root: project.path, read, session, store };
}

const denied = { detail: { code: "PermissionDenied" } };
const invalid = { detail: { code: "InvalidArguments" } };
const changed = { detail: { code: "FileChanged" } };

it("子会话沿用根会话目录，支持中文路径和空文件", async () => {
  const { root, read, session, store } = await setup();
  for (const [id, parentSessionId] of [["child", session.id], ["nested", "child"]] as const) {
    store.commit(id, [{ type: "SessionCreated", session: { ...session, id, projectId: "other", kind: "subagent",
      readOnly: true, canDelegate: false, parentSessionId, parentItemId: id + "-item" } }]);
  }
  mkdirSync(join(root, "页面"));
  const html = "<h1>你好</h1>";
  writeFileSync(join(root, "页面/index.HTML"), html);
  expect(await read("页面/index.HTML", { sessionId: "nested" })).toEqual({
    type: "ArtifactFileData", version: expect.any(String), mimeType: "text/html; charset=utf-8",
    size: Buffer.byteLength(html), offset: 0, data: Buffer.from(html).toString("base64"),
  });
  writeFileSync(join(root, "empty.css"), "");
  const empty = await read("empty.css");
  expect(empty).toMatchObject({ size: 0, offset: 0, data: "", mimeType: "text/css; charset=utf-8" });
  expect(await read("empty.css", { version: empty.version, offset: 0 })).toEqual(empty);
  await expect(read("empty.css", { version: empty.version, offset: 1 })).rejects.toMatchObject(invalid);
});

it("按同一版本续读 512 KiB 分片，拒绝越界和过期版本", async () => {
  const { root, read } = await setup();
  const offset = 512 * 1024;
  const bytes = Buffer.concat([Buffer.alloc(offset, 0xab), Buffer.from("tail")]);
  const path = "asset.bin";
  writeFileSync(join(root, path), bytes);
  const first = await read(path);
  const { version } = first;
  expect(first).toMatchObject({ size: bytes.length, offset: 0, mimeType: "application/octet-stream" });
  expect(Buffer.from(first.data, "base64").equals(bytes.subarray(0, offset))).toBe(true);
  expect(await read(path, { version, offset })).toEqual({ ...first, offset, data: bytes.subarray(offset).toString("base64") });
  for (const offset of [-1, 0.5, bytes.length, bytes.length + 1]) {
    await expect(read(path, { version, offset })).rejects.toMatchObject(invalid);
  }
  writeFileSync(join(root, path), "new");
  await expect(read(path, { version, offset })).rejects.toMatchObject(changed);
});

it("读取后文件被追加，不能返回旧版本分片", async () => {
  const { root, read } = await setup();
  const path = join(root, "data.json");
  writeFileSync(path, "{}");
  const probe = await open(path);
  const prototype: FileHandle = Object.getPrototypeOf(probe);
  await probe.close();
  const original = prototype.read;
  const spy = vi.spyOn(prototype, "read").mockImplementationOnce(async function (this: FileHandle, ...args) {
    const result = await Reflect.apply(original, this, args);
    appendFileSync(path, "\n");
    return result;
  });
  try {
    await expect(read("data.json")).rejects.toMatchObject(changed);
  } finally {
    spy.mockRestore();
  }
});

it("拒绝绝对路径、非法路径段、目录及越界链接，区分缺失和超限", async () => {
  const { root, read } = await setup();
  const outside = tempHome();
  writeFileSync(join(outside, "secret"), "secret");
  mkdirSync(join(root, "assets"));
  symlinkSync(outside, join(root, "assets/link"), "dir");
  for (const path of ["../secret", "a/../secret", "./x", "a/./x", "a\\b", "a\0b", join(root, "config.json"), "C:/file"]) {
    await expect(read(path)).rejects.toMatchObject(invalid);
  }
  await expect(read("assets/link/secret")).rejects.toMatchObject(denied);
  await expect(read("assets")).rejects.toMatchObject(denied);
  await expect(read("missing")).rejects.toMatchObject({ detail: { code: "NotFound" } });
  await expect(read("config.json", { sessionId: "missing" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  const path = join(root, "large");
  writeFileSync(path, "");
  truncateSync(path, 20 * 1024 * 1024 + 1);
  await expect(read("large")).rejects.toMatchObject({ detail: { code: "FileTooLarge" } });
});

it("按请求路径识别脚本、图片、字体、媒体与文档", () => {
  const types = {
    htm: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
    json: "application/json", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
    webp: "image/webp", gif: "image/gif", ico: "image/x-icon", avif: "image/avif",
    woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", otf: "font/otf",
    mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav",
    txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8",
  };
  for (const [ext, mime] of Object.entries(types)) expect(artifactMimeType("assets/file." + ext)).toBe(mime);
});

it("Domo 和话题默认读专属目录，指定项目只能读负责的项目", async () => {
  const { client, home, runtime } = await launch();
  const other = await client.request({ type: "AddProject", path: tempHome() });
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const main = await client.request({ type: "CreateSession", runtimeId: runtime.id, plugins: [{ pluginId: "boss", projectIds: ["work"] }] });
  const topic = await client.request({ type: "OpenTopic", sessionId: main.id });
  writeFileSync(join(home, "agents", main.id, "index.html"), "private");
  writeFileSync(join(home, "index.html"), "work");
  writeFileSync(join(other.path, "index.html"), "other");
  for (const sessionId of [main.id, topic.id]) {
    const command = { type: "ReadArtifactFile", sessionId, source: "file", path: "index.html" } as const;
    expect((await client.request(command)).data).toBe(Buffer.from("private").toString("base64"));
    expect((await client.request({ ...command, projectId: "work" })).data).toBe(Buffer.from("work").toString("base64"));
    await expect(client.request({ ...command, projectId: other.id })).rejects.toMatchObject(denied);
  }
});

it("基础中继、MCP、其他 daemon 和未协商的客户端不能读取", async () => {
  const relay = await fakeRelay((ws, count) => {
    if (count === 1) ws.send(JSON.stringify({ type: "registered", tier: "ordinary" }));
  });
  const { client, daemon, create, files } = await launch();
  const { id: sessionId } = await create();
  const command = { type: "ReadArtifactFile", sessionId, source: "file", path: "config.json" } as const;
  for (const features of [peerFeatures, {}]) expect(() => requireFeatures(command, features)).toThrow("Artifact files unavailable");
  const mcp = await phone(files.socket, { artifactFiles: true, unifiedWorkbench: true }, { sessionId });
  expect(mcp.features).toMatchObject({ artifactFiles: false, unifiedWorkbench: false, resourceAccess: false });
  await expect(mcp.call(command)).rejects.toThrow("PeerUnsupported");
  await client.request({ type: "SetRelay", enabled: true, full: false, url: relay.url });
  await vi.waitFor(async () => expect(await client.request({ type: "GetRelayStatus" })).toMatchObject({ state: "online" }));
  const { link } = await client.request({ type: "CreatePairingOffer" });
  const connected = once(relay.server, "connection");
  const [control] = relay.server.clients;
  control!.send(JSON.stringify({ type: "incoming", channel: "ordinary", connectionId: "a".repeat(43) }));
  const [socket] = await connected;
  const remote = await secureClient(socket, daemon.peers.lan.device, { pairingLink: link }, generateKeyPair().secretKey);
  expect(await remote.hello(clientFeatures)).toMatchObject({ relayTier: "ordinary", features: { artifactFiles: false, unifiedWorkbench: false, resourceAccess: false } });
  const artifactId = "art_example";
  const read = { type: "ReadArtifactFile", source: "artifact", artifactId, artifactVersion: 1, path: "index.html" } as const;
  for (const features of [{ unifiedWorkbench: true }, { artifactFiles: true }]) expect(() => requireFeatures(read, features)).toThrow();
  const imports = [
    { type: "UploadArtifactFile", artifactId, uploadId: "u", path: "note.md", offset: 0, size: 1, data: "YQ==" },
    { type: "ImportArtifact", artifactId, uploadId: "u", entry: "note.md", title: "A" },
  ] as const;
  for (const request of imports) await expect(mcp.call(request)).rejects.toThrow("PeerUnsupported");
  for (const request of [command, read, ...imports, { type: "ListTodos" }, { type: "ListArtifacts" }, { type: "GetArtifact", artifactId },
    { type: "DeleteArtifact", artifactId }] as const) {
    expect(await remote.call(request)).toMatchObject({ error: { code: "PeerUnsupported" } });
  }
});
