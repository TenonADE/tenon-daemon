import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { localDriver, runCli } from "../src/runtime/discovery.js";
import type { OpenSession, RuntimeSession } from "../src/runtime/driver.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { localClaudeDrivers } from "../src/runtime/claude/index.js";
import { createGrokDriver, localAcpDrivers } from "../src/runtime/acp/index.js";
import { createCodexDriver, localCodexDrivers } from "../src/runtime/codex/index.js";
import { createPiDriver, localPiDrivers } from "../src/runtime/pi/index.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore } from "./helpers.js";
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

it("同步探测错误保留单行原因，列目录不重试，创建遇到失败后手动刷新并推送恢复", async () => {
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
  await expect(create()).rejects.toMatchObject({ detail: { code: "RuntimeDiscoveryFailed" } });
  await vi.waitFor(() => expect(changes).toHaveBeenLastCalledWith(expect.objectContaining(failed)));
  expect(probe).toHaveBeenCalledTimes(2);
  expect(await client.request({ type: "RefreshRuntime", runtimeId: runtime.id })).toMatchObject({ discoveryStatus: "ready" });
  const { id: sessionId } = await create();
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
  await expect(result).rejects.toMatchObject({ detail: { code: "RuntimeDiscoveryFailed" } });
  expect(slow.probe).toHaveBeenCalledOnce();
  expect(slow.driver.started).toHaveLength(0);
  expect(registry.list()[2]?.discoveryStatus).toBe("discovering");
  other.release();
});

it("内置驱动缺失仍有稳定槽位，手动刷新识别新安装的 CLI", async () => {
  const dir = tempHome();
  const registry = new RuntimeRegistry("host");
  onTestFinished(() => registry.close());
  for (const driver of [...localClaudeDrivers(dir), ...localCodexDrivers(dir), ...localAcpDrivers(dir), ...localPiDrivers(dir)]) {
    registry.register(driver);
  }
  const snapshot = registry.list();
  expect(snapshot.map(r => r.harness)).toEqual(["claude", "codex", "agy", "grok", "cursor", "pi"]);
  for (const { id } of snapshot) {
    const result = await registry.discover(id, true);
    expect(result).toMatchObject({ id, discoveryStatus: "not-installed", models: [] });
    for (const key of ["cliVersion", "quota", "discoveryError"]) expect(result).not.toHaveProperty(key);
  }
  const id = snapshot.at(-1)!.id;
  writeFileSync(join(dir, "pi"), `#!/bin/sh
[ "$PI_SKIP_VERSION_CHECK" = 1 ] || exit 2
if [ "$1" = "--version" ]; then echo '1.10.0'; exit; fi
if [ "$1" = "auth" ]; then echo '{"status":"not_ready","reason":"credentials_not_configured"}'; exit 1; fi
read -r line
echo '{"type":"response","id":"1","success":true,"data":{"model":{"provider":"test"}}}'
read -r line
echo '{"type":"response","id":"2","success":true,"data":{"models":[]}}'
cat >/dev/null
`, { mode: 0o700 });
  expect(await registry.discover(id, true)).toMatchObject({ id, discoveryStatus: "not-logged-in", models: [], cliVersion: "1.10.0" });
});

// 每个参数是 PATH 中一个目录里的 demo 程序，calls 按“目录序号 参数”记录启动过的进程。
function installed(...programs: string[]) {
  const dirs = programs.map(() => tempHome());
  const files = dirs.map(dir => join(dir, "demo"));
  const log = join(dirs[0]!, "calls");
  const write = (index: number, program: string) => writeFileSync(files[index]!, program.replace("LOG", `echo "${index} $1" >> '${log}'`), { mode: 0o700 });
  programs.forEach((program, index) => write(index, program));
  const opened: string[] = [];
  const driver = localDriver("demo", binary => ({
    harness: "demo", accountId: "default", capabilities: new FakeRuntime().capabilities,
    async discover(signal) {
      await runCli("demo", binary, ["probe"], { signal });
      return { models: [], cliVersion: "1.2.3" };
    },
    async startSession() { opened.push(binary); return {} as RuntimeSession; },
    async resumeSession() { opened.push(binary); return {} as RuntimeSession; },
  }), dirs.join(":"));
  const registry = new RuntimeRegistry("host");
  onTestFinished(() => registry.close());
  const { id } = registry.register(driver);
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { driver, files, write, opened, calls, discover: () => registry.discover(id, true) };
}

const working = "#!/bin/sh\nLOG\n";
const broken = "#!/bin/sh\nLOG\nexit 1\n";

