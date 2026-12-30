import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { UsageRequest, UsageUpdated } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Store } from "../src/storage/store.js";
import { UsageStore } from "../src/storage/usage.js";
import { Timeline } from "../src/core/timeline.js";
import { agyTurnUsage } from "../src/runtime/acp/agy.js";
import { AcpUsage } from "../src/runtime/acp/events.js";
import { ClaudeUsage } from "../src/runtime/claude/events.js";
import { definitions } from "../src/runtime/codex/context.js";
import { CodexItems, CodexTiming } from "../src/runtime/codex/events.js";
import { PiItems, PiUsage } from "../src/runtime/pi/events.js";
import { tempHome } from "./helpers.js";

const at = expect.any(Number);
const session = { type: "Session", id: "s", projectId: "p", runtimeId: "r", kind: "main", readOnly: false, canDelegate: true, config: {} } as const;
const run = { type: "Run", id: "run", sessionId: "s", runtimeId: "r", nativeSessionId: "n", status: "running" } as const;
const turn = { type: "Turn", id: "t", runId: "run", text: "go", config: {}, status: "running" } as const;

function open(path = ":memory:", id = "s") {
  const store = new Store(path);
  if (path === ":memory:") onTestFinished(() => store.close());
  store.commit(id, [{ type: "SessionCreated", session: { ...session, id } }, { type: "RunStarted", run: { ...run, id: "run-" + id, sessionId: id } },
    { type: "TurnStarted", turn: { ...turn, id: "turn-" + id, runId: "run-" + id } }]);
  const timeline = new Timeline(store, { ...run, id: "run-" + id, sessionId: id }, { ...turn, id: "turn-" + id }, new AbortController().signal, new Set());
  const report = (request?: UsageRequest, extra: Partial<UsageUpdated> = {}, route?: string) =>
    timeline.accept({ type: "UsageUpdated", inputTokens: 1, outputTokens: 1, ...(request && { request }), ...extra, route }, () => {});
  return { store, timeline, report };
}

it("请求按会话保存，子 agent 单独标记，主线的缓存时间不受它影响", () => {
  const { store, timeline, report } = open();
  report({ at: 100, model: "m", inputTokens: 5, cacheReadTokens: 10, outputTokens: 2 }, { cacheTtlSeconds: 300 });
  // 没有写缓存的请求沿用上次的时长。
  report({ at: 200, model: "m", inputTokens: 1, cacheReadTokens: 15, outputTokens: 1 });
  report({ at: 300, inputTokens: 7, subagent: true });
  timeline.accept({ type: "ChildStarted", id: "c", task: "work" }, () => {});
  report({ at: 400, model: "small", inputTokens: 9, outputTokens: 3 }, {}, "c");
  expect(store.usage("s")).toMatchObject({ cacheTtlSeconds: 300, lastRequestAt: 200 });
  const { requests } = store.requests.list({ type: "ListUsageRequests", sessionId: "s" });
  expect(requests).toMatchObject([
    { sessionId: "s", childSessionId: expect.any(String), request: { at: 400, subagent: true } },
    { sessionId: "s", runtimeId: "r", runId: "run-s", turnId: "turn-s", request: { at: 300, subagent: true } },
    { request: { at: 200 } }, { request: { at: 100 } },
  ]);
  expect(requests[2]!.request).not.toHaveProperty("subagent");
  expect(store.requests.summary({ type: "SummarizeUsage", sessionId: "s" })).toEqual({ type: "UsageSummary", groups: [{
    main: { requests: 2, inputTokens: 6, cacheReadTokens: 25, cacheWriteTokens: 0, outputTokens: 3 },
    subagents: { requests: 2, inputTokens: 16, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3 },
  }] });
  expect(store.requests.summary({ type: "SummarizeUsage", groupBy: "model" }).groups.map(g => g.key)).toEqual(["m", "small", undefined]);
});

