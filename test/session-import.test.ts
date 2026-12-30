import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pino } from "pino";
import { expect, it, onTestFinished, vi } from "vitest";
import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Command } from "@tenonade/protocol";
import { Core } from "../src/core/core.js";
import { addProject, readProjects } from "../src/paths.js";
import { clientFeatures, peerFeatures, requireFeatures } from "../src/peers/features.js";
import { createClaudeDriver } from "../src/runtime/claude/index.js";
import * as sdk from "../src/runtime/claude/sdk.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { Store } from "../src/storage/store.js";
import { FakeRuntime } from "./fake-runtime.js";
import { request, tempHome } from "./helpers.js";

function fixture() {
  const root = realpathSync.native(tempHome());
  const main = join(root, "main"), tree = join(root, "tree"), sub = join(main, "sub");
  const git = join(main, ".git"), linked = join(git, "worktrees", "tree");
  mkdirSync(linked, { recursive: true });
  mkdirSync(sub);
  mkdirSync(tree);
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main");
  writeFileSync(join(linked, "HEAD"), "ref: refs/heads/feat/demo");
  writeFileSync(join(linked, "commondir"), "../..");
  writeFileSync(join(linked, "gitdir"), join(tree, ".git"));
  writeFileSync(join(tree, ".git"), "gitdir: " + linked);
  const alias = join(root, "alias");
  symlinkSync(main, alias);
  const config = join(root, "config.json");
  const projectId = addProject(config, main, "test").id;
  const registry = new RuntimeRegistry("test");
  const store = new Store(":memory:");
  const core = new Core(store, () => readProjects(config, "test"), registry, pino({ level: "silent" }), config);
  const call = (command: Command, requestId?: string) => core.request(request(command, requestId), new AbortController().signal);
  const claude = createClaudeDriver();
  const driver = Object.assign(new FakeRuntime(), {
    listExternalSessions: claude.listExternalSessions!, readExternalSession: vi.fn(claude.readExternalSession!),
  });
  const runtimeId = registry.register(driver).id;
  const info = (sessionId: string, cwd: string, firstPrompt = "hello\nlater") => ({
    sessionId, cwd, firstPrompt, summary: "ignore", lastModified: 100,
  });
  const entries: SDKSessionInfo[] = [
    info("a", alias), info("a", main), info("b", sub), { ...info("empty", main, ""), summary: "" }, info("unrelated", root),
    { ...info("c", tree), customTitle: "「  feat   demo 」", lastModified: 200 },
    { ...info("assist", main), customTitle: "Tenon Assist" },
  ];
  const listSessions = vi.fn(async (_options: unknown) => entries);
  const frame = (at: number, type: string, content: unknown, meta = {}) => ({
    type, uuid: String(at), sessionId: "c", isSidechain: false,
    timestamp: new Date(at).toISOString(), message: { id: "m" + at, content }, ...meta,
  });
  const frames = [
    frame(1, "user", "injected", { isMeta: true }), frame(2, "user", "injected", { isVisibleInTranscriptOnly: true }),
    frame(3, "user", "summary", { isCompactSummary: true }), frame(4, "user", "auto", { origin: { kind: "peer" } }),
    frame(10, "user", "<system-reminder>hidden</system-reminder>hello"),
    frame(12, "assistant", [{ type: "thinking", thinking: "thought" },
      { type: "tool_use", name: "Bash", id: "x", input: { command: "pwd" } }]),
    frame(13, "user", [{ type: "tool_result", tool_use_id: "x", content: "result" }]),
    frame(14, "assistant", [{ type: "tool_use", name: "Agent", id: "child", input: { prompt: "check" } }]),
    frame(15, "assistant", [{ type: "text", text: "child detail" }], { isSidechain: true }),
    frame(16, "user", [{ type: "tool_result", tool_use_id: "child", content: "report" }]),
    frame(17, "assistant", [{ type: "text", text: "done" }]),
    frame(18, "user", "<system-reminder>hidden</system-reminder>"),
    frame(20, "user", [{ type: "text", text: "next" }], { isQueuedCommand: true, origin: { kind: "human" } }),
    frame(25, "assistant", [{ type: "tool_use", name: "Read", id: "z", input: {} }]),
  ];
  vi.stubEnv("CLAUDE_CONFIG_DIR", root);
  const dir = join(root, "projects", "project");
  mkdirSync(dir, { recursive: true });
  const writeHistory = (rows: unknown[]) => writeFileSync(join(dir, "c.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
  writeHistory(frames);
  const load = vi.spyOn(sdk, "loadClaudeSdk").mockResolvedValue({ listSessions } as unknown as sdk.ClaudeSdk);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    load.mockRestore();
    await core.close();
    store.close();
  });
  const list = { type: "ListImportableSessions", projectId } as const;
  const command = { type: "ImportSession", projectId, runtimeId, nativeSessionId: "c" } as const;
  return { call, core, store, registry, driver, main, tree, sub, list, command, listSessions, entries, frame, writeHistory };
}

