import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { UsageRequest, UsageUpdated } from "@tenonade/protocol";
import { expect, it, onTestFinished } from "vitest";
import { Store } from "../src/storage/store.js";
import { UsageStore } from "../src/storage/usage.js";
import { Timeline } from "../src/core/timeline.js";
import { agyTurnUsage } from "../src/runtime/acp/agy.js";
import { AcpUsage } from "../src/runtime/acp/events.js";
import { ClaudeUsage } from "../src/runtime/claude/events.js";
import { PiUsage } from "../src/runtime/pi/events.js";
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

it("Claude 逐次报告主线请求和缓存时长，子 agent 不报输出量，整段结果到达后以它为准", async () => {
  const usage = new ClaudeUsage();
  let context: object | undefined;
  const sdk = { getContextUsage: async () => context } as never;
  const observe = async (frame: object) => {
    const events = [];
    for await (const event of usage.observe(frame as never, sdk, new AbortController().signal)) events.push(event);
    return events;
  };
  const start = { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "a", model: "opus",
    usage: { input_tokens: 4, cache_read_input_tokens: 10, cache_creation_input_tokens: 20, output_tokens: 1 } } } };
  const end = (creation?: object) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta",
    usage: { input_tokens: 4, cache_read_input_tokens: 10, cache_creation_input_tokens: 20, output_tokens: 9, cache_creation: creation } } });
  expect(await observe(start)).toEqual([]);
  expect(await observe(end({ ephemeral_5m_input_tokens: 15, ephemeral_1h_input_tokens: 5 }))).toEqual([{ type: "UsageUpdated", inputTokens: 34, outputTokens: 9,
    cacheTtlSeconds: 300, request: { at, model: "opus", inputTokens: 4, cacheReadTokens: 10, cacheWriteTokens: 20, outputTokens: 9 } }]);
  await observe(start);
  expect(await observe(end({ ephemeral_1h_input_tokens: 20 }))).toMatchObject([{ inputTokens: 68, cacheTtlSeconds: 3600 }]);
  await observe(start);
  expect((await observe(end()))[0]).not.toHaveProperty("cacheTtlSeconds");
  const child = { type: "assistant", parent_tool_use_id: "tool", message: { id: "b", model: "haiku",
    usage: { input_tokens: 3, output_tokens: 1 } } };
  expect(await observe(child)).toMatchObject([{ inputTokens: 102, request: { model: "haiku", inputTokens: 3, subagent: true } }]);
  expect(await observe(child)).toEqual([]);
  const result = { uuid: "r", total_cost_usd: 0.5, usage: { input_tokens: 12, cache_read_input_tokens: 30, cache_creation_input_tokens: 60, output_tokens: 27 } };
  context = { totalTokens: 50, rawMaxTokens: 200, categories: [
    { name: "Messages", tokens: 40, kind: "used" }, { name: "Free space", tokens: 150, kind: "free" },
  ] };
  expect(await usage.read(result as never, sdk)).toEqual({ type: "UsageUpdated",
    inputTokens: 102, outputTokens: 27, contextUsedTokens: 50, contextLimitTokens: 200, costUsd: 0.5, context: [{ name: "Messages", tokens: 40 }] });
  // 一轮进行中，每次请求完成都带上当时的占用。
  context = { totalTokens: 80, rawMaxTokens: 200 };
  await observe(start);
  expect(await observe(end())).toMatchObject([{ inputTokens: 136, outputTokens: 36, contextUsedTokens: 80, contextLimitTokens: 200, costUsd: 0.5 }]);
  // 取不到时沿用上一次的。
  context = undefined;
  await observe(start);
  expect(await observe(end())).toMatchObject([{ contextUsedTokens: 80, contextLimitTokens: 200 }]);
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
