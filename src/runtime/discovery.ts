import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RuntimeDriver } from "./driver.js";
import { executable } from "./stdio.js";

export const runCli = promisify(execFile);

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
export function localDriver(name: string, create: (binary: string) => RuntimeDriver, path?: string): RuntimeDriver {
  const cli = () => executable(name, path);
  let binary = cli();
  let driver = create(binary ?? name);
  return {
    ...driver, cli,
    capabilities: { checkCliUpdate: true, updateCli: true, ...driver.capabilities },
    async discover(signal) {
      const installed = cli();
      if (!installed) return { status: "not-installed", models: [] };
      if (installed !== binary) {
        binary = installed;
        driver = create(binary);
      }
      return driver.discover!(signal);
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

export async function cliVersion(binary: string, harness: string, signal: AbortSignal) {
  try {
    const { stdout } = await runCli(binary, ["--version"], { signal, env: probeEnv(harness), timeout: 8000 });
    return /\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/.exec(stdout)?.[1];
  } catch {
    signal.throwIfAborted();
  }
}