it("同轮主线与并行子任务只统计一次，手机只取最近可测主线和合计", () => {
  const { store, timeline, report } = open();
  for (let i = 1; i <= 18; i++) report({ at: i, inputTokens: 3, outputTokens: 50, durationMs: 1200, firstTokenMs: 200 });
  timeline.accept({ type: "ChildStarted", id: "a", task: "a" }, () => {});
  report({ at: 19, inputTokens: 100, outputTokens: 200 }, {}, "a");
  timeline.accept({ type: "ChildStarted", id: "b", route: "a", task: "b" }, () => {});
  report({ at: 20, inputTokens: 500, outputTokens: 100 }, {}, "b");
  report({ at: 21, inputTokens: 1, outputTokens: 1, durationMs: 2 });
  const command = { type: "ListUsageRequests", sessionId: "s" } as const;
  const page = store.usageRequests(command, new Map());
  expect(page.requests.filter(r => r.childSessionId).map(r => r.parentTurnId)).toEqual(["turn-s", "turn-s"]);
  expect(page.requests[1]?.turnId).not.toBe("turn-s");
  const brief = store.usageRequests({ ...command, overview: true }, new Map());
  expect(brief.requests.map(r => r.request.at)).toEqual(Array.from({ length: 12 }, (_, i) => 18 - i));
  expect(brief.nextCursor).toBeUndefined();
  expect(brief.overview?.turn).toEqual(brief.overview?.total);
  expect(brief.overview).toMatchObject({ limited: false, turnId: "turn-s", total: {
    requests: 21, subagentRequests: 2, input: 655, output: 1201, firstTokenMs: 200, speed: 50, timedRequests: 18,
  } });
  expect(() => store.usageRequests({ ...command, overview: true, since: 0 }, new Map())).toThrow("Usage overview");
});

it("分页、时间范围和跨会话汇总，重启后仍可查", () => {
  const path = join(tempHome(), "db");
  const first = open(path);
  for (let i = 0; i < 5; i++) first.report({ at: i * 10, inputTokens: 1 });
  first.store.close();
  const { store, report } = open(path, "other");
  onTestFinished(() => store.close());
  report({ at: 25, inputTokens: 100, calls: 3 });
  const list = (fields: object) => store.requests.list({ type: "ListUsageRequests", sessionId: "s", ...fields });
  const page = list({ limit: 2 });
  expect(page.requests.map(r => r.request.at)).toEqual([40, 30]);
  const next = list({ limit: 3, cursor: page.nextCursor });
  expect(next.requests.map(r => r.request.at)).toEqual([20, 10, 0]);
  expect(next).not.toHaveProperty("nextCursor");
  expect(() => list({ cursor: "x" })).toThrow("Invalid usage cursor");
  expect(list({ since: 10, until: 30 }).requests.map(r => r.request.at)).toEqual([20, 10]);
  expect(store.requests.summary({ type: "SummarizeUsage", since: 20, until: 31, groupBy: "session" }).groups).toMatchObject([
    { key: "other", main: { requests: 3, inputTokens: 100 } }, { key: "s", main: { requests: 2, inputTokens: 2 } },
  ]);
});

it("单个会话和全库都有上限，超出时删最早的", () => {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE usage_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, at INTEGER, payload TEXT)");
  const usage = new UsageStore(db, { session: 3, total: 5 });
  const add = (sessionId: string, at: number) => usage.add({ sessionId, runtimeId: "r", runId: "x", request: { at, inputTokens: 1 } });
  const times = () => usage.list({ type: "ListUsageRequests" }).requests.map(r => r.sessionId + r.request.at);
  for (let i = 0; i < 4; i++) add("a", i);
  expect(times()).toEqual(["a3", "a2", "a1"]);
  for (let i = 4; i < 7; i++) add("b", i);
  expect(times()).toEqual(["b6", "b5", "b4", "a3", "a2"]);
});

it("单会话清理留下的 ID 空洞不占全库名额", () => {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE usage_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, at INTEGER, payload TEXT)");
  const usage = new UsageStore(db, { session: 2, total: 4 });
  const add = (sessionId: string, at: number) => usage.add({ sessionId, runtimeId: "r", runId: "x", request: { at, inputTokens: 1 } });
  const times = () => usage.list({ type: "ListUsageRequests" }).requests.map(r => r.sessionId + r.request.at);
  add("old", 0);
  add("old", 1);
  for (let i = 2; i < 20; i++) add("busy", i);
  expect(times()).toEqual(["busy19", "busy18", "old1", "old0"]);
  add("new", 20);
  expect(times()).toEqual(["new20", "busy19", "busy18", "old1"]);
});

