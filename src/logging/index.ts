import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LogStatus, Message } from "@tenonade/protocol";
import { pino } from "pino";
import { freeBytes, LogFiles, minFree, prepare, type Category } from "./files.js";
import { readLogs } from "./read.js";
import { redact } from "./redact.js";
import { version } from "../version.js";

// 同一进程可启动多个隔离的 daemon。子进程、SDK 和网络回调沿用各自的上下文。
export const logging = new AsyncLocalStorage<Logs>();
const hour = 3_600_000;
const maxQueue = 1_000_000;

// 打包时版本会带上 +<摘要>，源码运行没有，按测试版处理。
function testLevel(version: string) {
  if (version.includes("-alpha.")) return "alpha";
  return version.includes("+") && !version.includes("-beta.") ? "release" : "beta";
}

export class Logs {
  private dir: string;
  private state: string;
  private daily: LogFiles;
  private test: LogFiles;
  // 0 表示关闭，内测版打开时为 Infinity。
  private expires = 0;
  private level: ReturnType<typeof testLevel>;
  private dirty = false;
  private stopped = false;
  private low = false;
  private closed = false;
  private nextScan = 0;
  private timer?: NodeJS.Timeout;
  private work = Promise.resolve();
  private scheduled = false;
  private queue = { daily: [] as string[], test: [] as string[] };
  private bytes = 0;
  private dropped = { daily: 0, test: 0 };
  private sequence = 0;
  phase = "bootstrap";
  nextConnection() { return ++this.sequence; }

  async startupFailed(err: unknown) {
    const message = err instanceof Error ? err.message : "";
    const code = message === "Daemon already running" ? "AlreadyRunning"
      : message.startsWith("Refusing to replace non-socket") ? "UnsafeSocket"
      : message.startsWith("TENON_HOME is too long") ? "SocketPathTooLong"
      : message.startsWith("Unsupported database version") ? "UnsupportedDatabase"
      : message === "Invalid device ID" ? "InvalidDeviceId"
      : message === "Unsafe daemon PID file" ? "UnsafePidFile"
      : undefined;
    this.logger.error({ err, code, phase: this.phase }, "Daemon startup failed");
    await this.close();
  }

  readonly logger = this.writer("daily");
  private trace = this.writer("test");

  constructor(root: string, private space = freeBytes, daemonVersion = version) {
    this.level = testLevel(daemonVersion);
    this.dir = join(root, "logs");
    this.state = join(root, "test-logging-until");
    this.daily = new LogFiles(this.dir, "daily");
    this.test = new LogFiles(this.dir, "test");
  }

  private writer(kind: Category) {
    return pino({ base: { pid: process.pid }, formatters: { log: redact, bindings: fields => ({ ...redact(fields) }) } },
      { write: line => this.enqueue(kind, line) });
  }

  async start() {
    await this.maintain();
    this.timer = setInterval(() => void this.maintain(), 60_000).unref();
    process.on("uncaughtExceptionMonitor", this.crash);
    return this;
  }

  // monitor 同时收到默认会终止进程的 rejection，不接管 Node 的退出行为。
  private crash = (err: Error, origin: NodeJS.UncaughtExceptionOrigin) => {
    if (this.stopped) return;
    try {
      const row = { level: 60, time: Date.now(), pid: process.pid, msg: "Daemon crashed", origin,
        ...redact({ err: err instanceof Error ? err : typeof err }) };
      this.daily.crash(JSON.stringify(row) + "\n");
    } catch { /* 日志失败不能覆盖原始异常。 */ }
  };

  private serial(action: () => Promise<void>) {
    return this.work = this.work.then(action).catch(() => { this.stopped = true; });
  }

  private async checkSpace() {
    const free = await this.space(this.dir);
    this.low = free < 1024 ** 3;
    if (free < minFree) this.stopped = true;
    return free >= minFree;
  }

