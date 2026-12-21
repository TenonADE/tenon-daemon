import { randomUUID } from "node:crypto";
import {
  canRespondToItem, unattendedDecision, type AnswerQuestion, type ApprovalDecision, type ApprovalItem,
  type DecideApproval, type QuestionAnswer, type QuestionItem, type Request, type Runtime, type SessionPlugin,
} from "@tenonade/protocol";
import type { ApprovalReviewResult } from "@tenonade/protocol/plugin-rpc";
import type { PluginHost } from "../plugins/host.js";
import type { Approval, Question, RuntimeEvent, RuntimeSession, TurnCallbacks } from "../runtime/driver.js";
import { requireCapability } from "../runtime/registry.js";
import type { NewEvent, Store } from "../storage/store.js";
import { ReceiptFilter } from "./receipt-filter.js";
import { fail } from "./errors.js";
import type { Timeline } from "./timeline.js";

type Pending = {
  sessionId: string;
  route?: string;
  review?: { rootSessionId: string; pluginId: string; controller: AbortController };
  item: ApprovalItem | QuestionItem;
  validate?: Question["validate"];
  decodeContent?: Question["decodeContent"];
  synthetic?: boolean;
  resolve: (value: QuestionAnswer | ApprovalDecision) => void;
  reject: (reason: unknown) => void;
  dispose: () => void;
};

export class Dialogs {
  private readonly controller = new AbortController();
  private readonly pending = new Map<string, Pending>();
  readonly callbacks: TurnCallbacks;
  private readonly filter?: ReceiptFilter;

  constructor(
    private readonly store: Store,
    private readonly timeline: Timeline,
    runtime: Runtime,
    native: RuntimeSession,
    private readonly plugins: PluginHost,
    private readonly waiting?: (value: boolean) => void,
  ) {
    const { sessionId, turnId } = timeline.target();
    if (store.session(sessionId).delegatedFrom?.peerId) this.filter = new ReceiptFilter(store, turnId);
    this.callbacks = {
      signal: this.controller.signal,
      forkPoint: (nativeId, item) => {
        this.controller.signal.throwIfAborted();
        this.store.work.savePoint(this.timeline.target().turnId, nativeId,
          item && item !== "input" ? { id: this.timeline.itemId(undefined, item.id) } : item);
      },
      requestPermission: async input => {
        requireCapability(runtime, "permissionRequest", native);
        return this.ask(input) as Promise<ApprovalDecision>;
      },
      planModeExited: permissionMode => {
        this.controller.signal.throwIfAborted();
        this.store.exitPlanMode(this.timeline.target().sessionId, permissionMode);
      },
      unsupportedElicitation: route => {
        const { sessionId, turnId } = this.timeline.target(route);
        this.store.commit(sessionId, [{ type: "ItemAdded", item: { type: "error", status: "failed", id: randomUUID(),
          turnId, message: "UnsupportedElicitation: Declined a native request that could not be represented safely.", retryable: false } }]);
      },
      askQuestion: async input => this.ask(input) as Promise<QuestionAnswer>,
    };
  }

