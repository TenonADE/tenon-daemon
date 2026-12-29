import { randomUUID } from "node:crypto";
import type { ContextRefreshItem, ContextSection, ContextStatus, HistoryMessage, Session } from "@tenonade/protocol";
import type { ContextCollectResult } from "@tenonade/protocol/plugin-rpc";
import { contextSettings } from "../paths.js";
import type { Replay } from "../storage/collaboration.js";
import { checkCancelled } from "./errors.js";
import { tenonEvent } from "./history.js";
import type { Runs } from "./runs.js";

// 各部分先留出自己的份额，插件用不完的才让给用户原话。标题和说明另占 margin。
export const contextBudget = 16_000;
const limits = { total: contextBudget, margin: 500, plugins: 8_000, plugin: 4_000, recent: 6_000, message: 800 };
const collectTimeout = 5_000;
const defaultTtlSeconds = 3_600;

export interface NewContext {
  item: ContextRefreshItem;
  replay: Omit<Replay, "runId">;
}

// 中日韩文字大约一字一个 token，按四个字符一个会低估数倍。
export function contextTokens(text: string) {
  let count = 0;
  for (const char of text) count += char.charCodeAt(0) < 128 ? 0.25 : 1;
  return Math.ceil(count);
}

export function clip(text: string, tokens: number) {
  let left = tokens, end = 0;
  for (const char of text) {
    left -= char.charCodeAt(0) < 128 ? 0.25 : 1;
    if (left < 0) break;
    end += char.length;
  }
  return text.slice(0, end);
}

const mark = " [truncated]";
// 续行缩进，正文里的换行不会被当成另一条消息。
const entry = (text: string) => "- " + text.replaceAll("\n", "\n  ");

function fit(entries: Iterable<string>, limit: number) {
  const lines: string[] = [];
  let left = limit, omitted = 0, truncated = false;
  for (const text of entries) {
    const cost = contextTokens(text) + 1;
    if (truncated || omitted) omitted++;
    else if (cost <= left) {
      lines.push(text);
      left -= cost;
    } else if (left > 100) {
      lines.push(clip(text, left - 10) + mark);
      truncated = true;
    } else omitted++;
  }
  return { lines, omitted, truncated };
}

function section(info: Pick<ContextSection, "kind" | "pluginId">, { lines, omitted, truncated }: ReturnType<typeof fit>, more: string): ContextSection {
  const note = omitted || truncated ? `(${omitted ? `${omitted} not included` : "Truncated"}. ${more})` : "";
  const text = [...lines, ...(note ? [note] : [])].join("\n");
  return { ...info, count: lines.length, omitted, estimatedTokens: contextTokens(text), text };
}

async function collectPlugins(runs: Runs, session: Session, signal: AbortSignal) {
  // 协调插件的任务清单放在其他插件的内容之后。
  const plugins = runs.toolPlugins(session).filter(p => p.manifest.contributes.contextRefresh)
    .sort((a, b) => Number(!!a.manifest.contributes.coordinator) - Number(!!b.manifest.contributes.coordinator));
  const maxTokens = Math.min(limits.plugin, Math.floor(limits.plugins / Math.max(1, plugins.length)));
  return Promise.all(plugins.map(async plugin => {
    const { id: pluginId, name } = plugin.manifest;
    const info = { kind: "plugin" as const, pluginId };
    try {
      const { source, scope } = runs.pluginCaller(session, plugin);
      const { title, entries, omitted, more } = await runs.plugins.running(pluginId).rpc.request({ method: "context.collect", params: {
        sessionId: source.id, maxTokens, ...(scope && { scope }),
      } }, AbortSignal.any([signal, AbortSignal.timeout(collectTimeout)])) as ContextCollectResult;
      const heading = clip(title, 20), hint = clip(more, 100);
      const kept = fit(entries.map(entry), maxTokens - contextTokens(heading + hint) - 20);
      return { title: heading, section: section(info, { ...kept, omitted: kept.omitted + omitted }, hint) };
    } catch {
      checkCancelled(signal);
      // 插件的原始错误可能带有它自己的数据，只说明没有取到。
      const error = "Plugin did not provide its content";
      return { title: clip(typeof name === "string" ? name : name.en, 20), section: { ...info, count: 0, omitted: 0, estimatedTokens: 0, text: "", error } };
    }
  }));
}

