import type { DiffContent, ItemStatus, PlanStep, UsageRequest } from "@tenonade/protocol";
import { imageVersion } from "../../storage/image-version.js";
import { RequestTiming } from "../request-timing.js";
import { turnError } from "../failure.js";
import { turnDiff, unifiedDiff } from "../diff.js";
import type { RuntimeEvent, RuntimeTool } from "../driver.js";
import { blocks, Items, resource, tool, toolKind } from "../items.js";
import { object, string } from "../stdio.js";
import { fields, idOf, type Fields, type Incoming } from "./rpc.js";

type End = Extract<RuntimeEvent, { type: "TurnEnded" }>;

export function turnEnded(turn: Fields): End {
  if (turn.status === "completed") return { type: "TurnEnded", status: "completed" };
  if (turn.status === "interrupted") return { type: "TurnEnded", status: "cancelled" };
  const reason = String(turn.error && fields(turn.error).message || "Codex turn failed").slice(0, 65_536);
  return { type: "TurnEnded", status: "failed", reason, error: turnError(reason, turn.error) };
}

/** 0.177 起的异步提问，写在 Agent 消息里。 */
export function asksAsync(item: Fields) {
  return item.type === "agentMessage" && item.delivery === "async" && Array.isArray(item.questions) && item.questions.length > 0;
}

export function status(item: Fields, done: boolean): ItemStatus {
  if (!done) return "running";
  if (item.status === "interrupted" || item.status === "cancelled") return "cancelled";
  if (item.error || item.success === false || item.status === "failed" || item.status === "declined" ||
      typeof item.exitCode === "number" && item.exitCode !== 0) return "failed";
  return "completed";
}

export function command(id: string, item: Fields, state: ItemStatus, previous?: RuntimeTool): RuntimeTool {
  const text = String(item.command || previous?.command || "");
  const command = tool(id, text ? "execute" : "other", "exec_command", text || null, state);
  if (text) {
    command.command = text;
    if (item.cwd || previous?.cwd) command.cwd = String(item.cwd || previous?.cwd);
    command.output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : previous?.output ?? "";
    if (typeof item.exitCode === "number") command.exitCode = item.exitCode;
  }
  return command;
}

function edit(id: string, changes: unknown, state: ItemStatus): RuntimeTool {
  const files = Array.isArray(changes) ? changes : [];
  const content = new Map<string, DiffContent>();
  let kind: RuntimeTool["kind"] = "edit";
  for (const file of files) {
    if (!file?.path) continue;
    const path = file.kind?.move_path ?? file.kind?.movePath ?? file.path;
    if (files.length === 1 && file.kind?.type === "delete") kind = "delete";
    if (files.length === 1 && path !== file.path) kind = "move";
    const diff = unifiedDiff(path, String(file.diff ?? ""), file.kind?.type);
    const previous = content.get(path);
    if (previous) {
      previous.hunks.push(...diff.hunks);
      previous.additions += diff.additions;
      previous.deletions += diff.deletions;
      previous.truncated ||= diff.truncated;
    } else content.set(path, diff);
  }
  const item = tool(id, kind, "apply_patch", changes, state);
  item.content = [...content.values()];
  item.locations = [...content.values()].map(({ path, hunks }) => ({ path, line: hunks[0]?.newStart }));
  return item;
}

function dynamic(id: string, item: Fields, state: ItemStatus): RuntimeTool {
  const name = String(item.tool);
  const title = item.server ? `${item.server} / ${name}` : name;
  const call = tool(id, toolKind(name), title, item.arguments, state);
  const result = item.result && typeof item.result === "object" ? fields(item.result) : undefined;
  const args = item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments) ? fields(item.arguments) : {};
  if (typeof args.path === "string" && args.path) call.locations = [{ path: args.path }];
  if (["exec_command", "run_command", "shell", "bash"].includes(name) && typeof args.command === "string" && args.command) {
    Object.assign(call, { kind: "execute", command: args.command, output: "" });
    if (typeof args.cwd === "string" && args.cwd) call.cwd = args.cwd;
  }
  if (item.error || result?.isError) call.status = "failed";
  const error = item.error ? fields(item.error).message : undefined;
  call.content = blocks(error ?? result?.content ?? item.contentItems ?? item.result);
  const data = result?.structuredContent;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const structured = fields(data);
    if (Array.isArray(structured.changes)) call.content.push(...edit(id, structured.changes, state).content);
    else if (typeof structured.diff === "string" && structured.path) {
      call.content.push(unifiedDiff(String(structured.path), structured.diff));
    } else if (!call.content.length) call.content = blocks(JSON.stringify(data));
  }
  if (call.kind === "execute") {
    call.output = call.content.flatMap(block => block.type === "markdown" ? [block.text] : []).join("\n");
    call.content = call.content.filter(block => block.type !== "markdown");
  }
  return call;
}

