// 远程更新的真实进程测试，只在 macOS arm64 上运行，会打开 App 副本的窗口（不抢焦点）。先运行 pnpm build:bundled。全部场景约一分半钟。
// node test/smoke/update.mjs <目录> <asar.js> [场景...]
// 目录里放公开 Release 的 Tenon-arm64.zip 和 daemon-arm64.tgz，路径要短。asar.js 来自 desktop 的 @electron/asar。
// 用这份 dist 组装旧版和新版，下载地址和 App 位置只在副本的 dist/update/source.js 里改写。
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = resolve(process.argv[2]);
const asar = resolve(process.argv[3]);
const only = process.argv.slice(4);
const dist = resolve(import.meta.dirname, "../../dist");
const built = join(root, "built");
const digest = "+0123456789ab";
// 90 是已安装的旧版，91 正常，92 升级数据库后起不来，93 的摘要不对，94 下载很慢，99 不存在。
const release = n => `0.2.0-alpha.${n}`;
const json = file => JSON.parse(readFileSync(file, "utf8"));
const sha256 = file => createHash("sha256").update(readFileSync(file)).digest("hex");

function patchDaemon(dir, n) {
  rmSync(join(dir, "dist"), { recursive: true, force: true });
  cpSync(dist, join(dir, "dist"), { recursive: true });
  const protocol = join(dir, "node_modules/@tenonade/protocol");
  rmSync(protocol, { recursive: true });
  for (const name of ["package.json", "dist"]) cpSync(join(dist, "../../protocol/ts", name), join(protocol, name), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tenon-daemon", version: release(n) + digest, type: "module" }));
  writeFileSync(join(dir, "dist/update/source.js"), `import { readFileSync } from "node:fs";
export const releases = readFileSync(process.env.TENON_HOME + "/releases-url", "utf8");
export const installedApp = process.env.TENON_HOME + "/Applications/Tenon.app";
`);
  if (n !== 92) return;
  renameSync(join(dir, "dist/cli.js"), join(dir, "dist/cli-main.js"));
  writeFileSync(join(dir, "dist/cli.js"), `import { DatabaseSync } from "node:sqlite";
import { guardDatabase } from "./storage/backup.js";
if (process.argv[2] === "daemon" && process.argv[3] === "start" && !process.argv.includes("--detach")) {
  const file = process.env.TENON_HOME + "/data/tenon.db";
  guardDatabase(file, ${JSON.stringify(release(92) + digest)});
  const db = new DatabaseSync(file);
  db.exec("DROP TABLE IF EXISTS probe; PRAGMA user_version = 5");
  db.close();
  process.exit(1);
}
await import("./cli-main.js");
`);
}

async function build() {
  mkdirSync(join(built, "standalone"), { recursive: true });
  await exec("tar", ["-xzf", join(root, "daemon-arm64.tgz"), "-C", join(built, "standalone")]);
  await exec("ditto", ["-x", "-k", join(root, "Tenon-arm64.zip"), join(built, "app")]);
  await exec(process.execPath, [asar, "extract", join(built, "app/Tenon.app/Contents/Resources/app.asar"), join(built, "asar")]);
  const main = join(built, "asar", json(join(built, "asar/package.json")).main);
  const source = readFileSync(main, "utf8");
  const pattern = "/^\\/Applications\\/\\.tenon-";
  assert(source.includes(pattern));
  // 副本用独立的用户数据和后台模式，就绪文件的位置检查放宽到隔离目录。
  const header = `{ const { app } = require("electron"); app.setPath("userData", process.env.TENON_HOME + "/app-data"); process.argv.push("--background"); }\n`;
  await Promise.all([90, 91, 92].map(async n => {
    const files = join(built, `asar-${n}`);
    await exec("cp", ["-cR", join(built, "asar"), files]);
    writeFileSync(join(files, json(join(files, "package.json")).main),
      n === 92 ? "process.exit(1);" : header + source.replace(pattern, "/\\/Applications\\/\\.tenon-"));
    const app = join(built, String(n), "Tenon.app");
    mkdirSync(join(built, String(n)));
    await exec("cp", ["-cR", join(built, "app/Tenon.app"), app]);
    patchDaemon(join(app, "Contents/Resources/daemon"), n);
    await exec(process.execPath, [asar, "pack", files, join(app, "Contents/Resources/app.asar")]);
    await exec("plutil", ["-replace", "CFBundleIdentifier", "-string", `ade.tenon.desktop.smoke${n}`, join(app, "Contents/Info.plist")]);
    await exec("codesign", ["--force", "--deep", "--sign", "-", app]);
    const standalone = join(built, `standalone-${n}`);
    await exec("cp", ["-cR", join(built, "standalone"), standalone]);
    patchDaemon(join(standalone, "daemon"), n);
    if (n === 90) return;
    const out = join(built, "releases", `v${release(n)}`);
    mkdirSync(out, { recursive: true });
    await Promise.all([
      exec("ditto", ["-c", "-k", "--keepParent", "--zlibCompressionLevel", "1", app, join(out, "Tenon-arm64.zip")]),
      exec("tar", ["-czf", join(out, "daemon-arm64.tgz"), "-C", standalone, "daemon"]),
    ]);
    const asset = name => ({ name, size: statSync(join(out, name)).size, sha256: sha256(join(out, name)) });
    writeFileSync(join(out, "manifest.json"), JSON.stringify({ version: release(n), app: asset("Tenon-arm64.zip"),
      daemon: { ...asset("daemon-arm64.tgz"), version: release(n) + digest } }));
  }));
}

rmSync(built, { recursive: true, force: true });
await build();

const server = createServer((request, response) => {
  const [, slow, tag, name] = /^\/(slow\/)?download\/v([^/]+)\/([\w.-]+)$/.exec(request.url) ?? [];
  const n = Number(tag?.split(".").at(-1));
  const file = join(built, "releases", `v${release(n > 92 && n < 95 ? 91 : n)}`, name ?? "");
  if (!existsSync(file)) return response.writeHead(404).end();
  if (name === "manifest.json") {
    const manifest = json(file);
    manifest.version = tag;
    manifest.daemon.version = tag + digest;
    if (n === 93) manifest.daemon.sha256 = manifest.app.sha256 = "0".repeat(64);
    return response.end(JSON.stringify(manifest));
  }
  if (slow) return setTimeout(() => createReadStream(file).pipe(response), 5000);
  if (n !== 94) return createReadStream(file).pipe(response);
  const timer = setInterval(() => response.write(Buffer.alloc(50_000)), 200);
  response.once("close", () => clearInterval(timer));
});
await new Promise(done => server.listen(0, "127.0.0.1", done));

/** 每次请求新建连接，与 A 断线后重连查询相同。 */
async function request(home, command) {
  const socket = connect(join(home, "run/daemon.sock"));
  try {
    const failure = new Promise((_, reject) => socket.once("error", reject).once("close", () => reject(new Error("closed"))));
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await Promise.race([lines.next(), failure])).value);
    const send = message => socket.write(JSON.stringify(message) + "\n");
    send({ type: "Hello", versions: { min: 4, max: 4 }, features: { remoteUpdate: true, daemonControl: true } });
    const welcome = await next();
    assert.equal(welcome.features.remoteUpdate, true);
    send({ type: "Request", requestId: "r", command });
    const reply = await next();
    return reply.type === "Error" ? reply.error : reply.result;
  } finally {
    socket.destroy();
  }
}

