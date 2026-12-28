import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { startDaemon } from "../src/api/server.js";
import { Stdio } from "../src/runtime/stdio.js";
import { Logs, logging } from "../src/logging/index.js";
import { LogFiles } from "../src/logging/files.js";
import { logRecords, tempHome } from "./helpers.js";
import { launch } from "./socket.js";

afterEach(() => vi.useRealTimers());

async function start(home: string, space?: () => Promise<number>, version?: string) {
  const logs = await new Logs(home, space, version).start();
  onTestFinished(() => logs.close());
  return logs;
}

it("测试开关只保留两小时，重启不续期，清空后保留到期时间", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const home = tempHome();
  const first = await start(home);
  expect(await first.status()).toEqual({ type: "LogStatus", testEnabled: false, writeStopped: false, sizeBytes: 0 });
  first.frame("pi", { type: "hidden" });
  const until = Date.now() + 7_200_000;
  expect(await first.status(true)).toMatchObject({ testEnabled: true, testExpiresAt: until });
  first.frame("pi", { type: "visible" });
  await first.close();
  expect(logRecords(home, "test").map(r => r.frame.type)).toEqual(["visible"]);
  vi.setSystemTime(until - 1);
  const second = await start(home);
  expect(await second.status("clear")).toMatchObject({ sizeBytes: 0, testEnabled: true, testExpiresAt: until });
  vi.setSystemTime(until);
  second.frame("pi", { type: "expired" });
  expect(await second.status()).toEqual({ type: "LogStatus", testEnabled: false, writeStopped: false, sizeBytes: 0 });
  await second.close();
  expect(await (await start(home)).status()).not.toHaveProperty("testExpiresAt");
});

const alpha = "0.2.0-alpha.4+0123456789ab";
const beta = "0.2.0-beta.1+0123456789ab";
const release = "0.2.0+0123456789ab";
const twoHours = 7_200_000;

/** 用指定版本启动一次，可选地拨动开关，返回关闭前的状态。 */
async function run(home: string, version?: string, enabled?: boolean) {
  const logs = await start(home, undefined, version);
  const status = await logs.status(enabled);
  logs.frame("pi", { type: "event" });
  await logs.close();
  return status;
}

it.each([["内测版", alpha, true], ["测试版", beta, false], ["正式版", release, false], ["源码运行", undefined, false]])(
  "%s的测试日志默认值", async (_name, version, enabled) => {
    const home = tempHome();
    expect((await run(home, version)).testEnabled).toBe(enabled);
    expect(logRecords(home, "test")).toHaveLength(enabled ? 1 : 0);
  });

it("内测版超过两小时仍打开，开关在重启和更新后保持", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const home = tempHome();
  const logs = await start(home, undefined, alpha);
  vi.setSystemTime(Date.now() + 2 * twoHours);
  await logs.maintain();
  expect(await logs.status()).toMatchObject({ testEnabled: true, testExpiresAt: Date.now() + twoHours });
  logs.frame("pi", { type: "event" });
  await logs.close();
  expect(logRecords(home, "test")).toHaveLength(1);
  const next = "0.2.0-alpha.5+ba9876543210";
  expect(await run(home, alpha, false)).not.toHaveProperty("testExpiresAt");
  expect((await run(home, alpha)).testEnabled).toBe(false);
  expect((await run(home, next)).testEnabled).toBe(false);
  expect(logRecords(home, "test")).toHaveLength(1);
  await run(home, next, true);
  vi.setSystemTime(Date.now() + 2 * twoHours);
  expect((await run(home, next)).testEnabled).toBe(true);
  expect(logRecords(home, "test")).toHaveLength(3);
});

it("正式版不能打开测试日志，忽略旧状态，仍可清理旧文件", async () => {
  const home = tempHome();
  await run(home, beta, true);
  expect((await run(home, release)).testEnabled).toBe(false);
  const logs = await start(home, undefined, release);
  expect(await logs.status(true)).not.toHaveProperty("testExpiresAt");
  logs.frame("pi", { type: "event" });
  expect((await logs.status()).sizeBytes).toBeGreaterThan(0);
  expect(logRecords(home, "test")).toHaveLength(1);
  expect((await logs.status("clear")).sizeBytes).toBe(0);
});

