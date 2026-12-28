import { spawn } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { delimiter, join } from "node:path";

// 不能用字母、数字或下划线开头，否则会和变量名连在一起。
const mark = "@@TENON@@";
// shell 会话自身的变量，以及 Electron 和 Tenon 的内部变量。
const skipped = /^(?:PWD|OLDPWD|SHLVL|_|ELECTRON_.*|TENON_.*)$/;

function read(shell: string, timeout: number) {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  // 独立进程组：交互式 shell 不能抢走终端，超时时连同它启动的程序一起结束。
  const child = spawn(shell, ["-ilc", `printf '%s' '${mark}'; /usr/bin/env -0; printf '%s' '${mark}'`], {
    cwd: homedir(), detached: true, stdio: ["ignore", "pipe", "ignore"],
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    const parts = output.split(mark);
    if (parts.length > 2) resolve(parts[1]!);
  });
  // 只在输出读完后判失败，退出事件可能早于最后一段输出。
  child.once("close", () => reject(new Error("Shell exited without output")));
  child.once("error", reject);
  const timer = setTimeout(() => {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* 已退出 */ }
    reject(new Error("Timed out"));
  }, timeout);
  return promise.finally(() => {
    clearTimeout(timer);
    child.stdout.destroy();
    child.unref();
  });
}

/**
 * 从访达或 launchd 启动时没有用户终端里的环境变量（PATH、代理、API key）。
 * 启动时从登录 shell 取一次，只放进本进程，不写日志和磁盘。取不到时用现有环境继续。
 */
export async function loadShellEnv(shell = process.env.SHELL || userInfo().shell || "/bin/sh", timeout = 5000) {
  try {
    for (const entry of (await read(shell, timeout)).split("\0")) {
      const at = entry.indexOf("=");
      const name = entry.slice(0, at);
      if (at > 0 && !skipped.test(name)) process.env[name] = entry.slice(at + 1);
    }
  } catch (error) {
    console.error(`Could not load the login shell environment: ${(error as Error).message}`);
  }
  // 补上常见安装目录，shell 配置出错时仍能找到大部分 Agent。
  const home = homedir();
  process.env.PATH = [...new Set([
    ...(process.env.PATH ?? "").split(delimiter),
    join(home, ".local/bin"), join(home, ".local/share/mise/shims"), "/opt/homebrew/bin", "/usr/local/bin",
    join(home, ".grok/bin"), join(home, ".npm-global/bin"), join(home, ".bun/bin"),
    join(home, ".claude/local"), join(home, ".gemini/bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ])].filter(Boolean).join(delimiter);
}