const homes = [];
const alive = pid => { try { return process.kill(pid, 0); } catch { return false; } };

async function setup(name, install) {
  const home = mkdtempSync(join(root, name));
  homes.push({ home, install });
  mkdirSync(join(home, "runtime"));
  mkdirSync(join(home, "Applications"));
  writeFileSync(join(home, "releases-url"), `http://127.0.0.1:${server.address().port}`);
  const target = join(home, "runtime", release(90) + digest);
  mkdirSync(target);
  const app = join(home, "Applications/Tenon.app");
  if (install === "app") {
    await exec("cp", ["-cR", join(built, "90/Tenon.app"), app]);
    mkdirSync(join(target, "Contents/Resources"), { recursive: true });
    for (const part of ["Info.plist", "MacOS", "Frameworks", "Resources/daemon"]) {
      await exec("cp", ["-cR", join(app, "Contents", part), join(target, "Contents", part)]);
    }
  } else await exec("cp", ["-cR", join(built, "standalone-90/daemon"), target]);
  execFileSync("ln", ["-s", release(90) + digest, join(home, "runtime/current")]);
  const env = { ...process.env, TENON_HOME: home };
  const tenon = async (...args) => {
    const current = join(home, "runtime/current");
    const { stdout } = install === "app"
      ? await exec(join(current, "Contents/MacOS/Tenon"), [join(current, "Contents/Resources/daemon/dist/cli.js"), ...args], { env: { ...env, ELECTRON_RUN_AS_NODE: "1" } })
      : await exec(process.execPath, [join(current, "daemon/dist/cli.js"), ...args], { env });
    return JSON.parse(stdout);
  };
  const ask = command => request(home, command);
  const appPids = () => execFileSync("ps", ["-xo", "pid=,comm="], { encoding: "utf8" }).split("\n")
    .filter(line => line.endsWith(` ${app}/Contents/MacOS/Tenon`)).map(line => Number.parseInt(line));
  const openApp = async () => {
    await exec("open", ["-n", "-g", app], { env });
    for (let i = 0; i < 100 && !appPids().length; i++) await delay(100);
    // 收到过结果说明主进程和窗口都已就绪。
    const logged = () => exec("grep", ["-rl", '"msg":"Result"', join(home, "app-data/logs")]).then(() => true, () => false);
    for (let i = 0; !await logged(); i++) { assert(i < 150, "The app did not start"); await delay(200); }
    assert.equal(appPids().length, 1);
    return appPids()[0];
  };
  const appVersion = () => json(join(app, "Contents/Resources/daemon/package.json")).version;
  const start = (component, n, updateId = `${component}-${n}`) =>
    ask({ type: "StartUpdate", updateId, component, targetVersion: release(n) });
  /** 更新期间会断线，重连后用原 ID 查到结束。 */
  const settled = async updateId => {
    const phases = new Set();
    for (let i = 0; i < 400; i++) {
      const status = await ask({ type: "GetUpdateStatus", updateId }).catch(() => undefined);
      if (status?.update?.phase) phases.add(status.update.phase);
      if (status?.update?.result) return { ...status, phases: [...phases] };
      await delay(200);
    }
    throw new Error("Update did not finish");
  };
  const update = async (component, n) => {
    const accepted = await start(component, n);
    assert.equal(accepted.update?.phase, "downloading", JSON.stringify(accepted));
    return settled(`${component}-${n}`);
  };
  const clean = async () => {
    await delay(500);
    assert(!existsSync(join(home, ".updating")));
    assert.equal(execFileSync("ls", ["-A", join(home, "Applications")], { encoding: "utf8" }).trim(), install === "app" ? "Tenon.app" : "");
    const { job } = json(join(home, "update-records.json")).at(-1);
    await assert.rejects(exec("launchctl", ["print", `gui/${process.getuid()}/ade.tenon.desktop.update.${job}`]));
  };
  return { home, app, tenon, ask, appPids, openApp, appVersion, start, settled, update, clean };
}

