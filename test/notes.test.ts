import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { hash } from "node:crypto";
import type { ResourceReferences } from "@tenonade/protocol";
import { openDatabase } from "../src/storage/database.js";
import { absoluteLinks, bodySummary } from "../src/core/note-fetch.js";
import { parseArticle } from "../src/core/note-parser.js";
import { publishArtifact, readArtifact } from "../src/core/artifacts.js";
import * as proxy from "../src/runtime/proxy.js";
import { FakeRuntime } from "./fake-runtime.js";
import { request, tempHome, testCore, testProject } from "./helpers.js";

vi.mock("node:dns/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:dns/promises")>(),
  lookup: vi.fn(async () => [{ address: "198.18.0.1", family: 4 }]),
}));

const toggle = { type: "SetPluginEnabled", pluginId: "workbench", enabled: true } as const;
const artifactId = "../n1";
const save = { type: "SaveNote", artifactId } as const;
const update = { type: "UpdateArtifact", artifactId } as const;
const denied = (code: string) => ({ detail: { code } });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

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
      case "/header": case "/meta": {
        if (req.url === "/header") res.setHeader("Content-Type", "text/html; charset=gbk");
        const charset = req.url === "/header" ? "utf-8" : "gb2312";
        return res.end(Buffer.concat([Buffer.from('<html><head><meta charset="' + charset + '"><title>Test</title></head><body><article>'),
          Buffer.from("d6d0cec4", "hex"), Buffer.from("</article></body></html>")]));
      }
      case "/unknown": return res.end('<html><head><meta charset="unknown"><title>Test</title></head><body><article>正确</article></body></html>');
      case "/desc": return res.end('<html><head><title>指南</title><meta name="description" content="第一段\\x0d\\x0a第二段"></head><body><article>另有正文</article></body></html>');
      case "/private": return res.writeHead(302, { Location: "http://127.0.0.1/internal" }).end();
      case "/md": return res.writeHead(200, { "Content-Type": "text/markdown" }).end("# Test ![image](/pic)");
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
  const local = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const url = "http://example.org";
  vi.spyOn(proxy, "proxyFetch").mockImplementation((input, init) => {
    expect(new URL(input).origin).toBe(url);
    return fetch(local + new URL(input).pathname, init);
  });
  return { url, seen, agents, wait: wait.promise, fetch: { type: "FetchNote", url } as const };
}

it("本地主机名、保留 IP 和映射地址在抓取前拒绝", async () => {
  const { call } = await setup();
  const send = vi.spyOn(proxy, "proxyFetch").mockRejectedValue(new Error("Unexpected request"));
  for (const host of ["localhost", "LOCALHOST.", "app.localhost", "printer.local.", "127.1", "0.0.0.0",
    "10.0.0.1", "172.16.1.1", "172.31.255.254", "192.0.0.1", "192.0.2.1", "192.88.99.1", "192.168.0.1",
    "169.254.169.254", "100.64.0.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1",
    "[::]", "[::1]", "[fe80::1]", "[fc00::1]", "[2001:db8::1]", "[2001:0:1234::1]", "[3fff::1]", "[::ffff:127.0.0.1]", "[::ffff:c0a8:1]"]) {
    await expect(call({ type: "FetchNote", url: "http://" + host + ":8080/" })).rejects.toMatchObject(denied("NoteUnreachable"));
  }
  expect(send).not.toHaveBeenCalled();
});

it("域名含非标准端口直接交给代理，不预查 DNS，每次跳转都检查网址并拒绝 HTTPS 降级", async () => {
  const { call } = await setup();
  const send = vi.spyOn(proxy, "proxyFetch");
  const url = "https://example.com:8443/page";
  vi.mocked(lookup).mockClear();
  send.mockResolvedValueOnce(new Response("article", { headers: { "Content-Type": "text/plain" } }));
  expect(await call({ type: "FetchNote", url })).toMatchObject({ markdown: "article" });
  expect(send).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: "manual" }));
  expect(lookup).not.toHaveBeenCalled();
  for (const location of ["https://192.168.1.1/", "https://[::ffff:10.0.0.1]/", "https://app.local/", "http://example.com/"]) {
    send.mockClear().mockResolvedValueOnce(Response.redirect("https://example.org/next"))
      .mockResolvedValueOnce(Response.redirect(location)).mockRejectedValue(new Error("Unexpected redirect"));
    await expect(call({ type: "FetchNote", url })).rejects.toMatchObject(denied("NoteUnreachable"));
    expect(send).toHaveBeenCalledTimes(2);
  }
});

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

