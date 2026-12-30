import { randomUUID } from "node:crypto";
import { contextDetails, contextSummary } from "./context.js";
import type { Query, SDKControlGetContextUsageResponse, SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSdk } from "./sdk.js";
import type { EndStatus, UsageRequest, UsageUpdated } from "@tenonade/protocol";
import type { RuntimeEvent, TurnCallbacks } from "../driver.js";
import { RequestTiming } from "../request-timing.js";
import { turnError } from "../failure.js";
import { Items } from "../items.js";
import { withSignal } from "./permissions.js";
import { claudeTool, exitPlan, finishTool, object, textContent, todoSteps } from "./tools.js";

type End = Extract<RuntimeEvent, { type: "TurnEnded" }>;

export function endOfTurn(result: SDKResultMessage, code?: string, reset?: number): End {
  if (result.subtype !== "success" || result.is_error) {
    const reason = result.subtype === "success" ? result.result : result.errors.join("\n");
    const fallback = result.subtype === "success" ? "Claude returned an error" : result.subtype;
    const message = (reason || result.terminal_reason || fallback).slice(0, 65_536);
    const error = turnError(message, { code, api_error_status: "api_error_status" in result ? result.api_error_status : undefined });
    if (reset !== undefined && (error.kind === "rate_limited" || error.kind === "quota_exhausted")) error.retryAt = reset;
    return { type: "TurnEnded", status: "failed", reason: message, error };
  }
  return { type: "TurnEnded", status: "completed" };
}

interface TokenCounts {
  input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  output_tokens?: number;
}

function counts(usage?: TokenCounts) {
  return { inputTokens: usage?.input_tokens ?? 0, cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0 };
}

const size = ({ inputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 }: UsageRequest) =>
  inputTokens + cacheReadTokens + cacheWriteTokens;

export class ClaudeUsage {
  private inputTokens = 0;
  private outputTokens = 0;
  // result 才给出整段合计，在此之前先计入已经完成的请求。
  private partial = { input: 0, output: 0 };
  private request?: UsageRequest & Pick<UsageUpdated, "cacheTtlSeconds">;
  private timing?: RequestTiming;
  private reportDetails?: SDKControlGetContextUsageResponse;
  private window: Pick<UsageUpdated, "contextReserveTokens" | "contextAutoCompactTokens" | "contextUsedTokens" | "contextLimitTokens" | "context" | "costUsd"> = {};
  private readonly seen = new Set<string>();

  discardRequest() {
    this.request = undefined;
    this.timing = undefined;
  }

  private report(change: Pick<UsageUpdated, "request" | "cacheTtlSeconds"> = {}): RuntimeEvent {
    return { type: "UsageUpdated", inputTokens: this.inputTokens + this.partial.input,
      outputTokens: this.outputTokens + this.partial.output, ...this.window, ...change };
  }

  /** 当前窗口的占用。Claude 按最近一次回复估算，不另发请求，一轮进行中也能取。 */
  private async measure(sdk: Query) {
    const context = await sdk.getContextUsage?.({ detail: "summary" }).catch(() => undefined);
    this.reportDetails = context;
    return context && contextSummary(context);
  }

  details(cwd: string) {
    return this.reportDetails && contextDetails(this.reportDetails, cwd);
  }