/** 停掉 daemon 写入一行，用来确认还原的是更新前的库。 */
async function seed({ home, tenon }, service) {
  if (service) await tenon("service", "install");
  else await tenon("daemon", "start", "--detach");
  for (let i = 0; !(await tenon("daemon", "status")).running; i++) { assert(i < 50); await delay(200); }
  const db = new DatabaseSync(join(home, "data/tenon.db"));
  db.exec("CREATE TABLE probe (x TEXT) STRICT; INSERT INTO probe VALUES ('kept')");
  db.close();
}
function probe({ home }) {
  const db = new DatabaseSync(join(home, "data/tenon.db"), { readOnly: true });
  try {
    return [db.prepare("PRAGMA user_version").get().user_version, db.prepare("SELECT x FROM probe").get().x];
  } finally { db.close(); }
}
/** 让插件报告有后台工作。 */
async function keepBusy({ home, ask }) {
  const { Client } = await import(join(dist, "api/client.js"));
  const client = await Client.connect(join(home, "run/daemon.sock"));
  const { streamId } = await client.request({ type: "OpenPluginPanel", pluginId: "panels", viewId: "web", projectId: "work" });
  await client.request({ type: "PluginPanelMessage", streamId, payload: { text: "keep:on" } });
  for (let i = 0; !(await ask({ type: "GetDaemonStatus" })).busy; i++) { assert(i < 50); await delay(100); }
  client.close();
}
const plist = async ({ tenon }) => readFileSync((await tenon("service", "status")).file, "utf8");

