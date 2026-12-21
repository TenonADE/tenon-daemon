import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "../api/client.js";
import { paths } from "../paths.js";
import { serviceInstalled } from "./service.js";

export async function startForeground() {
  const { startDaemon } = await import("../api/server.js");
  const { localClaudeDrivers } = await import("../runtime/claude/index.js");
  const { localCodexDrivers } = await import("../runtime/codex/index.js");
  const { localAcpDrivers } = await import("../runtime/acp/index.js");
  const { localPiDrivers } = await import("../runtime/pi/index.js");
  const builtins = fileURLToPath(new URL("../builtins/", import.meta.url));
  const daemon = await startDaemon({ builtins, drivers: [
    ...localClaudeDrivers(), ...localCodexDrivers(), ...localAcpDrivers(), ...localPiDrivers(),
  ] });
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

export async function startDetached() {
  const child = fork(new URL("../cli.js", import.meta.url), ["daemon", "start"], {
    detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(() => ready.reject(new Error("Daemon start timed out")), 15_000);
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
    const pid = Number(readFileSync(path, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid daemon PID");
    return pid;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

export async function status() {
  const files = paths();
  try {
    const client = await Client.connect(files.socket);
    client.close();
    const pid = readPid(files.pid);
    if (!pid) return { running: false } as const;
    return { running: true, pid } as const;
  } catch (err) {
    if (["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "")) {
      return { running: false } as const;
    }
    throw err;
  }
}

export async function stop() {
  if (serviceInstalled()) throw new Error("Managed by a system service. Run tenon service status to inspect it or tenon service uninstall to stop and remove it");
  const current = await status();
  if (!current.running) return current;
  process.kill(current.pid, "SIGTERM");
  // 关闭期间监听路径仍被占用，但服务端已停止握手。
  const file = paths().pid;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await delay(50);
    if (readPid(file) !== current.pid) return { running: false } as const;
  }
  throw new Error("Daemon stop timed out");
}
