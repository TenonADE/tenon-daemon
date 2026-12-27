import { once } from "node:events";
import type { QuotaWindow } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { call } from "../src/mcp/server.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { Store } from "../src/storage/store.js";
import { agyQuota, claudeQuota, codexQuota } from "../src/runtime/quota.js";
import { FakeRuntime } from "./fake-runtime.js";
import { testCore } from "./helpers.js";
import { remotePair } from "./remote-pair.js";
import { launch } from "./socket.js";

function window(id: string, usedRatio = 0, source: QuotaWindow["source"] = "response"): QuotaWindow {
  return { id, label: id, source, usedRatio, updatedAt: 5 };
}

function queryDriver() {
  const driver = Object.assign(new FakeRuntime(), { refreshQuota: vi.fn<(signal: AbortSignal) => Promise<QuotaWindow[]>>() });
  Object.assign(driver.capabilities, { quotaReport: true, refreshQuota: true });
  return driver;
}

it("界面只读，Agent 查过期额度时并行刷新、共享查询，失败沿用旧值", async () => {
  const driver = queryDriver();
  const second = Object.assign(queryDriver(), { accountId: "other" as string });
  const { registry, runtime } = testCore(driver);
  const other = registry.register(second);
  await Promise.all([registry.discover(runtime.id), registry.discover(other.id)]);
  const old = { ...window("5h", 0.3), updatedAt: Date.now() - 301_000 };
  registry.quotaReporter(runtime.id)([old]);
  registry.quotaReporter(other.id)([old]);
  const next = { ...window("5h", 0.5, "query"), updatedAt: Date.now(), resetsAt: Date.now() + 60_000 };
  const query = Promise.withResolvers<QuotaWindow[]>();
  driver.refreshQuota.mockReturnValue(query.promise);
  second.refreshQuota.mockRejectedValue(new Error("offline"));
  expect(registry.list()[0]?.quota?.windows).toEqual([old]);
  expect(driver.refreshQuota).not.toHaveBeenCalled();
  const lists = Promise.all([registry.listForDelegation(), registry.listForDelegation()]);
  await vi.waitFor(() => expect(second.refreshQuota).toHaveBeenCalledOnce());
  expect(driver.refreshQuota).toHaveBeenCalledOnce();
  query.resolve([next]);
  for (const result of await lists) expect(result.map(r => r.quota?.windows)).toEqual([[next], [old]]);
  await registry.listForDelegation();
  expect(driver.refreshQuota).toHaveBeenCalledOnce();
});

function nextTimeout(ms: number) {
  const timeout = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
  onTestFinished(() => timer.mockRestore());
  return () => {
    expect(timer).toHaveBeenCalledWith(ms);
    timeout.abort();
  };
}

it("派活等到时限先返回旧值，慢查询完成后写入存储，下次直接读新值", async () => {
  const driver = queryDriver();
  const store = new Store(":memory:");
  const registry = new RuntimeRegistry("test", store);
  onTestFinished(async () => { await registry.close(); store.close(); });
  const { id } = registry.register(driver);
  await registry.discover(id);
  const old = window("weekly", 0.7);
  registry.quotaReporter(id)([old]);
  const pending = Promise.withResolvers<QuotaWindow[]>();
  driver.refreshQuota.mockReturnValue(pending.promise);
  const stopWaiting = nextTimeout(6000);
  const list = registry.listForDelegation();
  await vi.waitFor(() => expect(driver.refreshQuota).toHaveBeenCalledOnce());
  stopWaiting();
  expect((await list)[0]?.quota?.windows).toEqual([old]);
  expect(driver.refreshQuota.mock.calls[0]![0].aborted).toBe(false);
  const fresh = { ...window("weekly", 0.9, "query"), updatedAt: Date.now() };
  pending.resolve([fresh]);
  await registry.get(id).query;
  expect(store.quota(id)?.windows).toEqual([fresh]);
  expect((await registry.listForDelegation())[0]?.quota?.windows).toEqual([fresh]);
  expect(driver.refreshQuota).toHaveBeenCalledOnce();
});

it("首次探测慢于派活等待时限，探测完成后仍查询额度", async () => {
  const driver = queryDriver();
  const probe = Promise.withResolvers<{ models: [] }>();
  vi.spyOn(driver, "discover").mockReturnValue(probe.promise);
  const fresh = { ...window("5h", 0.4, "query"), updatedAt: Date.now() };
  driver.refreshQuota.mockResolvedValue([fresh]);
  const { registry, runtime } = testCore(driver);
  const stopWaiting = nextTimeout(6000);
  const list = registry.listForDelegation();
  stopWaiting();
  try {
    expect((await list)[0]?.discoveryStatus).toBe("discovering");
    expect(driver.refreshQuota).not.toHaveBeenCalled();
  } finally {
    probe.resolve({ models: [] });
  }
  await vi.waitFor(() => expect(runtime.quota?.windows).toEqual([fresh]));
});

