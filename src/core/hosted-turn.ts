import { randomUUID } from "node:crypto";
import {
  canResolveRemoteCallback, type RemoteCallback, type RemoteRunEvent, type RemoteRunData, type ResolveRemoteCallback,
  type RemoteToolCall,
} from "@tenonade/protocol";
import { compactDiff } from "../runtime/diff.js";
import type { Approval, Question, RuntimeEvent, RuntimeSession, RuntimeTool, RuntimeTurn, TurnCallbacks } from "../runtime/driver.js";
import { maxFrameBytes } from "../wire.js";
import { fail } from "./errors.js";

type Result = ResolveRemoteCallback["result"];
export type Pending = PromiseWithResolvers<Result> & { event: RemoteRunEvent; validate?: Question["validate"] };

export class HostedTurn {
  private readonly controller = new AbortController();
  private readonly children = new Map<string, AbortSignal>();
  private finished = false;

  constructor(readonly turn: RuntimeTurn, private readonly push: (event: RemoteRunEvent) => void,
    private readonly lifetime: AbortSignal, private readonly watching: Set<string>,
    private readonly pending = new Map<string, Pending>()) {}

  emit(data: RemoteRunData, route?: string) {
    const event: RemoteRunEvent = { type: "RemoteRunEvent", runId: this.turn.runId, turnId: this.turn.id, route, data };
    this.push(event);
    return event;
  }

  resolve(command: ResolveRemoteCallback) {
    const pending = this.pending.get(command.callbackId);
    const { result } = command;
    if (!pending || !canResolveRemoteCallback(pending.event, command) ||
        (result.type === "question" && pending.validate && !pending.validate(result.answer))) {
      fail("NotPending", "Invalid or expired remote callback");
    }
    this.pending.delete(command.callbackId);
    pending.resolve(result);
  }

  finish() {
    this.finished = true;
    if (!this.children.size) this.cancel();
  }

  cancel() {
    this.controller.abort();
  }