it("Claude 逐次报告主线请求和缓存时长，整段结果到达后以它为准", async () => {
  const usage = new ClaudeUsage();
  let context: object | undefined;
  const sdk = { getContextUsage: async () => context } as never;
  const observe = async (frame: object) => {
    const events = [];
    for await (const event of usage.observe(frame as never, sdk, new AbortController().signal)) events.push(event);
    return events;
  };
  const start = (creation?: object) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "a", model: "opus",
    usage: { input_tokens: 4, cache_read_input_tokens: 10, cache_creation_input_tokens: 20, output_tokens: 1, cache_creation: creation } } } });
  const end = { type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta",
    usage: { input_tokens: 4, cache_read_input_tokens: 10, cache_creation_input_tokens: 20, output_tokens: 9 } } };
  expect(await observe(start({ ephemeral_1h_input_tokens: 20 }))).toEqual([]);
  expect(await observe(end)).toEqual([{ type: "UsageUpdated", inputTokens: 34, outputTokens: 9,
    cacheTtlSeconds: 3600, request: { at, model: "opus", inputTokens: 4, cacheReadTokens: 10, cacheWriteTokens: 20, outputTokens: 9 } }]);
  await observe(start({ ephemeral_5m_input_tokens: 15, ephemeral_1h_input_tokens: 5 }));
  expect(await observe(end)).toMatchObject([{ inputTokens: 68, cacheTtlSeconds: 300 }]);
  await observe(start());
  expect((await observe(end))[0]).not.toHaveProperty("cacheTtlSeconds");
  const result = { uuid: "r", total_cost_usd: 0.5, usage: { input_tokens: 12, cache_read_input_tokens: 30, cache_creation_input_tokens: 60, output_tokens: 27 } };
  context = { totalTokens: 50, rawMaxTokens: 200, categories: [
    { name: "Messages", tokens: 40, kind: "used" }, { name: "Free space", tokens: 150, kind: "free" },
  ] };
  expect(await usage.read(result as never, sdk)).toEqual({ type: "UsageUpdated",
    inputTokens: 102, outputTokens: 27, contextUsedTokens: 50, contextLimitTokens: 200, costUsd: 0.5, context: [{ name: "Messages", tokens: 40 }] });
  // 一轮进行中，每次请求完成都带上当时的占用。
  context = { totalTokens: 80, rawMaxTokens: 200 };
  await observe(start());
  expect(await observe(end)).toMatchObject([{ inputTokens: 136, outputTokens: 36, contextUsedTokens: 80, contextLimitTokens: 200, costUsd: 0.5 }]);
  // 取不到时沿用上一次的。
  context = undefined;
  await observe(start());
  expect(await observe(end)).toMatchObject([{ contextUsedTokens: 80, contextLimitTokens: 200 }]);
});

it("Claude 的分类和预留来自同一次摘要，具体文件和工具名只在按需查看时提供", async () => {
  const usage = new ClaudeUsage();
  let summary: object = { totalTokens: 210, rawMaxTokens: 1000, isAutoCompactEnabled: true, autoCompactThreshold: 840,
    categories: [{ id: "memory_files", name: "Files", tokens: 80, kind: "used" }, { name: "MCP tools", tokens: 130, kind: "used" },
      { name: "Reserved", tokens: 100, kind: "buffer" }, { name: "Other tools", tokens: 800, kind: "deferred" }],
    memoryFiles: [{ path: "/work/CLAUDE.md", tokens: 80 }],
    mcpTools: [{ name: "mcp__sample__read", tokens: 130 }, { name: "hidden", tokens: 300, isLoaded: false }] };
  const sdk = { getContextUsage: vi.fn(async () => summary) };
  const result = () => usage.read({ modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } } as never, sdk as never);
  const first = await result();
  expect(sdk.getContextUsage).toHaveBeenCalledWith({ detail: "summary" });
  expect(first).toMatchObject({ contextUsedTokens: 210, contextReserveTokens: 100, contextAutoCompactTokens: 840,
    context: [{ name: "Memory files", tokens: 80 }, { name: "MCP tools", tokens: 130 }] });
  expect(JSON.stringify(first)).not.toContain("CLAUDE.md");
  expect(usage.details("/work")).toEqual({ usedTokens: 210, categories: [
    { name: "Memory files", items: [{ name: "CLAUDE.md", tokens: 80 }] },
    { name: "MCP tools", items: [{ name: "sample · read", tokens: 130 }] },
  ] });
  summary = { totalTokens: 320, rawMaxTokens: 1000 };
  expect(await result()).not.toHaveProperty("context");
  expect(usage.details("/work")?.categories).toEqual([]);
});

