// 独立任务的入口。daemon 的换包规则同 desktop/scripts/update-daemon.mjs，App 的同 desktop/scripts/replace-app.sh。
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { UpdateRecord } from "@tenonade/protocol";
import { status, stop } from "../cli/daemon.js";
import { loadShellEnv } from "../cli/shell-env.js";
import { Logs } from "../logging/index.js";
import { nodeEnv } from "../node.js";
import { paths } from "../paths.js";
import { packageRoot, version as previous } from "../version.js";
import { appProcesses, bundledVersion, remove, stagePath } from "./app.js";
import { unregister } from "./job.js";
import { stageIncremental } from "./mac-incremental.js";
import { installedApp, releases } from "./source.js";
import { active, finish, lockPath, readEntries, saveEntry, useRuntime } from "./state.js";

const exec = promisify(execFile);
type Result = NonNullable<UpdateRecord["result"]>;
interface Asset { name: string; sha256: string; size: number }

class UpdateError extends Error {
  constructor(readonly result: Result, message?: string) { super(message); }
}

/** 等到条件成立返回 true。按实际时间计，不按次数。 */
async function until(ms: number, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + ms;
  while (!await check()) {
    if (Date.now() >= deadline) return false;
    await delay(100);
  }
  return true;
}

export async function runUpdate() {
  const home = paths().root;
  const entry = readEntries(home).at(-1);
  if (!entry || !active(entry)) return;
  const job = entry.job!;
  const lock = lockPath(home);
  const { component, targetVersion } = entry.record;
  const logs = await new Logs(home).start();
  const progress = (phase: UpdateRecord["phase"], bytes?: Pick<UpdateRecord, "downloadedBytes" | "totalBytes">) => {
    if (entry.record.phase !== phase) logs.logger.info({ version: targetVersion, phase }, `Update ${component}`);
    const { updateId } = entry.record;
    entry.record = { updateId, component, targetVersion, phase, ...bytes, updatedAt: Date.now() };
    saveEntry(home, entry);
  };
  let result: Result = "succeeded";
  let message: string | undefined;
  try {
    // 下载要用用户的代理设置，daemon 的登录项要写入 PATH。
    await loadShellEnv();
    const update = { home, lock, job, targetVersion, interrupt: entry.interruptTasks, progress };
    if (component === "daemon") await updateDaemon(update);
    else await updateApp(update);
  } catch (error) {
    result = error instanceof UpdateError ? error.result : "failed";
    message = (error as Error).message.slice(0, 500);
  }
  await remove(stagePath(job));
  await remove(lock);
  finish(home, entry, result, message);
  logs.logger.info({ version: targetVersion, status: result }, `Update ${component}`);
  await logs.close();
  await unregister(job);
}

interface Update {
  home: string; lock: string; job: string; targetVersion: string; interrupt: boolean;
  progress(phase: UpdateRecord["phase"], bytes?: Pick<UpdateRecord, "downloadedBytes" | "totalBytes">): void;
}

/** 连续 30 秒几乎没有数据才算超时。地址固定为 HTTPS，跳转也只允许 HTTPS。 */
async function curl(url: string, file: string) {
  await exec("curl", ["-q", "-fsSL", "--proto", "=http,https", "--proto-redir", "=https", "--connect-timeout", "30",
    "--speed-limit", "1", "--speed-time", "30", "-o", file, url])
    .catch(error => { throw new UpdateError("downloadFailed", `Download failed (curl ${error.code})`); });
}

/** 旧清单只含 Apple Silicon 包，Linux 缺包时不能回退到它。 */
export function daemonPackage(platform: NodeJS.Platform, arch: string) {
  if (platform === "darwin" && arch === "arm64") return { field: "daemon", name: "daemon-arm64.tgz" } as const;
  if (platform === "linux" && arch === "x64") return { field: "linuxDaemon", name: "daemon-linux-x64.tgz" } as const;
  throw new UpdateError("verificationFailed", "Unsupported daemon platform");
}