it("预览不落盘，跳转后正文和图片只有绝对地址，不访问图片、脚本或封面", async () => {
  const { call, home, root } = await setup();
  const { fetch, agents, seen, url } = await site();
  expect(await call(fetch)).toEqual({ type: "NotePreview", method: "local", title: "指南",
    markdown: expect.stringContaining("http://example.org/pic") });
  expect(seen).toEqual(["GET /", "GET /article/page"]);
  expect(new Set(agents).size).toBe(1);
  expect(agents[0]).toMatch(/^Mozilla\/5\.0 .*Chrome\//);
  expect(await call({ ...fetch, url: url + "/md" })).toMatchObject({ markdown: "# Test ![image](http://example.org/pic)" });
  expect(existsSync(root)).toBe(false);
  expect(existsSync(join(home, "artifacts"))).toBe(false);
});

it("正文中的内联图片、引用图片和 HTML 图片转绝对网址，代码示例不动", () => {
  const text = "![图](../a.png) ![图][b] <img src=/c.jpg> `![](/example)`\n[b]: ./b.png";
  expect(absoluteLinks(text, "https://example.org/posts/page")).toBe(
    "![图](https://example.org/a.png) ![图][b] ![](https://example.org/c.jpg) `![](/example)`\n[b]: https://example.org/posts/b.png");
  expect(absoluteLinks("[link]: ./guide.md")).toBe("[link]: ./guide.md");
  expect(absoluteLinks("![内嵌](data:image/png;base64,AAAA) ![本机](file:///pic.jpg)")).toBe("内嵌 本机");
});

it("解码先看响应头，再看 meta，未知编码用 UTF-8", async () => {
  const { call } = await setup();
  const { url } = await site();
  for (const path of ["/header", "/meta", "/unknown"]) {
    const preview = await call({ type: "FetchNote", url: url + path });
    expect(preview).toMatchObject({ markdown: expect.stringContaining(path === "/unknown" ? "正确" : "中文") });
  }
});

it("区分抓取错误，拒绝非 HTTP 地址和超限请求，取消后不留文件", async () => {
  const { call, core, root } = await setup();
  const { url, wait } = await site();
  for (const [part, code] of Object.entries({ login: "NoteLoginRequired", verify: "NoteLoginRequired",
    empty: "NoteNoContent", offline: "NoteUnreachable", bad: "NoteUnreachable", private: "NoteUnreachable", large: "FileTooLarge" })) {
    await expect(call({ type: "FetchNote", url: url + "/" + part })).rejects.toMatchObject(denied(code));
  }
  await expect(call({ type: "FetchNote", url: "file:///etc/hosts" })).rejects.toMatchObject(denied("InvalidArguments"));
  const controller = new AbortController();
  const pending = core.request(request({ type: "FetchNote", url: url + "/slow" }), controller.signal);
  await wait;
  controller.abort();
  await expect(pending).rejects.toMatchObject(denied("Cancelled"));
  expect(existsSync(root)).toBe(false);
});

it("Firecrawl 未装或未登录不发网址，X 和 Twitter 默认走 CLI，使用结构化输出和绝对图片地址", async () => {
  const { call, home, core, create } = await setup();
  const sessionId = (await create()).id;
  const { url, seen } = await site();
  vi.stubEnv("PATH", home);
  const cli = join(home, "firecrawl"), log = join(home, "argv");
  const fetch = { type: "FetchNote", url: "https://x.com/test?a=b&b=2" } as const;
  await expect(call(fetch)).rejects.toMatchObject(denied("FirecrawlNotConfigured"));
  await expect(publishArtifact(core, { sessionId, url: fetch.url })).rejects.toMatchObject({
    detail: { code: "FirecrawlNotConfigured", message: expect.stringContaining("markdown and url") } });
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
    expect(preview).toMatchObject({ method: "firecrawl", title: "动态页" });
    expect(await publishArtifact(core, { sessionId, url: target })).toMatchObject({ kind: "note", title: "动态页" });
    expect(preview.markdown).toBe("来自网页 ![](" + url + "/pic) [更多](" + url + "/more)");
    expect(readFileSync(log, "utf8")).toContain(JSON.stringify(["scrape", target, "--format", "markdown", "--only-main-content", "--json"]));
  }
  expect(seen).toEqual([]);
  await expect(call({ ...fetch, url: url + "/empty" })).rejects.toMatchObject(denied("NoteNoContent"));
  expect(readFileSync(log, "utf8")).not.toContain(url);
  expect(existsSync(join(home, ".firecrawl"))).toBe(false);
});