it("Codex 只估算已启用的技能目录和 MCP 定义，处理分页与单侧不可用", async () => {
  const request = vi.fn(async (method: string, params: { cursor?: string }) => {
    if (method === "skills/list") return { data: [{ skills: [{ name: "off" }, { enabled: true, name: "demo", description: "read", path: "/home/demo" }] }] };
    if (params.cursor) return { data: [{ name: "disabled", runtimeStatus: "disabled" }, { name: "bad", toolsError: "offline" }] };
    return { nextCursor: "next", data: [{ name: "sample", tools: { echo: { inputSchema: { type: "object" }, description: "Echo" } } }] };
  });
  const read = () => definitions({ request } as never, "t", "/project", new AbortController().signal);
  const first = await read();
  expect(first).toMatchObject({ definitions: [
    { name: "skills", items: [{ name: "demo", tokens: 5 }] },
    { name: "mcp", partial: true, items: [{ name: "sample", tokens: expect.any(Number) }] },
  ] });
  expect(JSON.stringify(first)).not.toMatch(/\/home|Echo/);
  expect(request).toHaveBeenCalledWith("mcpServerStatus/list", expect.objectContaining({ threadId: "t", cursor: "next" }), 5000);
  request.mockRejectedValueOnce(new Error("skills unavailable"));
  expect((await read()).definitions?.map(g => g.name)).toEqual(["mcp"]);
});

it("Pi 给出缓存、模型和费用", () => {
  const usage = new PiUsage();
  const message = { model: "gpt", usage: { input: 5, output: 2, cacheRead: 7, cacheWrite: 1, totalTokens: 15, cost: { total: 0.25 } } };
  expect([...usage.read(message, 100)]).toEqual([{ type: "UsageUpdated", inputTokens: 5, outputTokens: 2, costUsd: 0.25,
    contextUsedTokens: 15, contextLimitTokens: 100,
    request: { at, model: "gpt", inputTokens: 5, cacheReadTokens: 7, cacheWriteTokens: 1, outputTokens: 2 } }]);
  expect([...usage.read(message)]).toMatchObject([{ inputTokens: 10, costUsd: 0.5 }]);
});

it("agy 由本轮累计拆出单次请求并报告占用，Grok 只有整轮合计且没有占用", () => {
  const agy = new AcpUsage(agyTurnUsage);
  const turnUsage = (inputTokens: number, cachedReadTokens: number, outputTokens: number) => ({ inputTokens, cachedReadTokens, outputTokens,
    cachedWriteTokens: 0, totalTokens: inputTokens + cachedReadTokens + outputTokens });
  const update = (used: number, usage?: object) => [...agy.window({ used, size: 1000, ...(usage && { _meta: { antigravity: { turnUsage: usage } } }) })];
  expect(update(0)).toEqual([]);
  expect(update(12, turnUsage(10, 0, 2))).toMatchObject([{ inputTokens: 10, contextUsedTokens: 12, contextLimitTokens: 1000,
    request: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 2 } }]);
  expect(update(12, turnUsage(10, 0, 2))).toEqual([]);
  expect(update(30, turnUsage(15, 9, 5))).toMatchObject([{ inputTokens: 15, request: { inputTokens: 5, cacheReadTokens: 9, outputTokens: 3 } }]);
  const [final] = agy.prompt({ usage: turnUsage(15, 9, 5) });
  expect(final).toMatchObject({ inputTokens: 15, outputTokens: 5, contextUsedTokens: 30 });
  expect(final).not.toHaveProperty("request");
  expect(update(40, turnUsage(4, 20, 1))).toMatchObject([{ inputTokens: 19, request: { inputTokens: 4, cacheReadTokens: 20 } }]);

  const [grok] = new AcpUsage().prompt({ _meta: { usage: { inputTokens: 100, cachedReadTokens: 80, cacheCreationTokens: 5, outputTokens: 7,
    totalTokens: 107, modelCalls: 2, modelUsage: { "grok-4": {} } } } });
  expect(grok).toMatchObject({ inputTokens: 100, outputTokens: 7, contextUsedTokens: undefined,
    request: { model: "grok-4", inputTokens: 15, cacheReadTokens: 80, cacheWriteTokens: 5, outputTokens: 7, calls: 2 } });
});

