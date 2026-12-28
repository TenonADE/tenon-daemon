import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  checkPluginRpcResult, decodePluginRpc, type PluginRpcId, type PluginRpcMessage,
  type PluginRpcNotification, type PluginRpcRequest, type PluginRpcResult,
} from "@tenonade/protocol/plugin-rpc";
import type { Logger } from "pino";
import { checkCancelled, fail } from "../core/errors.js";
import { nodeArgs, nodeEnv } from "../node.js";
import { lineReader, maxFrameBytes } from "../wire.js";

export type HostCall = Extract<PluginRpcRequest, { method: `host.${string}` }>;
/** 面板消息由插件管理器自己处理，其余交给 Core。 */
export type CoreCall = Exclude<HostCall, { method: "host.panelMessage" | "host.closePanel" }>;
export type PluginEvent = Extract<PluginRpcNotification, { method: "view.changed" | "keepAlive" }>;
export type HostHandler<T = HostCall> = (call: T, signal: AbortSignal) => Promise<PluginRpcResult>;

type Call<T = PluginRpcRequest> = T extends PluginRpcRequest ? Pick<T, "method" | "params"> : never;
type Pending = PromiseWithResolvers<PluginRpcResult> & { request: PluginRpcRequest; progress?: (text: string) => void };

function environment() {
  const env: NodeJS.ProcessEnv = { ...nodeEnv };
  // SSH_AUTH_SOCK 和代理变量让插件里的 git 和 ssh 能登录、走代理。最后一行是各 harness 的数据目录，读本机记录的插件要和 daemon 找到同一处。
  for (const key of ["PATH", "HOME", "USER", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TZ", "SSH_AUTH_SOCK",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    ...(process.platform === "win32" ? ["SystemRoot", "ComSpec", "USERPROFILE", "PATHEXT", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"] : []),
    "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "ANTIGRAVITY_HOME", "GROK_HOME"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    return process.kill(process.platform === "win32" ? pid : -pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

export class PluginRpc {
  private readonly child;
  private readonly pending = new Map<PluginRpcId, Pending>();
  private readonly incoming = new Map<PluginRpcId, AbortController>();
  private nextId = 1;
  private readonly exit = Promise.withResolvers<void>();
  private readonly stopped = Promise.withResolvers<Error>();
  readonly closed = this.stopped.promise;
  private failure?: Error;

  constructor(entry: string, dataDir: string, private readonly logger: Logger, private readonly event: (event: PluginEvent) => void,
    private readonly handle: HostHandler) {
    const child = this.child = spawn(process.execPath, [...nodeArgs, entry], {
      cwd: dataDir, env: environment(), detached: true, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    const utf8 = new TextDecoder("utf8", { fatal: true });
    const read = lineReader(frame => {
      if (!this.failure) this.receive(decodePluginRpc(JSON.parse(utf8.decode(frame))));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        read(chunk);
      } catch (error) {
        this.stop(new Error("Invalid plugin RPC: " + (error as Error).message));
      }
    });
    child.stdout.once("end", () => this.stop(new Error("Plugin stdout closed")));
    child.stdout.on("error", error => this.stop(error));
    child.stdin.on("error", error => this.stop(error));
    child.once("error", error => this.stop(error));
    const exited = (code: number | null, signal: NodeJS.Signals | null) => {
      this.exit.resolve();
      this.stop(new Error(`Plugin exited (${signal ?? code})`));
    };
    child.once("exit", exited);
    child.once("close", exited);
  }

  private write(message: PluginRpcMessage) {
    if (this.failure) throw this.failure;
    const line = JSON.stringify(message);
    if (Buffer.byteLength(line) > maxFrameBytes) fail("FrameTooLarge", "Plugin RPC exceeds 1 MiB");
    this.child.stdin.write(line + "\n");
  }

  notify(message: Extract<PluginRpcNotification, { method: "panel.message" | "panel.close" }>) {
    if (!this.failure) this.write(message);
  }

  async request(call: Call, signal?: AbortSignal, progress?: (text: string) => void) {
    if (signal) checkCancelled(signal);
    const id = this.nextId++;
    const request = { ...call, jsonrpc: "2.0" as const, id };
    const pending = { request, progress, ...Promise.withResolvers<PluginRpcResult>() };
    this.write(decodePluginRpc(request));
    this.pending.set(id, pending);
    const cancel = () => this.cancel(id);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await pending.promise;
    } finally {
      signal?.removeEventListener("abort", cancel);
      this.pending.delete(id);
    }
  }

  /** 收到插件的回复时立即变为 false，紧跟在回复后面的消息不会被误拒。 */
  opening(streamId: string) {
    return [...this.pending.values()].some(({ request }) => request.method === "panel.open" && request.params.streamId === streamId);
  }

  private cancel(id: PluginRpcId) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    pending.reject(new Error("Plugin request cancelled"));
    this.write({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
  }

  private receive(message: PluginRpcMessage) {
    if (!("method" in message)) {
      const pending = message.id === null ? undefined : this.pending.get(message.id);
      if (!pending) return; // 已撤销的迟到回复
      if ("error" in message) pending.reject(new Error(message.error.message));
      else {
        checkPluginRpcResult(pending.request, message.result);
        pending.resolve(message.result);
      }
      this.pending.delete(pending.request.id);
      return;
    }

    switch (message.method) {
      case "view.changed": case "keepAlive": return this.event(message);
      case "log": {
        const { level, message: text } = message.params;
        this.logger[level]({ text }, "Plugin log");
        return;
      }
      case "progress": {
        const { id, message: text } = message.params;
        const pending = this.pending.get(id);
        if (pending?.progress) return pending.progress(text);
        const request = pending?.request;
        if (request) this.logger.info({ requestId: id, method: request.method, text }, "Plugin progress");
        return;
      }
      case "$/cancelRequest": return this.incoming.get(message.params.id)?.abort();
      case "host.sendMessage":
      case "host.request":
      case "host.panelMessage":
      case "host.closePanel":
        if (this.incoming.has(message.id)) throw new Error("Duplicate plugin request");
        void this.respond(message).catch(error => this.stop(error));
        return;
      case "panel.message": case "panel.close":
        throw new Error("Unexpected notification: " + message.method);
      default:
        this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not implemented" } });
    }
  }

  private async respond(request: HostCall) {
    const { id } = request;
    const controller = new AbortController();
    this.incoming.set(id, controller);
    try {
      const result = await this.handle(request, controller.signal);
      if (!controller.signal.aborted) this.write({ jsonrpc: "2.0", id, result });
    } catch (error) {
      if (!controller.signal.aborted) this.write({ jsonrpc: "2.0", id,
        error: { code: -32001, message: (error as Error).message } });
    } finally {
      this.incoming.delete(id);
    }
  }

  async shutdown() {
    for (const controller of this.incoming.values()) controller.abort();
    if (!this.failure) {
      for (const id of this.pending.keys()) this.cancel(id);
      await this.request({ method: "shutdown", params: {} }, AbortSignal.timeout(250)).catch(() => {});
      this.stop(new Error("Plugin stopped"));
    }
    await this.closed;
  }

  stop(error: Error) {
    if (this.failure) return;
    this.failure = error;
    for (const controller of this.incoming.values()) controller.abort();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    void this.terminate().catch(err => this.logger.error({ err }, "Plugin termination failed"))
      .finally(() => this.stopped.resolve(error));
  }

  private async terminate() {
    const { pid } = this.child;
    if (!pid) return;
    try {
      if (!signalGroup(pid, "SIGTERM")) return;
    } catch (error) {
      // macOS 在 stdout 结束和 exit 回收之间对只剩僵尸进程的组返回 EPERM。
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      await this.exit.promise;
      if (!signalGroup(pid, "SIGTERM")) return;
    }
    // 组长可能先于后代退出。即使管道已关闭也要检查整个进程组。
    const deadline = Date.now() + 2000;
    await Promise.race([this.exit.promise, delay(2000, undefined, { ref: false })]);
    if (signalGroup(pid, 0)) {
      await delay(Math.max(0, deadline - Date.now()));
      signalGroup(pid, "SIGKILL");
      await this.exit.promise;
    }
  }
}