it.each([
  ["shim 没有激活的版本", broken],
  ["不是本机能执行的格式", "\0\0\0\0"],
  ["解释器已删除", "#!/missing/node\n"],
])("PATH 里第一个程序%s时改用下一个，会话和更新检查沿用同一个", async (_name, program) => {
  const { driver, files, write, opened, calls, discover } = installed(program, working);
  expect(await discover()).toMatchObject({ discoveryStatus: "ready", cliVersion: "1.2.3" });
  expect(driver.cli!()).toBe(files[1]);
  await driver.startSession({} as OpenSession);
  await driver.resumeSession!({} as OpenSession, "native");
  expect(opened).toEqual([files[1], files[1]]);
  expect(calls().filter(call => call.startsWith("1"))).toEqual(["1 --version", "1 probe"]);
  // 前面的修好后，刷新时换回来。
  write(0, working);
  expect(await discover()).toMatchObject({ discoveryStatus: "ready" });
  expect(driver.cli!()).toBe(files[0]);
});

it("所有程序都运行不了时报探测失败，不报未安装", async () => {
  const { driver, files, discover } = installed(broken, broken);
  const result = await discover();
  expect(result).toMatchObject({ discoveryStatus: "failed", discoveryError: expect.stringContaining(files[0]!) });
  expect(driver.cli!()).toBe(files[0]);
});

it("第一个程序能用或只有一个程序时，不多启动进程", async () => {
  const both = installed(working, working);
  await both.discover();
  await both.discover();
  expect(both.calls()).toEqual(["0 probe", "0 probe"]);
  const only = installed(broken);
  expect(await only.discover()).toMatchObject({ discoveryStatus: "failed" });
  // 探测失败后由目录读一次版本，原来就有。
  expect(only.calls()).toEqual(["0 probe", "0 --version"]);
});

it("程序能运行但探测失败时如实报错，不换下一个", async () => {
  const { driver, files, calls, discover } = installed("#!/bin/sh\nLOG\n[ \"$1\" = --version ]\n", working);
  expect(await discover()).toMatchObject({ discoveryStatus: "failed" });
  expect(driver.cli!()).toBe(files[0]);
  expect(calls().some(call => call.startsWith("1"))).toBe(false);
});

it("关闭时停止查找下一个程序", async () => {
  const { driver, calls } = installed("#!/bin/sh\nLOG\n[ \"$1\" = --version ] && exec /bin/sleep 30\nexit 1\n", working);
  const abort = new AbortController();
  const result = expect(driver.discover!(abort.signal)).rejects.toThrow("closed");
  await vi.waitFor(() => expect(calls()).toContain("0 --version"));
  abort.abort(new Error("closed"));
  await result;
  expect(calls()).toEqual(["0 probe", "0 --version"]);
});

it("只刷新指定 Runtime，同 ID 复用在途探测并推送前后状态", async () => {
  const { client, driver, runtime, create } = await launch();
  await create();
  const gate = Promise.withResolvers<void>();
  const discover = vi.spyOn(driver, "discover").mockImplementation(async () => {
    await gate.promise;
    return { models: [], cliVersion: "2.0.1", status: "not-logged-in" };
  });
  const changes = vi.fn();
  client.on("runtime", changes);
  await client.request({ type: "ListRuntimes", subscribe: true });
  const refresh = () => client.request({ type: "RefreshRuntime", runtimeId: runtime.id });
  const a = refresh(), b = refresh();
  await vi.waitFor(() => expect(changes).toHaveBeenCalledWith(expect.objectContaining({ discoveryStatus: "discovering" })));
  expect(discover).toHaveBeenCalledOnce();
  gate.resolve();
  const result = await a;
  expect(await b).toEqual(result);
  expect(result).toMatchObject({ cliVersion: "2.0.1", discoveryStatus: "not-logged-in", models: [] });
  await vi.waitFor(() => expect(changes).toHaveBeenLastCalledWith(result));
  expect(discover).toHaveBeenCalledOnce();
  await expect(create()).rejects.toMatchObject({ detail: { code: "RuntimeNotLoggedIn" } });
  discover.mockResolvedValue({ status: "not-installed", models: [] });
  await expect(create()).rejects.toMatchObject({ detail: { code: "RuntimeNotInstalled" } });
  expect((await client.request({ type: "ListRuntimes" })).runtimes[0]).not.toHaveProperty("cliVersion");
  await expect(client.request({ type: "RefreshRuntime", runtimeId: "missing" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
});