const scenarios = {
  async standalone() {
    const host = await setup("s", "standalone");
    await seed(host, true);
    const done = await host.update("daemon", 91);
    assert.equal(done.update.result, "succeeded", JSON.stringify(done));
    assert.deepEqual(done.daemon, { version: release(91) + digest, install: "standalone" });
    assert.equal(readlinkSync(join(host.home, "runtime/current")), release(91) + digest);
    assert.match(await plist(host), /alpha\.91/);
    assert.deepEqual(probe(host), [4, "kept"]);
    assert.equal((await host.start("daemon", 90)).update.result, "upToDate");
    assert.equal((await host.start("daemon", 92, "daemon-91")).code, "RequestConflict");
    await host.clean();
    return done.phases;
  },
  async standaloneBroken() {
    const host = await setup("b", "standalone");
    await seed(host, true);
    const done = await host.update("daemon", 92);
    assert.equal(done.update.result, "rolledBack", JSON.stringify(done));
    assert.equal(done.daemon.version, release(90) + digest);
    assert.deepEqual(probe(host), [4, "kept"]);
    assert.match(await plist(host), /alpha\.90/);
    assert(!existsSync(join(host.home, "runtime", release(92) + digest)));
    await host.clean();
    return done.update.message;
  },
  async interrupted() {
    const host = await setup("i", "standalone");
    await seed(host, true);
    assert.equal((await host.update("daemon", 93)).update.result, "verificationFailed");
    assert.equal((await host.update("daemon", 99)).update.result, "downloadFailed");
    await host.start("daemon", 94);
    await delay(2500);
    const other = await host.start("daemon", 95);
    assert.equal(other.update.updateId, "daemon-94");
    assert(other.update.downloadedBytes > 0 && other.update.totalBytes > other.update.downloadedBytes);
    const { job } = json(join(host.home, "update-records.json")).at(-1);
    const target = `gui/${process.getuid()}/ade.tenon.desktop.update.${job}`;
    await exec("launchctl", ["kill", "SIGKILL", target]);
    await delay(500);
    const status = await host.ask({ type: "GetUpdateStatus" });
    assert.equal(status.update.result, "downloadFailed");
    assert(!existsSync(join(host.home, ".updating")));
    await exec("launchctl", ["bootout", target]).catch(() => {});
    return status.update.message;
  },
  async busy() {
    const host = await setup("y", "standalone");
    writeFileSync(join(host.home, "config.json"), JSON.stringify({ projects: [{ id: "work", path: host.home }] }));
    await seed(host, true);
    await host.tenon("plugin", "install", join(import.meta.dirname, "../fixtures/plugins/panels"), "--yes");
    await host.tenon("plugin", "enable", "panels");
    const { pid } = await host.tenon("daemon", "status");
    // 让这次下载晚 5 秒返回。
    writeFileSync(join(host.home, "releases-url"), readFileSync(join(host.home, "releases-url"), "utf8") + "/slow");
    assert.equal((await host.start("daemon", 91)).update.phase, "downloading");
    await keepBusy(host);
    // 开始时空闲，下载期间有了任务。
    assert.equal((await host.settled("daemon-91")).update.result, "busy");
    assert.equal((await host.tenon("daemon", "status")).pid, pid);
    assert.equal((await host.start("daemon", 91, "again")).update.result, "busy");
    await host.ask({ type: "StartUpdate", updateId: "force", component: "daemon", targetVersion: release(91), interruptTasks: true });
    const done = await host.settled("force");
    assert.equal(done.update.result, "succeeded", JSON.stringify(done));
    await host.clean();
  },
  async appDaemon() {
    const host = await setup("d", "app");
    await seed(host, false);
    const before = await host.ask({ type: "GetUpdateStatus" });
    assert.deepEqual(before.app, { version: release(90), running: false });
    const daemon = await host.update("daemon", 91);
    assert.equal(daemon.update.result, "succeeded", JSON.stringify(daemon));
    assert.deepEqual([daemon.daemon, daemon.app], [{ version: release(91) + digest, install: "app" }, before.app]);
    await host.clean();
    await delay(2000);
    assert((await host.tenon("daemon", "status")).running);
    const broken = await host.update("daemon", 92);
    assert.equal(broken.update.result, "rolledBack");
    assert.deepEqual(probe(host), [4, "kept"]);
    // App 没开着，只换文件。
    const app = await host.update("app", 91);
    assert.equal(app.update.result, "succeeded", JSON.stringify(app));
    assert.deepEqual(app.app, { version: release(91), running: false });
    await delay(2000);
    assert.deepEqual(host.appPids(), []);
    await host.clean();
    return [daemon.phases, broken.update.message, app.phases];
  },
  async appLogin() {
    const host = await setup("l", "app");
    await seed(host, true);
    assert.equal((await host.update("daemon", 91)).update.result, "succeeded");
    assert.match(await plist(host), /alpha\.91[^<]*\/Contents\/MacOS\/Tenon/);
    await host.clean();
  },
  async appOpenDaemon() {
    const host = await setup("p", "app");
    await seed(host, false);
    // App 断线后会马上用自己的旧版启动 daemon，不能抢在新版前面。
    const pid = await host.openApp();
    const done = await host.update("daemon", 91);
    assert.equal(done.update.result, "succeeded", JSON.stringify(done));
    await delay(3000);
    assert.equal((await host.ask({ type: "GetUpdateStatus" })).daemon.version, release(91) + digest);
    assert.deepEqual(host.appPids(), [pid]);
    assert.equal(host.appVersion(), release(90) + digest);
    const connected = JSON.parse(execFileSync("sh", ["-c", `cat ${host.home}/app-data/logs/daily* | grep '"msg":"Result"' | tail -1`], { encoding: "utf8" }));
    assert(connected.time > done.update.updatedAt - 5000);
    await host.clean();
  },
  async appOpen() {
    const host = await setup("o", "app");
    await seed(host, false);
    const pid = await host.openApp();
    const done = await host.update("app", 91);
    assert.equal(done.update.result, "succeeded", JSON.stringify(done));
    assert.deepEqual(done.app, { version: release(91), running: true });
    assert(!alive(pid));
    const [next] = host.appPids();
    await host.clean();
    // 新 App 打开后自己切换较旧的 daemon，记录仍可查。
    let status;
    for (let i = 0; status?.daemon.version !== release(91) + digest; i++) {
      assert(i < 100, "The app did not switch the daemon");
      await delay(200);
      status = await host.ask({ type: "GetUpdateStatus", updateId: "app-91" }).catch(() => undefined);
    }
    assert.deepEqual(host.appPids(), [next]);
    assert.equal(status.update.result, "succeeded");
    return [done.phases, status.daemon.version];
  },
  async appBroken() {
    const host = await setup("r", "app");
    await seed(host, false);
    const pid = await host.openApp();
    const done = await host.update("app", 92);
    assert.equal(done.update.result, "rolledBack", JSON.stringify(done));
    await delay(3000);
    assert.equal(host.appVersion(), release(90) + digest);
    const [next, ...rest] = host.appPids();
    assert(next && next !== pid && !rest.length);
    await host.clean();
    return done.update.message;
  },
  async appStuck() {
    const host = await setup("k", "app");
    await seed(host, false);
    const pid = await host.openApp();
    process.kill(pid, "SIGSTOP");
    const done = await host.update("app", 91);
    assert.equal(done.update.result, "failed", JSON.stringify(done));
    assert.deepEqual(host.appPids(), [pid]);
    process.kill(pid, "SIGCONT");
    assert.equal(host.appVersion(), release(90) + digest);
    await host.clean();
    return done.update.message;
  },
};

