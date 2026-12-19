// 共享 app-server 和 thread 路由参考 t3code CodexAdapter.ts，按 Tenon 契约重写。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import type { Turn } from "@tenonade/protocol";
import { fail } from "../../core/errors.js";
import type { OpenSession, RuntimeDriver, RuntimeSession, TurnCallbacks } from "../driver.js";
import { AppServer, fields, idOf, untilAbort, type Incoming } from "./rpc.js";
import { CodexTurn } from "./turn.js";

interface Options {
  launch?: () => ChildProcessWithoutNullStreams;
  approvalPolicy?: "untrusted" | "on-request";
  sandbox?: "read-only" | "workspace-write";
}

function launchCodex(binary = "codex") {
  return spawn(binary, ["app-server", "--stdio"]);
}

export function localCodexDrivers(path = process.env.PATH ?? ""): RuntimeDriver[] {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const binary = resolve(dir, "codex");
    try {
      accessSync(binary, constants.X_OK);
      if (statSync(binary).isFile()) return [createCodexDriver({ launch: () => launchCodex(binary) })];
    } catch {
      // 继续检查 PATH 中的下一个目录。
    }
  }
  return [];
}

export function createCodexDriver(options: Options = {}): RuntimeDriver {
  let runtime: CodexRuntime | undefined;
  async function open(input: OpenSession, threadId?: string) {
    input.signal.throwIfAborted();
    runtime ??= new CodexRuntime(options, () => { runtime = undefined; });
    return runtime.open(input, threadId);
  }

  return {
    harness: "codex", accountId: "default",
    capabilities: {
      resume: true, steer: true, permissionRequest: true, usageReport: true,
      sessionMcp: false, disableBuiltinTools: false, nativeRemoteExec: false, subSessions: false,
    },
    startSession: input => open(input),
    async resumeSession(input, threadId) {
      try {
        return await open(input, threadId);
      } catch (error) {
        input.signal.throwIfAborted();
        // API 只会向客户端透传 RequestError。
        fail("CodexResumeFailed", `Codex thread/resume failed: ${(error as Error).message}`);
      }
    },
  };
}

class CodexRuntime {
  private readonly server: AppServer;
  private readonly sessions = new Map<string, CodexSession>();
  private opening = 0;
  private disconnected = false;

  constructor(private options: Options, release: () => void) {
    this.server = new AppServer((options.launch ?? launchCodex)(), message => {
      const session = this.sessions.get(String(message.params.threadId));
      if (session) session.receive(message);
      else if (message.id !== undefined) this.server.reject(message.id, "Unknown Codex thread");
    }, error => {
      this.disconnected = true;
      release();
      for (const session of this.sessions.values()) session.receive(error);
    });
  }

  private async closeIfIdle() {
    if (this.sessions.size === 0 && this.opening === 0) await this.server.close();
  }

  private async unsubscribe(threadId: string) {
    if (!this.disconnected) await this.server.request("thread/unsubscribe", { threadId }, 3000);
  }

  async open({ signal, project }: OpenSession, resumeId?: string) {
    this.opening++;
    try {
      await untilAbort(this.server.ready, signal);
      signal.throwIfAborted();
      const params = {
        cwd: project.path, approvalsReviewer: "user", approvalPolicy: this.options.approvalPolicy,
        sandbox: this.options.sandbox,
      };
      const request = resumeId === undefined
        ? this.server.request("thread/start", params)
        : this.server.request("thread/resume", { ...params, threadId: resumeId, excludeTurns: true });
      const loaded = request.then(async result => {
        const id = idOf(fields(result.thread).id);
        // 取消时别的会话仍可能在用此进程，迟到的 thread 也要释放。
        if (signal.aborted && !this.sessions.has(id)) await this.unsubscribe(id);
        signal.throwIfAborted();
        return { id, reviewer: result.approvalsReviewer };
      });
      const { id, reviewer } = await untilAbort(loaded, signal);
      if (this.sessions.has(id)) throw new Error("Codex thread already open");
      if (resumeId !== undefined && id !== resumeId) {
        await this.unsubscribe(id);
        throw new Error("Codex thread/resume returned a different thread ID");
      }
      if (reviewer !== undefined && reviewer !== "user") {
        await this.unsubscribe(id);
        throw new Error("Codex did not select the human approvals reviewer");
      }
      const session = new CodexSession(this.server, id, async () => {
        try {
          await this.unsubscribe(id);
        } finally {
          this.sessions.delete(id);
          await this.closeIfIdle();
        }
      });
      this.sessions.set(id, session);
      return session;
    } finally {
      this.opening--;
      await this.closeIfIdle();
    }
  }
}

class CodexSession implements RuntimeSession {
  private active?: CodexTurn;
  private closing?: Promise<void>;

  constructor(
    private server: AppServer,
    readonly nativeSessionId: string,
    private release: () => Promise<void>,
  ) {}

  receive(message: Incoming | Error) {
    if (this.active && !this.closing) this.active.receive(message);
    else if (!(message instanceof Error) && message.id !== undefined) this.server.reject(message.id, "No active turn");
  }

  async *sendTurn(turn: Readonly<Turn>, callbacks: TurnCallbacks) {
    if (this.closing || this.active) throw new Error("Codex session closed or busy");
    this.active = new CodexTurn(this.server, this.nativeSessionId, turn, callbacks);
    try {
      yield* this.active.events();
    } finally {
      this.active = undefined;
    }
  }

  private current(id: string) {
    if (this.closing || this.active?.turn.id !== id) throw new Error("No matching Codex turn");
    return this.active;
  }

  async steerTurn(turnId: string, text: string, signal: AbortSignal) {
    await this.current(turnId).steer(text, signal);
  }

  async cancelTurn(turnId: string, signal: AbortSignal) {
    await this.current(turnId).interrupt(signal);
  }

  close() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    if (this.active) {
      const active = this.active;
      await active.interrupt(AbortSignal.timeout(2000)).catch(() => {});
      active.receive(new Error("Codex session closed"));
    }
    await this.release();
  }
}
