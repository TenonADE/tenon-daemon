import { hash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactFileData, ResourceReferences } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { publishArtifact } from "../src/core/artifacts.js";
import { call } from "../src/mcp/server.js";
import { allowedNames } from "../src/runtime/tenon-tools.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, tempHome, testCore, testProject } from "./helpers.js";
import { launch, phone } from "./socket.js";

const toggle = { type: "SetPluginEnabled", pluginId: "workbench", enabled: true } as const;
const names = ["publish_artifact", "list_artifacts", "read_artifact"];
const required = (code: string) => ({ detail: { code } });

async function setup() {
  const project = testProject();
  const { core, call, create, store } = testCore(new FakeRuntime(), project);
  await core.plugins.setEnabled(toggle);
  const sessionId = (await create()).id;
  const publish = (path: string, options: { title?: string; entry?: string; artifactId?: string; projectId?: string } = {}) =>
    publishArtifact(core, { sessionId, path, ...options });
  const root = join(project.path, "artifacts");
  return { publish, call, store, sessionId, work: project.path, root, blobs: join(root, "blobs") };
}

it("单文件与画布版本共享 blob，删除只回收所有版本均未引用的内容", async () => {
  const { publish, call, store, sessionId, work, root, blobs } = await setup();
  const dir = join(work, "page");
  mkdirSync(dir);
  writeFileSync(join(dir, "home.htm"), "v1");
  const first = await publish(join(dir, "home.htm"), { title: "Page", projectId: "work" });
  const { artifactId } = first;
  expect(first).toEqual({ artifactId, version: 1, title: "Page", kind: "html", entry: "home.htm", fileCount: 1, totalBytes: 2 });
  const other = await publish("page/home.htm", { title: "Shared" });
  writeFileSync(join(dir, "home.htm"), "v2");
  const canvas = JSON.stringify({ version: 1, pages: [{ title: "首页", path: "home.htm" }] });
  writeFileSync(join(dir, "canvas.json"), canvas);
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git/config"), "skip");
  symlinkSync("gone", join(dir, "broken"));
  const next = await publish("page", { entry: "canvas.json", artifactId, title: "Canvas" });
  expect(next).toEqual({ ...first, entry: "canvas.json", title: "Canvas", kind: "canvas", version: 2, fileCount: 2,
    totalBytes: Buffer.byteLength(canvas) + 2 });
  const sha = hash("sha256", "v1");
  expect(readdirSync(blobs)).toHaveLength(3);
  expect(statSync(join(blobs, sha)).mode & 0o777).toBe(0o600);
  const manifests = join(root, "manifests", artifactId);
  expect(JSON.parse(readFileSync(join(manifests, "v1.json"), "utf8"))).toEqual({
    entry: "home.htm", files: [{ path: "home.htm", sha256: sha, size: 2, mimeType: "text/html; charset=utf-8" }], totalBytes: 2,
  });
  expect(await call({ type: "ListArtifacts", projectId: "work", sessionId, query: "CAN", limit: 1 }))
    .toMatchObject({ artifacts: [{ id: artifactId, latestVersion: 2, title: "Canvas", sourceSessionId: sessionId }] });
  expect(await call({ type: "ListArtifacts", projectId: "other" })).toMatchObject({ artifacts: [] });
  expect(await call({ type: "GetArtifact", artifactId })).toMatchObject({ artifact: {
    versions: [{ version: 2, fileCount: 2 }, { version: 1, fileCount: 1 }],
  } });
  await call({ type: "DeleteArtifact", artifactId: other.artifactId });
  expect(readdirSync(blobs)).toHaveLength(3);
  expect(await call({ type: "ReadArtifactFile", source: "artifact", artifactId, artifactVersion: 1, path: "home.htm" }))
    .toMatchObject({ version: sha, data: Buffer.from("v1").toString("base64") });
  await call({ type: "DeleteArtifact", artifactId });
  expect(existsSync(manifests)).toBe(false);
  expect(readdirSync(blobs)).toEqual([]);
  expect(() => store.artifacts.get(artifactId)).toThrow("Unknown artifact");
});

