import type { BackgroundTask, EndStatus } from "@tenonade/protocol";
import type { RuntimeEvent } from "../driver.js";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { asksAsync, CodexItems, turnEnded } from "./events.js";
import { agentName, duration } from "./history.js";
import { fields, type AppServer, type Fields, type Incoming } from "./rpc.js";

// 父轮结束后，子线程的审批、提问和回答仍由原轮处理。
interface Owner {
  request?: (message: Incoming, lane: CodexItems) => Generator<RuntimeEvent>;
  question: (message: Incoming, lane: CodexItems) => Generator<RuntimeEvent>;
  echo: (thread: string, item: Fields) => void;
  settle: (thread: string, lane: CodexItems) => AsyncGenerator<RuntimeEvent>;
}

interface Child {
  /** 卡片的路由。首轮用线程 ID，再次派活时加上子轮 ID。 */
  id: string;
  thread: string;
  startedAt: number;
  ended?: boolean;
  owner?: Owner;
  backgroundEnd?: (status: EndStatus) => Promise<void>;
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

  get tasks(): BackgroundTask[] {
    return [...this.pending.values()].map(child => ({
      id: child.id, kind: "subagent", startedAt: child.startedAt, stoppable: !!child.turnId,
      name: child.agentName || child.task?.trim() || child.lane.task?.trim() || child.thread,
    }));
  }

  async stop(id: string, server: AppServer) {
    const child = [...this.pending.values()].find(child => child.id === id);
    if (child?.turnId && child.backgroundEnd) {
      await server.request("turn/interrupt", { threadId: child.thread, turnId: child.turnId }, 3000);
    }
  }

  add(id: string, child: Child) {
    this.pending.set(id, child);
  }

  receive(message: Incoming) {
    const { method, params, id: request } = message;
    const id = String(params.threadId);
    const child = this.pending.get(id);
    if (!child) return false;
    if (!child.backgroundEnd) return true;
    const { lane, stream } = child;
    if (request !== undefined) {
      if (!child.owner?.request || params.turnId !== child.turnId) return false;
      for (const event of child.owner.request(message, lane)) stream?.enqueue(event);
      return true;
    }
    if (method === "serverRequest/resolved") {
      const { requestId } = params;
      if (typeof requestId === "number" || typeof requestId === "string") child.requests.get(requestId)?.abort();
    } else if (method === "turn/completed" || method === "thread/closed") {
      const turn = method === "turn/completed" && fields(params.turn);
      if (turn && turn.id !== child.turnId) return false;
      const status = turn ? turnEnded(turn).status : "failed";
      child.durationMs = turn ? duration(turn.durationMs) : undefined;
      child.status = status;
      const finish = child.backgroundEnd;
      child.backgroundEnd = undefined;
      void finish(status).catch(() => child.close?.()).finally(() => {
        if (this.pending.delete(id)) this.changed();
      });
    } else if (params.turnId === child.turnId) {
      let events = lane.read(message);
      if (method === "item/started" || method === "item/completed") {
        const item = fields(params.item);
        child.owner?.echo(id, item);
        if (method === "item/completed" && asksAsync(item) && child.owner) events = child.owner.question(message, lane);
      }
      for (const event of events) stream?.enqueue(event);
    }
    return true;
  }

  close(cancelled: boolean) {
    for (const child of this.pending.values()) {
      cancelRequests(child);
      if (cancelled) child.stream?.enqueue({ type: "ChildEnded", id: child.id, status: "cancelled", task: child.task });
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
    yield* this.start(id, id, parent, task, name);
  }

  // 已结束的子线程又被派活。上一张卡保留结果，新一轮另建一张。
  *restart(thread: string, turnId: string): Generator<RuntimeEvent> {
    const { parent, agentName } = this.threads.get(thread)!;
    const open = [...this.threads.values()].some(child => child.id === parent && !child.ended);
    yield* this.start(thread, thread + ":" + turnId, open ? parent : undefined, undefined, agentName);
  }

  private *start(thread: string, id: string, parent?: string, task?: string, name?: string): Generator<RuntimeEvent> {
    const child: Child = { id, thread, startedAt: Date.now(), requests: new Map(), lane: new CodexItems(id), task, parent, agentName: name };
    this.threads.set(thread, child);
    yield { type: "ChildStarted", route: parent, id, task, nativeSessionId: thread, agentName: name,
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
          if (!child.task && !item.clientId && Array.isArray(item.content) && item.content.every(block => block.type === "text")) {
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
    if (!child.task && child.id === id) {
      const parent = await this.history(this.threadOf(child.parent) ?? this.root);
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

  private threadOf(route?: string) {
    return [...this.threads].find(([, child]) => child.id === route)?.[0];
  }

  of(lane: CodexItems) {
    return [...this.threads.values()].find(child => child.lane === lane);
  }

  running(thread: string) {
    const child = this.threads.get(thread);
    return !!child && !child.ended && !!continues(child);
  }

  cancelRequests(keepRunning: boolean) {
    for (const child of this.threads.values()) if (!keepRunning || !continues(child)) cancelRequests(child);
  }

  async *finish(end: EndStatus, background: BackgroundChildren, owner: Owner): AsyncGenerator<RuntimeEvent> {
    for (const [id, child] of [...this.threads].reverse()) {
      if (child.ended) continue;
      if (end === "completed" && continues(child)) {
        child.owner = owner;
        child.backgroundEnd = async status => {
          for await (const event of owner.settle(id, child.lane)) child.stream?.enqueue(event);
          for await (const event of this.complete(id, child, status)) child.stream?.enqueue(event);
        };
        background.add(id, child);
        continue;
      }
      yield* this.complete(id, child, end);
    }
  }

  // 子轮先于父轮结束。保留登记，避免 wait 和重复的活动通知再建卡。
  async *complete(id: string, child: Child, end: EndStatus): AsyncGenerator<RuntimeEvent> {
    if (child.ended) return;
    child.task ||= child.lane.task;
    child.result = child.lane.final ?? child.result;
    if (end === "completed" && (!child.task || !child.lane.final || !child.status)) {
      try { yield* this.recover(id, child); } catch { /* 回读失败只结束对应子任务。 */ }
    }
    child.ended = true;
    cancelRequests(child);
    const status = child.status ?? (end === "cancelled" ? "cancelled" : "failed");
    if (child.result && !child.lane.final) {
      yield child.lane.put({ type: "agentMessage", id: "report", status: "completed", text: child.result });
    }
    yield* child.lane.finish(status);
    const event: RuntimeEvent = { type: "ChildEnded", id: child.id, status, task: child.task, result: child.result, route: child.parent,
      agentName: child.agentName, durationMs: child.durationMs,
      ...(status === "failed" ? { reason: "Codex child thread did not finish successfully" } : {}) };
    if (child.stream) {
      child.stream.enqueue(event);
      child.close?.();
    } else yield event;
  }
}
