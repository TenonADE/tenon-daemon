import { randomUUID } from "node:crypto";
import {
  canRespondToItem, unattendedDecision, type AnswerDevice, type AnswerQuestion, type ApprovalDecision, type ApprovalItem,
  type DecideAgentApproval, type DecideRemoteApproval, type DecideApproval, type QuestionAnswer, type QuestionItem, type RemoteQuestionSkip, type Request, type Runtime,
} from "@tenonade/protocol";
import type { Approval, Question, RuntimeEvent, RuntimeSession, TurnCallbacks } from "../runtime/driver.js";
import { response } from "../runtime/items.js";
import { toolDiffs } from "../runtime/diff.js";
import { requireCapability } from "../runtime/registry.js";
import type { NewEvent, Store } from "../storage/store.js";
import { approvalFields, type Approvals } from "./approvals.js";
import { ReceiptFilter } from "./receipt-filter.js";
import { fail } from "./errors.js";
import type { LiveRun } from "./runs.js";
import type { Timeline } from "./timeline.js";

type Pending = {
  sessionId: string;
  route?: string;
  item: ApprovalItem | QuestionItem;
  review?: () => void;
  remote?: ReturnType<typeof approvalFields>;
  answerDelivery?: Question["answerDelivery"];
  steering?: boolean;
  validate?: Question["validate"];
  decodeContent?: Question["decodeContent"];
  synthetic?: boolean;
  /** 退出计划模式。开着自动批准时不代批，也不交给上级，等用户看过计划。 */
  plan?: boolean;
  resolve: (value: QuestionAnswer | RemoteQuestionSkip | ApprovalDecision) => void;
  reject: (reason: unknown) => void;
  dispose: () => void;
};

export class Dialogs {
  private finished = false;
  private readonly controller = new AbortController();
  private readonly pending = new Map<string, Pending>();
  private readonly submitted = new Map<string, {
    sessionId: string; item: QuestionItem; answeredOn?: AnswerDevice; request?: Request;
    receipt?: PromiseWithResolvers<void>; collected?: string; skipped?: boolean;
  }>();
  readonly callbacks: TurnCallbacks;
  private readonly filter?: ReceiptFilter;