  private ask(input: Approval | Question) {
    const { signal, route, tool, prompt } = input;
    this.controller.signal.throwIfAborted();
    signal?.throwIfAborted();
    const { sessionId, turnId } = this.timeline.target(route);
    const parentItemId = this.timeline.itemId(route, tool.id);
    const secret = "secret" in input && input.secret;
    const id = sessionId + (secret ? ":secret:" : ":") + randomUUID();
    const base = { id, turnId, prompt, parentItemId, status: "pending" as const };
    const item: ApprovalItem | QuestionItem = "secret" in input
      ? { ...base, type: "question", options: input.options, secret, multiSelect: input.multiSelect,
          allowFreeText: input.allowFreeText, elicitation: input.elicitation }
      : { ...base, type: "approval", options: input.options, mcpServerName: input.mcpServerName };
    const drafts: NewEvent[] = [];
    const existing = this.store.item(sessionId, parentItemId);
    if (!existing) {
      drafts.push({ type: "ItemAdded", item: { ...tool, id: parentItemId, turnId, status: "pending" } });
    } else if (existing.type !== "tool" || !["pending", "running"].includes(existing.status)) {
      fail("NotPending", "Tool is not active");
    }
    if ("plan" in input && input.plan) {
      const id = this.timeline.itemId(route, input.plan.id);
      if (!this.store.item(sessionId, id)) {
        drafts.push({ type: "ItemAdded", item: { ...input.plan, id, parentItemId, turnId } });
      }
    }
    drafts.push({ type: "ItemAdded", item });
    this.store.commit(sessionId, drafts.map(draft => this.timeline.redact(draft)));
    const pending = Promise.withResolvers<QuestionAnswer | ApprovalDecision>();
    const expire = () => this.expire(id);
    signal?.addEventListener("abort", expire, { once: true });
    this.pending.set(id, { ...pending, sessionId, route, item, synthetic: input.synthetic,
      validate: "secret" in input ? input.validate : undefined, decodeContent: "secret" in input ? input.decodeContent : undefined,
      dispose: () => signal?.removeEventListener("abort", expire) });
    // 原生子任务与本轮共享所属可写会话的开关。提问（含 MCP 表单和 URL）始终交给用户。
    if (item.type === "approval") {
      const owner = this.store.session(this.timeline.target().sessionId);
      if (owner.unattended) this.approve(sessionId, item);
      else if (owner.delegatedFrom && item.options.includes("allowOnce")) {
        const root = this.store.session(this.store.delegationPath(owner)[0]!);
        const reviewer = this.plugins.reviewer(root);
        if (reviewer) void this.review(this.pending.get(id)!, item, root.id, reviewer);
      }
    }
    if (this.pending.has(id)) this.changed(true);
    return pending.promise;
  }

  private async review(pending: Pending, item: ApprovalItem, rootSessionId: string, pluginId: string) {
    const { sessionId } = pending;
    const controller = new AbortController();
    pending.review = { rootSessionId, pluginId, controller };
    const approval = this.timeline.redact({ ...item, status: "pending" as const, reviewingPlugin: pluginId });
    try {
      this.store.commit(sessionId, [{ type: "ItemUpdated", item: approval }]);
      const tool = this.store.item(sessionId, item.parentItemId);
      const { rpc } = this.plugins.running(pluginId);
      const result = await rpc.request({ method: "approval.review", params: {
        rootSessionId, sessionId, approval, tool: tool?.type === "tool" ? tool : undefined,
      } }, controller.signal) as ApprovalReviewResult;
      if (controller.signal.aborted || result.decision !== "allowOnce" || !result.reason) return;
      if (this.plugins.running(pluginId).rpc !== rpc || this.plugins.reviewer(this.store.session(rootSessionId)) !== pluginId) return;
      this.answer({ type: "DecideApproval", sessionId, approvalId: item.id, decision: "allowOnce" },
        undefined, { pluginId, reason: result.reason });
    } catch {
      // 插件退出、响应无效或撤销时保留人工审批。
    } finally {
      if (pending.review && this.pending.has(item.id)) this.clearReview(pending);
    }
  }

  private clearReview(pending: Pending) {
    pending.review?.controller.abort();
    pending.review = undefined;
    const { sessionId, item } = pending;
    if (this.store.item(sessionId, item.id)?.status === "pending") {
      this.store.commit(sessionId, [this.timeline.redact({ type: "ItemUpdated", item })]);
    }
  }

  cancelReviews(rootSessionId?: string, keep?: SessionPlugin[]) {
    for (const pending of this.pending.values()) {
      const review = pending.review;
      if (!review || (rootSessionId && review.rootSessionId !== rootSessionId)) continue;
      if (!keep?.some(p => p.pluginId === review.pluginId && p.autoApprove)) this.clearReview(pending);
    }
  }

