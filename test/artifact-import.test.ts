import { readdirSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { launch, phone } from "./socket.js";

const toggle = { type: "SetPluginEnabled", pluginId: "workbench", enabled: true } as const;
const ids = { artifactId: "new", uploadId: "batch" };
const submit = { type: "ImportArtifact", ...ids, entry: "note.md", title: "导入", projectId: "work", url: "https://example.org/" } as const;
const chunk = { type: "UploadArtifactFile", ...ids, path: submit.entry, size: 1, offset: 0, data: "YQ==" } as const;
const denied = (code: string) => ({ detail: { code } });
const staged = (dir: string) => readdirSync(dir).filter(name => /^\.(upload|publish)-/.test(name));

it.each([
  ["note", "note.md", Buffer.from("\uFEFF# 标题\r\n[链接](relative)\r\n")],
  ["html", "site/index.htm", Buffer.from("<p>页面</p>")],
  ["canvas", "canvas.json", Buffer.from('{ "version": 1, "pages": [{ "title": "首页", "path": "home.html" }] }\n')],
] as const)("导入 %s 后按版本逐字节读回", async (kind, entry, bytes) => {
  const { client, files } = await launch();
  await client.request(toggle);
  const contents = new Map([[entry as string, bytes]]);
  if (kind === "canvas") contents.set("home.html", Buffer.from("<p>首页</p>"));
  if (kind !== "note") {
    contents.set("assets/空.css", Buffer.alloc(0));
    contents.set("assets/data", Buffer.from([0, 255, 128]));
  }
  for (const [path, value] of contents) {
    for (let offset = 0; offset === 0 || offset < value.length; offset += 5) {
      await client.request({ ...chunk, path, size: value.length, offset, data: value.toString("base64", offset, offset + 5) });
    }
  }
  const { artifactId } = ids;
  expect(await client.request({ ...submit, entry })).toMatchObject({ type: "ArtifactPublished", artifact: {
    id: artifactId, title: submit.title, url: submit.url, projectId: "work", latestVersion: 1, kind, entry,
    fileCount: contents.size, sessions: [],
  } });
  const { artifact } = await client.request({ type: "GetArtifact", artifactId, version: 1 });
  expect(artifact.versions).toHaveLength(1);
  expect(artifact.files?.map(f => f.path)).toEqual([...contents.keys()]);
  for (const [path, value] of contents) {
    const read = await client.request({ type: "ReadArtifactFile", source: "artifact", artifactId, artifactVersion: 1, path });
    expect(Buffer.from(read.data, "base64")).toEqual(value);
  }
  expect(staged(files.artifacts)).toEqual([]);
});

it("导入画布时检查页面是否在本次上传中，失败后清理暂存", async () => {
  const { client, files } = await launch();
  await client.request(toggle);
  const entry = "canvas.json";
  const bytes = Buffer.from(JSON.stringify({ version: 1, pages: [{ title: "首页", path: "home.html" }] }));
  await client.request({ ...chunk, path: entry, size: bytes.length, data: bytes.toString("base64") });
  await expect(client.request({ ...submit, entry })).rejects.toMatchObject({
    detail: { code: "InvalidArguments", message: expect.stringMatching(/page 1\.path.*file/) },
  });
  expect(staged(files.artifacts)).toEqual([]);
  expect((await client.request({ type: "ListArtifacts" })).artifacts).toEqual([]);
});

it("同一次导入重发或重传返回已有结果，重启后仍能重试，拒绝改参数或文件", async () => {
  const { client, files, daemon, home } = await launch();
  await client.request(toggle);
  const changed = vi.fn();
  client.on("artifact", changed);
  await client.request(chunk);
  const created = await client.request(submit);
  expect(await client.request(submit)).toEqual(created);
  await client.request(chunk);
  expect(await client.request(submit)).toEqual(created);
  for (const change of [{ title: "变更" }, { uploadId: "other" }, { projectId: "other" }]) {
    await expect(client.request({ ...submit, ...change })).rejects.toMatchObject(denied("ArtifactExists"));
  }
  await client.request({ ...chunk, data: "Yg==" });
  await expect(client.request(submit)).rejects.toMatchObject(denied("ArtifactExists"));
  expect(changed).toHaveBeenCalledTimes(1);
  expect(staged(files.artifacts)).toEqual([]);
  await daemon.close();
  const restarted = await startDaemon({ home });
  onTestFinished(() => restarted.close());
  const next = await Client.connect(files.socket);
  onTestFinished(() => next.close());
  expect(await next.request(submit)).toEqual(created);
});

it("导入不能覆盖已有产物，同时提交两个批次也只产生首版", async () => {
  const { client, connect, files } = await launch();
  await client.request(toggle);
  const { artifactId } = ids;
  await client.request(chunk);
  const saved = await client.request({ type: "SaveNote", artifactId, title: "原件", markdown: "原文" });
  await expect(client.request(submit)).rejects.toMatchObject(denied("ArtifactExists"));
  const current = await client.request({ type: "GetArtifact", artifactId });
  expect(current.artifact).toMatchObject(saved.artifact);
  expect(current.artifact.versions).toHaveLength(1);
  const other = await connect();
  const race = { artifactId: "race" };
  await client.request({ ...chunk, ...race });
  await other.request({ ...chunk, ...race, uploadId: "other" });
  const results = await Promise.allSettled([client.request({ ...submit, ...race }), other.request({ ...submit, ...race, uploadId: "other" })]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find(r => r.status === "rejected")?.reason).toMatchObject(denied("ArtifactExists"));
  expect((await client.request({ type: "GetArtifact", ...race })).artifact.versions).toHaveLength(1);
  expect(staged(files.artifacts)).toEqual([]);
});

it("同一用户不同连接不能拼接或提交对方的批次，断线只清掉自己的临时文件", async () => {
  const { client, connect, files } = await launch();
  await client.request(toggle);
  const other = await connect();
  await client.request({ ...chunk, size: 2 });
  await expect(other.request({ ...chunk, size: 2, offset: 1 })).rejects.toMatchObject(denied("InvalidArguments"));
  await client.request({ ...chunk, size: 2, offset: 1 });
  await expect(other.request(submit)).rejects.toMatchObject(denied("InvalidArguments"));
  await client.request({ ...chunk, path: "partial", size: 2 });
  await other.request(chunk);
  expect(staged(files.artifacts)).toHaveLength(2);
  client.close();
  await vi.waitFor(() => expect(staged(files.artifacts)).toHaveLength(1));
  expect((await other.request(submit)).artifact.totalBytes).toBe(1);
  expect(staged(files.artifacts)).toEqual([]);
});

it("独立检查路径、入口、单文件笔记、编码、项目和分片完整性", async () => {
  const { client } = await launch();
  await client.request(toggle);
  const invalid = denied("InvalidArguments");
  for (const path of ["../x", "/x", "C:/x", "C:x", "a\\b", "a//b", "a/./b", "a/../b", "a\0b"]) {
    await expect(client.request({ ...chunk, path })).rejects.toMatchObject(invalid);
  }
  for (const entry of ["other.md", "index.txt", "sub/canvas.json"]) {
    await client.request({ ...chunk, path: entry });
    await expect(client.request({ ...submit, entry })).rejects.toMatchObject(invalid);
  }
  await client.request({ ...chunk, data: "/w==" });
  await expect(client.request(submit)).rejects.toMatchObject(invalid);
  await client.request(chunk);
  await expect(client.request({ ...submit, projectId: "missing" })).rejects.toMatchObject(denied("NotFound"));
  await client.request(chunk);
  await expect(client.request(chunk)).rejects.toMatchObject(invalid);
  await expect(client.request({ ...submit, entry: "missing.htm" })).rejects.toMatchObject(invalid);
  await client.request({ ...chunk, path: "extra", size: 2 });
  await expect(client.request(submit)).rejects.toMatchObject(invalid);
  await client.request({ ...chunk, path: "extra", size: 2, offset: 1 });
  await expect(client.request(submit)).rejects.toMatchObject(invalid);
  expect((await client.request({ type: "ListArtifacts" })).artifacts).toEqual([]);
});

it("App 需启用工作台并协商 unifiedWorkbench，不能发布版本", async () => {
  const { client, files } = await launch();
  const old = await phone(files.socket, { resourceAccess: true });
  for (const command of [chunk, submit]) {
    await expect(client.request(command)).rejects.toMatchObject(denied("PluginUnavailable"));
    await expect(old.call(command)).rejects.toThrow("PeerUnsupported");
  }
  await client.request(toggle);
  await client.request(chunk);
  await expect(client.request({ type: "PublishArtifactVersion", ...ids, entry: submit.entry })).rejects.toMatchObject(denied("PermissionDenied"));
  await client.request({ ...toggle, enabled: false });
  await expect(client.request(submit)).rejects.toMatchObject(denied("PluginUnavailable"));
});