it("发布画布时校验编码、页面字段和本次快照中的路径与坐标", async () => {
  const { publish, work } = await setup();
  const dir = join(work, "site");
  mkdirSync(dir);
  writeFileSync(join(dir, "a.html"), "A");
  writeFileSync(join(dir, "b.htm"), "B");
  const entry = "canvas.json";
  const first = { title: "A", path: "a.html" };
  const second = { title: "B", path: "b.htm" };
  const manifest = (...pages: object[]) => JSON.stringify({ version: 1, pages });
  const invalid = async (data: string | Buffer, message: RegExp) => {
    writeFileSync(join(dir, entry), data);
    await expect(publish("site", { title: "Canvas", entry })).rejects.toMatchObject({
      detail: { code: "InvalidArguments", message: expect.stringMatching(message) },
    });
  };
  await invalid("{", /UTF-8 JSON/);
  const bytes = Buffer.from(manifest(first));
  bytes[bytes.indexOf("A")] = 0xff;
  await invalid(bytes, /UTF-8 JSON/);
  await invalid(manifest(first, { ...second, width: 159 }), /page 2\.width.*160/);
  await invalid(manifest(first, { ...second, extra: true }), /page 2.*remove.*extra/);
  await invalid(manifest(first, { ...second, path: "missing.html" }), /page 2\.path.*file/);
  await invalid(manifest(first, first), /page 2\.path.*unique/);
  await invalid(manifest({ ...first, x: 0 }), /page 1.*x and y/);
  await invalid(manifest(first, { ...second, x: 0, y: 0 }), /page 2.*x and y/);
  writeFileSync(join(dir, entry), manifest({ ...first, x: -80, y: 0 }, { ...second, x: 1280, y: 0 }));
  expect(await publish("site", { title: "Canvas", entry })).toMatchObject({ kind: "canvas", fileCount: 3 });
});

it("原目录删除后仍可按 hash 分片或读取空文件，不能跨版本、跨目录", async () => {
  const { publish, call, work } = await setup();
  const dir = join(work, "site");
  mkdirSync(join(dir, "assets"), { recursive: true });
  const offset = 512 * 1024;
  const bytes = Buffer.concat([Buffer.alloc(offset, 97), Buffer.from("tail")]);
  writeFileSync(join(dir, "index.html"), bytes);
  writeFileSync(join(dir, "assets/空.css"), "");
  const { artifactId } = await publish("site", { title: "Preview" });
  rmSync(dir, { recursive: true });
  const command = { type: "ReadArtifactFile", source: "artifact", artifactId, artifactVersion: 1, path: "index.html" } as const;
  const first = await call(command) as ArtifactFileData;
  const version = hash("sha256", bytes);
  expect(first).toMatchObject({ version, offset: 0, size: bytes.length });
  expect(Buffer.from(first.data, "base64").equals(bytes.subarray(0, offset))).toBe(true);
  expect(await call({ ...command, version, offset })).toMatchObject({ version, offset, data: Buffer.from("tail").toString("base64") });
  expect(await call({ ...command, path: "assets/空.css" })).toMatchObject({ data: "", size: 0 });
  await expect(call({ ...command, version: "other" })).rejects.toMatchObject(required("FileChanged"));
  await expect(call({ ...command, version, offset: bytes.length })).rejects.toMatchObject(required("InvalidArguments"));
  for (const path of ["../index.html", "/index.html", "a\\b", "./index.html"]) {
    await expect(call({ ...command, path })).rejects.toMatchObject(required("InvalidArguments"));
  }
  await expect(call({ ...command, artifactVersion: 2 })).rejects.toMatchObject(required("NotFound"));
  await expect(call({ ...command, artifactId: "../outside" })).rejects.toMatchObject(required("NotFound"));
});

it("发布拒绝越权项目和链接、缺少入口或标题、超出文件与总量限制，失败不留版本", async () => {
  const { work, publish, store } = await setup();
  const dir = join(work, "site");
  mkdirSync(dir);
  const title = "Test";
  const run = () => publish("site", { title });
  await expect(run()).rejects.toMatchObject(required("InvalidArguments"));
  writeFileSync(join(dir, "index.html"), "");
  await expect(publish("site", { title: " " })).rejects.toMatchObject(required("InvalidArguments"));
  await expect(publish("site", { title, projectId: "unknown" })).rejects.toMatchObject(required("PermissionDenied"));
  await expect(publish("config.json", { title })).rejects.toMatchObject(required("InvalidArguments"));
  await expect(publish("site", { artifactId: "../outside" })).rejects.toMatchObject(required("NotFound"));
  const outside = join(tempHome(), "secret.html");
  writeFileSync(outside, "secret");
  await expect(publish(outside, { title })).rejects.toMatchObject(required("PermissionDenied"));
  const file = join(dir, "link.html");
  symlinkSync(outside, file);
  await expect(run()).rejects.toMatchObject(required("PermissionDenied"));
  await expect(publish(file, { title })).rejects.toMatchObject(required("PermissionDenied"));
  rmSync(file);
  writeFileSync(file, "");
  truncateSync(file, 20 * 1024 * 1024 + 1);
  await expect(run()).rejects.toMatchObject(required("FileTooLarge"));
  truncateSync(file, 17 * 1024 * 1024);
  for (let i = 0; i < 3; i++) symlinkSync(file, join(dir, "large" + i));
  await expect(run()).rejects.toThrow("64 MiB");
  truncateSync(file, 0);
  for (let i = 0; i < 252; i++) writeFileSync(join(dir, String(i)), "");
  await expect(run()).rejects.toThrow("256 files");
  expect(store.artifacts.list({}).artifacts).toEqual([]);
  expect(readdirSync(join(work, "artifacts"))).toEqual([]);
});

