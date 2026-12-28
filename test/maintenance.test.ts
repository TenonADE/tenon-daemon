import { once } from "node:events";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore } from "./helpers.js";
import { launch } from "./socket.js";

function fixture(name = "claude", code = 'process.stdout.write("ok")') {
  const dir = tempHome();
  const binary = join(dir, "mock-cli.cjs");
  const log = join(dir, "calls");
  writeFileSync(binary, `#!${process.execPath}
const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "--version") console.log("test 1.2.3");
else { ${code} }
`, { mode: 0o700 });
  const driver = new FakeRuntime();
  Object.assign(driver, { harness: name, cli: () => binary });
  Object.assign(driver.capabilities, { checkCliUpdate: true, updateCli: true });
  const probe = vi.spyOn(driver, "discover").mockResolvedValue({ models: [], cliVersion: "1.2.3" });
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { driver, binary, dir, probe, calls };
}

function versions(version: string) {
  const request = vi.fn(async () => Response.json({ version, latest: { cli: { version } } }));
  vi.stubGlobal("fetch", request);
  vi.stubEnv("no_proxy", "*");
  onTestFinished(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  return request;
}

it.each(["claude", "codex", "pi", "agy"])("%s 只在显式检查时查版本，执行固定程序和参数，重发复用回执", async name => {
  const { driver, calls, probe } = fixture(name);
  const request = versions("1.10.0");
  const { call, runtime, create, store } = testCore(driver);
  const runtimeId = runtime.id;
  const session = await create();
  const previous = store.lastRun(session.id);
  await call({ type: "RefreshRuntime", runtimeId });
  expect(request).not.toHaveBeenCalled();
  expect(calls()).toEqual([]);
  const check = { type: "CheckRuntimeUpdate", runtimeId } as const;
  const args = name === "pi" ? ["update", "self"] : ["update"];
  expect(await call(check)).toMatchObject({ type: "RuntimeUpdateInfo", currentVersion: "1.2.3", latestVersion: "1.10.0",
    canUpdate: true, method: "native", instructions: [name, ...args].join(" ") });
  expect(request).toHaveBeenCalledOnce();
  expect(calls()).toEqual([["--version"]]);
  const update = { type: "UpdateRuntime", runtimeId, command: "not-executable", args: ["--bad"] } as const;
  const result = await call(update, "once");
  expect(await call(update, "once")).toEqual(result);
  expect(calls()).toEqual([["--version"], args]);
  expect(probe).toHaveBeenCalledTimes(3);
  expect(store.lastRun(session.id)).toEqual(previous);
  expect(request).toHaveBeenCalledOnce();
});

it("相同或较低版本禁用更新，异常响应不猜测，缺少能力拒绝", async () => {
  const { driver } = fixture();
  const request = versions("1.2.3");
  const { call, runtime, registry } = testCore(driver);
  const cmd = { type: "CheckRuntimeUpdate", runtimeId: runtime.id } as const;
  expect(await call(cmd)).toMatchObject({ canUpdate: false });
  request.mockResolvedValueOnce(Response.json({ version: "1.2.1" })).mockResolvedValueOnce(Response.json({}));
  expect(await call(cmd)).toMatchObject({ canUpdate: false });
  await expect(call(cmd)).rejects.toMatchObject({ detail: { code: "RuntimeUpdateCheckFailed" } });
  const other = registry.register(new FakeRuntime());
  await expect(call({ ...cmd, runtimeId: other.id })).rejects.toMatchObject({ detail: { capability: "checkCliUpdate" } });
  await expect(call({ type: "UpdateRuntime", runtimeId: other.id })).rejects.toMatchObject({ detail: { capability: "updateCli" } });
});

it("Grok 原生检查只带 --check 和 --json，外部安装返回手动说明", async () => {
  const { driver, calls } = fixture("grok", `
    if (process.env.GROK_DISABLE_AUTOUPDATER !== "1") process.exit(2);
    console.log(JSON.stringify({currentVersion:"1.2.3",latestVersion:"1.3.0",installer:"brew"}));
  `);
  const { call, runtime } = testCore(driver);
  expect(await call({ type: "CheckRuntimeUpdate", runtimeId: runtime.id })).toMatchObject({
    canUpdate: false, method: "manual", instructions: expect.stringContaining("Update grok manually"),
  });
  await expect(call({ type: "UpdateRuntime", runtimeId: runtime.id })).rejects.toMatchObject({ detail: { capability: "updateCli" } });
  await call({ type: "RefreshRuntime", runtimeId: runtime.id });
  expect(runtime.capabilities.updateCli).toBe(false);
  await expect(call({ type: "UpdateRuntime", runtimeId: runtime.id })).rejects.toMatchObject({ detail: { capability: "updateCli" } });
  expect(calls()).toEqual([["update", "--check", "--json"]]);
});

it("同一安装路径与别名共用锁，更新完成重新探测所有账号", async () => {
  const { driver, calls, dir, binary, probe } = fixture("codex", "setTimeout(() => {}, 250)");
  const { call, runtime, registry } = testCore(driver);
  const alias = join(dir, "alias");
  symlinkSync(binary, alias);
  const other = new FakeRuntime();
  Object.assign(other, { harness: "codex", accountId: "other", cli: () => alias });
  other.capabilities.updateCli = true;
  const second = vi.spyOn(other, "discover").mockResolvedValue({ models: [], cliVersion: "1.4.0" });
  const another = registry.register(other);
  const pending = call({ type: "UpdateRuntime", runtimeId: runtime.id });
  await expect(call({ type: "UpdateRuntime", runtimeId: another.id })).rejects.toMatchObject({ detail: { code: "RuntimeBusy" } });
  await pending;
  expect(probe).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  expect(calls()).toEqual([["update"]]);
});

it("关闭 daemon 不等安装、不杀进程，不重试或写入迟到的回执", async () => {
  const { driver, calls, dir, probe } = fixture("claude", `
    const control = require("node:net").connect(__dirname + "/update.sock");
    control.once("data", () => process.stdout.write("finished", () => control.end("1")));
    setTimeout(() => process.exit(2), 5000).unref();
  `);
  // 安装进程记录参数后才连接，等 daemon 关闭后再放行输出，启动耗时不参与关闭断言。
  const control = createServer().listen(join(dir, "update.sock"));
  onTestFinished(() => { control.close(); });
  await once(control, "listening");
  const { call, core, runtime, store } = testCore(driver);
  const commit = vi.spyOn(store, "commitBatch");
  const started = once(control, "connection");
  const pending = call({ type: "UpdateRuntime", runtimeId: runtime.id }).catch(error => error);
  const [installer] = await started;
  onTestFinished(() => { installer.destroy(); });
  expect(calls()).toEqual([["update"]]);
  await core.close();
  expect(await pending).toMatchObject({ detail: { code: "Cancelled" } });
  const done = once(installer, "data");
  installer.write("release");
  expect((await done)[0].toString()).toBe("1");
  expect(calls()).toEqual([["update"]]);
  expect(probe).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

it.each([
  ["stdin", "  fail\n  error \n", "  fail\n  error \n"], ["\n bad\n", "", "\n bad\n"], ["", "", "claude update exited (2)"],
])("失败保留原文，优先 stderr，仍然重新探测 %j", async (stdout, stderr, message) => {
  const { driver, probe } = fixture("claude",
    `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode=2`);
  const { call, runtime } = testCore(driver);
  await expect(call({ type: "UpdateRuntime", runtimeId: runtime.id })).rejects.toMatchObject({
    detail: { code: "RuntimeUpdateFailed", message },
  });
  expect(probe).toHaveBeenCalledOnce();
});

it.each(["x", "\n"])("错误消息原文或编码后超帧时返回 FrameTooLarge，连接仍可用 %j", async c => {
  const { driver } = fixture("claude", `process.stderr.write(${JSON.stringify(c)}.repeat(${c === "x" ? 1100000 : 600000})); process.exitCode=1`);
  const { client, runtime } = await launch(driver);
  await expect(client.request({ type: "UpdateRuntime", runtimeId: runtime.id })).rejects.toMatchObject({
    detail: { code: "FrameTooLarge" },
  });
  expect((await client.request({ type: "ListRuntimes" })).runtimes).toHaveLength(1);
});

it("Grok 只有显式复查安装方式才能为同一程序的账号重新开放原生更新", async () => {
  const { driver, binary, calls } = fixture("grok",
    'console.log(JSON.stringify({currentVersion:"1.2.3",latestVersion:"1.3.0",installer:"brew"}))');
  const { call, runtime, registry } = testCore(driver);
  const other = Object.assign(new FakeRuntime(), { harness: "grok", accountId: "other", cli: () => binary });
  Object.assign(other.capabilities, { updateCli: true, checkCliUpdate: true });
  const alias = registry.register(other);
  const check = { type: "CheckRuntimeUpdate", runtimeId: runtime.id } as const;
  await call(check);
  await call({ type: "RefreshRuntime", runtimeId: alias.id });
  expect(alias.capabilities.updateCli).toBe(false);
  const code = readFileSync(binary, "utf8");
  writeFileSync(binary, code.replace('"brew"', '"internal"'));
  expect(await call(check)).toMatchObject({ method: "native", canUpdate: true });
  expect([runtime, alias].every(r => r.capabilities.updateCli)).toBe(true);
  expect(calls().filter(args => args[0] === "update")).toEqual([["update", "--check", "--json"], ["update", "--check", "--json"]]);
});