  private changed(added = false) {
    if (this.pending.size === (added ? 1 : 0)) this.waiting?.(added);
  }

  observe(event: Exclude<RuntimeEvent, { type: "TurnEnded" }>) {
    if (event.type === "ChildEnded") {
      for (const [id, pending] of this.pending) if (pending.route === event.id) this.expire(id);
    }
  }

  private approve(sessionId: string, item: ApprovalItem) {
    const decision = unattendedDecision(item.options);
    if (decision) this.answer({ type: "DecideApproval", sessionId, approvalId: item.id, decision });
  }

  approvePending() {
    for (const { sessionId, item } of this.pending.values()) {
      if (item.type === "approval") this.approve(sessionId, item);
    }
  }

  answer(command: DecideApproval | AnswerQuestion, request?: Request, decidedByPlugin?: ApprovalItem["decidedByPlugin"]) {
    const id = command.type === "DecideApproval" ? command.approvalId : command.questionId;
    const pending = this.pending.get(id);
    const { sessionId } = command;
    if (!pending || pending.sessionId !== sessionId) fail("NotPending", "Request is not pending");
    const { item } = pending;
    if (!canRespondToItem(item, command) || command.type === "AnswerQuestion" && pending.validate && !pending.validate(command.answer)) {
      fail("InvalidAnswer", "Answer is not offered by this request");
    }
    const result = { type: "Ok" } as const;
    const drafts: NewEvent[] = [];
    if (command.type === "DecideApproval" && item.type === "approval") {
      drafts.push({ type: "ItemUpdated", item: { ...item, status: "answered", decision: command.decision,
        decidedBy: decidedByPlugin ? "plugin" : request ? "user" : "unattended", decidedByPlugin } });
    } else if (command.type === "AnswerQuestion" && item.type === "question") {
      drafts.push({ type: "ItemUpdated", item: { ...item, status: "answered",
        ...(item.secret ? {} : { answer: command.answer }) } });
    }
    const tool = this.store.item(sessionId, item.parentItemId);
    if (pending.synthetic && tool?.type === "tool") {
      const accepted = command.type === "AnswerQuestion" ? command.answer.selected[0] === "accept" : command.decision.startsWith("allow");
      drafts.push({ type: "ItemUpdated", item: { ...tool, status: accepted ? "completed" : "cancelled" } });
    } else if (tool?.type === "tool" && tool.status === "pending" &&
        (command.type === "AnswerQuestion" || command.decision.startsWith("allow"))) {
      drafts.push({ type: "ItemUpdated", item: { ...tool, status: "running" } });
    }
    this.store.commit(sessionId, drafts.map(draft => this.timeline.redact(draft)), request && { request, result });
    if (item.type === "question" && item.secret && command.type === "AnswerQuestion") {
      const { mcpContent } = command.answer;
      const native = mcpContent && pending.decodeContent?.(mcpContent);
      this.timeline.protect(item, command.answer, native);
      this.filter?.protectAnswer(item, command.answer, native);
    }
    pending.review?.controller.abort();
    pending.dispose();
    this.pending.delete(id);
    this.changed();
    pending.resolve(command.type === "DecideApproval" ? command.decision : command.answer);
    return result;
  }

  private expire(id: string) {
    const pending = this.pending.get(id);
    if (!pending) return;
    const { sessionId, item } = pending;
    this.pending.delete(id);
    pending.review?.controller.abort();
    pending.dispose();
    if (this.store.item(sessionId, id)?.status === "pending") {
      this.store.commit(sessionId, [this.timeline.redact({ type: "ItemUpdated", item: { ...item, status: "expired" } })]);
    }
    this.changed();
    pending.reject(new Error("Request expired"));
  }

  closeTool(parentItemId: string) {
    for (const [id, { item }] of this.pending) if (item.parentItemId === parentItemId) this.expire(id);
  }

  close() {
    this.controller.abort();
    for (const id of this.pending.keys()) this.expire(id);
  }
}