it("手动查询卡死且不响应中止，达到独立上限后派活可重试", async () => {
  const driver = queryDriver();
  const { registry, runtime, call } = testCore(driver);
  await registry.discover(runtime.id);
  const fresh = { ...window("5h", 0.4, "query"), updatedAt: Date.now() };
  driver.refreshQuota.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue([fresh]);
  const expire = nextTimeout(15_000);
  const pending = call({ type: "RefreshQuota", runtimeId: runtime.id });
  await vi.waitFor(() => expect(driver.refreshQuota).toHaveBeenCalledOnce());
  expire();
  await expect(pending).rejects.toMatchObject({ detail: { code: "QuotaRefreshFailed" } });
  expect(driver.refreshQuota.mock.calls[0]![0].aborted).toBe(true);
  expect((await registry.listForDelegation())[0]?.quota?.windows).toEqual([fresh]);
  expect(driver.refreshQuota).toHaveBeenCalledTimes(2);
});

it("重启后 Agent 可读上次的查询和回报，过恢复时间逐窗口丢弃，换号不沿用", async () => {
  const driver = queryDriver();
  const passive = Object.assign(new FakeRuntime(), { accountId: "passive" as string });
  passive.capabilities.quotaReport = true;
  const probe = vi.spyOn(passive, "discover").mockResolvedValue({ models: [], accountKey: "first" });
  const start = vi.spyOn(passive, "startSession");
  const { home, files, client, daemon, runtime } = await launch(driver, passive);
  const queried = { ...window("monthly", 0.2, "query"), updatedAt: Date.now() };
  driver.refreshQuota.mockResolvedValue([queried]);
  const { runtimes } = await client.request({ type: "ListRuntimes" });
  expect(driver.refreshQuota).not.toHaveBeenCalled();
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id });
  const mcp = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => mcp.close());
  await call(mcp, sessionId, "list_runtimes", {});
  expect(driver.refreshQuota).toHaveBeenCalledOnce();
  const runtimeId = runtimes[1]!.id;
  await client.request({ type: "CreateSession", projectId: "work", runtimeId });
  const active = window("weekly", 0.6);
  const short = { ...window("5h", 0.9), resetsAt: Date.now() + 60_000 };
  start.mock.calls[0]![0].reportQuota!([active, short]);
  expect((await client.request({ type: "ListRuntimes" })).runtimes[1]?.quota?.windows).toEqual([active, short]);
  await daemon.close();
  const now = vi.spyOn(Date, "now").mockReturnValue(short.resetsAt);
  onTestFinished(() => now.mockRestore());
  const restarted = await startDaemon({ home, drivers: [driver, passive] });
  onTestFinished(() => restarted.close());
  const user = await Client.connect(files.socket);
  onTestFinished(() => user.close());
  const session = await user.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id });
  const agent = await Client.connect(files.socket, { sessionId: session.id });
  onTestFinished(() => agent.close());
  expect(await call(agent, session.id, "list_runtimes", {})).toMatchObject({
    runtimes: [{ quota: { windows: [queried] } }, { quota: { windows: [active] } }],
  });
  expect(driver.refreshQuota).toHaveBeenCalledOnce();
  probe.mockResolvedValue({ models: [], accountKey: "second" });
  expect((await user.request({ type: "RefreshRuntime", runtimeId })).quota).toBeUndefined();
});

it("远端目录只有 Agent 调用才在目标机查额度", async () => {
  const driver = queryDriver();
  const fresh = { ...window("weekly", 0.2, "query"), updatedAt: Date.now() };
  driver.refreshQuota.mockResolvedValue([fresh]);
  const { a, invitation, sessionId, online } = await remotePair(driver);
  await a.client.request({ type: "PairPeer", link: invitation });
  await online();
  await a.client.request({ type: "ListDelegationTargets", sessionId });
  await a.client.request({ type: "ListRemoteRuntimes" });
  expect(driver.refreshQuota).not.toHaveBeenCalled();
  const mcp = await Client.connect(a.files.socket, { sessionId });
  onTestFinished(() => mcp.close());
  expect(await call(mcp, sessionId, "list_runtimes", { includeRemote: true })).toMatchObject({
    targets: [{ runtime: { quota: { windows: [fresh] } } }],
  });
  expect(driver.refreshQuota).toHaveBeenCalledOnce();
});

it("窗口按 ID 合并，完整查询只替换开始前的数据，失败保留快照，成功可以返回空数组", async () => {
  const read = Promise.withResolvers<QuotaWindow[]>();
  const query = vi.fn(() => read.promise);
  const driver = Object.assign(new FakeRuntime(), { refreshQuota: query });
  Object.assign(driver.capabilities, { quotaReport: true, refreshQuota: true });
  const { call, registry, runtime } = testCore(driver);
  const runtimeId = runtime.id;
  await registry.discover(runtimeId);
  const report = registry.quotaReporter(runtimeId);
  const refresh = () => call({ type: "RefreshQuota", runtimeId });
  expect(runtime.quota).toBeUndefined();
  report([window("5h", 0.7), window("old")]);
  report([window("5h", 0), window("monthly", 1)]);
  expect(runtime.quota?.windows).toEqual([window("5h"), window("old"), window("monthly", 1)]);
  const pending = refresh();
  await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
  report([window("5h", 0.8), window("new")]);
  read.resolve([window("5h", 0.2, "query"), window("weekly", 0.4, "query")]);
  expect(await pending).toEqual(runtime);
  const expected = [window("5h", 0.8), window("weekly", 0.4, "query"), window("new")];
  expect(runtime.quota?.windows).toEqual(expected);
  query.mockRejectedValueOnce(new Error("failed")).mockResolvedValueOnce([]);
  await expect(refresh()).rejects.toMatchObject({ detail: { code: "QuotaRefreshFailed" } });
  expect(runtime.quota?.windows).toEqual(expected);
  expect(await refresh()).toMatchObject({ quota: { windows: [] } });
});