it("全局开关控制免审批 MCP 工具，发布写入当前轮次，协商推送并跨项目读取", async () => {
  const { client, connect, create, home, files, driver, runtime, daemon } = await launch();
  const opened = vi.spyOn(driver, "startSession");
  const listener = await connect();
  const old = await phone(files.socket, { artifactFiles: true });
  expect(client.features.unifiedWorkbench).toBe(true);
  expect((await client.request({ type: "ListPlugins" })).plugins).toMatchObject([
    { builtin: true, manifest: { id: "workbench" }, enabled: false, autoBind: false, status: "disabled" },
  ]);
  expect(await client.request({ ...toggle, autoBind: false })).toMatchObject({ enabled: true, autoBind: true, status: "running" });
  const { id: sessionId } = await create();
  expect(allowedNames(opened.mock.calls[0]![0].tenonTools)).toEqual(expect.arrayContaining(names));
  const turn = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await driver.ready.promise;
  const agent = async (id: string) => {
    const mcp = await Client.connect(files.socket, { sessionId: id });
    onTestFinished(() => mcp.close());
    return async (name: string, args: Record<string, unknown>) => {
      const result = await call(mcp, id, name, args);
      if (!("type" in result) || result.type !== "PluginToolResult") throw new Error("Expected tool result");
      return JSON.parse(result.text);
    };
  };
  const invoke = await agent(sessionId);
  const dir = join(home, "page");
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), "private HTML");
  writeFileSync(join(dir, "photo.png"), Buffer.from([1, 2, 3]));
  writeFileSync(join(dir, "data.bin"), Buffer.from([1, 2, 3]));
  await expect(invoke("publish_artifact", { path: "page", title: "Example", sessionId: "forged" }))
    .rejects.toMatchObject(required("InvalidArguments"));
  const added = once(listener, "artifact");
  const { artifactId } = await invoke("publish_artifact", { path: "page", title: "Example", projectId: "current" });
  expect(await added).toMatchObject([{ type: "ArtifactUpdated", artifactId, artifact: { id: artifactId, latestVersion: 1 } }]);
  writeFileSync(join(dir, "index.html"), "新".repeat(30000));
  const updated = once(listener, "artifact");
  expect(await invoke("publish_artifact", { path: "page", artifactId })).toMatchObject({ version: 2, title: "Example" });
  expect(await updated).toMatchObject([{ artifactId, artifact: { latestVersion: 2 } }]);
  const snapshot = await client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.items.filter(i => i.type === "artifact")).toMatchObject(["created", "updated"].map((action, index) =>
    ({ action, version: index + 1, artifactId, turnId: turn.id, status: "completed" })));
  const project = await client.request({ type: "AddProject", path: tempHome() });
  const other = await client.request({ type: "CreateSession", projectId: project.id, runtimeId: runtime.id });
  const read = await agent(other.id);
  expect(await read("list_artifacts", { query: "example", projectId: "work" })).toMatchObject({ artifacts: [{ id: artifactId }] });
  expect(await read("read_artifact", { artifactId })).toMatchObject({ version: 2, entry: "index.html", fileCount: 3 });
  expect(await read("read_artifact", { artifactId, version: 1, path: "index.html" })).toMatchObject({ text: "private HTML" });
  expect(await read("read_artifact", { artifactId, path: "index.html" })).toMatchObject({ truncated: true, text: "新".repeat(21845) });
  expect(await read("read_artifact", { artifactId, path: "photo.png" })).toEqual({ path: "photo.png", mimeType: "image/png", size: 3 });
  expect(await read("read_artifact", { artifactId, path: "data.bin" })).toEqual({ path: "data.bin", mimeType: "application/octet-stream", size: 3 });
  expect(await client.request({ ...toggle, enabled: false, autoBind: true })).toMatchObject({ enabled: false, autoBind: false });
  await expect(read("list_artifacts", {})).rejects.toMatchObject(required("PermissionDenied"));
  await expect(client.request({ type: "ListArtifacts" })).rejects.toMatchObject(required("PluginUnavailable"));
  await client.request(toggle);
  expect((await client.request({ type: "ListArtifacts" })).artifacts).toMatchObject([{ id: artifactId }]);
  expect((await client.request({ type: "GetArtifact", artifactId })).artifact.versions).toHaveLength(2);
  await expect(old.call({ type: "ListArtifacts" })).rejects.toThrow("PeerUnsupported");
  const deleted = once(listener, "artifact");
  expect(await client.request({ type: "DeleteArtifact", artifactId })).toEqual({ type: "Ok" });
  expect(await deleted).toEqual([{ type: "ArtifactUpdated", artifactId }]);
  expect(old.frames.some(frame => frame.type === "ArtifactUpdated")).toBe(false);
  await daemon.close();
});