async function cleanup() {
  const processes = () => execFileSync("ps", ["-xo", "pid=,comm="], { encoding: "utf8" }).split("\n");
  for (const { home, install } of homes) {
    for (const line of processes()) if (line.includes(` ${home}/Applications/Tenon.app/Contents/MacOS/Tenon`)) process.kill(Number.parseInt(line), "SIGTERM");
    const current = join(home, "runtime/current");
    const [command, cli] = install === "app"
      ? [join(current, "Contents/MacOS/Tenon"), join(current, "Contents/Resources/daemon/dist/cli.js")]
      : [process.execPath, join(current, "daemon/dist/cli.js")];
    const env = { ...process.env, TENON_HOME: home, ...(install === "app" && { ELECTRON_RUN_AS_NODE: "1" }) };
    for (const args of [["service", "uninstall"], ["daemon", "stop", "--force"]]) {
      await exec(command, [cli, ...args], { env }).catch(error => console.error(home, args, error.stderr));
    }
  }
}

let failed = false;
try {
  await Promise.all(Object.entries(scenarios).filter(([name]) => !only.length || only.includes(name)).map(async ([name, run]) => {
    const started = Date.now();
    try {
      const detail = await run();
      console.log("PASS", name, Math.round((Date.now() - started) / 1000) + "s", JSON.stringify(detail) ?? "");
    } catch (error) {
      failed = true;
      console.log("FAIL", name, error.stack);
    }
  }));
} finally {
  await cleanup();
  server.close();
  server.closeAllConnections();
}
// 失败时留下数据目录供排查。
if (!failed) for (const { home } of homes) await exec("rm", ["-rf", home]);
process.exitCode = failed ? 1 : 0;