  constructor(
    private readonly store: Store,
    private readonly timeline: Timeline,
    runtime: Runtime,
    native: RuntimeSession,
    private readonly approvals: Approvals,
    private readonly waiting?: (value: boolean) => void,
    /** 本轮是上级派来的活时，不把提问交给用户，直接回这句话。 */
    private readonly redirect?: () => string | undefined,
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
      askQuestion: async input => this.ask(input) as Promise<QuestionAnswer | RemoteQuestionSkip>,
    };
  }

  private ask(input: Approval | Question) {
    const { signal, route, tool, prompt } = input;
    this.controller.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (this.finished && !route) fail("NotPending", "Parent turn ended");
    if ("secret" in input && !input.secret && !input.elicitation && input.allowFreeText) {
      const text = this.redirect?.();
      if (text) return Promise.resolve({ selected: [], text });
    }
    const { sessionId, turnId } = this.timeline.target(route);
    const parentItemId = this.timeline.itemId(route, tool.id);
    const secret = "secret" in input && input.secret;
    const id = sessionId + (secret ? ":secret:" : ":") + randomUUID();
    const base = { id, turnId, prompt, parentItemId, status: "pending" as const };
    const item: ApprovalItem | QuestionItem = "secret" in input
      ? { ...base, type: "question", options: input.options, secret, multiSelect: input.multiSelect,
          allowFreeText: input.allowFreeText, elicitation: input.elicitation,
          canSkip: input.canSkip && !secret && !input.elicitation || undefined }
      : { ...base, type: "approval", options: input.options, mcpServerName: input.mcpServerName, grant: input.grant,
          diffs: input.diffs ?? toolDiffs(tool) };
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
    if (!existing) this.timeline.toolAdded(route);
    const pending = Promise.withResolvers<QuestionAnswer | RemoteQuestionSkip | ApprovalDecision>();
    const expire = () => this.expire(id);
    signal?.addEventListener("abort", expire, { once: true });
    this.pending.set(id, { ...pending, sessionId, route, item, synthetic: input.synthetic, plan: "plan" in input && !!input.plan,
      answerDelivery: "secret" in input ? input.answerDelivery : undefined,
      validate: "secret" in input ? input.validate : undefined, decodeContent: "secret" in input ? input.decodeContent : undefined,
      dispose: () => signal?.removeEventListener("abort", expire) });
    // 原生子任务与本轮共享所属可写会话的开关。提问（含 MCP 表单和 URL）始终交给用户。
    if (item.type === "approval") {
      const owner = this.store.session(this.timeline.target().sessionId);
      if (owner.unattended) {
        if (!this.pending.get(id)!.plan) this.approve(sessionId, item);
      } else if (owner.id === sessionId && owner.delegatedFrom && item.options.includes("allowOnce")) {
        const parent = this.store.item(sessionId, parentItemId);
        if (parent?.type === "tool") {
          const secret = this.timeline.sensitive(item, tool) || !!this.filter?.sensitive([item.prompt, tool, parent.rawInput]);
          const fields = approvalFields(this.timeline.redact(item), parent, secret);
          if (owner.delegatedFrom.peerId) this.pending.get(id)!.remote = fields;
          else if (fields.approval) {
            const review = this.approvals.offer(owner, id, fields.approval);
            if (review) {
              this.pending.get(id)!.review = review.close;
              this.store.commit(sessionId, [this.timeline.redact({ type: "ItemUpdated", item: { ...item, reviewingSession: review.parentId } })]);
            }
          }
        }
      }
    }
    if (this.pending.has(id)) this.changed(true);
    return pending.promise;
  }

  /** 正停在审批或提问上。 */
  get blocked() {
    return this.pending.size > 0;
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
    for (const { sessionId, item, plan } of this.pending.values()) {
      if (item.type !== "approval") continue;
      if (plan) this.escalate(item.id);
      else this.approve(sessionId, item);
    }
  }

  remoteFields(id: string) {
    return this.pending.get(id)?.remote;
  }

  escalate(id: string) {
    const pending = this.pending.get(id);
    if (pending?.remote?.agentReviewable) {
      pending.remote = undefined;
      this.store.remote.change(pending.sessionId, {});
      return;
    }
    if (!pending?.review) return;
    pending.review();
    pending.review = undefined;
    this.store.commit(pending.sessionId, [this.timeline.redact({ type: "ItemUpdated", item: pending.item })]);
  }

  decide(sessionId: string, command: DecideAgentApproval | DecideRemoteApproval) {
    const { decision, reason, approvalId } = command;
    const pending = this.pending.get(approvalId);
    if (!pending || pending.item.type !== "approval" ||
        !(command.type === "DecideRemoteApproval" ? pending.remote?.agentReviewable : pending.review)) {
      fail("NotPending", "No active approval");
    }
    const current = this.store.item(pending.sessionId, approvalId);
    if (current?.type !== "approval" || current.status !== "pending" || !current.options.includes("allowOnce")) {
      fail("NotPending", "Approval expired");
    }
    if (command.type === "DecideAgentApproval" && current.reviewingSession !== sessionId) {
      fail("PermissionDenied", "Approval belongs to another session");
    }
    if (decision === "escalate") {
      this.escalate(approvalId);
      return { type: "Ok" as const };
    }
    if (!reason?.trim()) fail("InvalidArguments", "Approval requires a reason");
    return this.answer({ type: "DecideApproval", sessionId: pending.sessionId, approvalId, decision },
      undefined, { sessionId, reason });
  }

  answer(command: DecideApproval | AnswerQuestion, request?: Request, decidedByAgent?: ApprovalItem["decidedByAgent"],
    answeredOn?: AnswerDevice) {
    const id = command.type === "DecideApproval" ? command.approvalId : command.questionId;
    const pending = this.pending.get(id);
    const { sessionId } = command;
    if (!pending || pending.sessionId !== sessionId) fail("NotPending", "Request is not pending");
    const { item } = pending;
    if (pending.steering) fail("SessionBusy", "A message is already handling this question");
    if (!canRespondToItem(item, command) || command.type === "AnswerQuestion" && pending.validate && !pending.validate(command.answer)) {
      fail("InvalidAnswer", "Answer is not offered by this request");
    }
    const result = { type: "Ok" } as const;
    const drafts: NewEvent[] = [];
    let staged: QuestionItem | undefined;
    if (command.type === "DecideApproval" && item.type === "approval") {
      drafts.push({ type: "ItemUpdated", item: { ...item, status: "answered", decision: command.decision,
        decidedBy: decidedByAgent ? "agent" : request ? "user" : "unattended", decidedByAgent, answeredOn } });
    } else if (command.type === "AnswerQuestion" && item.type === "question") {
      if (pending.answerDelivery) {
        staged = { ...item, submission: item.secret ? {} : { answer: command.answer } };
        drafts.push({ type: "ItemUpdated", item: staged });
      } else drafts.push({ type: "ItemUpdated", item: { ...item, status: "answered", answeredOn,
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
    const receipt = pending.answerDelivery === "steer" ? Promise.withResolvers<void>() : undefined;
    this.store.commit(sessionId, drafts.map(draft => this.timeline.redact(draft)), !receipt && request ? { request, result } : undefined);
    if (staged && command.type === "AnswerQuestion") {
      const collected = pending.answerDelivery === "collect" ? response(staged.options, command.answer).join(", ") : undefined;
      this.submitted.set(id, { sessionId, item: staged, answeredOn, receipt, request: receipt ? request : undefined, collected });
    }
    if (item.type === "question" && item.secret && command.type === "AnswerQuestion") {
      const { mcpContent } = command.answer;
      const native = mcpContent && pending.decodeContent?.(mcpContent);
      this.timeline.protect(item, command.answer, native);
      this.filter?.protectAnswer(item, command.answer, native);
    }
    pending.review?.();
    pending.dispose();
    this.pending.delete(id);
    this.changed();
    pending.resolve(command.type === "DecideApproval" ? command.decision : command.answer);
    if (receipt) return receipt.promise.then(() => result, () => fail("SteerUnconfirmed", "Answer delivery not confirmed"));
    return result;
  }

  /** 只占用发送时看到的本会话问题。阻塞式问题在输入入队后释放，异步的要等回显。 */
  async steer(sessionId: string, ids: string[], text: string, deliver: (input: string, queued?: () => void) => Promise<void>) {
    const held = ids.flatMap(id => {
      const p = this.pending.get(id);
      return p?.sessionId === sessionId && !p.steering && p.item.type === "question" && p.item.canSkip ? [p] : [];
    });
    // Codex 的同批异步提问要一次交付。已经答过的内容仍只留在原题，不重复写进聊天消息。
    const lines = [...this.submitted.values()].flatMap(({ item, collected }) =>
      collected && held.some(p => p.item.parentItemId === item.parentItemId) ? [collected] : []);
    const release = (queued: boolean) => {
      for (const p of held) {
        if (this.pending.has(p.item.id) && (!queued || !p.answerDelivery)) this.skip(sessionId, p.item.id);
      }
    };
    for (const p of held) p.steering = true;
    try {
      await deliver([...lines, text].join("\n"), held.some(p => !p.answerDelivery) ? () => release(true) : undefined);
      release(false);
    } finally {
      for (const p of held) p.steering = false;
    }
  }

  skip(sessionId: string, id: string, request?: Request) {
    const pending = this.pending.get(id);
    if (!pending || pending.sessionId !== sessionId) fail("NotPending", "Question is not pending");
    const { item } = pending;
    if (request && pending.steering) fail("SessionBusy", "A message is already handling this question");
    if (item.type !== "question" || !item.canSkip) fail("InvalidAnswer", "Cannot skip this request");
    const result = { type: "Ok" as const };
    // 单点跳过异步问题时，和普通回答一样等通知送达后再确认。插话已经送达，不重复通知。
    const receipt = request && pending.answerDelivery ? Promise.withResolvers<void>() : undefined;
    if (pending.answerDelivery) {
      this.submitted.set(id, { sessionId, item, request, receipt, skipped: true });
      if (!request) this.finishAnswers(item.parentItemId, true);
    } else {
      this.store.commit(sessionId, [this.timeline.redact({ type: "ItemUpdated", item: { ...item, status: "expired", skipped: true } })],
        request && { request, result });
    }
    pending.dispose();
    this.pending.delete(id);
    this.changed();
    pending.resolve({ type: "questionSkipped", byMessage: !request });
    if (receipt) return receipt.promise.then(() => result, () => fail("SteerUnconfirmed", "Skip delivery not confirmed"));
    return result;
  }

  private expire(id: string) {
    const pending = this.pending.get(id);
    if (!pending) return;
    const { sessionId, item } = pending;
    this.pending.delete(id);
    pending.review?.();
    pending.dispose();
    if (this.store.item(sessionId, id)?.status === "pending") {
      this.store.commit(sessionId, [this.timeline.redact({ type: "ItemUpdated", item: { ...item, status: "expired" } })]);
    }
    this.changed();
    pending.reject(new Error("Request expired"));
  }

  closeTool(parentItemId: string, completed: boolean) {
    this.finishAnswers(parentItemId, completed);
    for (const [id, { item }] of this.pending) if (item.parentItemId === parentItemId) this.expire(id);
  }

  private finishAnswers(parentItemId: string, completed: boolean) {
    // 同批题目只发一次插话。断线或取消保留提交内容，不把它算作已回答。
    const batch = [...this.submitted.values()].filter(entry => entry.item.parentItemId === parentItemId);
    const last = batch.at(-1);
    if (last) {
      const confirmed = completed && (!!last.receipt || last.skipped);
      const drafts = batch.map(({ item, answeredOn, skipped }): NewEvent => this.timeline.redact({ type: "ItemUpdated", item:
        !confirmed ? { ...item, status: "expired" } : skipped
          ? { ...item, status: "expired", skipped: true }
          : { ...item, submission: undefined, status: "answered", answeredOn, answer: item.submission?.answer } }));
      this.store.commit(last.sessionId, drafts, confirmed && last.request ? { request: last.request, result: { type: "Ok" } } : undefined);
      for (const { item } of batch) this.submitted.delete(item.id);
      if (confirmed) last.receipt?.resolve();
      else last.receipt?.reject();
    }
  }

  // 父轮完成后只保留仍在观察的原生子会话，回答不能误投到下一轮。
  finish(live: LiveRun) {
    this.finished = true;
    const children = [...this.timeline.backgroundChildren()];
    if (!children.length) return this.close();
    const dialogs = live.backgroundDialogs ??= new Map();
    for (const [id, pending] of this.pending) if (!pending.route) this.expire(id);
    let remaining = children.length;
    for (const { route, sessionId, signal } of children) {
      dialogs.set(sessionId, this);
      signal.addEventListener("abort", () => {
        dialogs.delete(sessionId);
        for (const [id, pending] of this.pending) if (pending.route === route) this.expire(id);
        if (!--remaining) this.close();
      }, { once: true });
    }
  }

  close() {
    this.controller.abort();
    for (const { receipt } of this.submitted.values()) receipt?.reject();
    for (const id of this.pending.keys()) this.expire(id);
  }
}