it("换版本级别后各按自己的规则读取开关", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const home = tempHome();
  await run(home, alpha, true);
  expect((await run(home, beta)).testEnabled).toBe(false);
  await run(home, beta, true);
  expect((await run(home, alpha)).testEnabled).toBe(true);
  expect((await run(home, beta)).testEnabled).toBe(true);
  vi.setSystemTime(Date.now() + twoHours);
  expect((await run(home, beta)).testEnabled).toBe(false);
  expect((await run(home, alpha)).testEnabled).toBe(true);
  await run(home, alpha, false);
  expect((await run(home, beta)).testEnabled).toBe(false);
  expect((await run(home, alpha)).testEnabled).toBe(false);
});

it("按批次大小轮转，两类预算分别为 20 MB、50 MB，启动和每小时清过期文件", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const home = tempHome();
  const dir = join(home, "logs");
  mkdirSync(dir);
  const files = new LogFiles(dir, "daily");
  const row = JSON.stringify({ data: "x".repeat(999_990) }) + "\n";
  await files.append([row]);
  await files.append([row]);
  expect(readdirSync(dir)).toHaveLength(2);
  await files.scan(true);
  const day = 86_400_000;
  const now = Date.now();
  for (const [kind, limit, days] of [["daily", 20_000_000, 7], ["test", 50_000_000, 3]] as const) {
    for (const age of [days, days - 1, 0]) {
      const file = join(dir, kind + "-" + (now - age * day) + "-abc.jsonl");
      writeFileSync(file, "{}\n");
      if (!age) truncateSync(file, limit - 10);
    }
  }
  const logs = await start(home);
  const status = await logs.status();
  expect(status.sizeBytes).toBeLessThanOrEqual(70_000_000);
  expect(readdirSync(dir).filter(name => name.includes(String(now - 7 * day)) || name.includes(String(now - 3 * day)))).toEqual([]);
  await logs.status(true);
  logs.logger.info("Ready");
  logs.frame("pi", { type: "event" });
  const bytes = (await logs.status()).sizeBytes;
  expect(bytes).toBeLessThan(1000);
  expect(bytes).toBe(readdirSync(dir).filter(name => name.endsWith(".jsonl")).reduce((size, name) => size + statSync(join(dir, name)).size, 0));
  vi.setSystemTime(now + 3 * day);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect((await logs.status()).sizeBytes).toBeLessThan(bytes);
  expect(logRecords(home, "daily")).toHaveLength(1);
  expect(logRecords(home, "test")).toEqual([]);
});

function unpack(data: string) {
  return gunzipSync(Buffer.from(data, "base64")).toString();
}

it("等写入队列落盘，按记录时间合并最近 24 小时的日常和测试日志", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  vi.setSystemTime(now - 86_400_001);
  const logs = await start(tempHome(), undefined, alpha);
  logs.logger.info("Expired");
  logs.detail("Expired trace", {});
  vi.setSystemTime(now - 86_400_000);
  logs.detail("Boundary", {});
  vi.setSystemTime(now - 2);
  logs.logger.info("Daily");
  vi.setSystemTime(now - 1);
  logs.detail("Trace", {});
  vi.setSystemTime(now);
  logs.logger.info("最新");
  const result = await logs.read();
  expect(result).toMatchObject({ type: "LogData", truncated: false });
  expect(unpack(result.data).trimEnd().split("\n").map(line => JSON.parse(line).msg))
    .toEqual(["Boundary", "Daily", "Trace", "最新"]);
});

it("超出 gzip 上限只丢较早的整行，保留最新记录", async () => {
  const home = tempHome();
  const now = Date.now();
  const lines = Array.from({ length: 12 }, (_, i) =>
    JSON.stringify({ time: now - 12 + i, msg: randomBytes(64 * 1024).toString("base64") }) + "\n");
  mkdirSync(join(home, "logs"));
  writeFileSync(join(home, "logs", "daily-" + now + "-abc.jsonl"), lines.join(""));
  const { data, truncated } = await (await start(home)).read();
  expect(truncated).toBe(true);
  expect(Buffer.from(data, "base64").length).toBeLessThanOrEqual(512 * 1024);
  expect(unpack(data)).toBe(lines.slice(-7).join(""));
});

it("没有日志也返回合法的空 gzip", async () => {
  const { data, truncated } = await (await start(tempHome())).read();
  expect(truncated).toBe(false);
  expect(unpack(data)).toBe("");
});

