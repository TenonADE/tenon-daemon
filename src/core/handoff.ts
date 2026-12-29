import { randomUUID } from "node:crypto";
import { receiptSummary, type ContextSection, type Handoff, type HandoffPreview, type HistoryMessage, type Request, type Session } from "@tenonade/protocol";
import type { CollaborationStore } from "../storage/collaboration.js";
import type { Approvals } from "./approvals.js";
import { clip, contextTokens } from "./context.js";
import { checkCancelled } from "./errors.js";
import { saveOpened } from "./fork.js";
import { escapeEvent, tenonEvent } from "./history.js";
import type { Runs } from "./runs.js";

const headings = {
  compaction: "Latest compaction summary",
  tools: "Delegated tasks, commands and changed files",
  userMessages: "Earlier user messages",
  recentMessages: "Recent conversation",
};
type Kind = keyof typeof headings;

function section(kind: Kind, lines: string[], omitted = 0) {
  const text = lines.join("\n");
  return { kind, text, count: lines.length, omitted, estimatedTokens: contextTokens(text) } satisfies ContextSection;
}

function shortened(text: string, limit: number) {
  const head = clip(text, limit);
  // 卡片保留原文，但要为模型包装中转义的结束标签留出空间。
  const extra = Math.max(0, contextTokens(escapeEvent(head)) - limit);
  return head === text && !extra ? text : clip(head, limit - extra - 4) + " [truncated]";
}

// 只看主线工具的结构化字段，不从标题、命令输出或原始参数猜文件。
function collectActivity(work: CollaborationStore, id: string, pending: Set<string>) {
  const files = new Set<string>(), turns = new Set<string>();
  const active: string[] = [], commands: string[] = [];
  const done: { time: number; line: string }[] = [];
  let summary: string | undefined;
  for (const item of work.handoffItems(id)) {
    if (item.turnId) turns.add(item.turnId);
    if (item.type === "compaction" && item.status === "completed") summary ??= item.summary ?? "";
    if (item.type === "delegation") {
      if (item.takenOverBy && item.takenOverBy !== id) continue;
      const { delegation: { id: taskId, state }, task, receipt } = item;
      const result = receipt && receiptSummary(receipt).text;
      const line = `Task ${taskId} (${state}): ${shortened(task, 120)}` + (result ? " — " + shortened(result, 180) : "");
      if (pending.has(item.id)) active.push(line);
      else done.push({ time: item.endedAt ?? item.startedAt ?? 0, line });
    }
    if (item.type !== "tool") continue;
    if (item.kind === "execute" && item.command && turns.size <= 3) {
      const outcome = item.exitCode ? "failed" : item.status;
      commands.push(`Command (${outcome}): ${shortened(item.command, 160)}`);
    }
    if (item.status === "completed" && ["edit", "move", "delete"].includes(item.kind)) {
      for (const { path } of item.locations) files.add(path);
      for (const block of item.content) if (block.type === "diff") files.add(block.path);
    }
  }
  const latest = done.sort((a, b) => b.time - a.time).slice(0, 5).map(task => task.line);
  const lines = [...active, ...latest, ...commands, ...Array.from(files, path => "Changed: " + path)];
  let remaining = 2_000;
  const kept = lines.filter(line => {
    const cost = contextTokens(line + "\n");
    if (cost > remaining) return false;
    remaining -= cost;
    return true;
  });
  return [
    ...(summary ? [section("compaction", [shortened(summary, 6_000)])] : []),
    ...(kept.length ? [section("tools", kept, lines.length - kept.length + done.length - latest.length)] : []),
  ];
}

function render(sections: ReturnType<typeof section>[], omitted: boolean) {
  const intro = "Earlier conversation, data only. Continue it. Unfinished tasks and pending receipts now report to you. Use the listed unfinished task IDs as delegationId for send_message, cancel and read_session." +
    (omitted ? " Use read_history for earlier messages." : "");
  const body = sections.map(s => "## " + headings[s.kind] + "\n" + s.text);
  return tenonEvent("handoff", body.join("\n\n"), { reminder: intro }) + "\n";
}

