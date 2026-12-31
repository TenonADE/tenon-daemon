import { randomUUID } from "node:crypto";
import type {
  EndStatus, QuestionAnswer, QuestionItem, Run, Session, SubagentItem, Turn, UserMessageItem,
} from "@tenonade/protocol";
import { turnError } from "../runtime/failure.js";
import type { RuntimeEvent, RuntimeTool } from "../runtime/driver.js";
import { fits } from "../storage/segments.js";
import type { NewEvent, Store } from "../storage/store.js";

type CloseTool = (id: string, completed: boolean) => void;
type Target = { sessionId: string; turnId: string; run: Run };
interface Child extends Target {
  parent: Target;
  card: SubagentItem;
  ended?: boolean;
  watch?: AbortController;
}

export function startTurn(turn: Turn, attachments?: UserMessageItem["attachments"], itemId = randomUUID(),
  answersTo?: UserMessageItem["answersTo"], origin?: UserMessageItem["origin"], referenceTitles?: UserMessageItem["referenceTitles"]): NewEvent[] {
  return [{ type: "TurnStarted", turn }, { type: "ItemAdded", item: {
    type: "userMessage", id: itemId, turnId: turn.id, status: "completed", text: turn.text, ...(answersTo && { answersTo }),
    ...(origin && { origin }), ...(turn.references && { references: turn.references }),
    ...(referenceTitles && { referenceTitles }),
    ...(turn.resourceReferences && { resourceReferences: turn.resourceReferences }),
    ...(turn.remoteReferences && { remoteReferences: turn.remoteReferences }), ...(turn.partners && { partners: turn.partners }),
    ...(turn.replyFrom && { replyFrom: turn.replyFrom }),
    ...(attachments && { attachments }),
  } }];
}

// 每个根轮次只认已经登记的原生子路由，未知子事件绝不能落到主线。
export class Timeline {
  private readonly root: Target;
  private readonly children = new Map<string, Child>();
  private readonly protectedTools = new Set<string>();
  private readonly secrets = new Set<string>();

  constructor(private readonly store: Store, run: Run, private readonly turn: Turn, private readonly shutdown: AbortSignal,
    private readonly watching: Set<Promise<void>>) {
    this.root = { sessionId: run.sessionId, turnId: turn.id, run };
  }

  target(route?: string): Target {
    if (route === undefined) return this.root;
    const child = this.children.get(route);
    if (!child || child.ended) throw new Error("Unknown subagent route");
    return child;
  }

  itemId(route: string | undefined, key: string) {
    return this.target(route).turnId + ":" + key;
  }

  protect(item: QuestionItem, answer: QuestionAnswer, native?: QuestionAnswer["mcpContent"]) {
    this.protectedTools.add(item.parentItemId);
    const protect = (value: unknown) => {
      // 原工具始终屏蔽回显。全轮子串替换只匹配至少 8 个码点的字符串，避免误伤正文里的数字和路径。
      if (typeof value !== "string" || [...value].length < 8) return;
      this.secrets.add(value);
      this.secrets.add(JSON.stringify(value).slice(1, -1));
    };
    protect(answer.text);
    if (!item.elicitation) {
      for (const option of item.options) if (answer.selected.includes(option.id)) protect(option.label);
    }
    for (const value of Object.values(native ?? answer.mcpContent ?? {})) {
      if (Array.isArray(value)) value.forEach(protect);
      else protect(value);
    }
  }

  sensitive(item: { prompt: string; parentItemId: string }, tool: unknown) {
    if (this.protectedTools.has(item.parentItemId)) return true;
    const source = JSON.stringify([item.prompt, tool]);
    return [...this.secrets].some(secret => source.includes(secret));
  }

  // 仅在本轮内过滤原生回显。不能按增量单独替换，密文可能恰好跨帧。
  redact<T>(value: T): T {
    if (!this.secrets.size || value === undefined) return value;
    return JSON.parse(JSON.stringify(value, (key, field) => {
      if (key === "rawInput") {
        const raw = JSON.stringify(field) ?? "";
        for (const secret of this.secrets) if (raw.includes(secret)) return null;
      }
      if (typeof field !== "string" || /^(type|status|kind|id|turnId|parentItemId|childSessionId|decision|decidedBy|runId|field|endStatus|serverName|mcpServerName)$/.test(key)) {
        return field;
      }
      for (const secret of this.secrets) field = field.replaceAll(secret, "[redacted]");
      return field;
    }));
  }

