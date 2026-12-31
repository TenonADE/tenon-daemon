import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { PluginToolArguments, ResourceReferences } from "@tenonade/protocol";
import { authorizeMcp, bindMcp } from "../src/api/mcp-access.js";
import { parseArticle } from "../src/core/note-parser.js";
import { Notes } from "../src/core/notes.js";
import { inspect } from "../src/plugins/install.js";
import { requireFeatures } from "../src/peers/features.js";
import { allowedNames } from "../src/runtime/tenon-tools.js";
import { maxFrameBytes } from "../src/wire.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, request, tempHome, testCore, testProject } from "./helpers.js";

const toggle = { type: "SetPluginEnabled", pluginId: "workbench", enabled: true } as const;
const noteId = "../n1";
const save = { type: "SaveNote", noteId } as const;
const update = { type: "UpdateNote", noteId } as const;
const get = { type: "GetNote", noteId } as const;
const read = { type: "ReadArtifactFile", source: "note", path: "images/1.png" } as const;
const ref = { pluginId: "workbench", kind: "note", title: "指南", id: noteId };
const refs: ResourceReferences = [ref];
const project = { deviceId: "test", projectId: "work", name: "Work" };
const denied = (code: string) => ({ detail: { code } });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

async function setup() {
  const home = tempHome();
  const driver = new FakeRuntime();
  const env = testCore(driver, testProject(home));
  await env.core.plugins.setEnabled(toggle);
  return { ...env, home, root: join(home, "notes"), driver };
}

