import {
  isValidBatchResults, type CommandResult, type QuestionBatchItem,
  type SendTurn, type SteerTurn, type UserMessageItem,
} from "@tenonade/protocol";
import type { Store } from "../storage/store.js";
import { fail } from "./errors.js";

export interface BatchReply {
  item: QuestionBatchItem;
  answersTo?: UserMessageItem["answersTo"];
}

/** 只在用户发消息时调用。先占住受理时的卡，原生端确认前，其他设备不能替它作答。 */
export class QuestionReplies {
  private readonly held = new Set<string>();

  constructor(private readonly store: Store) {}

  async send(command: SendTurn | SteerTurn, deliver: (input: SendTurn | SteerTurn, reply?: BatchReply) => Promise<CommandResult>) {
    const { sessionId, answers, text } = command;
    const card = answers ? this.store.item(sessionId, answers.itemId) : this.store.work.pendingQuestions(sessionId);
    if (card?.type !== "questionBatch") {
      if (answers) fail("NotFound", "Unknown questions");
      return deliver(command);
    }
    if (card.status !== "pending" || this.held.has(card.id)) {
      // 第一条回答正在排队，后续普通消息也不能插回发卡轮，交给客户端队列。
      if (!answers && command.type === "SteerTurn" && command.turnId === card.turnId) fail("TurnNotActive", "Waiting for the next turn");
      if (!answers) return deliver(command);
      fail("NotPending", "Questions already answered or skipped");
    }
    this.held.add(card.id);
    try {
      if (!answers) return await deliver(command, { item: { ...card, status: "skipped" } });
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