  async *observe(frame: SDKMessage, sdk: Query, signal: AbortSignal): AsyncGenerator<RuntimeEvent> {
    if (frame.type === "system" && (frame.subtype === "api_retry" || frame.subtype === "compact_boundary" ||
        frame.subtype === "status" && frame.status === "compacting")) this.timing = undefined;
    if (frame.type !== "stream_event" || frame.parent_tool_use_id) return;
    const { event } = frame;
    if (event.type === "message_start") {
      const { model, usage } = event.message;
      // message_delta 可能只有写入总量，分时长的明细在 message_start。
      const { ephemeral_5m_input_tokens: short = 0, ephemeral_1h_input_tokens: long = 0 } = usage?.cache_creation ?? {};
      this.request = { at: Date.now(), model, ...counts(usage),
        ...(short + long > 0 && { cacheTtlSeconds: long >= short ? 3600 : 300 }) };
      // 每个 message_start 的 ttft_ms 从本次请求发出算起，result 上的时间覆盖整轮。
      const wait = frame.ttft_ms;
      this.timing = wait !== undefined && Number.isSafeInteger(wait) && wait > 0 && wait <= this.request.at
        ? new RequestTiming(this.request.at - wait) : undefined;
    } else if (event.type === "content_block_start" || event.type === "content_block_delta") {
      this.timing?.output();
    } else if (event.type === "message_delta" && this.request && event.usage) {
      const usage: TokenCounts = event.usage;
      const { cacheTtlSeconds, ...start } = this.request;
      const request = { ...start, ...this.timing?.finish(),
        ...(typeof usage.input_tokens === "number" && counts(usage)), outputTokens: usage.output_tokens ?? 0 };
      this.discardRequest();
      this.partial.input += size(request);
      this.partial.output += request.outputTokens;
      const measured = await withSignal(signal, () => this.measure(sdk));
      if (measured) this.window = { ...measured, costUsd: this.window.costUsd };
      yield this.report({ request, ...(cacheTtlSeconds && { cacheTtlSeconds }) });
    }
  }

  async read(result: SDKResultMessage, sdk: Query): Promise<RuntimeEvent | undefined> {
    if (result.uuid && this.seen.has(result.uuid)) return;
    if (result.uuid) this.seen.add(result.uuid);
    // 每个 result 是一段原生回复的计数。上下文占用从当前窗口单独取。
    const { input_tokens, cache_read_input_tokens, cache_creation_input_tokens } = result.usage;
    this.inputTokens += input_tokens + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0);
    this.outputTokens += result.usage.output_tokens;
    this.partial = { input: 0, output: 0 };
    this.discardRequest();
    const models = Object.values(result.modelUsage ?? {});
    const limit = models.length === 1 ? models[0]?.contextWindow : undefined;
    // SDK 的费用已含同一原生会话之前的累计。启动失败时为 0，不当作实际费用。
    const costUsd = result.total_cost_usd || this.window.costUsd;
    this.window = {
      ...(limit && limit > 0 ? { contextLimitTokens: limit } : {}),
      ...await this.measure(sdk),
      ...(costUsd ? { costUsd } : {}),
    };
    return this.report();
  }
}

class Lane extends Items {
  messageId: string = randomUUID();
  readonly next = new Map<string, number>();
  readonly todos = new Set<string>();
  compacting?: string;
  hasReply = false;
  final?: string;
  private readonly counted = new Set<string>();
  private inputTokens = 0;

  // 子帧可能早于任务声明到达，等父卡片和路由建立后再记入该子会话。
  *usage({ id, model, usage }: Extract<SDKMessage, { type: "assistant" }>["message"]): Generator<RuntimeEvent> {
    if (!this.route || !id || this.counted.has(id)) return;
    const request = { at: Date.now(), model, ...counts(usage), subagent: true };
    const input = size(request);
    if (!input) return;
    this.counted.add(id);
    this.inputTokens += input;
    // 分块的 assistant 帧只带生成途中的输出计数，不用它补全请求的输出量。
    yield { type: "UsageUpdated", route: this.route, inputTokens: this.inputTokens, outputTokens: 0, request };
  }

  *stream(frame: Extract<SDKMessage, { type: "stream_event" }>): Generator<RuntimeEvent> {
    const { event } = frame;
    const id = "api_message_id" in frame && typeof frame.api_message_id === "string" ? frame.api_message_id : undefined;
    if (event.type === "message_start") this.messageId = event.message.id;
    if (event.type !== "content_block_delta") return;
    const { delta } = event;
    if (id) this.messageId = id;
    const key = this.messageId + ":" + (event.index ?? 0);
    if (delta.type === "text_delta") yield* this.text(key, "agentMessage", delta.text);
    if (delta.type === "thinking_delta") yield* this.text(key, "reasoning", delta.thinking);
  }

