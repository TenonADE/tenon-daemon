import { randomUUID } from "node:crypto";
import {
  canRespondToItem, unattendedDecision, type AnswerQuestion, type ApprovalDecision, type ApprovalItem,
  type DecideApproval, type QuestionAnswer, type QuestionItem, type Request, type Runtime,
} from "@tenonade/protocol";
import type { Approval, Question, RuntimeEvent, RuntimeSession, TurnCallbacks } from "../runtime/driver.js";
import { requireCapability } from "../runtime/registry.js";
import type { NewEvent, Store } from "../storage/store.js";
import { Attention } from "./attention.js";
import { fail } from "./errors.js";
import type { Timeline } from "./timeline.js";

type Pending = {
  sessionId: string;
  route?: string;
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
  private readonly attention?: Attention;

  constructor(
    private readonly store: Store,
    private readonly timeline: Timeline,
    runtime: Runtime,
    native: RuntimeSession,
    private readonly waiting?: (value: boolean) => void,
  ) {
    const inbound = store.remote.byChild(timeline.target().sessionId);
    if (inbound) this.attention = new Attention(store, timeline, inbound.delegation, this.pending);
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
          turnId, message: "UnsupportedElicitation：无法安全表示该原生请求，已拒绝。", retryable: false } }]);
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
    this.attention?.ask(item);
    // 原生子任务与本轮共享所属可写会话的开关。提问（含 MCP 表单和 URL）始终交给用户。
    if (item.type === "approval" && this.store.session(this.timeline.target().sessionId).unattended) {
      this.approve(sessionId, item);
    }
    if (this.pending.has(id)) this.changed(true);
    return pending.promise;
  }

  private changed(added = false) {
    if (this.attention) this.attention.sync();
    else if (this.pending.size === (added ? 1 : 0)) this.waiting?.(added);
  }

  observe(event: Exclude<RuntimeEvent, { type: "TurnEnded" }>) {
    if (event.type === "ChildEnded") {
      for (const [id, pending] of this.pending) if (pending.route === event.id) this.expire(id);
    }
    this.attention?.observe(event);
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

  answer(command: DecideApproval | AnswerQuestion, request?: Request) {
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
        decidedBy: request ? "user" : "unattended" } });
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
    if (item.type === "question" && (item.secret || this.attention) && command.type === "AnswerQuestion") {
      const { mcpContent } = command.answer;
      const native = mcpContent && pending.decodeContent?.(mcpContent);
      if (item.secret) this.timeline.protect(item, command.answer, native);
      this.attention?.answer(item, command.answer, native);
    }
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
    this.attention?.close();
  }
}