async function site() {
  vi.stubEnv("no_proxy", "127.0.0.1");
  const seen: string[] = [];
  const agents: (string | undefined)[] = [];
  const wait = Promise.withResolvers<void>();
  const server = createServer((req, res) => {
    agents.push(req.headers["user-agent"]);
    seen.push([req.method, req.url, req.headers.cookie].filter(Boolean).join(" "));
    switch (req.url) {
      case "/": return res.writeHead(302, { Location: "/article/page", "Set-Cookie": "x=private" }).end();
      case "/article/page": return res.end(`<html><head><title>指南</title>
        <meta property="og:site_name" content="Example"><meta name="author" content="Ada">
        <meta property="article:published_time" content="2026-01-02T18:15:00Z">
        <meta name="description" content="文章摘要"><meta property="og:image" content="/cover-only">
        <script>fetch('/script')</script></head><body><article><p>笔记正文 <a href="next">下一篇</a></p>
        <img src="/blank" data-src="/pic"><img src="/pic"><img src="/fake"><img src="/offline">
        <iframe src="/youtube.com/embed/test"></iframe><pre><code>![](/code)</code></pre></article></body></html>`);
      case "/pic": return res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(png);
      case "/fake": return res.writeHead(200, { "Content-Type": "image/jpeg" }).end("<html>not an image</html>");
      case "/header": case "/meta": {
        if (req.url === "/header") res.setHeader("Content-Type", "text/html; charset=gbk");
        const charset = req.url === "/header" ? "utf-8" : "gb2312";
        return res.end(Buffer.concat([Buffer.from('<html><head><meta charset="' + charset + '"><title>Test</title></head><body><article>'),
          Buffer.from("d6d0cec4", "hex"), Buffer.from("</article></body></html>")]));
      }
      case "/unknown": return res.end('<html><head><meta charset="unknown"><title>Test</title></head><body><article>正确</article></body></html>');
      case "/desc": return res.end('<html><head><title>指南</title><meta name="description" content="第一段\\x0d\\x0a第二段"></head><body><article>另有正文</article></body></html>');
      case "/login": return res.writeHead(401).end();
      case "/verify": return res.end("<article>当前环境异常，完成验证后即可继续访问。</article>");
      case "/empty": return res.end("<html><body><script>alert(1)</script></body></html>");
      case "/large": return res.end("x".repeat(8 * 1024 * 1024 + 1));
      case "/bad": return res.writeHead(302, { Location: "file:///etc/hosts" }).end();
      case "/slow": wait.resolve(); return res.write("partial");
      default: return res.writeHead(503).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const direct = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    if (new URL(input).origin === url) return direct(input, init);
    seen.push("unexpected: " + input);
    throw new Error("External request");
  });
  return { url, seen, agents, wait: wait.promise, fetch: { type: "FetchNote", url } as const };
}

it("大页面解析期间主线程可运行，超时和取消都会终止 Worker", async () => {
  const terminate = vi.spyOn(Worker.prototype, "terminate");
  onTestFinished(() => terminate.mockRestore());
  const bytes = Buffer.from("<article>" + "<p>正文内容</p>".repeat(100000) + "</article>");
  const controller = new AbortController();
  const parse = (timeout: number) => parseArticle(bytes, "https://example.org", null, controller.signal, timeout);
  let running = true;
  const pending = parse(50).finally(() => { running = false; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(running).toBe(true);
  await expect(pending).rejects.toThrow("Note parsing stopped");
  const cancelled = parse(10000);
  controller.abort();
  await expect(cancelled).rejects.toBe(controller.signal.reason);
  expect(terminate).toHaveBeenCalledTimes(2);
  for (const worker of terminate.mock.contexts) expect(worker).toMatchObject({ threadId: -1 });
});

it("网页、跳转和图片都使用同一通用桌面浏览器标识", async () => {
  const { call } = await setup();
  const { fetch, agents, seen } = await site();
  await call(fetch);
  expect(seen).toContain("GET /pic");
  expect(new Set(agents).size).toBe(1);
  expect(agents[0]).toMatch(/^Mozilla\/5\.0 .*Chrome\//);
  expect(agents[0]).not.toMatch(/Tenon|Mobile/i);
});

it("解码先看响应头，再看 meta，未知编码用 UTF-8", async () => {
  const { call, core } = await setup();
  const { url } = await site();
  for (const path of ["/header", "/meta", "/unknown"]) {
    const draft = await call({ type: "FetchNote", url: url + path });
    if (draft.type !== "NotePreview") throw new Error("Expected preview");
    await call({ ...save, draftId: draft.draftId, noteId: path });
    expect(core.notes.detail(path).markdown).toContain(path === "/unknown" ? "正确" : "中文");
  }
});

it("手写、粘贴和无描述文章的摘要随正文更新，省略标题、图片和 Markdown 标记", async () => {
  const { call, store } = await setup();
  const { url } = await site();
  const markdown = "# 指南\n\n![封面](images/1.png)\n**阅读** [原文](https://example.org)\n- 下一步";
  await call({ ...save, title: "指南", markdown, url });
  expect(store.workbench.getNote(noteId).summary).toBe("阅读 原文 下一步");
  await call({ ...update, markdown: "## 指南\n> 新内容" });
  expect(store.workbench.getNote(noteId).summary).toBe("新内容");
  await call({ ...save, noteId: "manual", markdown: "首行标题\n正文" });
  expect(store.workbench.getNote("manual").summary).toBe("正文");
  const draft = await call({ type: "FetchNote", url: url + "/meta" });
  if (draft.type !== "NotePreview") throw new Error("Expected preview");
  expect(draft.summary).toBe("中文");
  await call({ ...save, draftId: draft.draftId, noteId: "article" });
  await call({ ...update, noteId: "article", markdown: "**换正文**" });
  expect(store.workbench.getNote("article").summary).toBe("换正文");
});

it("文章描述还原字面换行，修改正文后保留原描述", async () => {
  const { call, store } = await setup();
  const { url } = await site();
  const preview = await call({ type: "FetchNote", url: url + "/desc" });
  if (preview.type !== "NotePreview") throw new Error("Expected preview");
  expect(preview.summary).toBe("第一段\n第二段");
  await call({ ...save, draftId: preview.draftId });
  await call({ ...update, markdown: "修改正文" });
  expect(store.workbench.getNote(noteId).summary).toBe(preview.summary);
});

it("聊笔记只更新对话使用时间与项目，保留原内容时间", async () => {
  const { create, call, store } = await setup();
  const { id: sessionId } = await create();
  await call({ ...save, markdown: "正文" });
  const { updatedAt } = store.workbench.getNote(noteId);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(updatedAt + 10000);
  const changed = once(store.lists, "notes");
  await call({ type: "SendTurn", sessionId, text: "看看", resourceReferences: refs });
  const expected = { projects: [project], updatedAt, sessions: [{ sessionId, usedAt: updatedAt + 10000 }] };
  expect(store.workbench.getNote(noteId)).toMatchObject(expected);
  expect(await changed).toMatchObject([{ note: expected }]);
});

it("本机仅访问跳转、正文图，懒加载、去重、按内容验图、分段、失败保留地址，保存后草稿失效", async () => {
  const { call, core, root, store } = await setup();
  const { url, fetch, seen } = await site();
  const preview = await call(fetch);
  if (preview.type !== "NotePreview") throw new Error("Expected preview");
  const { draftId } = preview;
  expect(preview).toMatchObject({ title: "指南", method: "local", site: "Example", author: "Ada",
    publishedDate: "2026-01-02", summary: "文章摘要", imageCount: 1, coverPath: read.path });
  expect(seen.sort()).toEqual(["GET /", "GET /article/page", "GET /pic", "GET /fake", "GET /offline"].sort());
  expect(await call({ type: "ListNotes" })).toEqual({ type: "NoteList", notes: [] });
  expect(await call({ ...read, draftId })).toMatchObject({ mimeType: "image/png", data: png.toString("base64") });
  await expect(call({ ...read, draftId, path: "images/2.png" })).rejects.toMatchObject(denied("NotFound"));
  const command = { ...save, draftId };
  vi.spyOn(store.workbench, "saveNote").mockImplementationOnce(() => { throw new Error("DB full"); });
  await expect(call(command)).rejects.toThrow("DB full");
  expect(readdirSync(root)).toEqual(["draft-" + draftId]);
  expect(store.workbench.findNote(noteId)).toBeUndefined();
  const saved = await call(command, "save");
  expect(await call(command)).toEqual(saved);
  await expect(call({ ...read, draftId })).rejects.toMatchObject(denied("NotFound"));
  const note = core.notes.detail(noteId);
  expect(note).toMatchObject({ kind: "article", title: "指南", url, totalBytes: Buffer.byteLength(note.markdown) + png.length });
  for (const part of ["笔记正文", url + "/article/next", read.path, url + "/fake", url + "/offline"]) expect(note.markdown).toContain(part);
  expect(await call(get)).toEqual({ type: "NoteDetailResult", note });
  expect(note.markdown).not.toContain("![](https://www.youtube.com/");
  await call({ ...update, markdown: "新正文" });
  expect(core.notes.detail(noteId)).toMatchObject({ kind: "article", totalBytes: png.length + 9, markdown: "新正文" });
  const file = await call({ ...read, noteId });
  if (file.type !== "ArtifactFileData") throw new Error("Expected file");
  expect(await call({ ...read, noteId, offset: 8, version: file.version })).toMatchObject({ data: png.subarray(8).toString("base64") });
  await expect(call({ ...read, noteId, version: "wrong" })).rejects.toMatchObject(denied("FileChanged"));
  await expect(call({ ...read, noteId, draftId })).rejects.toMatchObject(denied("InvalidArguments"));
  for (const path of ["../secret", "/etc/hosts", "images/../body.md", "body.md", "images\\1.png"]) {
    await expect(call({ ...read, noteId, path })).rejects.toThrow();
  }
  symlinkSync(join(root, store.workbench.fileId(noteId)!, "body.md"), join(root, store.workbench.fileId(noteId)!, "images/2.png"));
  await expect(call({ ...read, noteId, path: "images/2.png" })).rejects.toMatchObject(denied("PermissionDenied"));
  symlinkSync(core.runs.config, join(root, store.workbench.fileId(noteId)!, "images/3.png"));
  await expect(call({ ...read, noteId, path: "images/3.png" })).rejects.toMatchObject(denied("PermissionDenied"));
  await call({ type: "DeleteNote", noteId });
  expect(readdirSync(root)).toEqual([]);
});

it("区分抓取错误，拒绝非 HTTP 地址和超限请求，取消后不留文件", async () => {
  const { call, core, root } = await setup();
  const { url, wait } = await site();
  for (const [part, code] of Object.entries({ login: "NoteLoginRequired", verify: "NoteLoginRequired",
    empty: "NoteNoContent", offline: "NoteUnreachable", bad: "NoteUnreachable", large: "FileTooLarge" })) {
    await expect(call({ type: "FetchNote", url: url + "/" + part })).rejects.toMatchObject(denied(code));
  }
  await expect(call({ type: "FetchNote", url: "file:///etc/hosts" })).rejects.toMatchObject(denied("InvalidArguments"));
  const controller = new AbortController();
  const pending = core.request(request({ type: "FetchNote", url: url + "/slow" }), controller.signal);
  await wait;
  controller.abort();
  await expect(pending).rejects.toMatchObject(denied("Cancelled"));
  expect(readdirSync(root)).toEqual([]);
});

it("草稿过期和异常重启清掉临时文件，保留正式正文", async () => {
  const { call, core, home, root, logger } = await setup();
  const { fetch } = await site();
  await call({ ...save, markdown: "已保存" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const preview = await call(fetch);
  if (preview.type !== "NotePreview") throw new Error("Expected preview");
  vi.advanceTimersByTime(31 * 60000);
  await expect(call({ ...save, noteId: "new", draftId: preview.draftId })).rejects.toMatchObject(denied("NotFound"));
  expect(readdirSync(root)).toHaveLength(1);
  mkdirSync(join(root, "draft-" + preview.draftId));
  mkdirSync(join(root, preview.draftId));
  expect(new Notes(core, home, logger).detail(noteId).markdown).toBe("已保存");
  expect(readdirSync(root)).toHaveLength(1);
});

it("Firecrawl 未装或未登录不发网址，X 和 Twitter 默认走 CLI，使用结构化输出和同一套图片逻辑", async () => {
  const { call, core, home } = await setup();
  const { url, seen } = await site();
  vi.stubEnv("PATH", home);
  const cli = join(home, "firecrawl"), log = join(home, "argv");
  const fetch = { type: "FetchNote", url: "https://x.com/test?a=b&b=2" } as const;
  await expect(call(fetch)).rejects.toMatchObject(denied("FirecrawlNotConfigured"));
  writeFileSync(cli, `#!${process.execPath}
    const fs = process.getBuiltinModule("node:fs");
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+"\\n");
    if (args.join(" ") === "--version --auth-status") console.log("authenticated: " + process.env.TEST_AUTH);
    else console.log(JSON.stringify({markdown: "来自网页 ![](/pic) [更多](more)", metadata: {
      title: "动态页", statusCode: 200, url: "${url}/post" }}));
  `, { mode: 0o700 });
  vi.stubEnv("TEST_AUTH", "false");
  await expect(call(fetch)).rejects.toMatchObject(denied("FirecrawlNotConfigured"));
  expect(readFileSync(log, "utf8")).not.toContain(fetch.url);
  vi.stubEnv("TEST_AUTH", "true");
  for (const target of [fetch.url, "https://twitter.com/test"]) {
    const preview = await call({ ...fetch, url: target });
    if (preview.type !== "NotePreview") throw new Error("Expected preview");
    expect(preview).toMatchObject({ method: "firecrawl", title: "动态页", imageCount: 1 });
    await call({ ...save, noteId: target, draftId: preview.draftId });
    expect(core.notes.detail(target).markdown).toBe("来自网页 ![](images/1.png) [更多](" + url + "/more)");
    expect(readFileSync(log, "utf8")).toContain(JSON.stringify(["scrape", target, "--format", "markdown", "--only-main-content", "--json"]));
  }
  expect(seen).toEqual(["GET /pic", "GET /pic"]);
  await expect(call({ ...fetch, url: url + "/empty" })).rejects.toMatchObject(denied("NoteNoContent"));
  expect(readFileSync(log, "utf8")).not.toContain(url);
  expect(existsSync(join(home, ".firecrawl"))).toBe(false);
});

it("来源互斥、标题缺省、回执不含正文，重发不覆盖，修改和删除联动待办", async () => {
  const { call, core, store, root } = await setup();
  const changes = vi.fn(), todos = vi.fn();
  store.lists.on("notes", changes);
  store.lists.on("todos", todos);
  const url = "https://example.org";
  for (const fields of [{}, { draftId: "d", markdown: "m" }, { draftId: "d", url }]) {
    await expect(call({ ...save, ...fields })).rejects.toMatchObject(denied("InvalidArguments"));
  }
  await call({ ...save, url, projects: [project, project] }, "save");
  expect(core.notes.detail(noteId)).toMatchObject({ title: url, kind: "url", markdown: "", projects: [project] });
  await call({ type: "CreateTodo", todoId: "t", title: "todo", noteId });
  const markdown = "secret body";
  expect(store.commandKey({ ...update, markdown })).not.toContain(markdown);
  await call({ ...update, title: "改标题", markdown, projects: [] });
  expect(todos).toHaveBeenLastCalledWith(expect.objectContaining({ todo: expect.objectContaining({ note: { id: noteId, title: "改标题" } }) }));
  expect(await call({ ...save, url, projects: [project, project] }, "save")).toMatchObject({
    note: { kind: "markdown", title: "改标题", url, projects: [] },
  });
  expect(await call({ ...save, draftId: "expired" })).toMatchObject({ note: { title: "改标题" } });
  expect(changes).toHaveBeenCalledTimes(2);
  vi.spyOn(store.workbench, "saveNote").mockImplementationOnce(() => { throw new Error("DB full"); });
  await expect(call({ ...update, markdown: "不能覆盖" })).rejects.toThrow("DB full");
  expect(core.notes.detail(noteId).markdown).toBe(markdown);
  expect(readdirSync(root)).toHaveLength(1);
  await call({ type: "DeleteNote", noteId });
  expect(changes).toHaveBeenLastCalledWith({ type: "NoteUpdated", noteId });
  expect(todos).toHaveBeenCalledTimes(3);
  expect(store.workbench.get("t").note).toBeUndefined();
  expect(readdirSync(root)).toEqual([]);
  await expect(call(get)).rejects.toMatchObject(denied("NotFound"));
  const title = "🌙".repeat(200);
  expect(await call({ ...save, markdown: title + "尾\n下一行", url })).toMatchObject({ note: { kind: "markdown", url, title } });
  expect(store.workbench.get("t").note).toBeUndefined();
});

it("列表按帧大小和条数分页", async () => {
  const { store, call } = await setup();
  for (let i = 0; i < 205; i++) store.workbench.saveNote({ id: String(i), title: "文章", kind: "url",
    url: "https://example.org", summary: "文".repeat(2000), imageCount: 0, totalBytes: 0, createdAt: 1, updatedAt: 1, projects: [], sessions: [] });
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const requestId = "x".repeat(5000);
    const result = await call({ type: "ListNotes", cursor }, requestId);
    if (result.type !== "NoteList") throw new Error("Expected notes");
    expect(Buffer.byteLength(JSON.stringify({ type: "Response", requestId, result }))).toBeLessThanOrEqual(maxFrameBytes);
    expect(result.notes.length).toBeLessThanOrEqual(200);
    ids.push(...result.notes.map(n => n.id));
    cursor = result.nextCursor;
  } while (cursor);
  expect(new Set(ids).size).toBe(205);
  expect(ids).toHaveLength(205);
});

it("首句关联随轮次回滚和重试，引用去重，满 64 项不再加项目，回放不重写", async () => {
  const { call, store, driver, create } = await setup();
  const { id: sessionId } = await create();
  const full = Array.from({ length: 64 }, (_, i) => ({ ...project, projectId: String(i) }));
  await call({ ...save, title: ref.title, markdown: "不得自动带入正文" });
  await call({ ...save, noteId: "full", markdown: "满", projects: full });
  const changed = vi.fn();
  store.lists.on("notes", changed);
  const resourceReferences: ResourceReferences = [{ ...ref, card: true }, ref, { ...ref, id: "full" }];
  const send = { type: "SendTurn", sessionId, text: "聊聊", resourceReferences } as const;
  const seq = store.highWater(sessionId);
  vi.spyOn(store.workbench, "addNoteProject").mockImplementationOnce(() => { throw new Error("DB full"); });
  await expect(call(send, "send")).rejects.toThrow("DB full");
  expect(store.highWater(sessionId)).toBe(seq);
  expect(store.workbench.getNote(noteId)).toMatchObject({ projects: [], sessions: [] });
  const turn = await call(send, "send");
  expect(await call(send, "send")).toEqual(turn);
  expect(store.snapshot(sessionId).items[0]).toMatchObject({ type: "userMessage", resourceReferences });
  expect(changed).toHaveBeenCalledTimes(2);
  expect(store.workbench.getNote(noteId)).toMatchObject({ projects: [project], sessions: [{ sessionId, title: "聊聊" }] });
  expect(store.workbench.getNote("full").projects).toEqual(full);
  await vi.waitFor(() => expect(driver.turns).toHaveLength(1));
  const text = driver.turns[0]!.text;
  for (const part of [noteId, ref.title, "read_note"]) expect(text).toContain(part);
  expect(text).not.toContain('"card"');
  expect(text).not.toContain("不得自动带入正文");
});

it("插话和后续提及仅记对话，不改项目", async () => {
  const { call, create, driver, store, core } = await setup();
  const { id: sessionId } = await create();
  await call({ ...save, markdown: "内容" });
  const turn = await call({ type: "SendTurn", text: "wait", sessionId });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await driver.ready.promise;
  const steer = { type: "SteerTurn", sessionId, turnId: turn.id, text: "看看", resourceReferences: refs } as const;
  await call(steer, "steer");
  await call(steer, "steer");
  expect(store.workbench.getNote(noteId)).toMatchObject({ projects: [], sessions: [{ sessionId }] });
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  await call({ type: "SendTurn", sessionId, text: "再次提及", resourceReferences: refs });
  expect(store.workbench.getNote(noteId)).toMatchObject({ projects: [], sessions: [{ sessionId }] });
});

it("话题首句保存引用，重发不重复", async () => {
  const { call, runtime, core, store } = await setup();
  const path = bossPlugin();
  const signal = new AbortController().signal;
  const inspected = await inspect(path, signal);
  await core.plugins.install({ type: "InstallPlugin", path, digest: inspected.digest }, signal);
  await core.plugins.setEnabled({ ...toggle, pluginId: "boss" });
  const main = await call({ type: "CreateSession", runtimeId: runtime.id, plugins: [{ pluginId: "boss" }] });
  if (main.type !== "Session") throw new Error("Expected session");
  await call({ ...save, markdown: "内容" });
  const open = { type: "OpenTopic", sessionId: main.id, title: "话题", message: { text: "看看", resourceReferences: refs } } as const;
  const topic = await call(open, "open");
  if (topic.type !== "Session") throw new Error("Expected topic");
  await call(open, "open");
  expect(store.workbench.getNote(noteId)).toMatchObject({ projects: [], sessions: [{ sessionId: topic.id, title: "话题" }] });
});

it("工作台和文件能力独立，工具按启用状态放行，正文优先，本地抓取后留卡，按标题项目筛选、按码点分段读", async () => {
  const { core, call, create, driver, store } = await setup();
  const { url, seen } = await site();
  for (const cmd of [get, { ...read, noteId }, { ...save, url }]) {
    expect(() => requireFeatures(cmd, { artifactFiles: true })).toThrow("Workbench unavailable");
  }
  expect(() => requireFeatures({ ...read, noteId }, { workbench: true })).toThrow("Artifact files unavailable");
  const opened = vi.spyOn(driver, "startSession");
  const session = await create();
  expect(allowedNames(opened.mock.calls[0]![0].tenonTools)).toEqual(expect.arrayContaining(["save_note", "list_notes", "read_note"]));
  const caller = bindMcp(core, { sessionId: session.id });
  const tool = async (name: string, args: PluginToolArguments) => {
    const result = await authorizeMcp(core, caller, request({ type: "CallPluginTool", name, arguments: args }), new AbortController().signal);
    if (result?.type !== "PluginToolResult") throw new Error("Expected tool result");
    return JSON.parse(result.text);
  };
  await expect(tool("save_note", { url, projectId: "missing" })).rejects.toMatchObject(denied("NotFound"));
  const markdown = "🌙".repeat(16001);
  const note = await tool("save_note", { title: "本地", markdown, url, projectId: "current" });
  expect(seen).toEqual([]);
  expect(note.projects).toEqual([project]);
  const article = await tool("save_note", { url });
  expect(article).toMatchObject({ kind: "article", title: "指南", projects: [] });
  expect(await tool("list_notes", { query: "本", projectId: "work" })).toEqual({ notes: [{ id: note.id, title: "本地" }] });
  expect(await tool("list_notes", { query: "指南", projectId: "current" })).toEqual({ notes: [] });
  const page = await tool("read_note", { noteId: note.id });
  expect(page.warning).toContain("External");
  const end = await tool("read_note", { noteId: note.id, offset: page.nextOffset });
  expect(page.markdown + end.markdown).toBe(markdown);
  expect(end.nextOffset).toBeUndefined();
  expect(store.snapshot(session.id).items.filter(i => i.type === "noteSaved")).toMatchObject([
    { noteId: note.id, projects: [project] }, { noteId: article.id, projects: [] },
  ]);
  await core.plugins.setEnabled({ ...toggle, enabled: false });
  await expect(tool("list_notes", {})).rejects.toMatchObject(denied("PermissionDenied"));
  await expect(call(get)).rejects.toMatchObject(denied("PluginUnavailable"));
  await expect(call({ ...read, noteId })).rejects.toMatchObject(denied("PluginUnavailable"));
});
