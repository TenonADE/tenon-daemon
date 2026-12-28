import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "../api/client.js";
import { RequestError } from "../core/errors.js";
import { nodeEnv } from "../node.js";
import { Logs } from "../logging/index.js";
import { defaultHome, paths, proxySettings } from "../paths.js";
import { useSystemProxy } from "../runtime/proxy.js";
import { alive } from "../update/job.js";
import { readEntries } from "../update/state.js";
import { serviceInstalled } from "./service.js";
import { loadShellEnv } from "./shell-env.js";

async function bootstrap(shellEnv: boolean) {
  if (shellEnv) await loadShellEnv();
  if (process.platform === "darwin") useSystemProxy(() => proxySettings(paths().config).system);
  const { startDaemon } = await import("../api/server.js");
  const { localClaudeDrivers } = await import("../runtime/claude/index.js");
  const { localCodexDrivers } = await import("../runtime/codex/index.js");
  const { localAcpDrivers } = await import("../runtime/acp/index.js");
  const { localPiDrivers } = await import("../runtime/pi/index.js");
  const builtins = fileURLToPath(new URL("../builtins/", import.meta.url));
  return { startDaemon, builtins, drivers: [
    ...localClaudeDrivers(), ...localCodexDrivers(), ...localAcpDrivers(), ...localPiDrivers(),
  ] };
}

export async function startForeground(shellEnv = false) {
  let daemon;
  try {
    const { startDaemon, ...options } = await bootstrap(shellEnv).catch(async err => {
      const logs = await new Logs(defaultHome()).start();
      await logs.startupFailed(err);
      throw err;
    });
    daemon = await startDaemon(options);
  } catch (error) {
    // 登录项遇到已经在运行的 daemon 要正常退出，否则 launchd 会一直重试。
    if (process.send || (error as Error).message !== "Daemon already running") throw error;
    return console.error("Daemon already running");
  }
  const stop = () => {
    void daemon.close().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.send?.("ready");
}

/** 更新任务正在停止旧版、启动新版。 */
async function replacing() {
  const { record, job } = readEntries(defaultHome()).at(-1) ?? {};
  return record?.component === "daemon" && record.phase === "restarting" && await alive(job!);
}

/** updating 由更新任务自己传入。 */
export async function startDetached(shellEnv = false, updating = false) {
  if (!updating && await replacing()) {
    // 已打开的 App 断线后会马上来启动旧版，等更新任务换完再看。
    while (await replacing()) await delay(200);
    const current = await status();
    if (current.running) return { running: true, pid: current.pid };
  }
  const child = fork(new URL("../cli.js", import.meta.url), ["daemon", "start", ...(shellEnv ? ["--shell-env"] : [])], {
    detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, ...nodeEnv },
  });
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(() => ready.reject(new Error("Daemon start timed out")), process.platform === "win32" ? 45_000 : 15_000);
  child.once("error", ready.reject);
  child.once("exit", code => ready.reject(new Error(`Daemon exited before ready (${code})`)));
  child.once("message", message => {
    if (message === "ready") ready.resolve();
    else ready.reject(new Error(String(message)));
  });
  try {
    await ready.promise;
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(timer);
    if (child.connected) child.disconnect();
    child.unref();
  }
  return { running: true, pid: child.pid };
}

function readPid(path: string) {
  try {
    const [first, version] = readFileSync(path, "utf8").split("\n");
    const pid = Number(first);
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid daemon PID");
    return { pid, version };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

export async function status() {
  const files = paths();
  try {
    const client = await Client.connect(files.socket);
    try {
      // 旧版 daemon 答不上来，按忙处理，由用户决定。
      const busy = !client.features.daemonControl || (await client.request({ type: "GetDaemonStatus" })).busy;
      const daemon = readPid(files.pid);
      if (!daemon) return { running: false } as const;
      return { running: true, ...daemon, busy } as const;
    } finally {
      client.close();
    }
  } catch (err) {
    if (["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "")) {
      return { running: false } as const;
    }
    throw err;
  }
}

/** idle：由 daemon 判断并停止，有工作在进行时不停，返回当前状态。 */
export async function stop({ force = false, idle = false } = {}) {
  if (!force && !idle && serviceInstalled()) throw new Error("Managed by a system service. Run tenon service status to inspect it or tenon service uninstall to stop and remove it");
  const current = await status();
  if (!current.running) return current;
  if (idle || (process.platform === "win32" && !current.busy)) {
    if (current.busy) return current;
    const client = await Client.connect(paths().socket);
    try {
      await client.request({ type: "StopDaemon" });
    } catch (error) {
      if (error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "DaemonBusy") {
        return { ...current, busy: true };
      }
      // 停止时连接会断开，下面以 pid 文件为准。
      if (error instanceof RequestError) throw error;
    } finally {
      client.close();
    }
  } else {
    process.kill(current.pid, "SIGTERM");
    // Windows 强制结束没有 SIGTERM 回调。确认该进程已退出后清理它留下的 pid。
    if (process.platform === "win32") {
      const file = paths().pid;
      for (let i = 0; i < 100; i++) {
        try { process.kill(current.pid, 0); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          if (readPid(file)?.pid === current.pid) unlinkSync(file);
          return { running: false } as const;
        }
        await delay(50);
      }
    }
  }
  // 关闭期间监听路径仍被占用，但服务端已停止握手。
  const file = paths().pid;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await delay(50);
    if (readPid(file)?.pid !== current.pid) return { running: false } as const;
  }
  throw new Error("Daemon stop timed out");
}