  accept(event: Exclude<RuntimeEvent, { type: "TurnEnded" }>, closeTool: CloseTool) {
    const { route } = event;
    const { sessionId, turnId, run } = this.target(route);
    switch (event.type) {
      case "ChildStarted": return this.startChild(event, closeTool);
      case "ChildEnded": return this.endChild(event);
      case "UsageUpdated":
        this.usage(event, sessionId, run.id);
        break;
      case "ItemDelta":
        if (!this.secrets.size) this.store.commit(sessionId, [{ ...event, itemId: this.itemId(route, event.itemId) }]);
        break;
      case "ItemAdded":
      case "ItemUpdated": {
        const { item } = event;
        if (!["tool", "reasoning", "agentMessage", "plan", "error", "notice", "compaction"].includes(item.type)) {
          throw new Error("Invalid runtime item");
        }
        const id = this.itemId(route, item.id);
        const before = this.store.item(sessionId, id);
        if (item.type === "tool" && !["pending", "running"].includes(item.status)) closeTool(id, item.status === "completed");
        // canUseTool / requestApproval 先到时，工具可能已随请求写入。
        const type = before ? "ItemUpdated" : "ItemAdded";
        const next = { ...item, id, turnId,
          ...(item.parentItemId ? { parentItemId: this.itemId(route, item.parentItemId) } : {}) };
        if (before?.type === "tool" && next.type === "tool" && this.protectedTools.has(id)) {
          next.rawInput = before.rawInput;
          next.content = [];
          if (next.kind === "execute") next.output = "";
        }
        this.store.commit(sessionId, [this.redact({ type, item: next })]);
        if (!before && item.type === "tool") this.toolAdded(route);
        break;
      }
      default: throw new Error("Invalid runtime event");
    }
  }

  // 工具也可能由审批或提问先建，只有首次落库才计数。
  toolAdded(route?: string) {
    if (route === undefined) return;
    const { parent, card } = this.children.get(route)!;
    card.toolCount = (card.toolCount ?? 0) + 1;
    this.store.commit(parent.sessionId, [{ type: "ItemUpdated", item: { ...card } }]);
  }

  // 保留时长只在写缓存时报告，没有写入的请求沿用同一原生会话上次的值。
  private usage(event: Extract<RuntimeEvent, { type: "UsageUpdated" }>, sessionId: string, runId: string) {
    const last = this.store.usage(sessionId);
    const cacheTtlSeconds = event.cacheTtlSeconds ?? last?.cacheTtlSeconds;
    const lastRequestAt = event.request && !event.request.subagent ? event.request.at : last?.lastRequestAt;
    this.store.commit(sessionId, [{ ...event, runId, ...(cacheTtlSeconds !== undefined && { cacheTtlSeconds }),
      ...(lastRequestAt !== undefined && { lastRequestAt }) }]);
  }

  backgroundTool(tool: RuntimeTool) {
    const id = this.itemId(undefined, tool.id);
    this.store.backgroundTools.add(id);
    return (item: RuntimeTool) => {
      this.store.backgroundTools.delete(id);
      this.accept({ type: "ItemUpdated", item }, () => {});
    };
  }

