import { once } from "node:events";
import type { QuotaWindow } from "@tenonade/protocol";
import { expect, it, vi } from "vitest";
import { agyQuota, claudeQuota, codexQuota } from "../src/runtime/quota.js";
import { FakeRuntime } from "./fake-runtime.js";
import { testCore } from "./helpers.js";
import { launch } from "./socket.js";

function window(id: string, usedRatio = 0, source: QuotaWindow["source"] = "response"): QuotaWindow {
  return { id, label: id, source, usedRatio, updatedAt: 5 };
}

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
