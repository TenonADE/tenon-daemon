// 双向 RPC 和按字节限长的读取参考 Paseo app-server-transport.ts、provider-line-reader.ts。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import { logging } from "../logging/index.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, resolve, win32 } from "node:path";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { CancelDeadline, killTree } from "./cancel.js";

export type Fields = Record<string, unknown>;
type RequestId = number | string;
export type Launch = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;

// Windows 直接运行原生程序。npm 包同时支持全局安装和提升到上级目录的依赖。
export function windowsBinaries(name: string) {
  if (/\.exe$/i.test(name)) return [name];
  const choices = [name + ".exe"];
  if (name === "codex") {
    for (const root of ["@openai/codex/node_modules/@openai/codex-win32-x64", "@openai/codex-win32-x64", "@openai/codex"]) {
      const vendor = "node_modules/" + root + "/vendor/x86_64-pc-windows-msvc/";
      choices.push(vendor + "bin/codex.exe", vendor + "codex/codex.exe");
    }
  }
  if (name === "claude") choices.push("node_modules/@anthropic-ai/claude-code/claude.exe",
    "node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe",
    "node_modules/@anthropic-ai/claude-code/node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe");
  return choices;
}

// 新安装的程序修改系统 PATH 后，已经运行的 App 和 daemon 收不到变化。每次重新探测都会再检查这些目录。
export function windowsPath(env = process.env, home = homedir()) {
  const { LOCALAPPDATA, APPDATA, ProgramFiles } = env;
  const dirs = [
    ...(env.PATH ?? env.Path ?? "").split(";"), env.CODEX_INSTALL_DIR, env.NPM_CONFIG_PREFIX ?? env.npm_config_prefix,
    LOCALAPPDATA && win32.join(LOCALAPPDATA, "Programs/OpenAI/Codex/bin"),
    win32.join(home, ".local/bin"), APPDATA && win32.join(APPDATA, "npm"),
    LOCALAPPDATA && win32.join(LOCALAPPDATA, "Microsoft/WinGet/Links"),
    ProgramFiles && win32.join(ProgramFiles, "nodejs"),
  ];
  return [...new Set(dirs.map(dir => dir?.replace(/^"(.*)"$/, "$1")).filter(dir => dir && win32.isAbsolute(dir)))].join(";");
}

// 按 PATH 顺序逐个查找，只取第一个时不会检查后面的目录。
export function* executables(name: string, path = process.env.PATH ?? ""): Generator<string, undefined> {
  const choices = process.platform === "win32" ? windowsBinaries(name) : [name];
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    // WSL 会继承 Windows 的 PATH。Windows npm 目录里的同名 shell 包装不能当成 Linux Agent。
    if (process.platform === "linux" && process.env.WSL_DISTRO_NAME && /^\/mnt\/[a-z]\//i.test(directory)) continue;
    const dir = process.platform === "win32" ? directory.replace(/^"(.*)"$/, "$1") : directory;
    if (process.platform === "win32" && /[\\/]WindowsApps[\\/]OpenAI\./i.test(dir)) continue;
    for (const candidate of choices) {
      const binary = resolve(dir, candidate);
      try {
        accessSync(binary, constants.X_OK);
        if (!statSync(binary).isFile()) continue;
      } catch { continue; }
      yield binary;
    }
  }
}

export function executable(name: string, path?: string) {
  return executables(name, path).next().value;
}

// 先排入原生帧，再逐个交给内核。等用户回答时仍可接收撤回、中断和断开。
export class TurnInbox {
  private controller!: ReadableStreamDefaultController<Fields | Error>;
  readonly events = new ReadableStream<Fields | Error>({
    start: c => { this.controller = c; },
    // for-await 的 break 先关闭流，驱动的 finally 可能晚于断线回调。
    cancel: () => this.stop(),
  });
  readonly done = new AbortController();
  readonly interrupt = new AbortController();
  private readonly deadline = new CancelDeadline();

  constructor(readonly id: string) {}

  get cancelled() { return this.interrupt.signal.aborted; }

  push = (frame: Fields | Error) => {
    if (!this.done.signal.aborted) this.controller.enqueue(frame);
  };

  cancel(rpc: Stdio) {
    this.deadline.start(() => rpc.terminate());
    this.interrupt.abort();
  }

  stop() {
    this.deadline.stop();
    this.done.abort();
  }
}

export function fields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as Fields;
}

