// 双向 RPC 和按字节限长的读取参考 Paseo app-server-transport.ts、provider-line-reader.ts。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import type { ChildProcessWithoutNullStreams } from "node:child_process";

export type Fields = Record<string, unknown>;
type RequestId = number | string;

export interface Incoming {
  method: string;
  params: Fields;
  id?: RequestId;
}

export function fields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Codex object");
  return value as Fields;
}

export function idOf(value: unknown) {
  if (typeof value !== "string" || !value) throw new Error("Missing Codex ID");
  return value;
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
function readLines(receive: (value: Fields) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let parts: Buffer[] = [];
  return (data: Buffer) => {
    let offset = 0;
    while (offset < data.length) {
      const lf = data.indexOf(10, offset);
      const part = data.subarray(offset, lf < 0 ? data.length : lf);
      bytes += part.length;
      if (bytes > 64 * 1024 * 1024) throw new Error("Codex app-server line exceeds 64 MiB");
      parts.push(part);
      if (lf < 0) break;
      const line = decoder.decode(Buffer.concat(parts, bytes));
      parts = [];
      bytes = 0;
      if (line.trim()) receive(fields(JSON.parse(line)));
      offset = lf + 1;
    }
  };
}

export class AppServer {
  private nextId = 1;
  private readonly pending = new Map<number, PromiseWithResolvers<Fields>>();
  private readonly exited = Promise.withResolvers<void>();
  private failure?: Error;
  readonly ready: Promise<void>;

  constructor(
    private child: ChildProcessWithoutNullStreams,
    private incoming: (message: Incoming) => void,
    private disconnected: (error: Error) => void,
  ) {
    const read = readLines(value => this.receive(value));
    child.stdout.on("data", (data: Buffer) => {
      if (this.failure) return;
      try {
        read(data);
      } catch (error) {
        this.stop(new Error("Invalid Codex app-server stream", { cause: error }));
      }
    });
    // 不记录可能含凭据的原始协议和 stderr。
    child.stderr.resume();
    child.once("error", error => this.stop(error));
    child.stdin.on("error", error => this.stop(error));
    child.stdout.on("error", error => this.stop(error));
    child.stderr.on("error", error => this.stop(error));
    const exited = (code: number | null, signal: NodeJS.Signals | null) => {
      this.exited.resolve();
      this.stop(new Error(`Codex app-server exited (${signal ?? code})`));
    };
    // 子进程继承了管道时 close 可能晚于 exit。启动失败时只有 close。
    child.once("exit", exited);
    child.once("close", exited);
    this.ready = this.request("initialize", {
      clientInfo: { name: "tenon-daemon", title: "Tenon", version: "0.1.0" },
      capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
    }).then(() => this.write({ method: "initialized" }));
  }

  private receive({ id, method, params, error, result }: Fields) {
    // 两个方向的请求 ID 可以相同。先看 method，再查本端尚未返回的请求。
    if (typeof method === "string") {
      if (id !== undefined && typeof id !== "number" && typeof id !== "string") {
        throw new Error("Invalid Codex request ID");
      }
      this.incoming({ method, id, params: fields(params ?? {}) });
      return;
    }
    if (typeof id !== "number") return;
    const request = this.pending.get(id);
    if (!request) return;
    if (error) request.reject(new Error(String(fields(error).message ?? "Codex RPC error")));
    else if (result !== undefined) request.resolve(fields(result));
    else request.reject(new Error("Missing Codex RPC result"));
  }

  private write(message: Fields) {
    if (!this.failure) this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  async request(method: string, params: Fields, timeout = 30_000) {
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    const response = Promise.withResolvers<Fields>();
    this.pending.set(id, response);
    const timer = setTimeout(() => response.reject(new Error("timed out")), timeout);
    try {
      this.write({ id, method, params });
      return await response.promise;
    } catch (error) {
      throw new Error(`Codex ${method}: ${(error as Error).message}`, { cause: error });
    } finally {
      this.pending.delete(id);
      clearTimeout(timer);
    }
  }

  reply(id: RequestId, result: Fields) {
    this.write({ id, result });
  }

  reject(id: RequestId, message: string) {
    this.write({ id, error: { code: -32603, message } });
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

  close() {
    this.stop(new Error("Codex app-server closed"));
    return this.exited.promise;
  }
}