it("SendTurn 和 OpenTopic 首条消息保留通用资源引用，只把元信息附给模型", async () => {
  const { client, create, driver, runtime } = await launch();
  await client.request(toggle);
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const main = await client.request({ type: "CreateSession", runtimeId: runtime.id, plugins: [{ pluginId: "boss" }] });
  const resourceReferences: ResourceReferences = [
    { pluginId: "workbench", kind: "artifact", id: "art_demo", title: "Example" },
    { pluginId: "library", kind: "book", id: "book_1", title: "Book", card: true },
  ];
  const { id: ref } = await create();
  const message = { text: "Look @标题 A\n下一行", resourceReferences, references: [ref] as [string], referenceTitles: { [ref]: "标题 A" } };
  const { id } = await create();
  await client.request({ type: "SendTurn", sessionId: id, ...message });
  const topic = await client.request({ type: "OpenTopic", sessionId: main.id, message });
  for (const sessionId of [id, topic.id]) {
    const snapshot = await client.request({ type: "GetSnapshot", sessionId });
    expect(snapshot.items.find(item => item.type === "userMessage")).toMatchObject(message);
  }
  await vi.waitFor(() => expect(driver.turns).toHaveLength(2));
  for (const { text } of driver.turns) {
    expect(text).toContain('<tenon-event kind="references"');
    expect(text).toContain('"title":"标题 A"}]\n</tenon-event>\n\n<tenon-event kind="resources"');
    expect(text.split(message.text)).toEqual([expect.stringMatching(/<\/tenon-event>\n\n$/), ""]);
    expect(text).toContain("read_artifact");
    expect(text).toContain('"artifactId":"art_demo"');
    expect(text).toContain('"title":"Example"');
    expect(text).toContain('"id":"book_1"');
    expect(text).not.toContain('"card"');
  }
});

it("并发追加分配独立版本，事务失败撤销清单、文件和卡片", async () => {
  const { publish, store, sessionId, work, blobs, root } = await setup();
  const path = "home.html";
  writeFileSync(join(work, path), "one");
  const { artifactId } = await publish(path, { title: "Home" });
  const next = () => publish(path, { artifactId });
  const results = await Promise.all([next(), next()]);
  expect(results.map(r => r.version).sort()).toEqual([2, 3]);
  writeFileSync(join(work, path), "new");
  const seq = store.highWater(sessionId);
  vi.spyOn(store.artifacts, "save").mockImplementationOnce(() => { throw new Error("Database full"); });
  await expect(next()).rejects.toThrow("Database full");
  expect(store.highWater(sessionId)).toBe(seq);
  expect(store.artifacts.detail(artifactId).versions).toHaveLength(3);
  expect(readdirSync(blobs)).toEqual([hash("sha256", "one")]);
  expect(readdirSync(join(root, "manifests", artifactId)).sort()).toEqual(["v1.json", "v2.json", "v3.json"]);
});

it("重启后从全局开关恢复内置工具，快照与原项目和会话解耦", async () => {
  const { client, daemon, create, home, files } = await launch();
  await client.request(toggle);
  const { id: sessionId } = await create();
  const mcp = await Client.connect(files.socket, { sessionId });
  writeFileSync(join(home, "page.html"), "page");
  const result = await mcp.request({ type: "CallPluginTool", name: "publish_artifact", arguments: { path: "page.html", title: "Home" } });
  mcp.close();
  const { artifactId } = JSON.parse(result.text);
  await daemon.close();
  rmSync(join(home, "page.html"));
  const next = await startDaemon({ home });
  onTestFinished(() => next.close());
  const after = await Client.connect(files.socket);
  onTestFinished(() => after.close());
  expect((await after.request({ type: "ListPlugins" })).plugins).toMatchObject([
    { manifest: { id: "workbench" }, enabled: true, autoBind: true, status: "running" },
  ]);
  expect((await after.request({ type: "GetArtifact", artifactId })).artifact.title).toBe("Home");
  expect(await after.request({ type: "ReadArtifactFile", source: "artifact", artifactId, artifactVersion: 1, path: "page.html" }))
    .toMatchObject({ data: Buffer.from("page").toString("base64") });
});