function clock() {
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  onTestFinished(() => { now.mockRestore(); });
  return (time: number) => now.mockReturnValue(time);
}

it("Claude 从每条 message_start 的 ttft_ms 还原起点，首段取第一个块，at 保持不变", async () => {
  const time = clock();
  const usage = new ClaudeUsage();
  const observe = async (event: object, ttft_ms?: number) => {
    const frame = { type: "stream_event", event, ttft_ms };
    const events = [];
    for await (const e of usage.observe(frame as never, {} as never, new AbortController().signal)) events.push(e);
    return events;
  };
  const start = { type: "message_start", message: { model: "m" } };
  const end = { type: "message_delta", usage: { output_tokens: 2 } };
  await observe(start, 200);
  time(1010);
  await observe({ type: "content_block_start", content_block: { type: "tool_use" } });
  time(1100);
  await observe({ type: "content_block_delta" });
  time(1200);
  expect(await observe(end)).toMatchObject([{ request: { at: 1000, durationMs: 400, firstTokenMs: 210 } }]);
  await observe(start, 100);
  await observe(start);
  time(1500);
  expect((await observe(end))[0]).not.toHaveProperty("request.durationMs");
});

it("Pi 助手时间早于 message_start，首个工具参数更新也算输出，重试和压缩不沿用起点", () => {
  const time = clock();
  const items = new PiItems(".", new PiUsage());
  const read = (type: string, fields = {}) => [...items.read({ type, ...fields })];
  const end = () => read("message_end", { message: { role: "assistant", stopReason: "toolUse",
    usage: { input: 3, output: 2, totalTokens: 5 } } });
  read("turn_start");
  time(1200);
  read("message_start", { message: { role: "assistant", timestamp: 1020 } });
  read("message_update", { assistantMessageEvent: { type: "toolcall_delta" } });
  time(1320);
  expect(end()).toMatchObject([{ request: { at: 1320, durationMs: 300, firstTokenMs: 180 } }]);
  for (const type of ["auto_retry_start", "auto_compaction_start"]) {
    read("turn_start");
    read(type);
    time(Date.now() + 500);
    expect(end()[0]).not.toHaveProperty("request.durationMs");
  }
});

it("Codex 用量晚于并行工具和审批，前后两次请求都不计入等待和执行时间", () => {
  const time = clock();
  const timing = new CodexTiming();
  const items = new CodexItems();
  const emit = (method: string, params: Record<string, unknown>) => {
    const frame = { method, params };
    return [...items.read(frame, timing.observe(frame))];
  };
  const usage = (fresh = true) => emit("thread/tokenUsage/updated", { fresh, tokenUsage: {
    total: { inputTokens: 20, outputTokens: 10 }, last: { inputTokens: 5, outputTokens: 4 },
  } });
  const tool = (id: string, state: string) => emit("item/" + state, { item: { type: "commandExecution", command: "pwd", id } });
  timing.start();
  time(1150);
  emit("item/started", { item: { type: "reasoning", id: "r" } });
  time(1400);
  tool("a", "started");
  tool("b", "started");
  timing.pause("request:0");
  time(2000);
  tool("a", "completed");
  time(9000);
  timing.resume("request:0");
  time(12000);
  tool("b", "completed");
  time(12010);
  usage(false);
  expect(usage()).toMatchObject([{ request: { durationMs: 400, firstTokenMs: 150 } }]);
  time(12200);
  emit("item/agentMessage/delta", { itemId: "m", delta: "ok" });
  time(12500);
  expect(usage()).toMatchObject([{ request: { durationMs: 500, firstTokenMs: 200 } }]);
  timing.start();
  emit("item/started", { item: { type: "contextCompaction", id: "c" } });
  time(13500);
  expect(usage()[0]).not.toHaveProperty("request.durationMs");
  timing.start();
  emit("error", { willRetry: true });
  time(14500);
  expect(usage()[0]).not.toHaveProperty("request.durationMs");
});

