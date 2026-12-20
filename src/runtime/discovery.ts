import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RuntimeDriver } from "./driver.js";
import { executable } from "./stdio.js";

export const runCli = promisify(execFile);

// 账号槽在卸载和重新安装之间不变。每次探测重新查找程序，已打开的 Run 仍由原进程负责。
export function localDriver(name: string, create: (binary: string) => RuntimeDriver, path?: string): RuntimeDriver {
  const cli = () => executable(name, path);
  let binary = cli();
  let driver = create(binary ?? name);
  return {
    ...driver, cli,
    async discover(signal) {
      const installed = cli();
      if (!installed) return { status: "not-installed", models: [] };
      if (installed !== binary) {
        binary = installed;
        driver = create(binary);
      }
      return driver.discover!(signal);
    },
    startSession: input => driver.startSession(input),
    resumeSession: (input, id) => driver.resumeSession!(input, id),
  };
}

export async function cliVersion(binary: string, signal: AbortSignal) {
  try {
    const { stdout } = await runCli(binary, ["--version"], { signal, timeout: 8000 });
    return /\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/.exec(stdout)?.[1];
  } catch {
    signal.throwIfAborted();
  }
}
