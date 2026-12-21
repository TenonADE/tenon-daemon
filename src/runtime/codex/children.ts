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
      const [first] = await this.history(id).catch(() => []);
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
    if (thread.id !== threadId || !Array.isArray(thread.turns)) return [];
    return thread.turns.map(fields);
  }

  private async *recover(id: string, child: Child): AsyncGenerator<RuntimeEvent> {
    const history = await this.history(id).catch(() => []);
    for (const turn of history) {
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
    if (!child.task) {
      const parent = await this.history(child.parent ?? this.root);
      for (const turn of parent) {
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