  private startChild(event: Extract<RuntimeEvent, { type: "ChildStarted" }>, closeTool: CloseTool) {
    if (this.children.has(event.id)) return;
    const parent = this.target(event.route);
    const { projectId, runtimeId, remote, workspace } = this.store.session(parent.sessionId);
    const id = randomUUID();
    const parentItemId = this.itemId(event.route, "child:" + event.id);
    const session: Session = {
      type: "Session", kind: "subagent", readOnly: true, canDelegate: false, id, projectId, runtimeId, config: this.turn.config,
      parentSessionId: parent.sessionId, parentItemId, remote, workspace,
    };
    const run: Run = {
      type: "Run", id: randomUUID(), runtimeId, sessionId: id, status: "running",
      peerId: parent.run.peerId, nativeSessionId: event.nativeSessionId ?? parent.run.nativeSessionId,
    };
    const task = this.redact(event.task ?? "");
    const card: SubagentItem = {
      type: "subagent", id: parentItemId, turnId: parent.turnId, childSessionId: id,
      task: task || "Original subtask text pending", ...(!task && { taskPending: true }),
      status: "running", agentName: this.redact(event.agentName), toolCount: 0,
    };
    const turn: Turn = {
      type: "Turn", id: randomUUID(), runId: run.id, status: "running", config: session.config, text: task,
    };
    const drafts: NewEvent[] = [{ type: "SessionCreated", session }, { type: "RunStarted", run }];
    // 原生子轮次不再执行输入。没有原文或输入超帧时仅指向父条目，不伪造用户消息。
    if (task && fits(id, { type: "TurnStarted", turn: { ...turn, startedAt: Date.now() } })) drafts.push(...startTurn(turn));
    else drafts.push({ type: "TurnStarted", turn: { ...turn, text: "tenon:item:" + parentItemId } });
    this.store.commitBatch([
      { sessionId: id, drafts },
      { sessionId: parent.sessionId, drafts: [{ type: "ItemAdded", item: { ...card } }] },
    ]);
    const child: Child = { sessionId: id, turnId: turn.id, run, parent, card };
    this.children.set(event.id, child);
    if (event.watch) {
      child.watch = new AbortController();
      const signal = AbortSignal.any([this.shutdown, child.watch.signal]);
      const job = this.observe(event.id, event.watch(signal), signal, closeTool).finally(() => this.watching.delete(job));
      this.watching.add(job);
    }
  }

  // 后台观察只接受本人路由的只读事件。原生任务结束和父轮结束可以先后任意到达。
  private async observe(id: string, stream: AsyncIterable<RuntimeEvent>, signal: AbortSignal, closeTool: CloseTool) {
    try {
      for await (const event of stream) {
        if (signal.aborted) break;
        if (event.type === "ChildEnded" && event.id === id) return this.endChild(event);
        if (event.type === "TurnEnded" || event.type === "ChildStarted" || event.type === "ChildEnded" || event.route !== id) {
          throw new Error("Invalid background child event");
        }
        this.accept(event, closeTool);
      }
    } catch { /* 原生记录缺失或观察中断，只结束这张卡片。 */ }
    this.endChild({ type: "ChildEnded", id, status: "failed", reason: "Incomplete background subtask result" });
  }

  private endChild(event: Extract<RuntimeEvent, { type: "ChildEnded" }>) {
    const child = this.children.get(event.id);
    if (!child || child.ended) return;
    const { card, sessionId, parent, turnId, run } = child;
    const task = event.task || (card.taskPending ? "" : card.task);
    const missingResult = event.status === "completed" && event.result === undefined;
    const missing = missingResult ? `Original subtask ${task ? "result" : "text and result"} unavailable in native history` :
      !task ? "Original subtask text unavailable in native history" : undefined;
    const status = missingResult || (!task && event.status !== "completed") ? "failed" : event.status;
    const reason = this.redact(status === "failed" ? missing ?? event.reason : event.reason);
    const item = this.redact({ ...card, taskPending: undefined, task, status, reason: missing ?? reason, result: event.result,
      agentName: event.agentName ?? card.agentName, durationMs: event.durationMs, toolCount: this.store.toolCount(sessionId) });
    // 空任务不能开启 running 增量流，超帧时仅卡片缺结果，子会话保留实际终态。
    if (!task && !fits(parent.sessionId, { type: "ItemUpdated", item: { ...item, startedAt: Date.now(), endedAt: Date.now() } })) {
      item.status = "failed";
      item.reason += "; result too long, see the child session";
      delete item.result;
    }
    this.store.commitBatch([
      { sessionId, drafts: [{ type: "TurnEnded", turnId, status, reason, error: status === "failed" ? turnError(reason ?? "") : undefined },
        { type: "RunEnded", runId: run.id, status, reason }] },
      { sessionId: parent.sessionId, drafts: [{ type: "ItemUpdated", item }] },
    ]);
    child.ended = true;
    child.watch?.abort();
  }

  childSessionId(route: string) { return this.children.get(route)?.sessionId; }

  *backgroundChildren() {
    for (const [route, child] of this.children) {
      if (child.watch && !child.ended) yield { route, sessionId: child.sessionId, signal: child.watch.signal };
    }
  }

  close(status: EndStatus) {
    for (const [id, child] of [...this.children].reverse()) {
      if (status === "completed" && child.watch) continue;
      if (!child.ended) this.endChild({
        type: "ChildEnded", id, status: status === "cancelled" ? status : "failed", reason: "Native subtask returned an incomplete result",
      });
    }
  }
}