  private async callback(data: RemoteCallback, signal: AbortSignal, route?: string, validate?: Question["validate"]) {
    signal.throwIfAborted();
    const { id } = data.request;
    const pending = Promise.withResolvers<Result>();
    const abort = () => {
      if (!this.pending.delete(id)) return;
      this.emit({ type: "CallbackCancelled", callbackId: id }, route);
      pending.reject(signal.reason);
    };
    const event = this.emit(data, route);
    this.pending.set(id, { ...pending, event, validate });
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await pending.promise;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async tool(name: string, args: RemoteToolCall["arguments"], signal: AbortSignal) {
    const request: RemoteToolCall = { type: "toolCall", id: randomUUID(), name, arguments: args };
    const result = await this.callback({ type: "Callback", request }, AbortSignal.any([this.lifetime, signal]));
    if (result.type !== "toolCall") fail("InvalidCallback", "Expected tool result");
    return result;
  }

  private dialog(input: Approval | Question) {
    const { route, tool, synthetic, prompt, signal } = input;
    const turnId = this.turn.id;
    const base = { id: randomUUID(), turnId, parentItemId: tool.id, status: "pending" as const, prompt };
    const data: RemoteCallback = { type: "Callback", synthetic, answerDelivery: "secret" in input ? input.answerDelivery : undefined, tool: { ...tool, turnId },
      plan: "plan" in input && input.plan ? { ...input.plan, turnId } : undefined,
      request: "secret" in input
        ? { ...base, type: "question", secret: input.secret, options: input.options, allowFreeText: input.allowFreeText,
          multiSelect: input.multiSelect, elicitation: input.elicitation,
          canSkip: input.canSkip && !input.secret && !input.elicitation || undefined }
        : { ...base, type: "approval", options: input.options, mcpServerName: input.mcpServerName,
          diffs: input.diffs, grant: input.grant } };
    // 回调不能分段。改动正文放不下时按条目的截断规则只留路径和计数，避免断开整个 Run。
    if (data.request.type === "approval" && data.request.diffs && Buffer.byteLength(JSON.stringify(data)) > maxFrameBytes - 4096) {
      data.request.diffs = data.request.diffs.map(compactDiff);
    }
    const child = route && this.children.get(route);
    if (this.finished && !child) fail("NotPending", "Parent turn ended");
    const scope = child || this.controller.signal;
    return this.callback(data, signal ? AbortSignal.any([signal, scope]) : scope,
      route, "secret" in input ? input.validate : undefined);
  }

  private forward(event: RuntimeEvent) {
    if (event.type === "TurnEnded") return;
    const { route, ...data } = event;
    if (data.type === "ChildStarted") {
      this.emit({ ...data, watch: !!data.watch }, route);
      if (data.watch) void this.observe(data.id, data.watch);
    } else if ("item" in data) {
      if (data.item.type === "artifact" || data.item.type === "todosCreated" || data.item.type === "todoCompleted" || data.item.type === "noteSaved" ||
          data.item.type === "delegation" || data.item.type === "handoff" || data.item.type === "handoffTo") throw new Error("Invalid driver output");
      this.emit({ ...data, item: { ...data.item, turnId: this.turn.id } }, route);
    } else this.emit(data, route);
  }

  private async observe(id: string, watch: (signal: AbortSignal) => AsyncIterable<RuntimeEvent>) {
    const key = JSON.stringify([this.turn.id, id]);
    const done = new AbortController();
    const signal = AbortSignal.any([this.lifetime, this.controller.signal, done.signal]);
    this.watching.add(key);
    this.children.set(id, signal);
    try {
      for await (const event of watch(signal)) {
        if (signal.aborted) return;
        if (event.type === "ChildEnded" && event.id === id) return this.forward(event);
        if (event.type === "TurnEnded" || event.type === "ChildStarted" || event.type === "ChildEnded" || event.route !== id) break;
        this.forward(event);
      }
    } catch { /* 原生观察流中断 */ } finally {
      this.watching.delete(key);
      this.children.delete(id);
      done.abort();
      if (this.finished && !this.children.size) this.cancel();
    }
    this.emit({ type: "ChildEnded", id, status: "failed", reason: "Native child stream ended" });
  }

  async drive(native: RuntimeSession, planModeExited: NonNullable<TurnCallbacks["planModeExited"]>) {
    const callbacks: TurnCallbacks = {
      signal: this.controller.signal,
      inputAccepted: accepted => {
        // 轮次结束后才到的确认已无意义，发起端会把它当成越界事件并关闭 Run。
        if (!this.finished && !this.controller.signal.aborted) this.emit({ type: "InputAccepted", accepted });
      },
      planModeExited: permissionMode => {
        planModeExited(permissionMode);
        this.emit({ type: "PlanModeExited", permissionMode });
      },
      backgroundTool: item => {
        const report = (item: RuntimeTool) => {
          this.emit({ type: "BackgroundTool", item: { ...item, turnId: this.turn.id } });
        };
        report(item);
        return report;
      },
      requestPermission: async input => {
        const result = await this.dialog(input);
        if (result.type !== "approval") fail("InvalidCallback", "Expected approval");
        return result.decision;
      },
      askQuestion: async input => {
        const result = await this.dialog(input);
        if (result.type === "questionSkipped") return result;
        if (result.type !== "question") fail("InvalidCallback", "Expected answer");
        return result.answer;
      },
    };
    try {
      for await (const event of native.sendTurn(this.turn, callbacks)) {
        if (event.type === "TurnEnded") return event;
        this.forward(event);
      }
    } catch { /* 与本机驱动相同，意外退出结算为失败 */ }
    return { type: "TurnEnded" as const, status: callbacks.signal.aborted ? "cancelled" as const : "failed" as const,
      reason: "Native stream ended" };
  }
}
