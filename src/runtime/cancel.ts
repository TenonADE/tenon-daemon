import type { ChildProcess } from "node:child_process";

// 从用户发起取消起计时，不能等取消 RPC 应答后才启动。正常收尾时撤掉定时器。
export class CancelDeadline {
  private timer?: NodeJS.Timeout;
  private readonly timeout = new AbortController();

  get signal() { return this.timeout.signal; }
  get requested() { return !!this.timer; }

  start(onTimeout: () => void) {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      onTimeout();
      this.timeout.abort();
    }, 2000);
  }

  stop() {
    clearTimeout(this.timer);
  }
}

// 独占进程用 detached 启动，进程组只属于这个原生会话。共享的 Codex 不走这里。
export function killGroup(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // 测试或自定义启动器可能没有创建独立进程组。
    child.kill("SIGKILL");
  }
}