it("Codex 连续用量之间没有工具结束，下一次从上一条用量起算，不拿工具结束后的尾差当耗时", () => {
  const time = clock();
  const timer = new CodexTiming();
  const usage = () => timer.observe({ method: "thread/tokenUsage/updated", params: { fresh: true } });
  const emit = (method: string, type: string) => timer.observe({ method: "item/" + method, params: { item: { id: type, type } } });
  timer.start();
  time(2000);
  usage();
  time(7406);
  emit("started", "reasoning");
  time(9889);
  emit("started", "commandExecution");
  time(12947);
  emit("completed", "commandExecution");
  time(12961);
  expect(usage()).toEqual({ durationMs: 7889, firstTokenMs: 5406 });
  time(14000);
  emit("started", "agentMessage");
  time(17000);
  expect(usage()).toEqual({ durationMs: 4053, firstTokenMs: 1053 });
});

it("Codex 异步回答在下一次输出前回显，等用户的时间不计入首字延迟", () => {
  const time = clock();
  const timer = new CodexTiming();
  const usage = () => timer.observe({ method: "thread/tokenUsage/updated", params: { fresh: true } });
  timer.start();
  time(1500);
  usage();
  time(61_500);
  timer.inputDelivered();
  time(62_500);
  timer.observe({ method: "item/agentMessage/delta", params: { delta: "ok" } });
  time(63_000);
  timer.inputDelivered();
  time(64_500);
  expect(usage()).toEqual({ durationMs: 3000, firstTokenMs: 1000 });
});

it("Codex 未知起点时，迟到的用量不取走下一次的计时", () => {
  const time = clock();
  const timer = new CodexTiming();
  const usage = () => timer.observe({ method: "thread/tokenUsage/updated", params: { fresh: true } });
  timer.pause("cmd");
  time(3000);
  timer.resume("cmd");
  time(3010);
  expect(usage()?.durationMs).toBeUndefined();
  time(4000);
  timer.observe({ method: "item/agentMessage/delta", params: { delta: "ok" } });
  time(5000);
  expect(usage()).toEqual({ durationMs: 2000, firstTokenMs: 1000 });
});

it("ACP 逐次用量按末个工具结束重新计时，整轮合计只在明确单次时计时", () => {
  const time = clock();
  const agy = new AcpUsage(agyTurnUsage);
  const window = (n: number) => [...agy.window({ _meta: { antigravity: { turnUsage: { inputTokens: n, outputTokens: n } } } })];
  agy.begin(false);
  time(1100);
  agy.observe({ sessionUpdate: "agent_thought_chunk" });
  time(1300);
  expect(window(5)).toMatchObject([{ request: { durationMs: 300, firstTokenMs: 100 } }]);
  agy.observe({ sessionUpdate: "tool_call", toolCallId: "t" });
  time(9000);
  agy.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
  time(9050);
  agy.observe({ sessionUpdate: "agent_message_chunk" });
  time(9300);
  expect(window(10)).toMatchObject([{ request: { durationMs: 300, firstTokenMs: 50 } }]);
  const grok = new AcpUsage();
  const prompt = (modelCalls?: number) => {
    grok.begin(false);
    time(Date.now() + 50);
    grok.observe({ sessionUpdate: "agent_message_chunk" });
    time(Date.now() + 250);
    return [...grok.prompt({ stopReason: "end_turn", usage: { modelCalls, inputTokens: 5, outputTokens: 3 } })][0];
  };
  expect(prompt(1)).toMatchObject({ request: { durationMs: 300, firstTokenMs: 50 } });
  expect(prompt(2)).not.toHaveProperty("request.durationMs");
  expect(prompt()).not.toHaveProperty("request.firstTokenMs");
});