  private async persist() {
    const temp = this.state + "." + randomUUID();
    try {
      await writeFile(temp, String(this.expires), { mode: 0o600, flag: "wx" });
      await rename(temp, this.state);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
    this.dirty = false;
  }

  maintain() {
    return this.serial(async () => {
      if (this.stopped || Date.now() >= this.nextScan) {
        await prepare(this.dir);
        await this.daily.scan();
        await this.test.scan();
        if (!this.dirty && this.level !== "release") {
          const until = Number(await readFile(this.state, "utf8").catch(err => {
            if (err.code !== "ENOENT") throw err;
            return NaN;
          }));
          // 内测版只认用户关掉时写的 0，其余都算打开。
          if (this.level === "alpha") this.expires = until === 0 ? 0 : Infinity;
          else this.expires = Number.isSafeInteger(until) ? until : 0;
        }
        this.nextScan = Date.now() + hour;
      }
      if (!await this.checkSpace()) return;
      if (this.dirty) await this.persist();
      if (this.stopped) {
        await this.daily.append([JSON.stringify({ time: Date.now(), msg: "Logging resumed" }) + "\n"]);
        this.stopped = false;
      }
    });
  }

  get testing() { return !this.closed && !this.stopped && !this.low && this.expires > Date.now(); }

  detail(msg: string, fields: object) {
    if (this.testing) this.trace.info(fields, msg);
  }

  frame(harness: string, frame: unknown, turnId?: string) {
    if (!this.testing) return;
    const frameId = ++this.sequence;
    this.detail("Harness frame", { harness, turnId, frameId, frame });
    return frameId;
  }

  protocol(direction: "send" | "receive", message: Message, connectionId: number) {
    if (!this.testing) return;
    const { type } = message;
    this.detail("Protocol", { direction, connectionId, type,
      requestId: "requestId" in message ? message.requestId : undefined,
      streamId: "streamId" in message ? message.streamId : undefined,
      commandType: type === "Request" ? message.command.type : undefined,
      resultType: type === "Response" ? message.result.type : undefined,
      errorType: type === "Error" ? message.error.type : undefined });
  }

  private enqueue(kind: Category, line: string) {
    if (this.closed || this.stopped) return;
    const size = Buffer.byteLength(line);
    if (kind === "daily") {
      while (this.bytes + size > maxQueue && this.queue.test.length) {
        this.bytes -= Buffer.byteLength(this.queue.test.pop()!);
        this.dropped.test++;
      }
    }
    if (this.bytes + size > maxQueue) this.dropped[kind]++;
    else {
      this.queue[kind].push(line);
      this.bytes += size;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    void this.serial(async () => {
      this.scheduled = false;
      const { daily, test } = this.queue;
      this.queue = { daily: [], test: [] };
      this.bytes = 0;
      if (this.dropped.daily || this.dropped.test) {
        daily.push(JSON.stringify({ time: Date.now(), msg: "Log records dropped", ...this.dropped }) + "\n");
        this.dropped = { daily: 0, test: 0 };
      }
      if (this.stopped || !await this.checkSpace()) return;
      await this.daily.append(daily);
      if (!this.low) await this.test.append(test);
    });
  }

  async read() {
    await this.work;
    return readLogs([...this.daily.paths, ...this.test.paths], Date.now());
  }

  async status(action?: "clear" | boolean): Promise<LogStatus> {
    await this.serial(async () => {
      if (action === "clear") {
        await prepare(this.dir);
        await this.daily.scan(true);
        await this.test.scan(true);
      } else if (typeof action === "boolean" && this.level !== "release") {
        this.expires = !action ? 0 : this.level === "alpha" ? Infinity : Date.now() + 2 * hour;
        this.dirty = true;
        if (!action || await this.checkSpace()) await this.persist();
      }
    });
    const testEnabled = this.expires > Date.now();
    // 协议要求打开时带到期时间，内测版不会到期，每次都报两小时后。
    return { type: "LogStatus", testEnabled, ...(testEnabled && { testExpiresAt: this.level === "alpha" ? Date.now() + 2 * hour : this.expires }),
      sizeBytes: this.daily.size + this.test.size, writeStopped: this.stopped };
  }

  async close() {
    process.off("uncaughtExceptionMonitor", this.crash);
    clearInterval(this.timer);
    this.closed = true;
    await this.work;
  }
}