/** 地址只由固定仓库、目标版本和已知文件名拼出，清单不能指定其他位置。 */
async function release({ lock, targetVersion }: Update, component: "app" | "daemon") {
  const prefix = `${releases}/download/v${targetVersion}/`;
  await curl(prefix + "manifest.json", join(lock, "manifest.json"));
  const pkg = daemonPackage(process.platform, process.arch);
  const name = component === "app" ? "Tenon-arm64.zip" : pkg.name;
  let asset: Asset, version: string, incremental: unknown;
  try {
    const manifest = JSON.parse(readFileSync(join(lock, "manifest.json"), "utf8")) as
      { version: string; incremental?: unknown; app: Asset; daemon: Asset & { version: string }; linuxDaemon?: Asset & { version: string } };
    incremental = manifest.incremental;
    const runtime = manifest[component === "app" ? "daemon" : pkg.field];
    if (!runtime) throw new Error();
    asset = component === "app" ? manifest.app : runtime;
    ({ version } = runtime);
    if (manifest.version !== targetVersion || asset.name !== name || !/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
      !/^[a-f0-9]{12}$/.test(version.slice(targetVersion.length + 1)) || !version.startsWith(targetVersion + "+")) throw new Error();
  } catch {
    throw new UpdateError("verificationFailed", "Invalid release manifest");
  }
  return { asset, prefix, version, incremental };
}

async function download({ progress }: Update, prefix: string, asset: Asset, file: string, offset = 0, total = asset.size) {
  const report = () => progress("downloading", {
    downloadedBytes: offset + (statSync(file, { throwIfNoEntry: false })?.size ?? 0), totalBytes: total,
  });
  report();
  const timer = setInterval(report, 1000);
  try {
    await curl(prefix + asset.name, file);
  } finally {
    clearInterval(timer);
  }
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  if (statSync(file).size !== asset.size || hash.digest("hex") !== asset.sha256) throw new UpdateError("verificationFailed", "Checksum mismatch");
  report();
}

async function verifyApp(app: string, version: string) {
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", app])
    .catch(() => { throw new UpdateError("verificationFailed", "Invalid code signature"); });
  if (bundledVersion(app) !== version) throw new UpdateError("verificationFailed", "Unexpected version in the package");
}

async function unpackApp(update: Update, dir: string) {
  const { asset, prefix, version, incremental } = await release(update, "app");
  const app = join(dir, "Tenon.app");
  const staged = await stageIncremental(incremental, installedApp, dir,
    (part, file, offset, total) => download(update, prefix, part, file, offset, total),
    path => verifyApp(path, version));
  if (!staged) {
    const file = join(update.lock, asset.name);
    await download(update, prefix, asset, file);
    await exec("/usr/bin/ditto", ["-x", "-k", file, dir]);
    await verifyApp(app, version);
  }
  return { app, version };
}

async function updateDaemon(update: Update) {
  const { home, lock, interrupt, progress } = update;
  const root = join(home, "runtime");
  // App 自带的 daemon 用包里的 Electron 运行，安装目录的结构与桌面端复制的一致。
  const bundled = basename(dirname(packageRoot)) === "Resources";
  const tree = join(lock, "runtime");
  mkdirSync(tree);
  let version: string;
  if (bundled) {
    const unpacked = await unpackApp(update, lock);
    ({ version } = unpacked);
    progress("installing");
    mkdirSync(join(tree, "Contents/Resources"), { recursive: true });
    for (const name of ["Info.plist", "MacOS", "Frameworks", "Resources/daemon"]) {
      renameSync(join(unpacked.app, "Contents", name), join(tree, "Contents", name));
    }
  } else {
    const releaseInfo = await release(update, "daemon");
    const file = join(lock, releaseInfo.asset.name);
    await download(update, releaseInfo.prefix, releaseInfo.asset, file);
    version = releaseInfo.version;
    progress("installing");
    await exec("tar", ["-xzf", file, "-C", tree]);
    const pkg = JSON.parse(readFileSync(join(tree, "daemon/package.json"), "utf8")) as { version: string };
    if (pkg.version !== version) throw new UpdateError("verificationFailed", "Unexpected version in the package");
  }

  const tenon = async (runtime: string, ...args: string[]) => {
    const dir = join(root, runtime);
    const command = bundled ? join(dir, "Contents/MacOS", basename(process.execPath)) : process.execPath;
    const cli = join(dir, bundled ? "Contents/Resources/daemon" : "daemon", "dist/cli.js");
    const { stdout } = await exec(command, [cli, ...args], { env: { ...process.env, ...nodeEnv }, timeout: 30_000 })
      .catch(error => { throw new Error(error.stderr.trim() || `tenon ${args[0]} ${args[1]} failed`); });
    return JSON.parse(stdout) as { installed?: boolean; running?: boolean; version?: string };
  };
  const { installed } = await tenon(previous, "service", "status");
  /** 装了登录项就由它启动，登录项同时指向这个版本。 */
  const start = async (runtime: string) => {
    await (installed ? tenon(runtime, "service", "install") : tenon(runtime, "daemon", "start", "--detach", "--shell-env", "--updating"));
    const ready = await until(20_000, async () => {
      const current = await tenon(runtime, "daemon", "status").catch(() => undefined);
      return !!current?.running && current.version === runtime;
    });
    if (!ready) throw new Error("The new version did not start");
  };

  const target = join(root, version);
  await remove(target);
  renameSync(tree, target);
  progress("restarting");
  // 没有允许打断时由 daemon 在同一步里判断并停止，下载期间新开的任务不会被打断。
  try {
    if ((await stop(interrupt ? { force: true } : { idle: true })).running) throw new UpdateError("busy");
    await start(version);
  } catch (error) {
    if (error instanceof UpdateError) {
      await remove(target);
      throw error;
    }
    await stop({ force: true }).catch(() => {});
    // 旧版启动时自己还原数据库，见 storage/backup.ts。
    await start(previous).catch(() => { throw new UpdateError("failed", "Neither the new nor the previous version started"); });
    await remove(target);
    throw new UpdateError("rolledBack", (error as Error).message);
  }
  useRuntime(home, version);
  // 已打开的 App 仍在用与它同版本的命令行工具。
  const kept = [version, previous, existsSync(installedApp) && bundledVersion(installedApp)];
  for (const name of readdirSync(root)) {
    if (/^\d+\.\d+\.\d+/.test(name) && !kept.includes(name)) await remove(join(root, name));
  }
}

