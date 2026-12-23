import { randomUUID } from "node:crypto";
import {
  applyItemDelta, type ForkPoint, type ForkSession, type HistoryMessage, type Request, type Run,
  type Session, type SessionItem,
} from "@tenonade/protocol";
import type { Store } from "../storage/store.js";
import { checkCancelled, fail } from "./errors.js";
import { estimate, selectReplay } from "./history.js";
import type { LiveRun, Runs } from "./runs.js";

function settled(item: SessionItem) {
  return item.status !== "pending" && item.status !== "running" && !(item.type === "delegation" && item.receipt?.partial);
}

// 条目按首次插入排序，水位按首次终态确定。两者之间仍收前面条目的增量，不收新插入的内容。
function capture(store: Store, sessionId: string, at: ForkPoint) {
  const messages = new Map<string, SessionItem>();
  const high = store.highWater(sessionId);
  let throughSeq = 0;
  let run: Run | undefined;
  let target: SessionItem | undefined;
  let started = false;
  let interleaved = false;
  for (let cursor = 0; cursor < high && !throughSeq;) {
    const page = store.events(sessionId, cursor, high, 128);
    if (!page.length) break;
    for (const event of page) {
      cursor = event.seq;
      if (event.type === "RunStarted") run = event.run;
      if (at.kind === "turn") {
        if (event.type === "TurnStarted" && event.turn.id === at.id) started = true;
        if (started && event.type === "TurnEnded" && event.turnId === at.id) throughSeq = cursor;
      }
      if (event.type === "ItemAdded" || event.type === "ItemUpdated") {
        const { item } = event;
        // 从条目插入到终稿之间已经收到其他条目时，原生消息 UUID 可能连它们一起复制。
        if (target && event.type === "ItemAdded") interleaved = true;
        if ((!target || messages.has(item.id)) && !item.parentItemId &&
            (item.type === "userMessage" || item.type === "agentMessage")) messages.set(item.id, item);
        if (at.kind === "item" && item.id === at.id) target = item;
      } else if (event.type === "ItemDelta") {
        const previous = messages.get(event.itemId);
        if (previous) messages.set(event.itemId, applyItemDelta(previous, event));
        if (target?.id === event.itemId) target = messages.get(event.itemId) ?? applyItemDelta(target, event);
      }
      if (target && settled(target)) throughSeq = cursor;
      if (throughSeq) break;
    }
  }
  if (!throughSeq || !run) fail("InvalidForkPoint", "Missing or unsettled fork point");
  const prefix = Array.from(store.work.prefix(sessionId), row => row.message);
  for (const item of messages.values()) {
    if (item.type !== "userMessage" && item.type !== "agentMessage") continue;
    const role: HistoryMessage["role"] = item.type === "userMessage" && !store.work.byAgent(sessionId, item) ? "user" : "assistant";
    prefix.push({ itemId: item.id, role,
      text: item.type === "userMessage" ? store.attachments.describe(item.text, item.attachments) : item.text });
  }
  const turnId = at.kind === "turn" ? at.id : target?.turnId;
  const point = !interleaved && turnId && store.work.nativePoint(run.id, turnId, target?.id);
  return { throughSeq, prefix, run, point };
}

export async function forkSession(runs: Runs, request: Request, command: ForkSession, signal: AbortSignal) {
  const { sessionId, at, title, replayBudgetTokens = 16_000 } = command;
  const { store } = runs;
  const source = store.session(sessionId);
  const { throughSeq, prefix, run, point } = capture(store, sessionId, at);
  const preference = runs.preference(sessionId);
  const session: Session = {
    type: "Session", kind: "main", readOnly: false, id: randomUUID(), projectId: source.projectId, runtimeId: source.runtimeId,
    remote: source.remote, config: source.config, title, titleSource: title ? "user" : undefined,
    canDelegate: source.canDelegate, unattended: false,
    ...(source.workspaceId !== undefined && { workspaceId: source.workspaceId }),
    forkedFrom: { sessionId, at, throughSeq, method: "native", replayedTokens: 0 },
  };
  let native: LiveRun | undefined;
  if (point && !run.peerId && !source.remote && run.runtimeId === source.runtimeId) {
    native = await runs.open(session, signal, { preference, fork: { nativeSessionId: run.nativeSessionId, ...point } });
  }
  const replay = native ? undefined :
    selectReplay(prefix.map((message, index) => ({ index: index + 1, message })).reverse(), replayBudgetTokens);
  if (replay) {
    session.forkedFrom = { sessionId, at, throughSeq, method: "replay", replayBudgetTokens, replayedTokens: estimate(replay.prompt) };
  }
  const live = native ?? await runs.open(session, signal, { preference, replay });
  try {
    checkCancelled(signal);
    store.keepListFields(session);
    store.commitBatch([{ sessionId: session.id, drafts: [
      { type: session.remote ? "SessionUpdated" : "SessionCreated", session }, { type: "RunStarted", run: live.run },
    ] }], { request, result: session }, () => {
      store.work.setTools(session.id, preference);
      store.work.savePrefix(session.id, prefix);
      store.work.saveInstructions(session.id, live.run.nativeSessionId, live.instructions);
      if (replay) store.work.saveReplay(session.id, { ...replay, runId: live.run.id });
    });
    runs.live.set(session.id, live);
    return session;
  } catch (error) {
    await live.native.close();
    throw error;
  }
}
