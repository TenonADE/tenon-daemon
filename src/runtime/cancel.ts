import { spawnSync, type ChildProcess } from "node:child_process";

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

/** 当前各进程的直接子进程。 */
export function processes() {
  const ps = spawnSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 300 });
  const children = new Map<number, number[]>();
  for (const row of ps.stdout?.trim().split("\n") ?? []) {
    const [pid, parent] = row.trim().split(/\s+/).map(Number);
    if (pid && parent) {
      const list = children.get(parent) ?? [];
      list.push(pid);
      children.set(parent, list);
    }
  }
  return children;
}

/**
 * 独占进程用 detached 启动，工具另建进程组时还要按父子关系找出后代。共享的 Codex 不走这里。
 * 传入 keep 时保留 child 自己和其中的直接子进程。
 */
export function killTree(child: ChildProcess, keep?: Set<number>) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" && !keep) {
    spawnSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, timeout: 3000 });
    return;
  }
  // 只在强制取消时取一次快照，先处理后代，避免父进程退出后失去归属关系。
  const children = processes();
  const descendants = new Set(children.get(child.pid)?.filter(pid => !keep?.has(pid)));
  for (const pid of descendants) for (const next of children.get(pid) ?? []) descendants.add(next);
  for (const pid of [...descendants].reverse()) {
    try { process.kill(pid, "SIGKILL"); } catch { /* 已经退出。 */ }
  }
  if (keep) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // 测试或自定义启动器可能没有创建独立进程组。
    child.kill("SIGKILL");
  }
}