  *reply(result: SDKResultMessage): Generator<RuntimeEvent> {
    const open = [...this.items.values()].filter(item => item.type === "agentMessage" && item.status === "running");
    if (result.subtype === "success" && !result.is_error && !this.hasReply && result.result) {
      const id = open.at(-1)?.id ?? randomUUID();
      yield this.put({ type: "agentMessage", id, status: "completed", text: result.result });
    }
    this.hasReply = false;
    this.messageId = randomUUID();
  }
}

interface Child {
  lane: Lane;
  parent: Lane;
  task?: string;
  agentId?: string;
  background?: boolean;
  status?: EndStatus;
  result?: string;
}

function historyText(message: unknown): string | undefined {
  return textContent(object(message).content);
}

// 先区分父工具，再按 message.id + 块索引处理。CLI 可将同一消息的块拆成多条 assistant。
export class TurnOutput {
  private readonly root = new Lane();
  private readonly children = new Map<string, Child>();
  private readonly agents = new Map<string, string>();
  private readonly pending = new Map<string, SDKMessage[]>();
  private readonly owners = new Map<string, Lane>();
  private readonly seen = new Set<string>();
  private compacted = false;

  constructor(private readonly api: ClaudeSdk, private readonly sessionId: string, private readonly cwd: string,
    private readonly forkPoint?: TurnCallbacks["forkPoint"], private readonly projectDir = cwd) {}

  routeFor(toolId: string, agentId?: string) {
    const owner = this.owners.get(toolId);
    if (owner) return owner.route;
    if (!agentId) return;
    const id = this.agents.get(agentId);
    if (!id) throw new Error("Unknown Claude agent");
    return id;
  }

  get waiting() {
    return [...this.children.values()].some(child => child.background && !child.status);
  }

  private *startChild(parent: Lane, id: string, prompt: unknown, background: boolean): Generator<RuntimeEvent> {
    const task = typeof prompt === "string" && prompt ? prompt : undefined;
    const existing = this.children.get(id);
    if (existing) {
      existing.task ??= task;
      return;
    }
    this.children.set(id, { lane: new Lane(id), parent, task, background });
    yield { type: "ChildStarted", id, task, route: parent.route };
    const pending = this.pending.get(id);
    this.pending.delete(id);
    for (const frame of pending ?? []) yield* this.read(frame);
  }

  private *system(frame: Extract<SDKMessage, { type: "system" }>, lane: Lane): Generator<RuntimeEvent> {
    if (frame.subtype === "api_retry") {
      yield* lane.retry(frame.error ?? "", frame.attempt, frame.retry_delay_ms);
    } else if (frame.subtype === "task_started" && frame.tool_use_id &&
        (frame.task_type === "local_agent" || frame.subagent_type || this.children.has(frame.tool_use_id))) {
      const id = frame.tool_use_id;
      const parentRoute = frame.parent_task_id && this.agents.get(frame.parent_task_id);
      const owner = parentRoute ? this.children.get(parentRoute)?.lane : lane;
      if (!owner) return;
      this.agents.set(frame.task_id, id);
      yield* this.startChild(owner, id, frame.prompt, Boolean(frame.is_backgrounded));
      const child = this.children.get(id)!;
      child.agentId = frame.task_id;
      child.background = frame.is_backgrounded ?? child.background;
    } else if (frame.subtype === "task_notification") {
      const id = frame.tool_use_id ?? this.agents.get(frame.task_id);
      const child = id && this.children.get(id);
      if (child) {
        child.status = frame.status === "stopped" ? "cancelled" : frame.status;
        // summary 和启动回执都不是任务报告。
        if ("result" in frame && typeof frame.result === "string") child.result = frame.result;
      }
    } else if (frame.subtype === "status" && frame.status === "compacting" && !lane.compacting) {
      lane.compacting = frame.uuid ?? randomUUID();
      yield lane.put({ type: "compaction", id: lane.compacting, status: "running" });
    } else if (frame.subtype === "compact_boundary") {
      const meta = frame.compact_metadata;
      yield lane.put({ type: "compaction", id: lane.compacting ?? frame.uuid ?? randomUUID(),
        status: "completed", beforeTokens: meta.pre_tokens, afterTokens: meta.post_tokens,
        ...("summary" in meta && typeof meta.summary === "string" ? { summary: meta.summary } : {}) });
      lane.compacting = undefined;
      this.compacted = true;
    }
  }

