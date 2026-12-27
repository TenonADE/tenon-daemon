import type { ExternalSession, ExternalTurn, RuntimeTool } from "../driver.js";
import { blocks, tool } from "../items.js";
import { object, string } from "../stdio.js";
import { CodexItems, status } from "./events.js";
import { idOf, type AppServer, type Fields } from "./rpc.js";

async function* pages(server: AppServer, method: string, params: Fields) {
  let cursor: string | undefined;
  do {
    const page = await server.request(method, { ...params, cursor });
    yield* page.data as Fields[];
    cursor = string(page.nextCursor);
  } while (cursor);
}

function userText(value: unknown) {
  return string(value)?.trim()
    .replace(/^# AGENTS\.md instructions for [^\n]*\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\s*/u, "")
    .replace(/^(?:<(environment_context|turn_aborted|subagent_notification|kettu-plan|user_instructions)>[\s\S]*?<\/\1>\s*)+/u, "")
    .replace(/^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/u, "$1");
}

export async function externalSessions(server: AppServer, cwd: string) {
  const sessions: ExternalSession[] = [];
  // 省略提供方只查当前配置，省略来源会漏掉 exec 等非交互入口。
  const sourceKinds = ["cli", "vscode", "exec", "appServer", "unknown"];
  for await (const thread of pages(server, "thread/list", { cwd, modelProviders: [], sourceKinds })) {
    const firstPrompt = userText(thread.preview);
    if (!firstPrompt || thread.ephemeral || thread.parentThreadId || object(thread.source).subAgent ||
        thread.originator === "tenon-daemon") continue;
    sessions.push({ nativeSessionId: idOf(thread.id), cwd: idOf(thread.cwd), updatedAt: Number(thread.updatedAt) * 1000,
      customTitle: string(thread.name), firstPrompt });
  }
  return sessions;
}

function prompt(item: Fields) {
  if (item.type !== "userMessage" || !Array.isArray(item.content)) return;
  return item.content.map(block => block.type === "text" && userText(block.text)).filter(Boolean).join("\n");
}

// 新版父线程只存子代理的起止标记，摘要只取任务和末轮答复，不展开子线程。
async function childResult(server: AppServer, threadId: string, call: RuntimeTool) {
  const { data } = await server.request("thread/turns/list", { threadId, itemsView: "summary", limit: 1 });
  const items: Fields[] = Array.isArray(data) ? data[0]?.items ?? [] : [];
  const task = items.map(prompt).find(Boolean);
  if (task) call.rawInput = task;
  const result = items.findLast(i => i.type === "agentMessage" && (!i.phase || i.phase === "final_answer"));
  call.content = blocks(result?.text);
}

export async function externalTurns(server: AppServer, threadId: string) {
  const turns: ExternalTurn[] = [];
  const children = new Map<string, RuntimeTool>();
  const params = { threadId, sortDirection: "asc", itemsView: "full", deferImages: true, limit: 5 };
  for await (const native of pages(server, "thread/turns/list", params)) {
    if (native.itemsView !== "full" || !Array.isArray(native.items)) throw new Error("Incomplete Codex turn");
    const items: Fields[] = native.items;
    if (!items.length) continue;
    const start = typeof native.startedAt === "number" ? native.startedAt * 1000 : items[0]?.startedAtMs;
    if (typeof start !== "number") throw new Error("Missing Codex turn time");
    const end = typeof native.completedAt === "number" ? native.completedAt * 1000 : start;
    const state = native.status === "completed" ? "completed" : "cancelled";
    const output = new CodexItems();
    let turn: ExternalTurn | undefined;
    for (const item of items) {
      const at: number = typeof item.startedAtMs === "number" ? item.startedAtMs : turn?.startedAt ?? start;
      if (item.type === "userMessage") {
        const text = prompt(item);
        if (!text) continue;
        // 内核每轮只写一条用户消息，插话就地分轮。独立压缩轮等没有输入的条目接在前一轮。
        const startedAt = turn ? at : start;
        turn = { text, startedAt, endedAt: startedAt, status: state, items: [] };
        turns.push(turn);
        continue;
      }
      const target = turn ?? turns.at(-1);
      if (!target) continue;
      const until = typeof item.completedAtMs === "number" ? item.completedAtMs : Math.max(at, end);
      target.endedAt = Math.max(target.endedAt, until);
      if (item.type === "subAgentActivity") {
        const id = idOf(item.agentThreadId);
        if (item.kind === "started") {
          const call = tool(idOf(item.id), "other", "spawnAgent", item.agentPath, "cancelled");
          call.startedAt = at;
          call.endedAt = until;
          children.set(id, call);
          target.items.push(call);
        } else if (item.kind === "completed" || item.kind === "interrupted") {
          const call = children.get(id);
          if (!call) continue;
          call.endedAt = until;
          if (item.kind === "completed") {
            call.status = "completed";
            await childResult(server, id, call);
          }
        }
        continue;
      }
      if (item.status === "inProgress") item.status = "cancelled";
      if (item.type === "collabAgentToolCall" || item.type === "functionCallOutput") {
        const call = tool(idOf(item.id), "other", String(item.tool ?? item.name), item.prompt, status(item, true));
        call.content = item.type === "functionCallOutput" ? blocks(item.output) :
          Object.values(object(item.agentsStates)).flatMap(state => blocks(object(state).message));
        target.items.push({ ...call, startedAt: at, endedAt: until });
        continue;
      }
      for (const event of output.item(item, true, true)) {
        if (event.type !== "ItemAdded" && event.type !== "ItemUpdated") continue;
        target.items.push({ ...event.item, startedAt: at, endedAt: until });
      }
    }
    if (turn) turn.endedAt = Math.max(turn.endedAt, end);
  }
  return turns;
}