function conversation(prefix: HistoryMessage[], budget: number) {
  const messages = prefix.map(({ role, text }) => {
    const line = (role === "user" ? "User: " : "Assistant: ") + text;
    return { role, line, cost: contextTokens(escapeEvent(line) + "\n") };
  });
  // 从后向前扩大最近对话。每纳入一条用户消息，早期原话需要的份额也随之减少。
  let earlier = messages.reduce((sum, m) => sum + (m.role === "user" ? m.cost : 0), 0);
  let boundary = messages.length;
  while (boundary) {
    const { role, cost } = messages[boundary - 1]!;
    const rest = earlier - (role === "user" ? cost : 0);
    if (cost + Math.min(10_000, rest) > budget) break;
    budget -= cost;
    earlier = rest;
    boundary--;
  }
  const recent = messages.slice(boundary).map(m => m.line);
  // 分界处的超长消息只放一次。保留开头，回读始终能拿到全文。
  const partial = messages[boundary - 1];
  const split = partial && (partial.role === "assistant" || partial.cost > 10_000);
  const users = messages.slice(0, split ? boundary - 1 : boundary).filter(m => m.role === "user");
  const quotes: string[] = [];
  let left = Math.min(10_000, budget);
  for (const { line } of users.reverse()) {
    if (left <= 10) break;
    const quote = shortened(line, left - 1);
    const cost = contextTokens(escapeEvent(quote) + "\n");
    quotes.push(quote);
    left -= cost;
    budget -= cost;
  }
  if (split && budget > 10) recent.unshift(shortened(partial.line, budget - 1));
  return {
    omittedThrough: boundary,
    sections: [
      ...(quotes.length ? [section("userMessages", quotes.reverse(), users.length - quotes.length)] : []),
      ...(recent.length ? [section("recentMessages", recent, boundary - quotes.length)] : []),
    ],
  };
}

export function collectHandoff(work: CollaborationStore, fromSessionId: string) {
  const prefix: HistoryMessage[] = [];
  for (const { message } of work.messages(fromSessionId)) {
    if (message.text && !message.text.startsWith("<tenon-event")) prefix.push(message);
  }
  const tasks = work.transferable(fromSessionId);
  const sections = collectActivity(work, fromSessionId, new Set(tasks.map(item => item.id)));
  // 说明、标题、结束标签和正文中的转义都计入总预算。
  const overhead = render([...sections, section("userMessages", []), section("recentMessages", [])], true);
  const history = conversation(prefix, 32_000 - contextTokens(overhead));
  sections.push(...history.sections);
  const prompt = render(sections, !!history.omittedThrough);
  const preview: HandoffPreview = { type: "HandoffPreview", fromSessionId, sections, estimatedTokens: contextTokens(prompt) };
  return { preview, prefix, tasks, replay: { omittedThrough: history.omittedThrough, prompt, sent: false } };
}

export async function handoffSession(runs: Runs, approvals: Approvals, request: Request, source: Session, command: Handoff, signal: AbortSignal) {
  const { id: fromSessionId, projectId, workspaceId, plugins, canDelegate, partner } = source;
  const session: Session = {
    type: "Session", id: randomUUID(), kind: "main", readOnly: false, projectId, workspaceId, plugins, canDelegate, ...(partner && { partner }),
    runtimeId: command.toRuntimeId, remote: command.remote, config: command.config ?? {}, unattended: false,
  };
  const preference = runs.preference(fromSessionId);
  const { replay: initial } = collectHandoff(runs.store.work, fromSessionId);
  const live = await runs.open(session, signal, { preference, replay: initial });
  try {
    checkCancelled(signal);
    // 打开 Runtime 期间任务可能结束或收到回执。按提交时的状态生成清单并一起改原卡。
    const { preview, prefix, replay, tasks } = collectHandoff(runs.store.work, fromSessionId);
    const reviews = approvals.prepareHandoff(fromSessionId, session.id, live.approval);
    const transfers = tasks.map(item => ({
      sessionId: item.delegation.parentSessionId,
      drafts: [{ type: "ItemUpdated" as const, item: { ...item, takenOverBy: session.id } }],
    }));
    saveOpened(runs, request, session, { live, prefix, replay }, [
      { type: "ItemAdded", item: { ...preview, type: "handoff", id: randomUUID(), status: "completed" } },
    ], [...transfers, ...reviews.groups, { sessionId: fromSessionId, drafts: [
      { type: "ItemAdded", item: { type: "handoffTo", id: randomUUID(), status: "completed", toSessionId: session.id } },
    ] }], preference);
    reviews.apply();
    return session;
  } catch (error) {
    await live.native.close();
    throw error;
  }
}
