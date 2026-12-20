import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { createGrokDriver } from "../src/runtime/acp/index.js";
import { createCodexDriver } from "../src/runtime/codex/index.js";
import { createPiDriver } from "../src/runtime/pi/index.js";
import { FakeRuntime } from "./fake-runtime.js";
import { testCore } from "./helpers.js";
import { launch } from "./socket.js";

function delayed(accountId = "slow") {
  const driver = new FakeRuntime();
  Object.assign(driver, { accountId });
  const gate = Promise.withResolvers<void>();
  const discover = driver.discover.bind(driver);
  const probe = vi.spyOn(driver, "discover").mockImplementation(async () => {
    await gate.promise;
    return { ...await discover(), capabilities: { planMode: false } };
  });
  return { driver, probe, release: gate.resolve, fail: gate.reject };
}

it.each(["grok", "codex", "pi"])("关闭 daemon 时回收卡在探测阶段的 %s 子进程", async harness => {
  const started = Promise.withResolvers<ChildProcessWithoutNullStreams>();
  const spawnProbe = () => {
    // 消费初始化请求但不回复，直到 daemon 关闭 stdin。
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
    started.resolve(child);
    return child;
  };
  const driver = harness === "grok" ? createGrokDriver("grok", spawnProbe) :
    harness === "pi" ? createPiDriver("pi", spawnProbe) : createCodexDriver({ launch: spawnProbe });
  const { core, call } = testCore(driver);
  await call({ type: "ListRuntimes" });
  const child = await started.promise;
  onTestFinished(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  await core.close();
  expect(child.exitCode).toBe(0);
});

it("慢驱动未返回时能列出目录、使用其他驱动，只有选中它的会话等待同一次探测", async () => {
  const slow = delayed();
  const { registry, call, create } = testCore(new FakeRuntime());
  const runtimeId = registry.register(slow.driver).id;
  const initial = await call({ type: "ListRuntimes" });
  const opening = call({ type: "CreateSession", projectId: "work", runtimeId });
  await create();
  expect(slow.driver.started).toHaveLength(0);
  expect(await call({ type: "ListRuntimes" })).toMatchObject({ runtimes: [
    { discoveryStatus: "ready", models: [{ id: "demo" }] },
    { discoveryStatus: "discovering", models: [] },
  ] });
  slow.release();
  await expect(opening).resolves.toMatchObject({ runtimeId });
  expect(slow.probe).toHaveBeenCalledOnce();
  expect(registry.list()[1]).toMatchObject({
    discoveryStatus: "ready", models: [{ id: "demo" }], capabilities: { planMode: false },
  });
  expect(initial).toMatchObject({ runtimes: [{ models: [] }, { models: [], discoveryStatus: "discovering" }] });
});

it("订阅按连接去重，退订和单次查询不再收到更新，取消一个等待不影响另一个", async () => {
  const slow = delayed();
  const { client, connect, runtime, create } = await launch(slow.driver);
  const other = await connect();
  const changes = vi.fn();
  const inactive = vi.fn();
  client.on("runtime", changes);
  other.on("runtime", inactive);
  const watch = { type: "ListRuntimes", subscribe: true } as const;
  await client.request(watch);
  await client.request(watch);
  await other.request(watch);
  await other.request({ ...watch, subscribe: false });
  await other.request({ type: "ListRuntimes" });
  const waiting = create();
  const cancelled = client.request({ type: "CreateSession", runtimeId: runtime.id, projectId: "work" }, "cancel");
  client.cancel("cancel");
  await expect(cancelled).rejects.toMatchObject({ detail: { code: "Cancelled" } });
  const ready = once(client, "runtime");
  slow.release();
  await waiting;
  expect(await ready).toMatchObject([{ id: runtime.id, discoveryStatus: "ready", models: [{ id: "demo" }] }]);
  await other.request({ type: "ListRuntimes" });
  expect(changes).toHaveBeenCalledOnce();
  expect(inactive).not.toHaveBeenCalled();
  expect(slow.probe).toHaveBeenCalledOnce();
});

it("同步探测错误保留单行原因，列目录不重试，带配置发送时重新探测并推送恢复", async () => {
  const driver = new FakeRuntime();
  const probe = vi.spyOn(driver, "discover").mockImplementationOnce(() => { throw new Error("offline\ntrace"); })
    .mockRejectedValueOnce(new Error("offline"));
  const { client, runtime, create } = await launch(driver);
  const failed = { id: runtime.id, discoveryStatus: "failed", discoveryError: "offline" };
  expect((await client.request({ type: "ListRuntimes", subscribe: true })).runtimes).toMatchObject([failed]);
  expect((await client.request({ type: "ListRuntimes" })).runtimes).toMatchObject([failed]);
  expect(probe).toHaveBeenCalledOnce();
  const changes = vi.fn();
  client.on("runtime", changes);
  const { id: sessionId } = await create();
  await vi.waitFor(() => expect(changes).toHaveBeenLastCalledWith(expect.objectContaining(failed)));
  expect(probe).toHaveBeenCalledTimes(2);
  const config = { modelId: "demo" };
  await client.request({ type: "SendTurn", sessionId, text: "ok", config });
  await vi.waitFor(() => expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({ discoveryStatus: "ready" })));
  expect(changes.mock.calls.map(([runtime]) => runtime.discoveryStatus)).toEqual([
    "discovering", "failed", "discovering", "ready",
  ]);
  expect(changes.mock.calls.at(-1)![0]).not.toHaveProperty("discoveryError");
  expect(probe).toHaveBeenCalledTimes(3);
});

it.each(["Delegate", "Handoff"] as const)("%s 只等待目标驱动，探测失败时同一操作不会再次探测", async type => {
  const slow = delayed();
  const other = delayed("other");
  const { create, call, registry } = testCore(new FakeRuntime());
  const { id: sessionId } = await create();
  const id = registry.register(slow.driver).id;
  registry.register(other.driver);
  await call({ type: "ListRuntimes" });
  const result = call(type === "Delegate"
    ? { type, sessionId, canDelegate: false, targetRuntimeId: id, task: "wait", delegationId: "task" }
    : { type, sessionId, toRuntimeId: id });
  await setImmediate();
  expect(slow.driver.started).toHaveLength(0);
  slow.fail(new Error("unavailable"));
  await expect(result).resolves.toMatchObject({ type: type === "Delegate" ? "Delegation" : "Ok" });
  expect(slow.probe).toHaveBeenCalledOnce();
  expect(slow.driver.started).toHaveLength(1);
  expect(registry.list()[2]?.discoveryStatus).toBe("discovering");
  other.release();
});