it("已登记的文件在读取前消失，仍返回其余日志", async () => {
  const home = tempHome();
  const logs = await start(home, undefined, alpha);
  logs.logger.info("Gone");
  logs.detail("Remaining", {});
  await logs.status();
  const dir = join(home, "logs");
  renameSync(join(dir, readdirSync(dir).find(name => name.startsWith("daily-"))!), join(dir, "removed"));
  expect(JSON.parse(unpack((await logs.read()).data)).msg).toBe("Remaining");
});

it("本机读取日志，命令只记一次，协议摘要不含返回内容", async () => {
  const { home, client } = await launch();
  expect(client.features.logExport).toBe(true);
  await client.request({ type: "SetTestLogging", enabled: true });
  const { data } = await client.request({ type: "ReadLogs" }, "export");
  expect(unpack(data)).toContain("SetTestLogging");
  await client.request({ type: "GetLogStatus" });
  const daily = logRecords(home, "daily");
  const test = logRecords(home, "test");
  expect(daily.filter(row => row.commandType === "ReadLogs")).toMatchObject([{ requestId: "export" }]);
  expect(test).toContainEqual(expect.objectContaining({ requestId: "export", resultType: "LogData" }));
  expect(JSON.stringify({ daily, test })).not.toContain(data);
});

it("低空间分级暂停，写失败停写，恢复后继续且不延长测试期限", async () => {
  let mb = 2000;
  const home = tempHome();
  const logs = await start(home, async () => mb * 1024 ** 2);
  const { testExpiresAt } = await logs.status(true);
  mb = 900;
  logs.frame("pi", { type: "dropped" });
  logs.logger.info("Daily only");
  expect(await logs.status()).toMatchObject({ testEnabled: true, writeStopped: false });
  expect(logRecords(home, "test")).toEqual([]);
  expect(logRecords(home, "daily")).toHaveLength(1);
  mb = 255;
  logs.logger.info("No space");
  expect(await logs.status()).toMatchObject({ writeStopped: true });
  expect(logRecords(home, "daily")).toHaveLength(1);
  mb = 2000;
  await logs.maintain();
  expect(await logs.status()).toMatchObject({ writeStopped: false, testExpiresAt });
  const dir = join(home, "logs");
  renameSync(dir, dir + "-saved");
  logs.logger.info("Write failure");
  expect(await logs.status()).toMatchObject({ writeStopped: true });
  renameSync(dir + "-saved", dir);
  await logs.maintain();
  logs.frame("codex", { method: "item/completed" });
  expect(await logs.status()).toMatchObject({ writeStopped: false, testExpiresAt });
  expect(logRecords(home, "test")).toMatchObject([{ frame: { method: "item/completed" } }]);
});

