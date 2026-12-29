import type { PlanStep, UsageRequest } from "@tenonade/protocol";
import type { RuntimeEvent, RuntimeTool } from "../driver.js";
import { RequestTiming } from "../request-timing.js";
import { turnError } from "../failure.js";
import { Items } from "../items.js";
import { object, string, type Fields } from "../stdio.js";
import { acpTool, status } from "./tools.js";

export type End = Extract<RuntimeEvent, { type: "TurnEnded" }>;

export function endOfPrompt(result: Fields): End {
  if (result.stopReason === "end_turn") return { type: "TurnEnded", status: "completed" };
  if (result.stopReason === "cancelled") return { type: "TurnEnded", status: "cancelled" };
  const reason = string(object(result.error).message) ?? "ACP stopReason " + (string(result.stopReason) ?? "unknown");
  return { type: "TurnEnded", status: "failed", reason, error: turnError(reason, result.error) };
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function counts(usage: Fields) {
  const { inputTokens: input, outputTokens: output, totalTokens: total, cachedReadTokens, cachedWriteTokens, cacheCreationTokens } = usage;
  if (!count(input) || !count(output)) return;
  const read = count(cachedReadTokens) ? cachedReadTokens : 0;
  const write = [cachedWriteTokens, cacheCreationTokens].find(count) ?? 0;
  // 输入计数可能含缓存。总量等于输入加输出时说明已经包含。
  return { input, output, read, write, fresh: total === input + output ? Math.max(0, input - read - write) : input };
}

type Counts = NonNullable<ReturnType<typeof counts>>;

// usage_update 是当前窗口，prompt 的 usage 是本次用量。缺少输入输出计数时不能从窗口反推。
export class AcpUsage {
  private inputTokens = 0;
  private outputTokens = 0;
  private contextUsedTokens?: number;
  private contextLimitTokens?: number;
  private seen?: Counts;
  private timing?: RequestTiming;
  private readonly tools = new Set<string>();

  constructor(private turnUsage?: (meta: Fields) => unknown) {}

  begin(continuation: boolean) {
    this.seen = undefined;
    this.tools.clear();
    this.timing = continuation ? undefined : new RequestTiming();
  }

  discardTiming() {
    this.timing = undefined;
  }

  observe(update: Fields) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
      case "tool_call_delta_chunk":
        this.timing?.output();
        break;
      case "compaction_update":
      case "compaction_summary_chunk":
        this.discardTiming();
        break;
      case "tool_call":
      case "tool_call_update": {
        this.discardTiming();
        // 只有逐次报告用量的宿主，才能把末个工具结束当作下一次请求的开始。
        if (!this.turnUsage || !this.seen || typeof update.toolCallId !== "string") break;
        if (update.status === "completed" || update.status === "failed" || update.status === "cancelled") {
          if (this.tools.delete(update.toolCallId) && !this.tools.size) this.timing = new RequestTiming();
        } else this.tools.add(update.toolCallId);
        break;
      }
    }
  }

  private report(current?: Counts, request?: UsageRequest): RuntimeEvent {
    return { type: "UsageUpdated", inputTokens: this.inputTokens + (current?.input ?? 0),
      outputTokens: this.outputTokens + (current?.output ?? 0),
      contextUsedTokens: this.contextUsedTokens, contextLimitTokens: this.contextLimitTokens, ...(request && { request }) };
  }

  // 每次请求后若报告本轮累计，相邻两次之差就是这次请求。
  private since(current: Counts): UsageRequest | undefined {
    const last = this.seen ?? { fresh: 0, output: 0, read: 0, write: 0 };
    const request = { at: Date.now(), inputTokens: current.fresh - last.fresh, cacheReadTokens: current.read - last.read,
      cacheWriteTokens: current.write - last.write, outputTokens: current.output - last.output };
    const { at: _, ...tokens } = request;
    const values = Object.values(tokens);
    if (values.every(value => value >= 0) && values.some(value => value > 0)) return request;
  }

  *window(update: Fields): Generator<RuntimeEvent> {
    if (count(update.used)) this.contextUsedTokens = update.used;
    if (count(update.size) && update.size) this.contextLimitTokens = update.size;
    const usage = object(this.turnUsage?.(object(update._meta)));
    const current = counts(usage);
    const request = current && this.since(current);
    if (!request) return;
    if (usage.modelCalls === undefined || usage.modelCalls === 1) Object.assign(request, this.timing?.finish(request.at));
    this.discardTiming();
    this.seen = current;
    yield this.report(current, request);
  }

  *prompt(result: Fields): Generator<RuntimeEvent> {
    const meta = object(result._meta);
    const usage = object(result.usage ?? meta.usage ?? this.turnUsage?.(meta));
    const total = counts(usage);
    const request = total && this.since(total);
    if (request && usage.modelCalls === 1 && !this.seen && result.stopReason === "end_turn") {
      Object.assign(request, this.timing?.finish(request.at));
    }
    this.discardTiming();
    this.seen = undefined;
    if (!total) return;
    this.inputTokens += total.input;
    this.outputTokens += total.output;
    // 只给整轮合计时，一轮里的多次请求无法拆开。
    const models = Object.keys(object(usage.modelUsage));
    yield this.report(undefined, request && { ...request, ...(models.length === 1 && { model: models[0] }),
      ...(count(usage.modelCalls) && usage.modelCalls > 1 && { calls: usage.modelCalls }) });
  }
}

