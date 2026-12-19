// 会话绑定、流式输入与引导确认参考 t3code ClaudeAdapter.ts，改写为普通 TypeScript。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { PassThrough } from "node:stream";
import {
  getSessionInfo, query, type Options, type Query, type SDKMessage, type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Turn } from "@tenonade/protocol";
import { fail } from "../../core/errors.js";
import type { OpenSession, RuntimeDriver, RuntimeEvent, RuntimeSession, TurnCallbacks } from "../driver.js";
import { endOfTurn, TurnOutput } from "./events.js";
import { requestTool, withSignal } from "./permissions.js";

export function localClaudeDrivers(): RuntimeDriver[] {
  for (const dir of process.env.PATH?.split(delimiter) ?? []) {
    if (!dir) continue;
    const path = resolve(dir, "claude");
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return [createClaudeDriver(path)];
    } catch {
      // PATH 中这一项没有可执行的 claude，继续查找。
    }
  }
  return [];
}

export function createClaudeDriver(pathToClaudeCodeExecutable = "claude"): RuntimeDriver {
  async function open({ project, signal }: OpenSession, resume?: string) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    const cwd = project.path;
    const id = resume ?? randomUUID();
    let session: ClaudeSession | undefined;
    try {
      deadline.throwIfAborted();
      if (resume !== undefined) {
        const info = await withSignal(deadline, () => getSessionInfo(resume, { dir: cwd }));
        if (info?.sessionId !== resume) throw new Error("No Claude history for this project");
      }
      session = new ClaudeSession(id, {
        pathToClaudeCodeExecutable, cwd,
        ...(resume === undefined ? { sessionId: id } : { resume }),
        settingSources: ["user", "project", "local"],
        systemPrompt: { type: "preset", preset: "claude_code" },
        permissionMode: "default",
        includePartialMessages: true,
        extraArgs: { "replay-user-messages": null },
      });
      await session.initialize(deadline);
      return session;
    } catch (error) {
      await session?.close();
      signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      if (resume !== undefined) fail("ClaudeResumeFailed", `Cannot resume Claude session ${id}: ${reason}`);
      fail("ClaudeStartFailed", `Cannot start Claude: ${reason}`);
    }
  }

  return {
    harness: "claude", accountId: "default",
    capabilities: {
      resume: true, steer: true, permissionRequest: true, usageReport: true,
      sessionMcp: false, disableBuiltinTools: false, nativeRemoteExec: false, subSessions: false,
    },
    startSession: input => open(input),
    resumeSession: open,
  };
}

interface ActiveTurn {
  id: string;
  promptId: ReturnType<typeof randomUUID>;
  callbacks: TurnCallbacks;
  done: AbortController;
  steers: Map<string, PromiseWithResolvers<void>>;
  interrupt?: Promise<void>;
}

// Claude 的命令生命周期帧尚未列入 SDKMessage。排队和 completed 都不能证明已读取。
type CommandLifecycle = { type: "command_lifecycle"; command_uuid: string; state: string };

function acknowledge(active: ActiveTurn, frame: SDKMessage | CommandLifecycle) {
  const confirm = (id: string) => {
    active.steers.get(id)?.resolve();
    // 先收到用户回显也可能还在排队。等结果明确列出已消费的 UUID 再移除。
    if (frame.type === "result") active.steers.delete(id);
  };
  if (frame.type === "user" && frame.uuid && !frame.isSynthetic) confirm(frame.uuid);
  if (frame.type === "assistant" || frame.type === "stream_event" || frame.type === "result") {
    for (const uuid of frame.user_message_uuids ?? []) confirm(uuid);
    if (frame.user_message_uuid) confirm(frame.user_message_uuid);
  }
  if (frame.type === "command_lifecycle") {
    const id = frame.command_uuid;
    if (frame.state === "started") confirm(id);
    if (frame.state === "cancelled" || frame.state === "discarded" || frame.state === "refused") {
      if (id === active.promptId) return frame.state;
      active.steers.get(id)?.reject(new Error(`Claude steer ${frame.state}`));
      active.steers.delete(id);
    }
  }
}

// SDK 0.3.353 支持 cancelQueued，但 Query 的声明只列出了无参形式。
interface ClaudeQuery extends Query {
  interrupt(options?: { cancelQueued: true }): ReturnType<Query["interrupt"]>;
}