it("登录账号切换后旧查询、旧 Run 不得覆盖新额度，注销清除窗口", async () => {
  const pending = Promise.withResolvers<QuotaWindow[]>();
  const query = vi.fn(() => pending.promise);
  const driver = Object.assign(new FakeRuntime(), { refreshQuota: query });
  Object.assign(driver.capabilities, { quotaReport: true, refreshQuota: true });
  const probe = vi.spyOn(driver, "discover").mockResolvedValue({ models: [], accountKey: "a" });
  const { call, registry, runtime } = testCore(driver);
  const { id: runtimeId } = runtime;
  const refresh = () => call({ type: "RefreshRuntime", runtimeId });
  await refresh();
  const old = registry.quotaReporter(runtimeId);
  old([window("old")]);
  const task = call({ type: "RefreshQuota", runtimeId });
  await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
  probe.mockResolvedValue({ models: [], accountKey: "b" });
  await refresh();
  expect(runtime.quota).toBeUndefined();
  registry.quotaReporter(runtimeId)([window("new")]);
  old([window("old")]);
  pending.resolve([window("stale", 1, "query")]);
  await expect(task).rejects.toMatchObject({ detail: { code: "QuotaRefreshFailed" } });
  expect(runtime.quota?.windows).toEqual([window("new")]);
  probe.mockResolvedValue({ models: [], status: "not-logged-in" });
  await refresh();
  expect(runtime.quota).toBeUndefined();
});

it("无需 Credit 也能收到完整 Runtime，额度不进入会话日志", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.quotaReport = true;
  const start = vi.spyOn(driver, "startSession");
  const { client, create, runtime } = await launch(driver);
  const session = await create();
  await client.request({ type: "ListRuntimes", subscribe: true });
  const ready = once(client, "runtime");
  start.mock.calls[0]![0].reportQuota!([window("weekly", 0.45)]);
  expect((await ready)[0]).toEqual((await client.request({ type: "ListRuntimes" })).runtimes[0]);
  expect((await client.request({ type: "GetSnapshot", sessionId: session.id })).cursor).toBe(2);
  await expect(client.request({ type: "RefreshQuota", runtimeId: runtime.id })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "refreshQuota" },
  });
});

it("Claude 仅取真实比例，Codex 分模型池、百分比和零余额，agy 满额时允许缺少重置时间", () => {
  expect(claudeQuota({ rateLimitType: "five_hour", utilization: 0.6, resetsAt: 100, unifiedWindows: {
    seven_day: { utilization: 0 }, invalid: { utilization: 2 },
  } }, 3)).toMatchObject([
    { id: "five_hour", usedRatio: 0.6, resetsAt: 100000, durationMinutes: 300, updatedAt: 3 },
    { id: "seven_day", usedRatio: 0, durationMinutes: 10080 },
  ]);
  expect(claudeQuota({ status: "rejected", resetsAt: 100 })).toEqual([]);
  const primary = { usedPercent: 0, resetsAt: 0, windowDurationMins: 300 };
  expect(codexQuota({ rateLimitsByLimitId: {
    codex: { primary, credits: { balance: "0" }, individualLimit: { remainingPercent: 10 } },
    second: { primary: { usedPercent: 55 }, secondary: { usedPercent: 100 } },
  } }, "query", 40)).toMatchObject([
    { id: "codex:primary", usedRatio: 0, resetsAt: 0, durationMinutes: 300, updatedAt: 40 },
    { id: "codex:individualLimit", usedRatio: 0.9 }, { id: "codex:credits", remaining: 0, unit: "credits" },
    { id: "second:primary", usedRatio: 0.55 }, { id: "second:secondary", usedRatio: 1 },
  ]);
  expect(() => codexQuota({}, "query")).toThrow();
  const data = { groups: [{ name: "Pool", buckets: [
    { id: "gemini-5h", remaining_fraction: 0.25, window: "5h", reset_time: "2026-12-20T00:00:00Z" },
    { id: "3p-weekly", remaining_fraction: 1, window: "weekly" },
  ] }] };
  expect(agyQuota({ status: "SUCCESS", command: { name: "usage", data } }, 20)).toMatchObject([
    { id: "gemini-5h", source: "query", usedRatio: 0.75, resetsAt: Date.UTC(2026, 11, 20), durationMinutes: 300 },
    { id: "3p-weekly", source: "query", usedRatio: 0, durationMinutes: 10080 },
  ]);
  expect(() => agyQuota({})).toThrow();
});