function webSearch(id: string, item: Fields, state: ItemStatus): RuntimeTool {
  const { query, action } = item;
  const result = tool(id, "search", String(query || "Web search"), { query, action }, state);
  const links = Array.isArray(item.results) ? item.results : [];
  for (const link of [action, ...links]) {
    if (!link || typeof link !== "object") continue;
    const { url, title } = fields(link);
    result.content.push(...resource(url, "text/html", title));
  }
  if (typeof item.description === "string") result.content.push(...blocks(item.description));
  return result;
}

type Timing = Pick<UsageRequest, "durationMs" | "firstTokenMs">;

// tokenUsage 可能等到工具执行完才到。先在首个工具或审批开始时结算，末个结束后再起表。
export class CodexTiming {
  private current?: RequestTiming;
  private finished?: Timing;
  private readonly pending = new Set<string>();

  start() {
    this.current = new RequestTiming();
  }

  // 异步提问可能等用户很久；输出中收到的插话不打断计时。
  inputDelivered() {
    this.current?.restartBeforeOutput();
  }

  pause(id: string) {
    this.pending.add(id);
    // 起点未知也占住这次用量，免得它在工具结束后取走下一次的表。
    this.finished ??= this.current?.finish() ?? {};
    this.current = undefined;
  }

  resume(id: string) {
    if (this.pending.delete(id) && !this.pending.size) this.start();
  }

  observe({ method, params }: Incoming): Timing | undefined {
    if (method === "thread/tokenUsage/updated" && params.fresh) {
      if (this.finished) {
        const timing = this.finished;
        this.finished = undefined;
        return timing;
      }
      const timing = this.current?.finish();
      // 连续的模型请求之间不一定有工具。未结束的工具仍由 resume 起表。
      if (!this.pending.size) this.start();
      return timing;
    }
    if (["item/agentMessage/delta", "item/plan/delta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta"]
      .includes(method) && params.delta) this.current?.output();
    const item = method === "item/started" || method === "item/completed" ? object(params.item) : undefined;
    const type = string(item?.type) ?? "";
    if (method === "error" || method === "thread/compacted" || type === "contextCompaction") {
      this.current = undefined;
      this.finished = undefined;
      this.pending.clear();
    } else if (item && (type === "subAgentActivity" && item.kind === "started" ||
        ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "imageView",
          "collabAgentToolCall"].includes(type))) {
      const id = string(item.id);
      if (!id) {
        this.current = undefined;
        this.pending.clear();
      } else if (method === "item/started") {
        this.current?.output();
        this.pause(id);
      } else this.resume(id);
    } else if (method === "item/started" && ["agentMessage", "reasoning", "plan"].includes(type)) {
      this.current?.output();
    }
  }
}

export class CodexItems extends Items {
  private readonly sources = new Map<string, "summary" | "content">();
  private readonly outputBeforeCommand = new Map<string, string>();
  private hasChanges = false;
  private diff?: string;
  final?: string;
  task?: string;

  callbackTool(method: string, p: Fields) {
    const id = idOf(p.itemId);
    const existing = this.items.get(id);
    if (existing?.type === "tool") return existing;
    if (method === "item/commandExecution/requestApproval") return command(id, p, "pending");
    if (method === "item/fileChange/requestApproval") return edit(id, p.changes, "pending");
    if (method === "item/permissions/requestApproval") return tool(id, "other", "request_permissions", null, "pending");
    return tool(id, "other", "request_user_input", { questions: p.questions }, "pending");
  }