class ClaudeSession implements RuntimeSession {
  private readonly input = new PassThrough({ objectMode: true });
  private readonly sdk: ClaudeQuery;
  private active?: ActiveTurn;
  private closed = false;

  constructor(readonly nativeSessionId: string, options: Options) {
    this.sdk = query({
      prompt: this.input,
      options: {
        ...options,
        canUseTool: async (...args) => {
          const active = this.active;
          if (!active || active.interrupt) throw new Error("No active Claude turn");
          const { callbacks, done } = active;
          const signal = AbortSignal.any([callbacks.signal, done.signal, args[2].signal]);
          return requestTool(callbacks, signal, args);
        },
      },
    });
  }

  initialize(signal: AbortSignal) {
    return withSignal(signal, () => this.sdk.initializationResult());
  }

  private send(text: string, uuid: ReturnType<typeof randomUUID>, steer = false) {
    this.input.write({
      type: "user", uuid, session_id: this.nativeSessionId, parent_tool_use_id: null,
      message: { role: "user", content: text },
      ...(steer ? { priority: "next" } : {}),
    } satisfies SDKUserMessage);
  }

  async *sendTurn(turn: Turn, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
    if (this.closed || this.active) throw new Error("Claude session unavailable");
    const active: ActiveTurn = {
      id: turn.id, promptId: randomUUID(), callbacks, done: new AbortController(), steers: new Map(),
    };
    this.active = active;
    const output = new TurnOutput();
    let end: Extract<RuntimeEvent, { type: "TurnEnded" }> | undefined;
    try {
      this.send(turn.text, active.promptId);
      // 按轮读取，同一 query 留给下一轮。for-await 的 break 会关闭原生进程。
      for (;;) {
        const { done, value: frame } = await this.sdk.next();
        if (done) throw new Error("Claude exited before returning a result");
        if ("parent_tool_use_id" in frame && frame.parent_tool_use_id) continue;
        if ("session_id" in frame && frame.session_id && frame.session_id !== this.nativeSessionId) {
          throw new Error("Claude changed the native session ID");
        }
        const dropped = acknowledge(active, frame);
        if (dropped) {
          end = { type: "TurnEnded", status: "failed", reason: `Claude prompt ${dropped}` };
          break;
        }
        if (frame.type !== "result") {
          // 上一段已经结束，排队的引导全被撤销，原生端不会再发结果。
          if (end && !active.steers.size) break;
          yield* output.read(frame);
          continue;
        }
        end = endOfTurn(frame);
        // 原生端可能把引导排在下一段回复，Tenon 仍将两段算作同一轮。
        const queued = end.status === "completed" && active.steers.size && frame.queued_turn_count;
        if (!queued) this.active = undefined;
        yield* output.read(frame);
        if (!queued) break;
      }
      if (active.interrupt) {
        await active.interrupt;
        end = { type: "TurnEnded", status: "cancelled" };
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      end = { type: "TurnEnded", status: "failed", reason: reason || "Claude query failed" };
    } finally {
      this.active = undefined;
      active.done.abort(new Error("Claude turn ended"));
    }
    yield end;
  }

  private current(turnId: string) {
    if (this.closed || !this.active || this.active.id !== turnId) throw new Error("Claude turn is not active");
    return this.active;
  }

  async steerTurn(turnId: string, text: string, signal: AbortSignal) {
    const active = this.current(turnId);
    if (active.interrupt) throw new Error("Claude turn is stopping");
    const uuid = randomUUID();
    await withSignal(AbortSignal.any([signal, active.done.signal]), () => {
      const ack = Promise.withResolvers<void>();
      active.steers.set(uuid, ack);
      this.send(text, uuid, true);
      return ack.promise;
    });
  }

  async cancelTurn(turnId: string, signal: AbortSignal) {
    const active = this.current(turnId);
    await withSignal(signal, () => {
      if (active.interrupt) return active.interrupt;
      const request = active.steers.size ? this.sdk.interrupt({ cancelQueued: true }) : this.sdk.interrupt();
      active.interrupt = request.then(() => {
        active.done.abort(new Error("Claude turn cancelled"));
      }, error => {
        active.interrupt = undefined;
        throw error;
      });
      return active.interrupt;
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.active?.done.abort(new Error("Claude session closed"));
    this.input.end();
    await this.sdk.return();
  }
}