function collectMessages(newestFirst: Iterable<{ index: number; message: HistoryMessage }>, budget: number, more: string) {
  const recent: string[] = [], users: string[] = [];
  let left = Math.min(limits.recent, budget), newest = 0, skipped = 0, full = false, answered: string | undefined;
  for (const { index, message: { itemId, role, text } } of newestFirst) {
    newest ||= index;
    // 插件和审批的唤醒消息也存成用户条目，不是用户说的话。
    if (!text || text.startsWith("<tenon-event ")) continue;
    // Agent 的条目 ID 以轮次开头。每轮只带最后的回复，过程中的话占掉篇幅却没有结论。
    const [turn, inTurn] = itemId.split(":", 2);
    if (role === "assistant" && inTurn) {
      if (turn === answered) {
        skipped++;
        continue;
      }
      answered = turn;
    }
    if (!full) {
      const long = contextTokens(text) > limits.message;
      const line = entry((role === "user" ? "User: " : "You: ") + (long ? clip(text, limits.message) + mark : text));
      const cost = contextTokens(line) + 1;
      full = cost > left;
      if (!full) {
        recent.push(line);
        left -= cost;
        // 过长的原话在这里只留开头，全文仍归用户原话那一部分。
        if (long && role === "user") users.push(entry(text));
        continue;
      }
    }
    if (role === "user") users.push(entry(text));
    else skipped++;
  }
  const latest = section({ kind: "recentMessages" }, { lines: recent.reverse(), omitted: skipped, truncated: false }, more);
  const kept = fit(users, budget - latest.estimatedTokens - contextTokens(more) - 20);
  kept.lines.reverse();
  return { newest, latest, quoted: section({ kind: "userMessages" }, kept, more) };
}

/** 传入 prefix 时整理给另一个新会话，只收这些消息，更早的也只能从它自己的历史里回读。 */
export async function collectContext(runs: Runs, session: Session, trigger: ContextRefreshItem["trigger"], signal: AbortSignal,
  prefix?: HistoryMessage[]): Promise<NewContext> {
  const plugins = await collectPlugins(runs, session, signal);
  const used = plugins.reduce((sum, p) => sum + p.section.estimatedTokens, 0);
  const search = !prefix && runs.enabled(session) ? `Search older messages with read_session, sessionId ${session.id} and a query, or page` : "Page";
  const more = search + " through read_history.";
  const messages = prefix ? prefix.map((message, index) => ({ index: index + 1, message })).reverse() : runs.store.work.messages(session.id, true);
  const { newest, latest, quoted } = collectMessages(messages, limits.total - limits.margin - used, more);
  const parts = [...plugins, { title: "What the user said earlier, oldest first", section: quoted },
    { title: "Latest messages, oldest first", section: latest }];
  const body = parts.flatMap(({ title, section: { text, error } }) =>
    text || error ? [`## ${title}\n${error ? `(${error}. Use its tools if you need it.)` : text}`] : []).join("\n\n");
  const prompt = tenonEvent("context", body, session.topicOf
    ? { reminder: "These messages are discussion background. The main conversation remains responsible for its tasks." } : undefined) + "\n";
  return {
    item: { type: "contextRefresh", id: randomUUID(), status: "completed", trigger, sections: parts.map(p => p.section),
      estimatedTokens: contextTokens(prompt) },
    // 新原生会话里没有任何旧消息，回读范围是到此为止的全部主线。
    replay: { omittedThrough: newest, prompt, sent: false },
  };
}

/** 带来的内容还没送出、之后也没有新消息时，换 Agent 不用重新整理，原样带走。空对话没有要带的。其余返回 undefined。 */
export function untouchedContext(runs: Runs, sessionId: string): Pick<Partial<NewContext>, "replay"> | undefined {
  const replay = runs.replay(sessionId);
  const [latest] = runs.store.work.messages(sessionId, true);
  if (replay?.sent || (latest?.index ?? 0) !== (replay?.omittedThrough ?? 0)) return;
  return replay ? { replay } : {};
}

export function contextStatus(runs: Runs, session: Session, waiting: boolean, now = Date.now()): ContextStatus {
  const { contextUsedTokens: used, contextLimitTokens: limit, lastRequestAt, cacheTtlSeconds = defaultTtlSeconds } =
    runs.store.usage(session.id) ?? {};
  const canRefresh = !session.readOnly && runs.scope(session).coordinator;
  const percent = used !== undefined && limit ? used / limit * 100 : 0;
  const cacheExpiresAt = lastRequestAt === undefined ? undefined : lastRequestAt + cacheTtlSeconds * 1000;
  const { autoRefreshPercent } = contextSettings(runs.config);
  return {
    type: "ContextStatus", sessionId: session.id, canRefresh, suggestRefresh: canRefresh && percent >= 80,
    autoRefresh: canRefresh && !waiting && autoRefreshPercent < 100 && percent > autoRefreshPercent &&
      cacheExpiresAt !== undefined && cacheExpiresAt <= now,
    ...(used !== undefined && { usedTokens: used }), ...(limit && { limitTokens: limit }),
    ...(cacheExpiresAt !== undefined && { cacheExpiresAt }),
  };
}
