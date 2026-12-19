import { randomUUID } from "node:crypto";
import type {
  AnswerQuestion, ApprovalDecision, DecideApproval, Request, Runtime,
} from "@tenonade/protocol";
import type { RuntimeSession, TurnCallbacks } from "../runtime/driver.js";
import { requireCapability } from "../runtime/registry.js";
import type { Store } from "../storage/store.js";
import { fail } from "./errors.js";

type Pending = PromiseWithResolvers<ApprovalDecision> | PromiseWithResolvers<string>;

export class Dialogs {
  private readonly controller = new AbortController();
  private readonly permissions = new Map<string, PromiseWithResolvers<ApprovalDecision>>();
  private readonly questions = new Map<string, PromiseWithResolvers<string>>();
  readonly callbacks: TurnCallbacks;

  constructor(
    private readonly store: Store,
    private readonly sessionId: string,
    turnId: string,
    private readonly runtime: Runtime,
    private readonly native: RuntimeSession,
  ) {
    const { signal } = this.controller;
    // 只交付请求入口。决定、回答和关闭由内核持有。
    this.callbacks = {
      signal,
      requestPermission: async ({ prompt, toolCallId }) => {
        signal.throwIfAborted();
        requireCapability(runtime, "permissionRequest", native);
        const approvalId = sessionId + ":" + randomUUID();
        store.commit(sessionId, [{ type: "ApprovalRequested", approvalId, turnId, prompt, toolCallId }]);
        const pending = Promise.withResolvers<ApprovalDecision>();
        this.permissions.set(approvalId, pending);
        return pending.promise;
      },
      askQuestion: async ({ prompt, options }) => {
        signal.throwIfAborted();
        const questionId = randomUUID();
        store.commit(sessionId, [{ type: "QuestionAsked", questionId, turnId, prompt, options }]);
        const pending = Promise.withResolvers<string>();
        this.questions.set(questionId, pending);
        return pending.promise;
      },
    };
  }

  answer(request: Request, command: DecideApproval | AnswerQuestion) {
    const receipt = { request, result: { type: "Ok" } as const };
    if (command.type === "DecideApproval") {
      requireCapability(this.runtime, "permissionRequest", this.native);
      const { approvalId, decision } = command;
      const pending = this.permissions.get(approvalId);
      if (!pending) fail("NotPending", "Approval is not pending");
      this.store.commit(this.sessionId, [{ type: "ApprovalDecided", approvalId, decision }], receipt);
      this.permissions.delete(approvalId);
      pending.resolve(decision);
    } else {
      const { questionId, answer } = command;
      const pending = this.questions.get(questionId);
      if (!pending) fail("NotPending", "Question is not pending");
      this.store.commit(this.sessionId, [{ type: "QuestionAnswered", questionId, answer }], receipt);
      this.questions.delete(questionId);
      pending.resolve(answer);
    }
    return receipt.result;
  }

  close() {
    this.controller.abort();
    const reject = (pending: Pending) => pending.reject(this.controller.signal.reason);
    this.permissions.forEach(reject);
    this.questions.forEach(reject);
    this.permissions.clear();
    this.questions.clear();
  }
}
