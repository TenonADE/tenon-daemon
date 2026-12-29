import type { EndStatus, TurnError } from "@tenonade/protocol";
import type { RuntimeEvent, RuntimeTool } from "../driver.js";
import { RequestTiming } from "../request-timing.js";
import { turnError } from "../failure.js";
import { unifiedDiff } from "../diff.js";
import { blocks, Items, tool, toolKind } from "../items.js";
import { object, string, type Fields } from "../stdio.js";

export class PiUsage {
  private inputTokens = 0;
  private outputTokens = 0;
  private costUsd?: number;

  *read(message: Fields, limit?: number, timing?: RequestTiming, at = Date.now()): Generator<RuntimeEvent> {
    const { input, output, totalTokens, cacheRead, cacheWrite, cost } = object(message.usage);
    if (typeof input !== "number" || typeof output !== "number") return;
    this.inputTokens += input;
    this.outputTokens += output;
    const { total } = object(cost);
    if (typeof total === "number") this.costUsd = (this.costUsd ?? 0) + total;
    const model = string(message.model);
    yield { type: "UsageUpdated", inputTokens: this.inputTokens, outputTokens: this.outputTokens,
      ...(typeof totalTokens === "number" && totalTokens > 0 ? { request: { at, ...timing?.finish(at), ...(model && { model }), inputTokens: input,
        ...(typeof cacheRead === "number" && { cacheReadTokens: cacheRead }),
        ...(typeof cacheWrite === "number" && { cacheWriteTokens: cacheWrite }), outputTokens: output } } : {}),
      ...(this.costUsd !== undefined ? { costUsd: this.costUsd } : {}),
      ...(typeof totalTokens === "number" ? { contextUsedTokens: totalTokens } : {}),
      ...(limit && limit > 0 ? { contextLimitTokens: limit } : {}) };
  }
}

export class PiItems extends Items {
  private index = 0;
  private serial = 0;
  private compression?: string;
  private timing?: RequestTiming;
  finalText = "";
  failure?: string;
  error?: TurnError;
  aborted = false;

  constructor(private cwd: string, private usage: PiUsage, private limit?: number) {
    super();
  }

  *read(event: Fields): Generator<RuntimeEvent> {
    const message = object(event.message);
    switch (event.type) {
      case "turn_start":
        this.timing = new RequestTiming();
        break;
      case "message_start":
        if (message.role === "assistant") {
          // Pi 创建流时写入 timestamp，message_start 本身可能到首段输出才发来。
          if (typeof message.timestamp === "number" && Number.isSafeInteger(message.timestamp) && message.timestamp > 0) {
            this.timing = new RequestTiming(message.timestamp);
          }
          this.index++;
          this.finalText = "";
        }
        break;
      case "message_update": {
        this.timing?.output();
        const block = object(event.assistantMessageEvent);
        const id = `message:${this.index}:${block.contentIndex}`;
        if (block.type === "text_delta") yield* this.text(id, "agentMessage", string(block.delta) ?? "");
        if (block.type === "thinking_delta") yield* this.text(id, "reasoning", string(block.delta) ?? "");
        break;
      }
      case "message_end": {
        if (message.role !== "assistant") break;
        const at = Date.now();
        this.failure = message.stopReason === "error" || message.stopReason === "length"
          ? string(message.errorMessage) ?? `Pi stopReason ${message.stopReason}` : undefined;
        this.error = this.failure ? turnError(this.failure, message.error ?? message) : undefined;
        this.aborted = message.stopReason === "aborted";
        const status: EndStatus = this.aborted ? "cancelled" : this.failure ? "failed" : "completed";
        const timing = status === "completed" ? this.timing : undefined;
        this.timing = undefined;
        this.finalText = "";
        if (Array.isArray(message.content)) {
          for (const [i, block] of message.content.entries()) {
            const id = `message:${this.index}:${i}`;
            if (block.type === "text" && typeof block.text === "string") {
              if (status === "completed" && message.stopReason !== "toolUse") this.finalText += block.text;
              yield this.put({ id, type: "agentMessage", status, text: block.text });
            } else if (block.type === "thinking" && !block.redacted && typeof block.thinking === "string") {
              yield this.put({ id, type: "reasoning", status, text: block.thinking });
            }
          }
        }
        yield* this.usage.read(message, this.limit, timing, at);
        break;
      }
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        yield* this.execution(event);
        break;
      case "auto_compaction_start":
      case "compaction_start":
        this.timing = undefined;
        this.compression = "compact:" + this.serial++;
        yield this.put({ type: "compaction", id: this.compression, status: "running" });
        break;
      case "auto_compaction_end":
      case "compaction_end": {
        const result = object(event.result);
        yield this.put({
          type: "compaction", id: this.compression ?? "compact:" + this.serial++,
          status: event.aborted ? "cancelled" : event.errorMessage || !event.result ? "failed" : "completed",
          summary: string(result.summary),
          ...(typeof result.tokensBefore === "number" ? { beforeTokens: result.tokensBefore } : {}),
          ...(typeof result.estimatedTokensAfter === "number" ? { afterTokens: result.estimatedTokensAfter } : {}),
        });
        this.compression = undefined;
        break;
      }
      case "auto_retry_start":
        this.timing = undefined;
        yield* this.retry(string(event.errorMessage) ?? "", event.attempt, event.delayMs);
        break;
      case "extension_error":
        yield this.put({ type: "notice", id: "notice:" + this.serial++, status: "completed",
          text: string(event.errorMessage ?? event.error) ?? event.type });
        break;
    }
  }

  private *execution(event: Fields): Generator<RuntimeEvent> {
    const id = "tool:" + event.toolCallId;
    const name = string(event.toolName) ?? "Pi";
    const before = this.items.get(id);
    const args = object(event.args ?? (before?.type === "tool" ? before.rawInput : undefined));
    const bash = name === "bash" && string(args.command);
    const call: RuntimeTool = before?.type === "tool" ? { ...before } :
      tool(id, bash ? "execute" : name === "find" ? "search" : toolKind(name), name, args);
    if (bash) Object.assign(call, { command: bash, cwd: this.cwd, output: call.output ?? "" });
    if (string(args.path)) call.locations = [{ path: String(args.path) }];
    const result = object(event.result ?? event.partialResult);
    const content = blocks(result.content);
    const done = event.type === "tool_execution_end";
    if (done) call.status = event.isError || result.isError ? "failed" : "completed";
    if (bash) {
      const structured = object(result.structuredContent);
      const output = typeof structured.output === "string" ? structured.output :
        content.flatMap(block => block.type === "markdown" ? [block.text] : []).join("\n");
      // Pi 的 partialResult 是累计快照。只追加新增部分，截断或终稿修正时整条替换。
      if (!done && before?.type === "tool" && output.startsWith(call.output!)) {
        yield* this.output(call, output.slice(call.output!.length));
        return;
      }
      call.output = output;
      if (typeof structured.exit_code === "number") call.exitCode = structured.exit_code;
      call.content = content.filter(block => block.type === "ref");
    } else {
      const patch = string(object(result.details).patch);
      const path = call.locations[0]?.path;
      call.content = patch && path ? [unifiedDiff(path, patch)] : content;
    }
    yield this.put(call);
  }
}
