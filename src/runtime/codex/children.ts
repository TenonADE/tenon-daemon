import type { EndStatus } from "@tenonade/protocol";
import type { RuntimeEvent } from "../driver.js";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { CodexItems, turnEnded } from "./events.js";
import { agentName, duration } from "./history.js";
import { fields, type AppServer, type Fields, type Incoming } from "./rpc.js";

type Request = (message: Incoming, lane: CodexItems) => Generator<RuntimeEvent>;

interface Child {
  request?: Request;
  requests: Map<string | number, AbortController>;
  lane: CodexItems;
  parent?: string;
  task?: string;
  agentName?: string;
  durationMs?: number;
  status?: EndStatus;
  result?: string;
  turnId?: string;
  stream?: ReadableStreamDefaultController<RuntimeEvent>;
  close?: () => void;
}

function continues(child: Child) {
  return child.turnId && !child.status;
}

function cancelRequests(child: Child) {
  for (const pending of child.requests.values()) pending.abort();
}

// 进程在 RPC 应答之前就可能推送子线程通知。接收时先建立线程归属，消费时再创建卡片。
export function receivers(item: Fields) {
  if (item.type === "subAgentActivity" && typeof item.agentThreadId === "string") return [item.agentThreadId];
  if (item.type === "collabAgentToolCall" && item.tool === "spawnAgent" && Array.isArray(item.receiverThreadIds)) {
    return item.receiverThreadIds.filter(id => typeof id === "string");
  }
  return [];
}

// 父轮已经结束的子线程继续向原来的只读子会话交付，不能串到下一轮。
export class BackgroundChildren {
  private readonly pending = new Map<string, Child>();

  constructor(private changed: () => void) {}

  get running() { return this.pending.size > 0; }

  add(id: string, child: Child) {
    this.pending.set(id, child);
  }

  receive(message: Incoming) {
    const { method, params, id: request } = message;
    const id = String(params.threadId);
    const child = this.pending.get(id);
    if (!child) return false;
    const { lane, stream } = child;
    if (request !== undefined) {
      if (!child.request || params.turnId !== child.turnId) return false;
      for (const event of child.request(message, lane)) stream?.enqueue(event);
      return true;
    }
    if (method === "serverRequest/resolved") {
      const { requestId } = params;
      if (typeof requestId === "number" || typeof requestId === "string") child.requests.get(requestId)?.abort();
    } else if (method === "turn/completed" || method === "thread/closed") {
      const turn = method === "turn/completed" && fields(params.turn);
      if (turn && turn.id !== child.turnId) return false;
      const status = turn ? turnEnded(turn).status : "failed";
      const result = lane.final ?? child.result;
      this.pending.delete(id);
      cancelRequests(child);
      for (const event of lane.finish(status)) stream?.enqueue(event);
      stream?.enqueue({ type: "ChildEnded", id, status, task: child.task ?? lane.task, result, route: child.parent,
        agentName: child.agentName, durationMs: turn ? duration(turn.durationMs) : undefined });
      child.close?.();
      this.changed();
    } else if (params.turnId === child.turnId) {
      for (const event of lane.read({ method, params })) stream?.enqueue(event);
    }
    return true;
  }

  close(cancelled: boolean) {
    for (const [id, child] of this.pending) {
      cancelRequests(child);
      if (cancelled) child.stream?.enqueue({ type: "ChildEnded", id, status: "cancelled", task: child.task });
      child.close?.();
    }
    this.pending.clear();
  }
}

export class Children {
  readonly threads = new Map<string, Child>();
  constructor(private server: AppServer, private root: string) {}

  async *register(id: string, parent?: string, task?: string, name?: string): AsyncGenerator<RuntimeEvent> {
    if (id === this.root) return;
    const existing = this.threads.get(id);
    if (existing) {
      existing.task ||= task;
      existing.agentName ||= name;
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
    const child: Child = { requests: new Map(), lane: new CodexItems(id), task, parent, agentName: name };
    this.threads.set(id, child);
    yield { type: "ChildStarted", route: parent, id, task, nativeSessionId: id, agentName: name,
      watch: signal => new ReadableStream<RuntimeEvent>({
        start(controller) {
          child.stream = controller;
          const close = child.close = () => {
            signal.removeEventListener("abort", close);
            child.stream?.close();
            child.stream = undefined;
          };
          signal.addEventListener("abort", close, { once: true });
        },
      }) };
  }

  async *activity(item: Fields, parent?: string): AsyncGenerator<RuntimeEvent> {
    for (const id of receivers(item)) {
      yield* this.register(id, parent, typeof item.prompt === "string" ? item.prompt : undefined, agentName(item.agentPath));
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
      child.durationMs ??= duration(turn.durationMs);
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

  cancelRequests(keepRunning: boolean) {
    for (const child of this.threads.values()) if (!keepRunning || !continues(child)) cancelRequests(child);
  }

  async *finish(end: EndStatus, background: BackgroundChildren, request?: Request): AsyncGenerator<RuntimeEvent> {
    for (const [id, child] of [...this.threads].reverse()) {
      child.task ||= child.lane.task;
      child.result = child.lane.final ?? child.result;
      if (end === "completed" && continues(child)) {
        child.request = request;
        background.add(id, child);
        continue;
      }
      if (end === "completed" && (!child.task || !child.lane.final || !child.status)) {
        try { yield* this.recover(id, child); } catch { /* 回读失败只结束对应子任务。 */ }
      }
      const status = child.status ?? (end === "cancelled" ? "cancelled" : "failed");
      if (child.result && !child.lane.final) {
        yield child.lane.put({ type: "agentMessage", id: "report", status: "completed", text: child.result });
      }
      yield* child.lane.finish(status);
      const event: RuntimeEvent = { type: "ChildEnded", id, status, task: child.task, result: child.result, route: child.parent,
        agentName: child.agentName, durationMs: child.durationMs,
        ...(status === "failed" ? { reason: "Codex child thread did not finish successfully" } : {}) };
      if (child.stream) {
        child.stream.enqueue(event);
        child.close?.();
      } else yield event;
    }
  }
}