it("笔记列表预览只保留图表标题", () => {
  const text = "# 报告\n\n```ui stats\ntitle: 每日统计\n\n|项目|数值|\n|-|-|\n|新增|12|\n```";
  expect(bodySummary(text, "报告")).toBe("每日统计");
});

it("保存、并发重发、改标题和正文、待办关联与删除共用产物，正文只进快照", async () => {
  const { call, store, core, home } = await setup();
  const notify = vi.fn();
  store.lists.on("artifacts", notify);
  const input = { ...save, projectId: "work", markdown: "# 指南\n\n第一段", url: "https://example.org/" };
  expect(store.commandKey(input)).not.toContain("第一段");
  const [first, replay] = await Promise.all([call(input, "once"), call(input)]);
  expect(replay).toEqual(first);
  expect(first).toMatchObject({ type: "ArtifactPublished", artifact: { id: artifactId, title: "指南", kind: "note",
    summary: "第一段", latestVersion: 1, entry: "note.md", fileCount: 1, projectId: "work", sessions: [] } });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(existsSync(join(home, "artifacts", "n1"))).toBe(false);
  await call({ type: "CreateTodo", todoId: "t", title: "读指南", artifactId });
  const todos = vi.fn();
  store.lists.on("todos", todos);
  expect(await call({ ...update, title: "新标题", projectId: null })).toMatchObject({
    type: "ArtifactPublished", artifact: { title: "新标题", latestVersion: 1 } });
  expect(store.workbench.get("t").artifact).toEqual({ id: artifactId, title: "新标题" });
  await expect(call({ ...update, projectId: "missing" })).rejects.toMatchObject(denied("NotFound"));
  const changed = await call({ ...update, expectedVersion: 1, markdown: "第二段" }, "edit");
  expect(changed).toMatchObject({ type: "ArtifactPublished", artifact: { latestVersion: 2, summary: "第二段", url: input.url } });
  expect(await call({ ...update, expectedVersion: 1, markdown: "第二段" }, "edit")).toEqual(changed);
  expect(await call(input, "once")).toEqual(changed);
  expect(await call({ ...save, markdown: "旧数据" })).toEqual(changed);
  expect(store.artifacts.get(artifactId).projectId).toBeUndefined();
  expect(await readArtifact(core, { artifactId, version: 1, path: "note.md" })).toMatchObject({ text: input.markdown });
  expect(await call({ type: "GetArtifact", artifactId, version: 2 })).toMatchObject({
    artifact: { sessions: [], versions: [{ version: 2 }, { version: 1 }], files: [{ path: "note.md" }] } });
  await call({ type: "DeleteArtifact", artifactId });
  expect(store.workbench.get("t").artifact).toBeUndefined();
  expect(todos).toHaveBeenCalledTimes(2);
});

it("两端基于同一版本保存只接受一次，旧版本不改文件、标题或项目，重发命中原回执", async () => {
  const { call, store, home } = await setup();
  await call({ ...save, title: "原题", markdown: "初稿", projectId: "work" });
  const notify = vi.fn();
  store.lists.on("artifacts", notify);
  const edits = ["桌面", "手机"].map(markdown => ({ ...update, expectedVersion: 1, markdown }));
  const results = await Promise.allSettled(edits.map(edit => call(edit, edit.markdown)));
  const winner = results.findIndex(r => r.status === "fulfilled");
  expect(winner).not.toBe(-1);
  expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: denied("ArtifactChanged") });
  const accepted = edits[winner]!;
  expect(results[winner]).toMatchObject({ value: { type: "ArtifactPublished", artifact: { latestVersion: 2 } } });
  await expect(call({ ...update, expectedVersion: 1, title: "覆盖", projectId: null })).rejects.toMatchObject(denied("ArtifactChanged"));
  await expect(call({ ...update, expectedVersion: 1, markdown: "覆盖", title: "覆盖" })).rejects.toMatchObject(denied("ArtifactChanged"));
  expect(store.artifacts.detail(artifactId)).toMatchObject({
    latestVersion: 2, title: "原题", projectId: "work", versions: [{ version: 2 }, { version: 1 }],
  });
  expect(readdirSync(join(home, "artifacts", "blobs")).sort()).toEqual(
    ["初稿", accepted.markdown].map(text => hash("sha256", text)).sort());
  expect(notify).toHaveBeenCalledTimes(1);
  await call({ ...update, expectedVersion: 2, title: "新题" });
  await call({ ...update, expectedVersion: 2, markdown: "定稿" });
  expect(results[winner]).toEqual({ status: "fulfilled", value: await call(accepted, accepted.markdown) });
  expect(store.artifacts.get(artifactId)).toMatchObject({ latestVersion: 3, title: "新题" });
  expect(notify).toHaveBeenCalledTimes(3);
});