it("两类文件仅属主可读写，路径代号一致，错误、插件和工具嵌套字段不泄漏", async () => {
  const home = tempHome();
  const logs = await start(home);
  await logs.status(true);
  const path = "/private/data/PRIVATE_PATH";
  const frame = { type: "assistant", id: path, cwd: path, projectId: path, prompt: "PRIVATE_PROMPT", unknown: "PRIVATE_UNKNOWN",
    content: [{ type: "tool_use", name: "Bash", input: { command: "PRIVATE_COMMAND", id: "PRIVATE_ARGUMENT" } },
      { type: "tool_result", content: [{ type: "PRIVATE_OUTPUT" }] }],
    custom: { id: "PRIVATE_ID", type: "PRIVATE_TYPE" }, key: "PRIVATE_KEY", token: "PRIVATE_TOKEN", env: { type: "PRIVATE_ENV", port: 567890 },
    link: "tenon://PRIVATE_OFFER", peerId: "PRIVATE_PUBLIC", headers: { authorization: "PRIVATE_AUTH" } };
  logs.frame("claude", frame);
  logs.logger.child({ pluginId: "probe" }).error({ err: Object.assign(new Error("PRIVATE_EXCEPTION"), { code: "EACCES" }), text: "PRIVATE_PLUGIN", projectId: path }, "Plugin failed");
  await logs.close();
  const dir = join(home, "logs");
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  for (const name of readdirSync(dir)) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  const daily = logRecords(home, "daily");
  const test = logRecords(home, "test");
  expect(JSON.stringify({ daily, test })).not.toMatch(/PRIVATE_|567890/);
  const alias = daily[0].projectId;
  expect(alias).toMatch(/^path#/);
  expect(test[0].frame).toMatchObject({ type: "assistant", id: alias, cwd: alias, projectId: alias,
    unknown: { type: "string", length: 15 } });
  expect(daily[0]).toMatchObject({ pluginId: "probe", err: { code: "EACCES", message: { type: "string" }, stack: expect.any(Array) } });
  chmodSync(dir, 0o755);
  await start(home);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
});

it("拥塞优先丢测试帧并汇报数量", async () => {
  const home = tempHome();
  const logs = await start(home);
  await logs.status(true);
  for (let n = 0; n < 10000; n++) logs.frame("pi", { type: "delta", n });
  logs.logger.info("Keep");
  await logs.close();
  const daily = logRecords(home, "daily");
  expect(daily[0].msg).toBe("Keep");
  const count = logRecords(home, "test").length;
  expect(count).toBeLessThan(10000);
  expect(daily[1]).toMatchObject({ test: 10000 - count, daily: 0 });
});

it("设备和项目改名只记录命令类型，日常和测试日志均不含名称", async () => {
  const { home, client } = await launch();
  expect(client.features).toMatchObject({ displaySettings: true, logManagement: true });
  await client.request({ type: "SetTestLogging", enabled: true });
  await client.request({ type: "UpdateDevice", name: "PRIVATE_DEVICE" });
  await client.request({ type: "UpdateProject", projectId: "work", name: "PRIVATE_PROJECT" });
  await client.request({ type: "GetLogStatus" });
  for (const kind of ["daily", "test"] as const) {
    const records = logRecords(home, kind);
    expect(records.map(row => row.commandType)).toEqual(expect.arrayContaining(["UpdateDevice", "UpdateProject"]));
    expect(JSON.stringify(records)).not.toMatch(/PRIVATE_DEVICE|PRIVATE_PROJECT/);
  }
});

it("本机协议记录请求、错误和提交后的状态，清理不动会话", async () => {
  const { home, client, create } = await launch();
  expect(client.features.logManagement).toBe(true);
  await client.request({ type: "SetTestLogging", enabled: true });
  const { id: sessionId } = await create();
  await client.request({ type: "UpdateSession", sessionId, pinned: true }, "pin");
  await expect(client.request({ type: "GetSnapshot", sessionId: "missing" }, "bad")).rejects.toThrow();
  await client.request({ type: "GetLogStatus" });
  expect(logRecords(home, "daily")).toContainEqual(expect.objectContaining({
    commandType: "GetSnapshot", requestId: "bad", code: expect.any(String), durationMs: expect.any(Number),
  }));
  const rows = logRecords(home, "test");
  expect(rows.filter(r => r.requestId === "pin" && r.msg === "Protocol").map(r => r.direction)).toEqual(["receive", "send"]);
  expect(rows).toContainEqual(expect.objectContaining({ type: "SessionUpdated", sessionId, after: expect.objectContaining({ pinned: true }) }));
  expect(await client.request({ type: "ClearLogs" })).toMatchObject({ sizeBytes: 0, testEnabled: true });
  expect((await client.request({ type: "GetSnapshot", sessionId })).sessionId).toBe(sessionId);
});

it("启动失败记录阶段和原因，不写路径", async () => {
  const home = tempHome();
  mkdirSync(join(home, "run"));
  writeFileSync(join(home, "run", "daemon.sock"), "keep");
  await expect(startDaemon({ home })).rejects.toThrow("Refusing");
  const rows = logRecords(home, "daily");
  expect(rows.at(-1)).toMatchObject({ phase: "socket", code: "UnsafeSocket" });
  expect(JSON.stringify(rows)).not.toContain(home);
});

it("stdio 在区分通知和无主回复前记录四个 harness 的帧，异常退出保留退出码", async () => {
  const home = tempHome();
  const logs = await start(home);
  await logs.status(true);
  const harnesses = ["codex", "pi", "grok", "agy"];
  await logging.run(logs, () => Promise.all(harnesses.map(async harness => {
    const child = spawn(process.execPath, ["-e", 'console.log(JSON.stringify({id:99,type:"response",result:{text:"PRIVATE_RAW"}})); process.exitCode=9']);
    const rpc = new Stdio(child, harness === "codex" ? "Codex" : harness === "pi" ? "Pi" : "ACP", harness);
    await new Promise<void>(resolve => { rpc.disconnected = () => resolve(); });
    await rpc.close();
  })));
  await logs.close();
  const frames = logRecords(home, "test");
  expect(frames.map(r => r.harness).sort()).toEqual(harnesses.sort());
  expect(frames.every(row => row.frame.id === 99)).toBe(true);
  expect(JSON.stringify(frames)).not.toContain("PRIVATE_RAW");
  expect(logRecords(home, "daily").map(row => row.code)).toEqual([9, 9, 9, 9]);
});

it("异常堆栈去掉含伪造帧的多行消息和路径，只记前十个可解析的调用帧", async () => {
  const home = tempHome();
  const logs = await start(home);
  const err = new TypeError("PRIVATE_MESSAGE\n    at fake (/Users/guest/PRIVATE.js:12:34)\nPRIVATE_MORE");
  err.stack = [
    err.toString(), "    at PRIVATE_BAD (unreadable)", "PRIVATE_LINE",
    "    at async Core.request (file:///Users/guest/Private Folder/core.ts:115:6)",
    "    at /Users/guest/server.js:23:9",
    ...Array(12).fill("    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)"),
  ].join("\n");
  logs.logger.error({ err }, "Request failed");
  await logs.close();
  const [row] = logRecords(home, "daily");
  expect(row.err.message).toEqual({ type: "string", length: err.message.length });
  expect(row.err.stack).toHaveLength(10);
  expect(row.err.stack.slice(0, 2)).toEqual([
    { function: "Core.request", file: "core.ts", line: 115, column: 6 },
    { function: "<anonymous>", file: "server.js", line: 23, column: 9 },
  ]);
  expect(JSON.stringify(row)).not.toMatch(/guest|PRIVATE|fake|[/\\]/);
});

it.each(["uncaughtException", "unhandledRejection"])("真实 daemon 子进程 %s 退出前同步写脱敏日志", origin => {
  const home = tempHome();
  const child = spawnSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL?.endsWith(".ts") && specifier.startsWith(".")) specifier = specifier.replace(/\\.js$/, ".ts");
      return next(specifier, context);
    } });
    const { startDaemon } = await import("./src/api/server.ts");
    await startDaemon();
    setImmediate(function crash() {
      const err = new TypeError("PRIVATE_MESSAGE\\n    at fake (/Users/guest/PRIVATE.js:1:2)");
      ${origin === "uncaughtException" ? "throw err" : "Promise.reject(err)"};
    });
    //# sourceURL=file:///Users/guest/fixture.mjs
  `], { env: { ...process.env, TENON_HOME: home }, stdio: "ignore", timeout: 4000 });
  expect(child.status).toBe(1);
  const rows = logRecords(home, "daily").filter(row => row.msg === "Daemon crashed");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ origin, level: 60, err: { errorType: "TypeError", message: { type: "string" } } });
  expect(rows[0].err.stack[0]).toMatchObject({ function: "Immediate.crash", file: "fixture.mjs", line: expect.any(Number), column: expect.any(Number) });
  expect(JSON.stringify(rows)).not.toMatch(/guest|PRIVATE|fake|[/\\]/);
});

it("同步崩溃日志遵守日常预算、私有权限，不跟随符号链接", () => {
  const home = tempHome();
  const dir = join(home, "logs");
  mkdirSync(dir, { mode: 0o700 });
  const old = join(dir, "daily-" + Date.now() + "-abc.jsonl");
  writeFileSync(old, "", { mode: 0o600 });
  truncateSync(old, 20_000_000);
  const files = new LogFiles(dir, "daily");
  files.crash("{}\n");
  const entries = readdirSync(dir);
  expect(entries).toHaveLength(1);
  const stat = statSync(join(dir, entries[0]!));
  expect(stat.size).toBe(3);
  expect(stat.mode & 0o777).toBe(0o600);
  renameSync(dir, dir + "-saved");
  symlinkSync(dir + "-saved", dir);
  expect(() => files.crash("{}\n")).toThrow("Unsafe log directory");
  expect(readdirSync(dir + "-saved")).toEqual(entries);
});
