import {
  isValidBatchResults, type CommandResult, type QuestionBatchItem,
  type SendTurn, type SkipQuestion, type SteerTurn, type UserMessageItem,
} from "@tenonade/protocol";
import type { Store } from "../storage/store.js";
import { fail } from "./errors.js";
import { skippedQuestion } from "./history.js";

export interface BatchReply {
  item: QuestionBatchItem;
  answersTo?: UserMessageItem["answersTo"];
}

/** 只在用户发消息时调用。先占住受理时的卡，原生端确认前，其他设备不能替它作答。 */
export class QuestionReplies {
  private readonly held = new Set<string>();

  constructor(private readonly store: Store) {}

  async send(input: SendTurn | SteerTurn | SkipQuestion, deliver: (input: SendTurn | SteerTurn, reply?: BatchReply) => Promise<CommandResult>) {
    const command: SendTurn | SteerTurn = input.type === "SkipQuestion"
      ? { type: "SendTurn", sessionId: input.sessionId, text: skippedQuestion } : input;
    const { sessionId, answers, text } = command;
    const id = input.type === "SkipQuestion" ? input.questionId : answers?.itemId;
    const card = id ? this.store.item(sessionId, id) : this.store.work.pendingQuestions(sessionId);
    if (card?.type !== "questionBatch") {
      if (id) fail("NotFound", "Unknown questions");
      return deliver(command);
    }
    if (!id && command.skipQuestions && !command.skipQuestions.includes(card.id)) return deliver(command);
    if (card.status !== "pending" || this.held.has(card.id)) {
      // 第一条回答正在排队，后续普通消息也不能插回发卡轮，交给客户端队列。
      if (!id && command.type === "SteerTurn" && command.turnId === card.turnId) fail("TurnNotActive", "Waiting for the next turn");
      if (!id) return deliver(command);
      fail("NotPending", "Questions already answered or skipped");
    }
    this.held.add(card.id);
    try {
      if (!answers) return await deliver(command, { item: { ...card, status: "skipped" },
        ...(id && { answersTo: { itemId: id } }) });
      const { results, itemId } = answers;
      if (!isValidBatchResults(card.questions, results)) fail("InvalidArguments", "Answers do not match the questions");
      const lines = card.questions.map(({ question, options }, i) => {
        const result = results[i]!;
        const answer = result.option === undefined ? result.text ?? "(no answer)" : options[result.option]!.label;
        return `Q: ${question}\nA: ${answer}`;
      });
      const full = lines.join("\n") + (text ? "\n\n" + text : "");
      return await deliver({ ...command, text: full }, {
        item: { ...card, status: "answered", results }, answersTo: { itemId, ...(text && { text }) },
      });
    } finally {
      this.held.delete(card.id);
    }
  }
}