export class AcpItems extends Items {
  private segment = 0;
  private replyId?: string;
  private serial = 0;
  private readonly terminals = new Map<string, string>();
  private readonly unknown = new Set<string>();

  constructor(private toolMeta?: string,
    private translateTool?: (id: string, update: Fields, before?: RuntimeTool) => RuntimeTool | undefined) { super(); }

  get finalText() {
    const reply = this.replyId && this.items.get(this.replyId);
    return reply && reply.type === "agentMessage" ? reply.text : "";
  }

  notice(text: string) {
    return this.put({ type: "notice", id: "notice:" + this.serial++, status: "completed", text });
  }

  *unrecognized(label: string) {
    if (this.unknown.has(label)) return;
    this.unknown.add(label);
    yield this.notice(`Unrecognized ACP update: ${label.slice(0, 160)}`);
  }

  call(update: Fields): RuntimeTool {
    const key = string(update.toolCallId);
    if (!key) throw new Error("Missing ACP toolCallId");
    const id = "tool:" + key;
    const current = this.items.get(id);
    if (!current) {
      this.segment++;
      this.replyId = undefined;
    }
    const before = current?.type === "tool" ? current : undefined;
    const translated = this.translateTool?.(id, update, before);
    if (translated) return translated;
    const meta = this.toolMeta ? object(object(update._meta)[this.toolMeta]) : undefined;
    return acpTool(id, update, before, meta);
  }

  *read(update: Fields): Generator<RuntimeEvent> {
    const name = String(update.sessionUpdate);
    switch (name) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const type = name === "agent_message_chunk" ? "agentMessage" : "reasoning";
        const block = object(update.content);
        const id = type + ":" + this.segment + ":" + (string(update.messageId) ?? "");
        if (block.type === "text" && typeof block.text === "string") {
          if (type === "agentMessage") this.replyId = id;
          yield* this.text(id, type, block.text);
        } else yield* this.unrecognized(`${name}/${block.type}`);
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const item = this.call(update);
        if (Array.isArray(update.content)) {
          for (const block of update.content) {
            if (block?.type === "terminal" && block.terminalId) this.terminals.set(block.terminalId, item.id);
            else if (!["content", "diff"].includes(block?.type)) yield* this.unrecognized(`tool/${block?.type}`);
          }
        }
        yield this.put(item);
        break;
      }
      case "terminal_output_chunk":
      case "terminal_update": {
        const id = this.terminals.get(String(update.terminalId));
        const item = id && this.items.get(id);
        if (!item || item.type !== "tool" || item.kind !== "execute") {
          yield* this.unrecognized(name);
          break;
        }
        if (name === "terminal_output_chunk") yield* this.output(item, string(update.data ?? update.output ?? update.text) ?? "");
        else {
          const code = object(update.exitStatus).exitCode ?? update.exitCode;
          yield this.put({ ...item, output: typeof update.output === "string" ? update.output : item.output,
            ...(Number.isSafeInteger(code) ? { exitCode: Number(code) } : {}) });
        }
        break;
      }
      case "plan":
      case "plan_update": {
        const plan = name === "plan" ? update : object(update.plan);
        const id = "plan:" + (string(plan.planId) ?? "default");
        const steps: PlanStep[] = Array.isArray(plan.entries) ? plan.entries.flatMap(entry =>
          string(entry?.content) ? [{ text: entry.content, status: status(entry.status, "pending") }] : []) : [];
        const done = steps.length > 0 && steps.every(step => step.status === "completed");
        yield this.put({ type: "plan", id, steps, status: done ? "completed" : "running",
          ...(plan.type === "markdown" ? { text: string(plan.content) } : {}) });
        break;
      }
      case "plan_removed": {
        const plan = this.items.get("plan:" + update.planId);
        if (plan?.type === "plan") yield this.put({ ...plan, status: "cancelled" });
        break;
      }
      case "compaction_update":
      case "compaction_summary_chunk": {
        const id = "compaction:" + update.compactionId;
        const previous = this.items.get(id);
        const before = previous?.type === "compaction" ? previous.summary ?? "" : "";
        const summary = Array.isArray(update.summary) ? update.summary.map(block => string(block?.text) ?? "").join("")
          : before + (string(object(update.content).text) ?? "");
        yield this.put({ type: "compaction", id, status: status(update.status, "running"), ...(summary ? { summary } : {}) });
        break;
      }
      case "notice":
        yield this.notice(string(update.title) ?? string(update.message) ?? "ACP notice");
        break;
      case "user_message_chunk": // 内核已保存本次输入。
      case "available_commands_update":
      case "session_info_update":
        break;
      default: yield* this.unrecognized(name);
    }
  }
}
