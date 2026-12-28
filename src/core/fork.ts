import { randomUUID } from "node:crypto";
import {
  applyItemDelta, type ForkCache, type ForkPoint, type ForkSession, type HistoryMessage, type Request, type Run,
  type Session, type SessionItem,
} from "@tenonade/protocol";
import type { Replay } from "../storage/collaboration.js";
import type { NewEvent, Store } from "../storage/store.js";
import { checkCancelled, fail } from "./errors.js";
import { estimate, selectReplay } from "./history.js";
import type { LiveRun, Runs } from "./runs.js";

function settled(item: SessionItem) {
  return item.status !== "pending" && item.status !== "running" && !(item.type === "delegation" && item.receipt?.partial);
}

// 条目按首次插入排序，水位按首次终态确定。两者之间仍收前面条目的增量，不收新插入的内容。
export function capture(store: Store, sessionId: string, at: ForkPoint) {
  const messages = new Map<string, SessionItem>();
  const high = store.highWater(sessionId);
  let throughSeq = 0;
  let run: Run | undefined;
  let cache: ForkCache | undefined;
  let modelId: string | undefined;
  let target: SessionItem | undefined;
  let started = false;
  let interleaved = false;
  for (let cursor = 0; cursor < high && !throughSeq;) {
    const page = store.events(sessionId, cursor, high, 128);
    if (!page.length) break;
    for (const event of page) {
      cursor = event.seq;
      if (event.type === "RunStarted") {
        if (run?.nativeSessionId !== event.run.nativeSessionId) cache = undefined;
        run = event.run;
      }
      if (event.type === "TurnStarted") {
        if (modelId !== event.turn.config.modelId) cache = undefined;
        modelId = event.turn.config.modelId;
      }
      // 仅保留截点内的计时信息，不复制来源的 token 用量。
      if (event.type === "UsageUpdated" && event.lastRequestAt !== undefined) {
        cache = { lastRequestAt: event.lastRequestAt, cacheTtlSeconds: event.cacheTtlSeconds };
      }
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
  return { throughSeq, prefix, run, point, cache, modelId };
}

/** 已打开、尚未提交的新会话。prefix 是它从来源带来的历史。 */
export interface Opened {
  live: LiveRun;
  prefix?: HistoryMessage[];
  replay?: Omit<Replay, "runId">;
}

/** 按来源会话的某一点打开 session，并写好它的 forkedFrom。不能原生分叉或截点前换过 Runtime 时回放。 */
async function openFork(runs: Runs, session: Session, sessionId: string, at: ForkPoint, signal: AbortSignal,
  preference: boolean, replayBudgetTokens = 16_000): Promise<Opened> {
  const { store } = runs;
  const source = store.session(sessionId);
  const { throughSeq, prefix, run, point, cache, modelId } = capture(store, sessionId, at);
  session.forkedFrom = { sessionId, at, throughSeq, method: "native", replayedTokens: 0, ...(cache && modelId === session.config.modelId && { cache }) };
  if (point && !run.peerId && !source.remote && !session.remote && run.runtimeId === session.runtimeId) {
    const live = await runs.open(session, signal, { preference, fork: { nativeSessionId: run.nativeSessionId, ...point } });
    if (live) return { live, prefix };
  }
  const replay = selectReplay(prefix.map((message, index) => ({ index: index + 1, message })).reverse(), replayBudgetTokens);
  session.forkedFrom = { sessionId, at, throughSeq, method: "replay", replayBudgetTokens, replayedTokens: estimate(replay.prompt) };
  return { live: await runs.open(session, signal, { preference, replay }), prefix, replay };
}

/** 一次提交新会话、首个 Run、drafts 和其他会话的变化。 */
export function saveOpened(runs: Runs, request: Request, session: Session, { live, prefix = [], replay }: Opened,
  drafts: NewEvent[] = [], others: { sessionId: string; drafts: NewEvent[] }[] = [], preference = true) {
  const { store } = runs;
  store.commitBatch([{ sessionId: session.id, drafts: [
    { type: "SessionCreated", session }, { type: "RunStarted", run: live.run }, ...drafts,
  ] }, ...others], { request, result: session }, () => {
    store.work.setTools(session.id, preference);
    store.work.savePrefix(session.id, prefix);
    store.work.saveInstructions(session.id, live.run.nativeSessionId, live.instructions);
    if (replay) store.work.saveReplay(session.id, { ...replay, runId: live.run.id });
  });
  runs.live.set(session.id, live);
}

function forkTitle(title = "Untitled") {
  const base = title.replace(/(?:（分叉）| \(fork\))+$/u, "");
  return base + (/\p{Script=Han}/u.test(base) ? "（分叉）" : " (fork)");
}

export async function forkSession(runs: Runs, request: Request, command: ForkSession, signal: AbortSignal) {
  const { sessionId, at, title, replayBudgetTokens } = command;
  const source = runs.store.session(sessionId);
  const preference = runs.preference(sessionId);
  const session: Session = {
    type: "Session", kind: "main", readOnly: false, id: randomUUID(), projectId: source.projectId, runtimeId: source.runtimeId,
    remote: source.remote, config: source.config, title: title ?? forkTitle(source.title), titleSource: title ? "user" : undefined,
    canDelegate: source.canDelegate, unattended: false, ...(source.partner && { partner: source.partner }),
    ...(source.workspaceId !== undefined && { workspaceId: source.workspaceId }),
  };
  const opened = await openFork(runs, session, sessionId, at, signal, preference, replayBudgetTokens);
  try {
    checkCancelled(signal);
    saveOpened(runs, request, session, opened, undefined, undefined, preference);
    return session;
  } catch (error) {
    await opened.live.native.close();
    throw error;
  }
}