it("网址抓取失败提供后续做法，正文加网址不抓取，按来源、项目、种类和关键字分页", async () => {
  const { create, core, call, home, store } = await setup();
  const sessionId = (await create()).id;
  const { url, seen } = await site();
  await expect(publishArtifact(core, { sessionId, url: url + "/login" })).rejects.toMatchObject({
    detail: { code: "NoteLoginRequired", message: expect.stringContaining("markdown and url") } });
  await expect(publishArtifact(core, { sessionId, path: "a.md", url })).rejects.toMatchObject(denied("InvalidArguments"));
  const a = await publishArtifact(core, { sessionId, url, projectId: "current" });
  expect(a).toMatchObject({ kind: "note", title: "指南", entry: "note.md", fileCount: 1 });
  const b = await publishArtifact(core, { sessionId, markdown: "# Paste\n\n![pic](/pic)\n正文", url });
  expect(seen).toEqual(["GET /login", "GET /", "GET /article/page"]);
  expect(await readArtifact(core, { artifactId: b.artifactId, path: "note.md" })).toMatchObject({ text: expect.stringContaining(url + "/pic") });
  expect(store.artifacts.get(b.artifactId).projectId).toBeUndefined();
  writeFileSync(join(home, "readme.md"), "说明");
  expect(await publishArtifact(core, { sessionId, path: "readme.md" })).toMatchObject({ kind: "note", entry: "note.md" });
  writeFileSync(join(home, "index.html"), "<p>Hello</p>");
  const html = await publishArtifact(core, { sessionId, path: "index.html", title: "说明" });
  await expect(call({ ...update, artifactId: html.artifactId, expectedVersion: 1, markdown: "x" })).rejects.toMatchObject(denied("InvalidArguments"));
  const list = { type: "ListArtifacts", kind: "note", sessionId, query: "EXAMPLE", limit: 1 } as const;
  expect(await call(list)).toMatchObject({ artifacts: [{ id: b.artifactId }], nextCursor: b.artifactId });
  expect(await call({ ...list, cursor: b.artifactId })).toMatchObject({ artifacts: [{ id: a.artifactId }] });
  expect(await call({ ...list, projectId: "work" })).toMatchObject({ artifacts: [{ id: a.artifactId }] });
});

it("对话和插话引用只关联一次，保留全局归属，重发不重复推送", async () => {
  const { call, create, driver, store, core } = await setup();
  await call({ ...save, title: "当前标题", markdown: "不得自动带入正文" });
  const changed = vi.fn();
  store.lists.on("artifacts", changed);
  const sessionId = (await create()).id;
  const ref = { pluginId: "workbench", kind: "artifact", id: artifactId, title: "选中时的标题" };
  const resourceReferences: ResourceReferences = [{ ...ref, card: true }, ref];
  const send = { type: "SendTurn", sessionId, text: "查看", resourceReferences } as const;
  await call(send, "s");
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  await call(send, "s");
  expect(store.snapshot(sessionId).items[0]).toMatchObject({ type: "userMessage", resourceReferences });
  const input = driver.turns[0]!.text;
  expect(input).toMatch(/^<tenon-event kind="resources"/);
  expect(input.endsWith("</tenon-event>\n\n查看")).toBe(true);
  for (const part of [artifactId, ref.title, "read_artifact"]) expect(input).toContain(part);
  for (const part of ['"card"', "当前标题", "不得自动带入正文"]) expect(input).not.toContain(part);
  expect(changed).toHaveBeenCalledTimes(1);
  const turn = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error();
  await driver.ready.promise;
  const steer = vi.spyOn(core.runs.live.get(sessionId)!.native, "steerTurn");
  await call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "读", resourceReferences });
  const text = steer.mock.lastCall![1];
  expect(text).toContain(ref.title);
  expect(text).not.toContain('"card"');
  expect(text.endsWith("</tenon-event>\n\n读")).toBe(true);
  expect(store.snapshot(sessionId).items.find(i => i.type === "userMessage" && i.text === "读")).toMatchObject({ resourceReferences });
  const item = store.artifacts.get(artifactId);
  expect(item.sessions).toMatchObject([{ sessionId }]);
  expect(item.projectId).toBeUndefined();
  expect(changed).toHaveBeenCalledTimes(2);
});