  *read(frame: SDKMessage, history = false): Generator<RuntimeEvent> {
    // tool_progress 的父 ID 可以是正在执行的普通工具（如 Bash），不能据此创建子会话。
    if (frame.type === "tool_progress") return;
    const route = "parent_tool_use_id" in frame && frame.parent_tool_use_id;
    const lane = route ? this.children.get(route)?.lane : this.root;
    if (!lane) {
      if (route) {
        const list = this.pending.get(route) ?? [];
        list.push(frame);
        this.pending.set(route, list);
      }
      return;
    }
    if (frame.uuid && this.seen.has(frame.uuid)) return;
    // 压缩后 CLI 会重发前面几轮 /context 等本地命令的输出。
    if (this.compacted && frame.type === "assistant" && "local_command_source" in frame) return;
    if (frame.uuid) this.seen.add(frame.uuid);
    if (frame.type === "system") yield* this.system(frame, lane);
    if (frame.type === "stream_event") yield* lane.stream(frame);
    if (frame.type === "assistant") {
      if (!history && lane.route) yield* lane.usage(frame.message);
      const messageId = frame.message.id ?? lane.messageId;
      let index = lane.next.get(messageId) ?? 0;
      for (const block of frame.message.content) {
        // 某些不可展示的块只出现在流中。终稿优先关联相同消息中尚未关闭的块。
        const kind = block.type === "text" ? "agentMessage" : block.type === "thinking" ? "reasoning" : undefined;
        const streamed = !history && kind && [...lane.items.values()].find(item => item.type === kind && item.status === "running" &&
          item.id.startsWith(messageId + ":"));
        if (streamed) index = Number(streamed.id.slice(messageId.length + 1));
        const id = messageId + ":" + index++;
        if (block.type === "text") {
          if (!block.text) continue;
          lane.hasReply = true;
          lane.final = block.text;
          yield lane.put({ type: "agentMessage", id, status: "completed", text: block.text });
          // 一条原生消息可能包含多个块。只有最后一块能用这个 UUID 精确截断。
          if (lane === this.root && frame.uuid && block === frame.message.content.at(-1)) this.forkPoint?.(frame.uuid, { id });
        } else if (block.type === "thinking" && block.thinking) {
          yield lane.put({ type: "reasoning", id, status: "completed", text: block.thinking });
        } else if (block.type === "tool_use") {
          const { name, input, id: toolId } = block;
          this.owners.set(toolId, lane);
          lane.final = undefined;
          // 导入只保留子代理的调用和返回值，不创建可展开的子会话。
          if (!history && (name === "Task" || name === "Agent")) {
            yield* this.startChild(lane, toolId, object(input).prompt, Boolean(object(input).run_in_background));
          } else if (!history && name === "TodoWrite") {
            lane.todos.add(toolId);
            const steps = todoSteps(input);
            const status = steps.length && steps.every(step => step.status === "completed") ? "completed" : "running";
            yield lane.put({ type: "plan", id: "todos", steps, status });
          } else {
            const call = claudeTool(toolId, name, input, this.projectDir);
            yield lane.put(call);
            const plan = exitPlan(call);
            if (plan) yield lane.put(plan);
          }
        }
      }
      lane.next.set(messageId, index);
    } else if (frame.type === "user" && Array.isArray(frame.message.content)) {
      for (const block of frame.message.content) {
        if (block.type !== "tool_result") continue;
        const { tool_use_id: id, content, is_error } = block;
        const child = this.children.get(id);
        if (child) {
          const raw = object(frame.tool_use_result);
          if (typeof raw.agentId === "string") {
            child.agentId = raw.agentId;
            this.agents.set(raw.agentId, id);
          }
          if (typeof raw.prompt === "string") child.task ??= raw.prompt;
          const text = textContent(content);
          if (is_error) child.status = "failed";
          else if (raw.status === "async_launched" || (child.background && raw.status !== "completed") ||
              /^Agent launched asynchronously/i.test(text ?? "")) child.background = true;
          else {
            child.result = textContent(raw.content) ?? (text?.includes("[Subagent hand-back]") ? undefined : text);
            child.status ??= "completed";
          }
          continue;
        }
        const call = lane.items.get(id);
        if (call?.type === "tool") {
          yield lane.put(finishTool(call, content, frame.tool_use_result, Boolean(is_error)));
        } else if (lane.todos.has(id) && is_error) {
          const plan = lane.items.get("todos");
          if (plan?.type === "plan") yield lane.put({ ...plan, status: "failed" });
        }
      }
    } else if (frame.type === "result") {
      yield* lane.reply(frame);
    }
  }

