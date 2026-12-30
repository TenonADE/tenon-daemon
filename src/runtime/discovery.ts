import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { userSettings } from "./claude/remote.js";
import type { RuntimeDriver } from "./driver.js";
import { httpProxy } from "./pi/config.js";
import { hasProxy, systemProxy } from "./proxy.js";
import { executable, executables } from "./stdio.js";

export const run = promisify(execFile);

/** 执行一次 Agent CLI 的后台命令。 */
export function runCli(harness: string, binary: string, args: string[], options: { signal: AbortSignal; timeout?: number }) {
  return run(binary, args, { ...options, windowsHide: true, env: agentEnv(harness, probeEnv(harness)) });
}

/**
 * 启动 Agent CLI 用的环境，所有启动都要经过这里，每次取当前的系统代理。
 * 环境变量或 CLI 自己的设置里已有代理时以它为准。没有要补的就原样返回 env。
 */
export function agentEnv(harness: string, env = process.env): NodeJS.ProcessEnv {
  if (hasProxy(env) || harness === "claude" && hasProxy(userSettings().env ?? {}) || harness === "pi" && httpProxy()) return env;
  const proxy = systemProxy(env);
  return proxy ? { ...env, ...proxy } : env;
}

// 只给 Tenon 后台探测、版本与登录检查、额度查询、更新检查和独立调用禁用自动更新。
// 真实会话和用户显式发起的安装继承原环境。agy 的只读子命令也可能启动后台更新。
export function probeEnv(harness: string): NodeJS.ProcessEnv {
  const flags: Record<string, string> = {
    agy: "AGY_CLI_DISABLE_AUTO_UPDATE", grok: "GROK_DISABLE_AUTOUPDATER",
    claude: "DISABLE_AUTOUPDATER", pi: "PI_SKIP_VERSION_CHECK",
  };
  const flag = flags[harness];
  return flag ? { ...process.env, [flag]: "1" } : process.env;
}

// 账号槽在卸载和重新安装之间不变。每次探测重新查找程序，已打开的 Run 仍由原进程负责。
// PATH 里靠前的程序可能是失效的 shim 或残留脚本，运行不了时改用下一个，选中的一直用到下次探测。
export function localDriver(name: string, create: (binary: string) => RuntimeDriver, path?: string): RuntimeDriver {
  let binary = executable(name, path);
  let driver = create(binary ?? name);
  const cli = () => binary && executable(binary, "/") || executable(name, path);
  const select = (file: string) => {
    if (file === binary) return;
    binary = file;
    driver = create(file);
  };
  const firstRunnable = async (files: string[], signal: AbortSignal) => {
    for (const file of files) if (await versionOutput(file, driver.harness, signal) !== undefined) return file;
  };
  return {
    ...driver, cli,
    capabilities: { checkCliUpdate: true, updateCli: true, ...driver.capabilities },
    async discover(signal) {
      const files = [...new Set(executables(name, path))];
      const [first] = files;
      if (!first) return { status: "not-installed", models: [] };
      // 正在用的不是第一个时，先确认前面的能运行再换，其余情况不多启动进程。
      select(binary && files.indexOf(binary) > 0 ? await firstRunnable(files, signal) ?? first : first);
      try {
        return await driver.discover!(signal);
      } catch (error) {
        signal.throwIfAborted();
        const next = files.length > 1 ? await firstRunnable(files, signal) : undefined;
        if (!next || next === binary) throw error;
        select(next);
        return driver.discover!(signal);
      }
    },
    refreshQuota: driver.refreshQuota && (signal => driver.refreshQuota!(signal)),
    generateAssist: driver.generateAssist && (input => driver.generateAssist!(input)),
    listExternalSessions: driver.listExternalSessions && ((...args) => driver.listExternalSessions!(...args)),
    readExternalSession: driver.readExternalSession && ((...args) => driver.readExternalSession!(...args)),
    listCommands: driver.listCommands && ((cwd, signal) => driver.listCommands!(cwd, signal)),
    listRemoteCommands: driver.listRemoteCommands && ((...args) => driver.listRemoteCommands!(...args)),
    listHostedCommands: driver.listHostedCommands && ((...args) => driver.listHostedCommands!(...args)),
    forkSession: driver.forkSession && ((input, point) => driver.forkSession!(input, point)),
    remoteCapabilities: driver.remoteCapabilities && (runtime => driver.remoteCapabilities!(runtime)),
    openRemote: driver.openRemote && ((input, host, id) => driver.openRemote!(input, host, id)),
    hostProgram: driver.hostProgram && ((cwd, signal) => driver.hostProgram!(cwd, signal)),
    startSession: input => driver.startSession(input),
    resumeSession: (input, id) => driver.resumeSession!(input, id),
  };
}

// 没有正常退出时返回 undefined，正常退出但没有输出时返回空字符串。
async function versionOutput(binary: string, harness: string, signal: AbortSignal) {
  try {
    return (await runCli(harness, binary, ["--version"], { signal, timeout: 8000 })).stdout;
  } catch {
    signal.throwIfAborted();
  }
}

export async function cliVersion(binary: string, harness: string, signal: AbortSignal) {
  return /\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/.exec(await versionOutput(binary, harness, signal) ?? "")?.[1];
}