it("旧库升级保留待办、关联对话和已发布页面，不读写旧笔记目录", async () => {
  const home = tempHome();
  const db = join(home, "old.db");
  const old = openDatabase(db);
  old.exec("DROP TABLE todos; DROP TABLE workbench_sessions; DROP TABLE artifact_versions; DROP TABLE artifacts");
  old.exec(`CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT, description TEXT, project_id TEXT, quadrant TEXT,
    due_date TEXT, note_id TEXT, status TEXT, created_at INTEGER, updated_at INTEGER, completed_at INTEGER) STRICT;
    CREATE TABLE notes (id TEXT PRIMARY KEY);
    CREATE TABLE note_projects (note_id TEXT REFERENCES notes(id));
    CREATE TABLE workbench_sessions (kind TEXT, resource_id TEXT, device_id TEXT, session_id TEXT, title TEXT, used_at INTEGER,
      PRIMARY KEY(kind,resource_id,device_id,session_id));
    CREATE TABLE artifacts (id TEXT PRIMARY KEY, title TEXT, kind TEXT, latest_version INTEGER, entry TEXT, file_count INTEGER,
      total_bytes INTEGER, source_session_id TEXT, project_id TEXT, created_at TEXT, updated_at TEXT) STRICT;
    CREATE TABLE artifact_versions (artifact_id TEXT REFERENCES artifacts(id) ON DELETE CASCADE, version INTEGER, entry TEXT,
      file_count INTEGER, total_bytes INTEGER, created_at TEXT, PRIMARY KEY(artifact_id,version));
    INSERT INTO todos VALUES('t','检查','正文','work',NULL,NULL,'"n"','pending',1,2,NULL);
    INSERT INTO notes VALUES('n');
    INSERT INTO note_projects VALUES('n');
    INSERT INTO workbench_sessions VALUES('todo','t','d','s','记录',2),('note','n','d','s','笔记',3);
    INSERT INTO artifacts VALUES('art_12345678-1234-1234-1234-123456789abc','页面','html',1,'index.html',1,2,'s','work','1','2');
    INSERT INTO artifact_versions SELECT id,1,entry,1,2,'2' FROM artifacts;`);
  old.close();
  mkdirSync(join(home, "notes"));
  writeFileSync(join(home, "notes", "old"), "keep");
  const { store, call, core } = testCore(new FakeRuntime(), testProject(home), db);
  await core.plugins.setEnabled(toggle);
  expect(store.workbench.get("t")).toMatchObject({ title: "检查", description: "正文", projectId: "work", sessions: [{ sessionId: "s" }] });
  expect(store.workbench.get("t").artifact).toBeUndefined();
  const id = "art_12345678-1234-1234-1234-123456789abc";
  const manifests = join(home, "artifacts", "manifests", id);
  const blobs = join(home, "artifacts", "blobs");
  mkdirSync(manifests, { recursive: true });
  mkdirSync(blobs);
  const sha256 = hash("sha256", "v1");
  writeFileSync(join(blobs, sha256), "v1");
  writeFileSync(join(manifests, "v1.json"), JSON.stringify({ entry: "index.html", totalBytes: 2,
    files: [{ path: "index.html", size: 2, mimeType: "text/html", sha256 }] }));
  expect(await readArtifact(core, { artifactId: id, path: "index.html" })).toMatchObject({ text: "v1" });
  expect(await call({ type: "GetArtifact", artifactId: id })).toMatchObject({
    artifact: { title: "页面", sessions: [], versions: [{ version: 1, entry: "index.html" }] } });
  expect(readFileSync(join(home, "notes", "old"), "utf8")).toBe("keep");
});
