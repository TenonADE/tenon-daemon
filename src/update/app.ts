import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { AppUpdateInfo } from "@tenonade/protocol";
import { installedApp } from "./source.js";

const exec = promisify(execFile);
const executable = "Contents/MacOS/Tenon";

/** App 包含 app.asar，Electron 的 fs 会把它当成目录，用系统命令删除。 */
export const remove = (path: string) => exec("/bin/rm", ["-rf", path]);
export const stagePath = (job: string) => join(dirname(installedApp), `.tenon-${job}`);

export function bundledVersion(app: string) {
  return (JSON.parse(readFileSync(join(app, "Contents/Resources/daemon/package.json"), "utf8")) as { version: string }).version;
}

/** 当前用户正在运行的 Tenon.app 主进程，不含从 runtime 目录运行的 daemon。 */
async function processes() {
  const { stdout } = await exec("/bin/ps", ["-xo", "pid=,comm="]);
  return stdout.split("\n").flatMap(line => {
    const [, pid, app] = /^\s*(\d+) (.+\/Tenon\.app)\/Contents\/MacOS\/Tenon$/.exec(line) ?? [];
    return app ? [{ pid: Number(pid), app }] : [];
  });
}

export async function appProcesses() {
  return (await processes()).filter(({ app }) => app === installedApp).map(({ pid }) => pid);
}

export async function appInfo(): Promise<AppUpdateInfo | undefined> {
  if (process.platform !== "darwin") return;
  const running = await processes();
  const installed = existsSync(join(installedApp, executable));
  // 不在“应用程序”里的 App 只有开着时才找得到。
  const path = installed ? installedApp : running[0]?.app;
  if (!path) return;
  const info = { version: bundledVersion(path).split("+")[0]!, running: running.some(({ app }) => app === path) };
  if (!installed) return { ...info, blockedReason: "notInApplications" };
  try {
    accessSync(dirname(installedApp), constants.W_OK);
    accessSync(installedApp, constants.W_OK);
  } catch {
    return { ...info, blockedReason: "notWritable" };
  }
  return info;
}
