import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DaemonInfo, StartUpdate } from "@tenonade/protocol";
import { generateKeyPair } from "@tenonade/protocol/connection";
import { decodePluginRpc } from "@tenonade/protocol/plugin-rpc";
import { pino } from "pino";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { startDetached, status, stop } from "../src/cli/daemon.js";
import { paths, setLan } from "../src/paths.js";
import { clientFeatures, peerFeatures } from "../src/peers/features.js";
import { guardDatabase } from "../src/storage/backup.js";
import * as app from "../src/update/app.js";
import { Updates } from "../src/update/index.js";
import { alive, launch } from "../src/update/job.js";
import { newerThan, readEntries, saveEntry } from "../src/update/state.js";
import { packIncremental } from "../src/update/mac-incremental.js";
import { daemonPackage, runUpdate } from "../src/update/worker.js";
import { version } from "../src/version.js";
import { FakeRuntime } from "./fake-runtime.js";
import { logRecords, tempHome } from "./helpers.js";
import { secureClient } from "./secure-client.js";
import { phone } from "./socket.js";

const source = vi.hoisted(() => ({ releases: "", installedApp: "" }));
vi.mock("../src/update/source.js", () => ({
  get releases() { return source.releases; },
  get installedApp() { return source.installedApp; },
}));
vi.mock("../src/update/job.js", () => ({ launch: vi.fn(), alive: vi.fn(), unregister: vi.fn() }));
vi.mock("../src/cli/shell-env.js", () => ({ loadShellEnv: vi.fn() }));
vi.mock("../src/cli/daemon.js", async original => ({ ...await original<object>(), status: vi.fn(), stop: vi.fn() }));

const mac = process.platform === "darwin";
const digest = "+0123456789ab";
const target = "0.2.0-alpha.5";
const next = target + digest;

beforeEach(() => {
  vi.mocked(launch).mockReset().mockResolvedValue();
  vi.mocked(alive).mockReset().mockResolvedValue(true);
  vi.mocked(status).mockReset().mockResolvedValue({ running: true, pid: 1, version, busy: false });
  vi.mocked(stop).mockReset().mockResolvedValue({ running: false });
  source.installedApp = "/nonexistent/Applications/Tenon.app";
});

