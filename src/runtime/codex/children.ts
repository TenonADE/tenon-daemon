import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { EndStatus } from "@tenonade/protocol";
import type { RuntimeEvent } from "../driver.js";
import { CodexItems } from "./events.js";
import { fields, type AppServer, type Fields } from "./rpc.js";

interface Child {
  lane: CodexItems;
  parent?: string;
  task?: string;
  status?: EndStatus;
  result?: string;
  turnId?: string;
}

// Codex 0.177.4 的 thread/read 不展示 NEW_TASK。只读该子线程自己的记录，
// 按原生父子关系和收件路径排除继承的上下文，密文和后续消息都不能冒充原文。
async function nativeTask(path: unknown, id: string, parent: string) {
  if (typeof path !== "string" || !path.endsWith(`-${id}.jsonl`)) return;
  try {
    const root = await realpath(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions"));
    if (!path.startsWith(root + sep) || await realpath(path) !== path) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return;
      let recipient: string | undefined;
      for await (const line of file.readLines()) {
        const { type, payload } = JSON.parse(line);
        if (!recipient) {
          const spawn = payload?.source?.subagent?.thread_spawn;
          if (type !== "session_meta" || payload?.id !== id || spawn?.parent_thread_id !== parent ||
              typeof spawn.agent_path !== "string" || !spawn.agent_path) return;
          recipient = spawn.agent_path;
          continue;
        }
        if (type !== "response_item" || payload?.type !== "agent_message" || payload.recipient !== recipient) continue;
        const body = payload.content[0];
        if (body?.type !== "input_text" || typeof body.text !== "string" || !body.text.startsWith("Message Type: NEW_TASK\n")) continue;
        if (payload.content.length !== 1) return;
        const header = `Message Type: NEW_TASK\nTask name: ${recipient}\nSender: ${payload.author}\nPayload:\n`;
        return body.text.startsWith(header) ? body.text.slice(header.length) : undefined;
      }
    } finally {
      await file.close();
    }
  } catch { /* 记录不可读或尚未写完。 */ }
}

// 进程在 RPC 应答之前就可能推送子线程通知。接收时先建立线程归属，消费时再创建卡片。
export function receivers(item: Fields) {
  if (item.type === "subAgentActivity" && typeof item.agentThreadId === "string") return [item.agentThreadId];
  if (item.type === "collabAgentToolCall" && item.tool === "spawnAgent" && Array.isArray(item.receiverThreadIds)) {
    return item.receiverThreadIds.filter(id => typeof id === "string");
  }
  return [];
}

export class Children {
  readonly threads = new Map<string, Child>();
  constructor(private server: AppServer, private root: string) {}

  async *register(id: string, parent?: string, task?: string): AsyncGenerator<RuntimeEvent> {
    if (id === this.root) return;
    const existing = this.threads.get(id);
    if (existing) {
      existing.task ||= task;
      return;
    }
    // 新版只有 subAgentActivity 时没有 prompt。先查子线程首条用户输入，再处理子线程的回调。
    if (!task) {
      const [first] = (await this.history(id).catch(() => undefined))?.turns ?? [];
      if (Array.isArray(first?.items)) {
        const input = first.items.find(item => item.type === "userMessage")?.content;
        if (Array.isArray(input) && input.every(block => block.type === "text")) task = input.map(block => block.text).join("");
      }
    }
    this.threads.set(id, { lane: new CodexItems(id), task, parent });
    yield { type: "ChildStarted", route: parent, id, task, nativeSessionId: id };
  }

  async *activity(item: Fields, parent?: string): AsyncGenerator<RuntimeEvent> {
    for (const id of receivers(item)) {
      yield* this.register(id, parent, typeof item.prompt === "string" ? item.prompt : undefined);
      const child = this.threads.get(id);
      if (!child) continue;
      if (item.kind === "completed") child.status = "completed";
      if (item.kind === "interrupted") child.status = "cancelled";
    }
    if (!item.agentsStates) return;
    for (const [id, value] of Object.entries(fields(item.agentsStates))) {
      const child = this.threads.get(id);
      if (!child || !value) continue;
      const state = fields(value);
      if (state.status === "completed") {
        child.status = "completed";
        if (typeof state.message === "string" && state.message) child.result = state.message;
      } else if (state.status === "errored" || state.status === "notFound") child.status = "failed";
      else if (state.status === "interrupted" || state.status === "shutdown") child.status ??= "cancelled";
    }
  }

  private async history(threadId: string) {
    const result = await this.server.request("thread/read", { threadId, includeTurns: true }, 5000);
    const thread = fields(result.thread);
    if (thread.id !== threadId || !Array.isArray(thread.turns)) return;
    return { turns: thread.turns.map(fields), path: thread.path };
  }

  private async *recover(id: string, child: Child): AsyncGenerator<RuntimeEvent> {
    const history = await this.history(id).catch(() => undefined);
    for (const turn of history?.turns ?? []) {
      if (child.turnId && child.turnId !== turn.id) continue;
      if (turn.status === "completed") child.status ??= "completed";
      if (turn.status === "failed") child.status = "failed";
      if (!Array.isArray(turn.items)) continue;
      for (const value of turn.items) {
        const item = fields(value);
        if (item.type === "userMessage") {
          if (!child.task && Array.isArray(item.content) && item.content.every(block => block.type === "text")) {
            child.task = item.content.map(block => block.text).join("");
          }
        } else if (item.type === "agentMessage" && (!item.phase || item.phase === "final_answer") && typeof item.text === "string") {
          child.result = item.text;
        }
        // 只补实时通知中缺失的条目，避免再次回放增量和已完成的工具。
        if (typeof item.id === "string" && !child.lane.items.has(item.id) && !child.lane.items.has(item.id + ":0")) {
          yield* child.lane.item(item, true);
        }
      }
    }
    const parentId = child.parent ?? this.root;
    child.task ||= await nativeTask(history?.path, id, parentId);
    if (!child.task) {
      const parent = await this.history(parentId);
      for (const turn of parent?.turns ?? []) {
        if (!Array.isArray(turn.items)) continue;
        const spawn = turn.items.find(item => item.tool === "spawnAgent" && receivers(item).includes(id));
        if (typeof spawn?.prompt === "string" && spawn.prompt) {
          child.task = spawn.prompt;
          break;
        }
      }
    }
  }

  async *finish(end: EndStatus): AsyncGenerator<RuntimeEvent> {
    for (const [id, child] of [...this.threads].reverse()) {
      child.task ||= child.lane.task;
      child.result = child.lane.final ?? child.result;
      if (end === "completed" && (!child.task || !child.lane.final || !child.status)) {
        try { yield* this.recover(id, child); } catch { /* 回读失败只结束对应子任务。 */ }
      }
      const status = child.status ?? (end === "cancelled" ? "cancelled" : "failed");
      if (child.result && !child.lane.final) {
        yield child.lane.put({ type: "agentMessage", id: "report", status: "completed", text: child.result });
      }
      yield* child.lane.finish(status);
      yield { type: "ChildEnded", id, status, task: child.task, result: child.result, route: child.parent,
        ...(status === "failed" ? { reason: "Codex child thread did not finish successfully" } : {}) };
    }
  }
}