const running = (pid: number) => {
  try { return process.kill(pid, 0); } catch { return false; }
};

/** 系统不允许修改 App 时报 EPERM。等待用户确认的弹窗会让命令一直不返回，按超时处理。 */
async function move(from: string, to: string) {
  await exec("/bin/mv", [from, to], { timeout: 15_000, killSignal: "SIGKILL" }).catch(error => {
    if (error.killed || String(error.stderr).includes("Operation not permitted")) {
      throw new UpdateError("confirmationRequired", "macOS did not allow replacing the app");
    }
    throw error;
  });
}

async function updateApp(update: Update) {
  const { job, interrupt, progress } = update;
  // 与 App 在同一卷，改名即可替换。
  const stage = stagePath(job);
  mkdirSync(stage);
  const { app: next } = await unpackApp(update, stage);
  const pids = await appProcesses();
  if (pids.length && !interrupt) {
    const daemon = await status();
    if (daemon.running && daemon.busy) throw new UpdateError("busy");
  }
  progress("installing");
  // 备份不带 .app 后缀，避免被系统当成应用打开。
  const old = join(stage, "previous");
  const open = (...args: string[]) => spawn("/usr/bin/open", ["-n", "-g", ...args, installedApp], { stdio: "ignore" });
  if (pids.length) {
    for (const pid of pids) process.kill(pid, "SIGTERM");
    if (!await until(30_000, () => !pids.some(running))) throw new Error("The app did not quit");
    // App 退出后，macOS 会立即按原路径查它能否留下后台进程。这时包不在原处，daemon 会被结束，所以等查完再换。
    await delay(2000);
  }
  try {
    await move(installedApp, old);
    await move(next, installedApp);
    if (!pids.length) return;
    progress("restarting");
    // -W 在新版退出或打不开时返回。
    const opener = open("-W", "--env", `TENON_UPDATE_DIR=${stage}`);
    const ready = await until(30_000, () => existsSync(join(stage, "ready")) || opener.exitCode !== null) && existsSync(join(stage, "ready"));
    opener.kill();
    if (!ready) throw new Error("The new version did not open");
  } catch (error) {
    try {
      if (existsSync(old)) {
        for (const pid of await appProcesses()) process.kill(pid, "SIGKILL");
        if (existsSync(installedApp)) await move(installedApp, join(stage, "failed"));
        await move(old, installedApp);
      }
    } catch {
      throw new UpdateError("failed", "Could not restore the previous version");
    }
    if (pids.length) await new Promise(resolve => open().once("exit", resolve));
    throw error instanceof UpdateError ? error : new UpdateError("rolledBack", (error as Error).message);
  }
}