  *read({ method, params: p }: Incoming, timing?: Timing): Generator<RuntimeEvent> {
    const delta = typeof p.delta === "string" ? p.delta : "";
    switch (method) {
      case "item/agentMessage/delta":
      case "item/plan/delta":
        yield* this.text(idOf(p.itemId), method === "item/plan/delta" ? "plan" : "agentMessage", delta);
        break;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        if (!delta) break;
        const id = idOf(p.itemId);
        const source = method === "item/reasoning/textDelta" ? "content" : "summary";
        if (this.sources.has(id) && this.sources.get(id) !== source) break;
        this.sources.set(id, source);
        const index = (source === "summary" ? p.summaryIndex : p.contentIndex) ?? 0;
        yield* this.text(`${id}:${index}`, "reasoning", delta);
        break;
      }
      case "item/commandExecution/outputDelta": {
        const id = idOf(p.itemId);
        const call = this.items.get(id);
        if (call?.type === "tool" && call.kind === "execute") yield* this.output(call, delta);
        else this.outputBeforeCommand.set(id, (this.outputBeforeCommand.get(id) ?? "") + delta);
        break;
      }
      case "item/fileChange/patchUpdated":
        this.hasChanges ||= Array.isArray(p.changes) && p.changes.length > 0;
        yield this.put(edit(idOf(p.itemId), p.changes, "running"));
        break;
      case "turn/diff/updated":
        if (typeof p.diff === "string") this.diff = p.diff;
        break;
      case "turn/plan/updated": {
        const steps: PlanStep[] = Array.isArray(p.plan) ? p.plan.filter(row => row.step).map(row => ({
          text: row.step, status: row.status === "inProgress" ? "running" : row.status === "completed" ? "completed" : "pending",
        })) : [];
        const done = steps.length && steps.every(step => step.status === "completed");
        yield this.put({ type: "plan", id: "turn-plan", steps, status: done ? "completed" : "running",
          ...(typeof p.explanation === "string" ? { text: p.explanation } : {}) });
        break;
      }
      case "item/started":
      case "item/completed":
        yield* this.item(fields(p.item), method === "item/completed");
        break;
      case "thread/tokenUsage/updated": {
        const usage = fields(p.tokenUsage);
        const { inputTokens, outputTokens } = fields(usage.total);
        if (typeof inputTokens !== "number" || typeof outputTokens !== "number") break;
        const last = object(usage.last);
        const { totalTokens: used, inputTokens: input, cachedInputTokens: read, cacheWriteInputTokens: write } = last;
        const cached = [read, write].reduce<number>((sum, n) => sum + (typeof n === "number" ? n : 0), 0);
        const model = string(p.model);
        const limit = usage.modelContextWindow;
        yield { type: "UsageUpdated", route: this.route, inputTokens, outputTokens,
          ...(p.fresh && typeof input === "number" ? { request: { at: Date.now(), ...timing, ...(model && { model }),
            inputTokens: Math.max(0, input - cached), ...(typeof read === "number" && { cacheReadTokens: read }),
            ...(typeof write === "number" && { cacheWriteTokens: write }),
            ...(typeof last.outputTokens === "number" && { outputTokens: last.outputTokens }) } } : {}),
          ...(typeof used === "number" && used >= 0 ? { contextUsedTokens: used } : {}),
          ...(typeof p.compactAt === "number" && { contextAutoCompactTokens: p.compactAt }),
          ...(typeof limit === "number" && limit > 0 ? { contextLimitTokens: limit } : {}) };
        break;
      }
    }
  }

  *item(item: Fields, done: boolean, historical = false): Generator<RuntimeEvent> {
    const id = idOf(item.id);
    const before = this.items.get(id);
    const state = status(item, done);
    switch (item.type) {
      case "collabAgentToolCall":
        if (item.tool === "wait") yield this.put(tool(id, "other", "wait_agent", null, state));
        break;
      case "userMessage":
        // 带 clientId 的是 Tenon 送进去的回答，不是任务原文。
        if (!this.task && !item.clientId && Array.isArray(item.content) && item.content.every(block => block.type === "text")) {
          this.task = item.content.map(block => block.text).join("");
        }
        break;
      case "agentMessage":
      case "plan": {
        if (!historical && asksAsync(item)) break;
        if (before && !done) break;
        const text = typeof item.text === "string" ? item.text : before && "text" in before ? before.text ?? "" : "";
        if (item.type === "plan") yield this.put({ type: item.type, id, text, steps: [], status: state });
        else {
          if (done && (!item.phase || item.phase === "final_answer")) this.final = text;
          yield this.put({ type: item.type, id, text, status: state });
        }
        break;
      }
      case "reasoning": {
        const source = this.sources.get(id) ?? (Array.isArray(item.summary) && item.summary.some(Boolean) ? "summary" : "content");
        const parts = item[source];
        if (!Array.isArray(parts)) break;
        for (const [index, text] of parts.entries()) {
          if (typeof text !== "string" || !text) continue;
          this.sources.set(id, source);
          yield this.put({ type: "reasoning", id: `${id}:${index}`, text, status: state });
        }
        break;
      }
      case "commandExecution": {
        const previous = before?.type === "tool" ? before : undefined;
        const early = this.outputBeforeCommand.get(id);
        if (early && item.command) {
          const start = command(id, { ...item, aggregatedOutput: "" }, "running");
          yield this.put(start);
          yield* this.output(start, early);
          this.outputBeforeCommand.delete(id);
          if (!done) break;
          item = { ...item, aggregatedOutput: item.aggregatedOutput ?? early };
        }
        yield this.put(command(id, item, state, previous));
        break;
      }
      case "fileChange": {
        const changes = Array.isArray(item.changes) && item.changes.length ? item.changes :
          before?.type === "tool" ? before.rawInput : item.changes;
        this.hasChanges ||= Array.isArray(changes) && changes.length > 0;
        yield this.put(edit(id, changes, state));
        break;
      }
      case "mcpToolCall":
      case "dynamicToolCall":
        yield this.put(dynamic(id, item, state));
        break;
      case "webSearch":
        yield this.put(webSearch(id, item, state));
        break;
      case "imageView":
        yield this.put({ ...tool(id, "read", "image_view", item.path, state), locations: [{ path: idOf(item.path) }],
          // 导入时同一路径可能已被替换，不能给旧记录绑定现在的文件。
          ...(!historical && state === "completed" && { imageVersion: imageVersion(item.path) }) });
        break;
      case "contextCompaction":
        yield this.put({ type: "compaction", id, status: state });
        break;
    }
  }

  *finish(status: End["status"]): Generator<RuntimeEvent> {
    if (!this.hasChanges && this.diff) {
      const content = turnDiff(this.diff);
      if (content.length) yield this.put({ ...tool("turn-diff", "edit", "Turn diff", null, "completed"), content,
        locations: content.map(({ path }) => ({ path })) });
    }
    yield* super.finish(status);
  }
}