/** 能通过签名校验的最小 App。 */
function fakeApp(path: string, release: string) {
  const contents = join(path, "Contents");
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  mkdirSync(join(contents, "Resources/daemon/node_modules"), { recursive: true });
  // codesign 把 Frameworks 里的目录当成嵌套代码，测试也放一个真正签过名的小框架。
  const framework = join(contents, "Frameworks/Electron Framework.framework");
  const current = join(framework, "Versions/A");
  mkdirSync(join(current, "Resources"), { recursive: true });
  cpSync("/usr/bin/true", join(current, "Electron Framework"));
  writeFileSync(join(current, "Resources/Info.plist"), `<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Electron Framework</string><key>CFBundleIdentifier</key><string>ade.tenon.test.framework</string>
<key>CFBundlePackageType</key><string>FMWK</string></dict></plist>`);
  symlinkSync("A", join(framework, "Versions/Current"));
  for (const name of ["Resources", "Electron Framework"]) symlinkSync("Versions/Current/" + name, join(framework, name));
  execFileSync("codesign", ["--force", "--sign", "-", framework], { stdio: "pipe" });
  cpSync("/usr/bin/true", join(contents, "MacOS/Tenon"));
  writeFileSync(join(contents, "Info.plist"), `<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Tenon</string>
<key>CFBundleIdentifier</key><string>ade.tenon.test</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  writeFileSync(join(contents, "Resources/daemon/package.json"), JSON.stringify({ version: release }));
  execFileSync("codesign", ["--force", "--sign", "-", path], { stdio: "ignore" });
}

function setup(info: DaemonInfo = { version: "0.2.0-alpha.4" + digest, install: "standalone" }) {
  const home = tempHome();
  let busy = false;
  const open = (daemon = info) => new Updates(home, daemon, () => busy, pino({ enabled: false }));
  const start = (updates: Updates, change: Partial<StartUpdate> = {}) =>
    updates.start({ type: "StartUpdate", updateId: "u1", component: "daemon", targetVersion: target, ...change });
  const app = (release = "0.2.0-alpha.4" + digest) => {
    source.installedApp = join(home, "Applications/Tenon.app");
    mkdirSync(join(source.installedApp, "Contents/MacOS"), { recursive: true });
    mkdirSync(join(source.installedApp, "Contents/Resources/daemon"), { recursive: true });
    writeFileSync(join(source.installedApp, "Contents/MacOS/Tenon"), "");
    writeFileSync(join(source.installedApp, "Contents/Resources/daemon/package.json"), JSON.stringify({ version: release }));
  };
  return { home, lock: join(home, ".updating"), updates: open(), open, start, app, setBusy: (value: boolean) => { busy = value; } };
}

const code = (value: string) => ({ detail: { code: value } });

it("按 SemVer 比较，忽略构建摘要", () => {
  const ordered = ["0.1.9", "0.2.0-1", "0.2.0-alpha", "0.2.0-alpha.4", "0.2.0-alpha.10", "0.2.0-beta.1", "0.2.0-rc.1", "0.2.0", "0.10.0"];
  for (const [i, a] of ordered.entries()) for (const [j, b] of ordered.entries()) {
    expect(newerThan(a, b + digest), `${a} ${b}`).toBe(i > j);
  }
});

it("依次判断重复的 ID、进行中的更新、不可更新、版本、忙，前一条成立就不再往下", async () => {
  // 模拟未安装 App，避免每次查询更新状态都启动 ps 扫描本机进程。
  const info = vi.spyOn(app, "appInfo").mockResolvedValue(undefined);
  onTestFinished(() => info.mockRestore());
  const { home, lock, updates, open, start, setBusy } = setup();
  setBusy(true);
  // 忙和版本都成立时先看版本。
  expect((await start(updates, { updateId: "old", targetVersion: "0.2.0-alpha.4" })).update).toMatchObject({ result: "upToDate" });
  expect((await start(updates, { updateId: "older", targetVersion: "0.1.0" })).update).toMatchObject({ result: "upToDate" });
  expect((await start(updates)).update).toMatchObject({ updateId: "u1", result: "busy" });
  expect(launch).not.toHaveBeenCalled();
  expect(existsSync(lock)).toBe(false);
  // 不可更新先于版本和忙，不留记录。
  await expect(start(updates, { updateId: "a", component: "app", targetVersion: "0.1.0" })).rejects.toMatchObject(code("UpdateUnavailable"));
  expect((await updates.status("a")).update).toBeUndefined();
  const fromSource = open({ version: "0.1.0" });
  expect(await fromSource.status()).toMatchObject({ daemon: { version: "0.1.0", blockedReason: "sourceRun" } });
  await expect(start(fromSource, { updateId: "a" })).rejects.toMatchObject(code("UpdateUnavailable"));

  const accepted = await start(updates, { updateId: "u2", interruptTasks: true });
  expect(accepted).toMatchObject({ type: "UpdateStatus", daemon: { install: "standalone" }, update: { updateId: "u2", phase: "downloading" } });
  expect(accepted.update).not.toHaveProperty("result");
  // 进行中先于不可更新，另一次更新拿到这一次的记录，自己的 ID 不保存。
  for (const component of ["daemon", "app"] as const) {
    expect((await start(updates, { updateId: "u3", component })).update).toEqual(accepted.update);
  }
  expect((await updates.status("u3")).update).toBeUndefined();
  // 重复的 ID 先于进行中，已结束的也直接返回，省略 interruptTasks 等同 false。
  expect((await start(updates, { interruptTasks: false })).update).toMatchObject({ updateId: "u1", result: "busy" });
  expect((await start(updates, { updateId: "u2", interruptTasks: true })).update).toEqual(accepted.update);
  for (const change of [{ interruptTasks: true }, { component: "app" as const }, { targetVersion: "0.2.0" }]) {
    await expect(start(updates, change)).rejects.toMatchObject(code("RequestConflict"));
  }
  expect(launch).toHaveBeenCalledTimes(1);
  expect((await updates.status()).update).toEqual(accepted.update);
  expect(readEntries(home)).toHaveLength(4);
}, 10_000);

it("同时到达的请求只执行一次", async () => {
  const { updates, start } = setup();
  const replies = await Promise.all(["a", "b", "a"].map(updateId => start(updates, { updateId })));
  expect(replies.map(reply => reply.update!.updateId)).toEqual(["a", "a", "a"]);
  expect(launch).toHaveBeenCalledTimes(1);
});

it("与 SSH 更新脚本互斥，不碰它的锁", async () => {
  const { lock, updates, start } = setup();
  mkdirSync(lock);
  expect(await updates.status()).toMatchObject({ daemon: { blockedReason: "updating" } });
  await expect(start(updates)).rejects.toMatchObject(code("UpdateUnavailable"));
  expect(existsSync(lock)).toBe(true);
});

it("任务启动失败时记 failed 并释放锁", async () => {
  const { lock, updates, start } = setup();
  vi.mocked(launch).mockRejectedValue(new Error("bootstrap failed"));
  expect((await start(updates)).update).toMatchObject({ result: "failed" });
  expect(existsSync(lock)).toBe(false);
  vi.mocked(launch).mockResolvedValue();
  expect((await start(updates, { updateId: "u2" })).update).toMatchObject({ phase: "downloading" });
});

it("更新程序消失后按现在的版本补上结果，重启后可查，保留最近 20 次", async () => {
  const { home, lock, updates, open, start } = setup();
  const interrupted = async (updateId: string, phase: "downloading" | "restarting", daemon?: DaemonInfo) => {
    vi.mocked(alive).mockResolvedValue(true);
    await start(updates, { updateId });
    const entry = readEntries(home).at(-1)!;
    saveEntry(home, { ...entry, record: { ...entry.record, phase } });
    // 更新程序还在时，新启动的 daemon 不改记录。
    expect((await open(daemon).status()).update).toMatchObject({ updateId, phase });
    vi.mocked(alive).mockResolvedValue(false);
    const { update } = await open(daemon).status();
    expect(update).not.toHaveProperty("phase");
    expect(existsSync(lock)).toBe(false);
    return update;
  };
  expect(await interrupted("a", "downloading")).toMatchObject({ result: "downloadFailed", message: "Update was interrupted" });
  expect(await interrupted("b", "restarting")).toMatchObject({ result: "rolledBack" });
  expect(await interrupted("c", "restarting", { version: next, install: "standalone" })).toMatchObject({ result: "succeeded" });
  expect(readlinkSync(join(home, "runtime/current"))).toBe(next);
  for (let i = 0; i < 18; i++) await start(updates, { updateId: `n${i}`, targetVersion: "0.1.0" });
  const reopened = open();
  expect((await reopened.status("a")).update).toBeUndefined();
  expect((await reopened.status("b")).update).toMatchObject({ result: "rolledBack" });
});

it.runIf(mac)("App 分别报告版本和不能更新的原因，没开着时不看忙", async () => {
  const { home, updates, start, app, setBusy } = setup();
  app();
  setBusy(true);
  expect((await updates.status()).app).toEqual({ version: "0.2.0-alpha.4", running: false });
  chmodSync(join(home, "Applications"), 0o500);
  onTestFinished(() => chmodSync(join(home, "Applications"), 0o700));
  expect((await updates.status()).app).toMatchObject({ blockedReason: "notWritable" });
  await expect(start(updates, { component: "app" })).rejects.toMatchObject(code("UpdateUnavailable"));
  chmodSync(join(home, "Applications"), 0o700);
  expect((await start(updates, { component: "app" })).update).toMatchObject({ component: "app", phase: "downloading" });
});

it.runIf(mac)("App 换到一半中断时把旧版移回原处", async () => {
  const { home, updates, start, app } = setup();
  app();
  await start(updates, { component: "app" });
  const entry = readEntries(home).at(-1)!;
  saveEntry(home, { ...entry, record: { ...entry.record, phase: "installing" } });
  const stage = join(home, "Applications", `.tenon-${entry.job}`);
  mkdirSync(stage);
  renameSync(source.installedApp, join(stage, "previous"));
  vi.mocked(alive).mockResolvedValue(false);
  expect(await updates.status()).toMatchObject({ app: { version: "0.2.0-alpha.4" }, update: { result: "rolledBack" } });
  expect(readdirSync(join(home, "Applications"))).toEqual(["Tenon.app"]);
});

it("本机和已配对的用户可以查询，委派连接、MCP 和插件不能", async () => {
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true);
  writeFileSync(files.config, JSON.stringify({ ...JSON.parse(readFileSync(files.config, "utf8")), projects: [{ id: "work", path: home }] }));
  const daemon = await startDaemon({ home, drivers: [new FakeRuntime()], lanBind: { host: "127.0.0.1", port: 0 } });
  onTestFinished(() => daemon.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  const commands = [{ type: "GetUpdateStatus" }, { type: "StartUpdate", updateId: "u", component: "daemon", targetVersion: target }] as const;
  const features = { ...clientFeatures, remoteUpdate: true };

  const user = await phone(files.socket, features);
  expect(await user.call(commands[0])).toMatchObject({ type: "UpdateStatus", daemon: { version, blockedReason: "sourceRun" } });
  await expect(user.call(commands[1])).rejects.toThrow("UpdateUnavailable");
  const old = await phone(files.socket, clientFeatures);
  await expect(old.call(commands[0])).rejects.toThrow("PeerUnsupported");

  const { runtimes } = await local.request({ type: "ListRuntimes" });
  const { id: sessionId } = await local.request({ type: "CreateSession", projectId: "work", runtimeId: runtimes[0]!.id });
  const mcp = await phone(files.socket, features, { sessionId });
  expect(mcp.features.remoteUpdate).toBe(false);
  for (const command of commands) await expect(mcp.call(command)).rejects.toThrow("PeerUnsupported");

  const { lan } = daemon.peers;
  const dial = async (key: Uint8Array, link?: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${lan.config.port}`);
    onTestFinished(() => ws.terminate());
    await once(ws, "open");
    return secureClient(ws, lan.device, link ? { pairingLink: link }
      : { trustedHost: { deviceId: lan.device.id, publicKey: Buffer.from(lan.identity.peerId, "base64url") } }, key);
  };
  const paired = await dial(generateKeyPair().secretKey, (await local.request({ type: "CreatePairingOffer" })).link);
  expect(await paired.hello(features)).toMatchObject({ features: { remoteUpdate: true } });
  expect(await paired.call(commands[0])).toMatchObject({ result: { type: "UpdateStatus" } });

  const { secretKey, publicKey } = generateKeyPair();
  const peerId = Buffer.from(publicKey).toString("base64url");
  await paired.call({ type: "BindDelegationPeer", daemonPublicKey: peerId, deviceId: "source", name: "Source" });
  await local.request({ type: "SetPeerGrant", peerId, enabled: true });
  const peer = await dial(secretKey);
  expect(await peer.hello({ ...peerFeatures, hostRoutes: false, remoteUpdate: true })).toMatchObject({ features: { remoteUpdate: false } });
  for (const command of commands) expect(await peer.call(command)).toMatchObject({ error: { code: "PeerUnsupported" } });

  for (const command of commands) {
    expect(() => decodePluginRpc({ jsonrpc: "2.0", id: 1, method: "host.request", params: { command } })).toThrow();
  }
  expect(launch).not.toHaveBeenCalled();
});