// 仅停止当前调用方等待。共享的初始化和其他 thread 的 RPC 仍要接收响应。
export async function untilAbort<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([result, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// 原生输出可能包含完整补丁或 MCP 结果。只在 LF 处分帧，收齐一行后再解码 UTF-8。
function readLines(receive: (value: unknown) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let parts: Buffer[] = [];
  return (data: Buffer) => {
    let offset = 0;
    while (offset < data.length) {
      const lf = data.indexOf(10, offset);
      const part = data.subarray(offset, lf < 0 ? data.length : lf);
      bytes += part.length;
      if (bytes > 64 * 1024 * 1024) throw new Error("stdio line exceeds 64 MiB");
      parts.push(part);
      if (lf < 0) break;
      const line = decoder.decode(Buffer.concat(parts, bytes));
      parts = [];
      bytes = 0;
      if (line.trim()) receive(JSON.parse(line));
      offset = lf + 1;
    }
  };
}

export function object(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

export function string(value: unknown) {
  return typeof value === "string" && value ? value : undefined;
}

// ACP 和 Codex 使用双向 RPC，Pi 则以 type 区分事件与回复。每个进程各自分配请求 ID。
export class Stdio {
  private nextId = 1;
  private readonly pending = new Map<RequestId, PromiseWithResolvers<Fields>>();
  private readonly exited = Promise.withResolvers<void>();
  private failure?: Error;
  incoming: (message: Fields) => void = () => {};
  disconnected: (error: Error) => void = () => {};

  get alive() { return !this.failure; }

  constructor(private child: ChildProcessWithoutNullStreams, private protocol: "ACP" | "Pi" | "Codex", harness = protocol.toLowerCase()) {
    const logs = logging.getStore();
    const read = readLines(value => {
      logs?.frame(harness, value);
      this.receive(fields(value));
    });
    child.stdout.on("data", (data: Buffer) => {
      if (this.failure) return;
      try {
        read(data);
      } catch (error) {
        this.stop(new Error(`Invalid ${protocol} stream`, { cause: error }));
      }
    });
    // 不记录可能含凭据的原始协议和 stderr。
    child.stderr.resume();
    child.once("error", err => {
      logs?.logger.error({ harness, err }, "Harness process error");
      this.stop(err);
    });
    child.stdin.on("error", error => this.stop(error));
    child.stdout.on("error", error => this.stop(error));
    child.stderr.on("error", error => this.stop(error));
    const exited = (code: number | null, signal: NodeJS.Signals | null) => {
      if (!this.failure) logs?.logger.warn({ harness, code, signal }, "Harness exited unexpectedly");
      this.exited.resolve();
      this.stop(new Error(`${protocol} exited (${signal ?? code})`));
    };
    // 子进程继承了管道时 close 可能晚于 exit。启动失败时只有 close。
    child.once("exit", exited);
    child.once("close", exited);
  }

  private receive(frame: Fields) {
    const { id } = frame;
    const pi = this.protocol === "Pi";
    // 先识别对端发来的请求，即使其 ID 和本端的待答请求相同。
    if (pi ? frame.type !== "response" : typeof frame.method === "string") return this.incoming(frame);
    if (typeof id !== "number" && typeof id !== "string") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pi && frame.success !== true) pending.reject(new Error(string(frame.error) ?? "Pi request failed", { cause: frame }));
    else if (frame.error) pending.reject(new Error(string(object(frame.error).message) ?? "RPC error", { cause: frame.error }));
    else if (!pi && frame.result === undefined) pending.reject(new Error("Missing RPC result"));
    else pending.resolve(fields((pi ? frame.data : frame.result) ?? {}));
  }

  write(frame: Fields) {
    if (this.failure) return;
    const message = this.protocol === "ACP" ? { jsonrpc: "2.0", ...frame } : frame;
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  async request(method: string, params: Fields = {}, timeout = 30_000, confirmProgress?: () => Promise<boolean>) {
    if (this.failure) throw this.failure;
    const pi = this.protocol === "Pi";
    const id = pi ? String(this.nextId++) : this.nextId++;
    const response = Promise.withResolvers<Fields>();
    this.pending.set(id, response);
    // session/prompt 可能在等待人工批准，不对整轮设置 RPC 超时。
    const expire = () => response.reject(new Error("timed out"));
    // 只有原生端确认本次请求已有进展才续等一次，始终使用原请求和回执。
    let timer = timeout ? setTimeout(async () => {
      if (!confirmProgress || !await confirmProgress().catch(() => false)) return expire();
      if (this.pending.has(id)) timer = setTimeout(expire, timeout);
    }, timeout) : undefined;
    try {
      this.write(pi ? { id, type: method, ...params } : { id, method, params });
      return await response.promise;
    } catch (error) {
      throw new Error(`${this.protocol} ${method}: ${(error as Error).message}`, { cause: error });
    } finally {
      this.pending.delete(id);
      clearTimeout(timer);
    }
  }

  private stop(error: Error) {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.disconnected(error);
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill(), 1000);
    const kill = setTimeout(() => this.child.kill("SIGKILL"), 2000);
    void this.exited.promise.then(() => {
      clearTimeout(terminate);
      clearTimeout(kill);
    });
  }

  terminate() {
    killTree(this.child);
    this.stop(new Error(`${this.protocol} cancelled`));
  }

  close() {
    this.stop(new Error(`${this.protocol} closed`));
    return this.exited.promise;
  }
}