it("仅用户连接协商后可导入，按实际根目录列举，单个驱动失败不影响其他结果", async () => {
  const { call, core, store, registry, main, tree, sub, list, command, listSessions } = fixture();
  for (const message of [list, command]) {
    expect(() => requireFeatures(message, clientFeatures)).not.toThrow();
    expect(() => requireFeatures(message, peerFeatures)).toThrow();
    expect(() => requireFeatures(message, {})).toThrow();
  }
  registry.register(Object.assign(new FakeRuntime(), { accountId: "skip" }));
  const bad = registry.register(Object.assign(new FakeRuntime(), { accountId: "broken",
    listExternalSessions: async () => { throw new Error("offline"); }, readExternalSession: async () => [] }));
  expect(await call(list)).toMatchObject({ failedRuntimeIds: [bad.id], sessions: [
    { nativeSessionId: "c", title: "feat demo", cwd: tree, worktree: true, branch: "feat/demo", updatedAt: 200 },
    { nativeSessionId: "a", title: "hello", cwd: main, worktree: false },
  ] });
  expect(listSessions).toHaveBeenCalledWith({ dir: tree, includeProgrammatic: false, includeWorktrees: false });
  await expect(call({ ...command, nativeSessionId: "b" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  const project = await core.addProject(sub);
  expect(await call({ ...list, projectId: project.id })).toMatchObject({ sessions: [{ nativeSessionId: "b" }] });
  store.saveScratch({ type: "Project", id: "scratch:s", deviceId: "test", name: "scratch", kind: "scratch", path: main });
  await expect(call({ ...list, projectId: "scratch:s" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
});

it("添加的子目录只导入工作树中同一相对目录的对话，不跟随指到别处的软链", async () => {
  const { call, core, sub, main, tree, list, entries } = fixture();
  const linked = join(tree, "sub");
  mkdirSync(linked);
  entries.push({ ...entries[0]!, cwd: linked, sessionId: "linked" });
  const projectId = (await core.addProject(sub)).id;
  const rootId = (await core.addProject(main)).id;
  expect(await call({ ...list, projectId })).toMatchObject({
    sessions: [{ nativeSessionId: "b", cwd: sub }, { nativeSessionId: "linked", cwd: linked, worktree: true }],
  });
  expect(await call({ ...list, projectId: rootId })).toMatchObject({ sessions: [{ nativeSessionId: "c" }, { nativeSessionId: "a" }] });
  const another = join(main, "admin");
  mkdirSync(another);
  symlinkSync(sub, join(tree, "admin"));
  expect(await call({ ...list, projectId: (await core.addProject(another)).id })).toMatchObject({ sessions: [] });
});

it("同一原生 ID 并发导入一次，保留历史时间和工具终态，恢复后在原工作树续聊", async () => {
  const { call, store, driver, tree, list, command } = fixture();
  const notify = vi.fn();
  store.lists.on("activity", notify).on("progress", notify);
  const [session, other] = await Promise.all([call(command), call(command)]);
  if (session.type !== "Session") throw new Error();
  const sessionId = session.id;
  expect(other).toMatchObject({ id: sessionId });
  expect(session).toMatchObject({ projectId: tree, createdAt: 10, updatedAt: 25, workspace: { path: tree } });
  expect(driver.readExternalSession).toHaveBeenCalledWith(tree, "c", expect.any(AbortSignal));
  expect(store.listSessions()).toHaveLength(1);
  expect(store.lastRun(sessionId)).toMatchObject({ id: session.importedRunId, status: "completed", nativeSessionId: "c" });
  expect(notify).not.toHaveBeenCalled();
  expect(store.activity(sessionId)).toEqual({ sessionId, waitingCount: 0, updatedAt: 25 });
  const { items, entities } = store.snapshot(sessionId);
  expect(entities.filter(e => e.type === "Turn")).toMatchObject([
    { status: "completed", startedAt: 10, endedAt: 17 }, { status: "cancelled", startedAt: 20, endedAt: 25 },
  ]);
  expect(items).toMatchObject([
    { type: "userMessage", text: "hello", startedAt: 10 },
    { type: "reasoning", text: "thought", startedAt: 12 },
    { type: "tool", command: "pwd", output: "result", startedAt: 12, endedAt: 13, status: "completed" },
    { type: "tool", title: "Agent", content: [{ text: "report" }], startedAt: 14, endedAt: 16 },
    { type: "agentMessage", text: "done", startedAt: 17 },
    { type: "userMessage", text: "next", startedAt: 20 }, { type: "tool", status: "cancelled", startedAt: 25 },
  ]);
  expect(await call(list)).toMatchObject({ sessions: [{ nativeSessionId: "a" }] });
  await call({ type: "UpdateSession", sessionId, archived: true });
  expect(await call(list)).toMatchObject({ sessions: [{ nativeSessionId: "c" }, { nativeSessionId: "a" }] });
  driver.readExternalSession.mockClear();
  expect(await call(command)).toMatchObject({ id: sessionId });
  expect(driver.readExternalSession).not.toHaveBeenCalled();
  expect(store.listSessions()).toHaveLength(1);
  expect(store.snapshot(sessionId).items).toEqual(items);
  driver.started.push("c");
  const resume = vi.spyOn(driver, "resumeSession");
  expect(await call({ type: "ListProjects" })).toMatchObject({ projects: [{}, { path: tree }] });
  await call({ type: "SendTurn", sessionId, text: "continue" });
  expect(resume).toHaveBeenCalledWith(expect.objectContaining({ project: expect.objectContaining({ path: tree }) }), "c");
  expect(driver.started).toEqual(["c"]);
  expect(notify).toHaveBeenCalled();
  expect(store.session(sessionId).updatedAt).toBeGreaterThan(25);
  await vi.waitFor(() => expect(store.activity(sessionId).status).toBe("completed"));
});

it("两次压缩后没有新输入也按文件顺序导入，忽略断链、重复 UUID、注入和子代理", async () => {
  const { call, command, store, frame, writeHistory } = fixture();
  const boundary = (at: number) => frame(at, "system", "", {
    subtype: "compact_boundary", logicalParentUuid: "missing", compactMetadata: { preTokens: 300, postTokens: 50 },
  });
  const first = frame(1, "user", "<kettu-plan>hidden</kettu-plan>\n<environment_context>env</environment_context>first");
  const reply = frame(2, "assistant", [{ type: "text", text: "one" }]);
  writeHistory([
    first, reply, boundary(3), frame(4, "user", "summary", { isCompactSummary: true }),
    first, reply, boundary(3), frame(5, "user", "child", { isSidechain: true }),
    frame(6, "assistant", [{ type: "text", text: "detail" }], { isSidechain: true }),
    frame(7, "user", [{ type: "image" }, { type: "text", text: "second" }], { parentUuid: "missing" }),
    frame(8, "assistant", [{ type: "text", text: "two" }]), boundary(9),
    frame(10, "user", "summary", { isCompactSummary: true }),
    frame(11, "user", "<kettu-plan>hidden</kettu-plan>"),
  ]);
  const session = await call(command);
  if (session.type !== "Session") throw new Error();
  expect(store.snapshot(session.id).items).toMatchObject([
    { type: "userMessage", text: "first" }, { type: "agentMessage", text: "one" },
    { type: "compaction", status: "completed", startedAt: 3, beforeTokens: 300, afterTokens: 50 },
    { type: "userMessage", text: "second" }, { type: "agentMessage", text: "two" },
    { type: "compaction", status: "completed", startedAt: 9 },
  ]);
  expect(store.activity(session.id)).toMatchObject({ updatedAt: 9, waitingCount: 0 });
});

it("列表缺首句时用清理后的 summary，编辑工具从磁盘的 toolUseResult 恢复 diff", async () => {
  const { call, command, store, list, main, entries, frame, writeHistory } = fixture();
  entries.push({ sessionId: "image", cwd: main, summary: "<kettu-plan>plan</kettu-plan>image", lastModified: 300 });
  const result = await call(list);
  if (result.type !== "ListImportableSessionsResult") throw new Error();
  expect(result.sessions[0]).toMatchObject({ nativeSessionId: "image", title: "image" });
  writeHistory([
    frame(1, "user", "edit"),
    frame(2, "assistant", [{ type: "tool_use", id: "e", name: "Edit", input: { file_path: "a" } }]),
    frame(3, "user", [{ type: "tool_result", tool_use_id: "e", content: "ok" }], {
      toolUseResult: { filePath: "a", structuredPatch: [{ oldStart: 1, newStart: 1, lines: ["-old", "+new"] }] },
    }),
    frame(4, "assistant", [{ type: "text", text: "done" }]),
  ]);
  const session = await call(command);
  if (session.type !== "Session") throw new Error();
  expect(store.snapshot(session.id).items[1]).toMatchObject({
    type: "tool", status: "completed", content: [{ type: "diff", path: "a", additions: 1, deletions: 1 }],
  });
});

it("排除 Tenon 自建会话，归档也不作为外部对话恢复", async () => {
  const { call, driver, entries, command, list } = fixture();
  const session = await call({ type: "CreateSession", projectId: list.projectId, runtimeId: command.runtimeId });
  if (session.type !== "Session") throw new Error();
  entries[0]!.sessionId = entries[1]!.sessionId = driver.started[0]!;
  await call({ type: "UpdateSession", sessionId: session.id, archived: true });
  expect(await call(list)).toMatchObject({ sessions: [{ nativeSessionId: "c" }] });
});

it("第二轮写入失败回滚会话和工作树登记，原请求可以重试", async () => {
  const { call, store, command } = fixture();
  const write = vi.spyOn(store.attachments, "markSent").mockImplementationOnce(() => {})
    .mockImplementationOnce(() => { throw new Error("second message"); });
  await expect(call(command, "retry")).rejects.toThrow("second message");
  expect(write).toHaveBeenCalledTimes(2);
  expect(store.listSessions(undefined, true)).toEqual([]);
  expect(store.nativeSessions(command.runtimeId).size).toBe(0);
  expect(await call({ type: "ListProjects" })).toMatchObject({ projects: [{ id: command.projectId }] });
  write.mockRestore();
  expect(await call(command, "retry")).toMatchObject({ type: "Session" });
});