/** 直接运行更新程序。安装目录里的命令行工具由脚本代替，按 broken 列出的版本启动失败。 */
it("独立版按系统区分原生模块，不支持的架构不换包", () => {
  expect(daemonPackage("linux", "x64")).toEqual({ name: "daemon-linux-x64.tgz", field: "linuxDaemon" });
  expect(daemonPackage("darwin", "arm64")).toEqual({ name: "daemon-arm64.tgz", field: "daemon" });
  expect(() => daemonPackage("linux", "arm64")).toThrow("Unsupported");
});

const daemonFile = mac ? "daemon-arm64.tgz" : "daemon-linux-x64.tgz";
async function worker(component: "daemon" | "app", interruptTasks = false) {
  const home = tempHome();
  vi.stubEnv("TENON_HOME", home);
  source.installedApp = join(home, "Applications/Tenon.app");
  const files = join(home, "release");
  const lock = join(home, ".updating");
  for (const dir of [files, lock, join(home, "Applications"), join(home, "runtime")]) mkdirSync(dir);
  const install = (dir: string, release: string) => {
    mkdirSync(join(dir, "daemon/dist"), { recursive: true });
    writeFileSync(join(dir, "daemon/package.json"), JSON.stringify({ version: release, type: "module" }));
    writeFileSync(join(dir, "daemon/dist/cli.js"), `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const home = process.env.TENON_HOME, version = ${JSON.stringify(release)}, args = process.argv.slice(2).join(" ");
appendFileSync(home + "/calls", version + " " + args + "\\n");
if (args.startsWith("daemon start")) {
  if (existsSync(home + "/broken") && readFileSync(home + "/broken", "utf8").includes(version)) { console.error("boom"); process.exit(1); }
  writeFileSync(home + "/started", version);
}
console.log(JSON.stringify(args === "service status" ? { installed: false }
  : { running: existsSync(home + "/started"), version: existsSync(home + "/started") ? readFileSync(home + "/started", "utf8") : undefined }));
`);
  };
  install(join(home, "runtime", version), version);
  symlinkSync(version, join(home, "runtime/current"));
  install(files, next);
  execFileSync("tar", ["-czf", join(files, daemonFile), "-C", files, "daemon"]);
  if (component === "app") {
    fakeApp(source.installedApp, version);
    fakeApp(join(files, "Tenon.app"), next);
    execFileSync("ditto", ["-c", "-k", "--keepParent", join(files, "Tenon.app"), join(files, "Tenon-arm64.zip")]);
  }
  const asset = (name: string) => {
    const content = existsSync(join(files, name)) ? readFileSync(join(files, name)) : Buffer.alloc(1);
    return { name, size: content.length, sha256: createHash("sha256").update(content).digest("hex") };
  };
  const runtime = { ...asset(daemonFile), version: next };
  const manifest = { version: target, app: asset("Tenon-arm64.zip"), daemon: runtime, ...(!mac && { linuxDaemon: runtime }) };
  const requested: string[] = [];
  const server = createServer((request, response) => {
    requested.push(request.url!);
    const name = request.url!.split("/").at(-1)!;
    if (name === "manifest.json") return response.end(JSON.stringify(manifest));
    if (!existsSync(join(files, name))) return response.writeHead(404).end();
    response.end(readFileSync(join(files, name)));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); vi.unstubAllEnvs(); });
  source.releases = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases`;
  saveEntry(home, { record: { updateId: "u", component, targetVersion: target, phase: "downloading", updatedAt: 1 }, interruptTasks, job: "abc123" });
  const run = async () => {
    await runUpdate();
    expect(existsSync(lock)).toBe(false);
    expect(readdirSync(join(home, "Applications"))).toEqual(component === "app" ? ["Tenon.app"] : []);
    const { record } = readEntries(home).at(-1)!;
    expect(record).not.toHaveProperty("phase");
    return record;
  };
  const appVersion = () => JSON.parse(readFileSync(join(source.installedApp, "Contents/Resources/daemon/package.json"), "utf8")).version;
  return { home, files, manifest, requested, run, appVersion, current: () => readlinkSync(join(home, "runtime/current")),
    calls: () => readFileSync(join(home, "calls"), "utf8").trim().split("\n") };
}

it("更新后台服务：从固定位置下载，换好后保留上一版，日志只记版本、阶段和结果", async () => {
  const { home, run, requested, current } = await worker("daemon");
  mkdirSync(join(home, "runtime/0.0.9+0123456789ab"));
  expect(await run()).toMatchObject({ result: "succeeded" });
  expect(requested).toEqual([`/releases/download/v${target}/manifest.json`, `/releases/download/v${target}/${daemonFile}`]);
  expect(current()).toBe(next);
  expect(readdirSync(join(home, "runtime")).sort()).toEqual([version, next, "current"]);
  expect(stop).toHaveBeenCalledWith({ idle: true });
  const rows = logRecords(home, "daily").map(({ level: _level, time: _time, pid: _pid, ...row }) => row);
  expect(rows).toEqual([
    { version: target, phase: "installing", msg: "Update daemon" }, { version: target, phase: "restarting", msg: "Update daemon" },
    { version: target, status: "succeeded", msg: "Update daemon" },
  ]);
});

it("替换前又有任务在跑时记 busy，允许打断时直接停止", async () => {
  const first = await worker("daemon");
  vi.mocked(stop).mockResolvedValue({ running: true, pid: 1, version, busy: true });
  expect(await first.run()).toMatchObject({ result: "busy" });
  expect(first.current()).toBe(version);
  expect(first.calls()).toEqual([`${version} service status`]);
  expect(existsSync(join(first.home, "runtime", next))).toBe(false);
  const second = await worker("daemon", true);
  vi.mocked(stop).mockResolvedValue({ running: false });
  expect(await second.run()).toMatchObject({ result: "succeeded" });
  expect(stop).toHaveBeenLastCalledWith({ force: true });
});

it("新版起不来时换回旧版，旧版也起不来时记 failed", async () => {
  const first = await worker("daemon");
  writeFileSync(join(first.home, "broken"), next);
  expect(await first.run()).toMatchObject({ result: "rolledBack", message: "boom" });
  expect(first.current()).toBe(version);
  expect(first.calls()).toContain(`${version} daemon start --detach --shell-env --updating`);
  expect(existsSync(join(first.home, "runtime", next))).toBe(false);
  const second = await worker("daemon");
  writeFileSync(join(second.home, "broken"), next + version);
  expect(await second.run()).toMatchObject({ result: "failed" });
});

it("找不到版本记 downloadFailed，清单、摘要或包内版本不对记 verificationFailed，都不停止旧版", async () => {
  const missing = await worker("daemon");
  renameSync(join(missing.files, daemonFile), join(missing.files, "gone"));
  expect(await missing.run()).toMatchObject({ result: "downloadFailed" });
  for (const change of [{ version: "0.2.0-alpha.6" }, { name: "../other" }, { sha256: "0".repeat(64) }, { package: "0.2.0-alpha.5+ba9876543210" }]) {
    const { manifest, run } = await worker("daemon");
    if (change.version) manifest.version = change.version;
    if (change.name) manifest.daemon.name = change.name;
    if (change.sha256) manifest.daemon.sha256 = change.sha256;
    if (change.package) manifest.daemon.version = change.package;
    expect(await run()).toMatchObject({ result: "verificationFailed" });
  }
  expect(stop).not.toHaveBeenCalled();
});

it("更新任务换 daemon 时，别处启动 daemon 要等它换完", async () => {
  const home = tempHome();
  vi.stubEnv("TENON_HOME", home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const daemon = await startDaemon({ home, drivers: [] });
  onTestFinished(() => daemon.close());
  saveEntry(home, { record: { updateId: "u", component: "daemon", targetVersion: target, phase: "restarting", updatedAt: 1 }, interruptTasks: false, job: "abc123" });
  let replaced = false;
  const starting = startDetached().then(result => { replaced = true; return result; });
  await vi.waitFor(() => expect(vi.mocked(alive).mock.calls.length).toBeGreaterThan(2));
  expect(replaced).toBe(false);
  vi.mocked(alive).mockResolvedValue(false);
  expect(await starting).toEqual({ running: true, pid: process.pid });
});

it.runIf(mac)("已配对的电脑优先增量，损坏退回完整包，两个都坏则保留原版", async () => {
  for (const mode of ["valid", "corrupt", "both"]) {
    const test = await worker("app");
    const part = await packIncremental(test.files);
    Object.assign(test.manifest, { incremental: part });
    if (mode !== "valid") writeFileSync(join(test.files, part.patch.name), "broken");
    if (mode === "both") writeFileSync(join(test.files, test.manifest.app.name), "broken");
    expect((await test.run()).result).toBe(mode === "both" ? "verificationFailed" : "succeeded");
    expect(test.requested.map(url => url.split("/").at(-1))).toEqual([
      "manifest.json", part.patch.name, ...(mode === "valid" ? [] : ["Tenon-arm64.zip"]),
    ]);
    expect(test.appVersion()).toBe(mode === "both" ? version : next);
  }
}, 15_000);

it.runIf(mac)("App 没开着时只换文件，签名不对或系统不允许修改时保留旧版", async () => {
  const closed = await worker("app");
  expect(await closed.run()).toMatchObject({ component: "app", result: "succeeded" });
  expect(closed.appVersion()).toBe(next);

  const locked = await worker("app");
  // 用户锁定的目录改名时与系统的 App 管理限制报同样的错。
  const app = source.installedApp;
  execFileSync("chflags", ["uchg", app]);
  onTestFinished(() => { if (existsSync(app)) execFileSync("chflags", ["nouchg", app]); });
  expect(await locked.run()).toMatchObject({ result: "confirmationRequired" });
  execFileSync("chflags", ["nouchg", app]);
  expect(locked.appVersion()).toBe(version);

  const tampered = await worker("app");
  writeFileSync(join(tampered.files, "Tenon.app/Contents/Resources/daemon/extra"), "");
  execFileSync("ditto", ["-c", "-k", "--keepParent", join(tampered.files, "Tenon.app"), join(tampered.files, "Tenon-arm64.zip")]);
  tampered.manifest.app.sha256 = createHash("sha256").update(readFileSync(join(tampered.files, "Tenon-arm64.zip"))).digest("hex");
  tampered.manifest.app.size = readFileSync(join(tampered.files, "Tenon-arm64.zip")).length;
  expect(await tampered.run()).toMatchObject({ result: "verificationFailed", message: "Invalid code signature" });
  expect(tampered.appVersion()).toBe(version);
});

it("换版本前备份数据库，含未并入主文件的内容，换回原版本时还原", () => {
  const home = tempHome();
  const path = join(home, "tenon.db");
  const open = (daemon: string) => ({ confirm: guardDatabase(path, daemon), db: new DatabaseSync(path) });
  const names = () => readdirSync(home).filter(name => name.includes(".backup")).sort();
  const rows = (db: DatabaseSync) => db.prepare("SELECT x FROM t").all().map(row => row.x);

  const a = open("a");
  a.db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('a')");
  a.confirm();
  // 模拟异常退出：只留下磁盘上的主文件和 WAL。
  for (const suffix of ["", "-wal"]) cpSync(path + suffix, path + suffix + ".crash");
  a.db.close();
  for (const suffix of ["", "-wal"]) renameSync(path + suffix + ".crash", path + suffix);

  const b = open("b");
  expect(names()).toEqual(["tenon.db.backup-a"]);
  b.db.exec("INSERT INTO t VALUES ('b')");
  b.db.close();
  // b 还没确认又换成 c：c 起不来时还原到 b，不是更早的 a。
  const c = open("c");
  expect(names()).toEqual(["tenon.db.backup-a", "tenon.db.backup-b"]);
  c.db.exec("DROP TABLE t; PRAGMA user_version = 5");
  c.db.close();
  const restored = open("b");
  expect(rows(restored.db)).toEqual(["a", "b"]);
  expect(restored.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(names()).toEqual([]);
  restored.db.close();

  // 确认可用后删除备份，之后同一版本重启不再备份。
  const confirmed = open("c");
  expect(names()).toEqual(["tenon.db.backup-b"]);
  confirmed.confirm();
  confirmed.db.close();
  open("c").db.close();
  expect(names()).toEqual([]);
});

it("daemon 连续运行一分钟后才删除备份", async () => {
  const home = tempHome();
  const files = paths(home);
  const first = await startDaemon({ home, drivers: [] });
  await first.close();
  writeFileSync(files.database + ".version", "0.0.9");
  const backup = files.database + ".backup-0.0.9";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const second = await startDaemon({ home, drivers: [] });
  onTestFinished(() => second.close());
  await vi.advanceTimersByTimeAsync(59_000);
  expect(existsSync(backup)).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(existsSync(backup)).toBe(false);
});