  private async recover(id: string, child: Child) {
    const options = { dir: this.cwd };
    if (!child.task || !child.agentId && child.result === undefined) {
      const history = await this.api.getSessionMessages(this.sessionId, options).catch(() => []);
      for (const frame of history) {
        const blocks = object(frame.message).content;
        if (!Array.isArray(blocks)) continue;
        for (const block of blocks) {
          if (block.type === "tool_use" && block.id === id) child.task ||= block.input?.prompt;
          if (block.type === "tool_result" && block.tool_use_id === id && !block.is_error) {
            const text = textContent(block.content);
            child.agentId ??= text?.match(/agentId:\s*([\w-]+)/)?.[1];
            if (!child.background && text && !text.includes("[Subagent hand-back]") &&
                !/^Agent launched asynchronously/i.test(text)) child.result ??= text;
          }
        }
      }
    }
    if (child.agentId && (!child.task || child.result === undefined)) {
      const history = await this.api.getSubagentMessages(this.sessionId, child.agentId, options);
      const first = history.find(message => message.type === "user");
      if (first) child.task ||= historyText(first.message);
      const last = history.findLast(message => message.type !== "system");
      if (last?.type === "assistant" && child.status === "completed") child.result ??= historyText(last.message);
    }
  }

  async *finish(end: End): AsyncGenerator<RuntimeEvent> {
    // 只收到带父 ID 的明细也要尝试回读，不能把孤立子帧静默丢弃。
    for (const id of this.pending.keys()) yield* this.startChild(this.root, id, undefined, false);
    for (const [id, child] of [...this.children].reverse()) {
      const status = child.status ?? end.status;
      child.status = status;
      if ((!child.task || child.result === undefined) && status !== "cancelled") {
        try { await this.recover(id, child); } catch { /* 回读失败仅影响这张卡片。 */ }
      }
      if (status === "completed" && child.lane.final) child.result ??= child.lane.final;
      if (child.result && child.lane.final !== child.result) {
        yield child.lane.put({ type: "agentMessage", id: "report", status: "completed", text: child.result });
      }
      yield* child.lane.finish(status);
      yield { type: "ChildEnded", id, task: child.task, result: child.result, status, route: child.parent.route,
        ...(status === "failed" ? { reason: "Claude subtask failed" } : {}) };
    }
    yield* this.root.finish(end.status);
  }
}
