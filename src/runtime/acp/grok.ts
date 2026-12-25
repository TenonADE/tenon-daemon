import { Continuations } from "../continuations.js";
import type { RuntimeEvent, TurnCallbacks } from "../driver.js";
import { object, string, untilAbort, type Fields, type TurnInbox } from "../stdio.js";
import type { AcpItems } from "./events.js";
import { acpTool } from "./tools.js";

interface Command {
  id: string;
  finish?: (result?: Fields) => void;
}

// Grok 1.0.116 通过扩展通知交回后台结果，唤醒的 prompt 没有对应的客户端 RPC。
export class GrokBackground {
  readonly next = new Continuations<Fields>();
  private wake?: string;
  private readonly commands = new Map<string, Command>();
  private readonly children = new Map<string, PromiseWithResolvers<Fields>>();
  private readonly tasks = new Map<string, string>();

  constructor(private changed: () => void) {}

  get running() { return this.commands.size + this.children.size > 0; }

  receive(frame: Fields, active?: TurnInbox) {
    const params = object(frame.params);
    const update = object(params.update);
    const notification = frame.method === "_x.ai/session_notification";
    if (frame.method === "_x.ai/task_backgrounded") {
      const task = string(update.task_id), call = string(update.tool_call_id);
      if (task && call) this.commands.set(task, { id: "tool:" + call });
      return true;
    }
    if (frame.method === "_x.ai/task_completed") {
      const snapshot = object(update.task_snapshot);
      const id = String(snapshot.task_id);
      this.commands.get(id)?.finish?.(snapshot);
      if (this.commands.delete(id) && !this.running) this.changed();
      return true;
    }
    if (frame.method === "session/update" && update.sessionUpdate === "tool_call_update" &&
        object(update.rawOutput).type === "Bash") {
      // 原命令的最后一次输出还会随 task_completed 给出，不能写到用户的新轮次里。
      for (const job of this.commands.values()) if (job.finish && job.id === "tool:" + update.toolCallId) return true;
    }
    if (notification && update.sessionUpdate === "subagent_spawned" && string(update.subagent_id)) {
      this.children.set(String(update.subagent_id), Promise.withResolvers<Fields>());
    }
    if (notification && update.sessionUpdate === "subagent_finished") {
      this.children.get(String(update.subagent_id))?.resolve(update);
      return true;
    }
    if (frame.method === "_x.ai/queue/changed") {
      const id = string(params.runningPromptId);
      if (id && id !== this.wake && /^(task|subagent)-completed-/.test(id)) {
        this.wake = id;
        this.next.start(id, string(params.runningText));
      }
      return true;
    }
    if (!this.wake) return false;
    const pending = this.next.pending;
    if (notification && update.sessionUpdate === "turn_completed") {
      if (update.prompt_id !== this.wake) return true;
      this.wake = undefined;
      frame = { result: { stopReason: update.stop_reason, usage: update.usage } };
    } else {
      const id = string(object(params._meta).promptId);
      if (id && id !== this.wake) return true;
    }
    if (pending) pending.frames.push(frame);
    else active?.push(frame);
    return true;
  }

  *watchCommands(items: AcpItems, callbacks: TurnCallbacks): Generator<RuntimeEvent> {
    for (const job of this.commands.values()) {
      const item = items.items.get(job.id);
      if (job.finish || item?.type !== "tool") continue;
      const finish = callbacks.backgroundTool?.(job.id);
      job.finish = result => {
        const status = !result || result.explicitly_killed ? "cancelled" : result.exit_code === 0 ? "completed" : "failed";
        finish?.(acpTool(job.id, { status, rawOutput: result }, item));
      };
      items.items.delete(job.id);
      yield { type: "ItemUpdated", item: { ...item, status: "running" } };
    }
  }

  // 启动通知只有摘要。用同一工具回执里的 ID 关联原始 prompt。
  rememberTask(update: Fields, items: AcpItems) {
    const text = string(object(update.rawOutput).text);
    const id = text && /^Subagent started in background\.\nsubagent_id: ([\w-]+)\n/.exec(text)?.[1];
    if (!id) return;
    const tool = items.items.get("tool:" + update.toolCallId);
    const task = tool?.type === "tool" && string(object(tool.rawInput).prompt);
    if (task) this.tasks.set(id, task);
  }

  *spawn(update: Fields): Generator<RuntimeEvent> {
    const id = String(update.subagent_id);
    const done = this.children.get(id);
    if (!done) return;
    const task = this.tasks.get(id);
    this.tasks.delete(id);
    yield { type: "ChildStarted", id, task, nativeSessionId: string(update.child_session_id),
      watch: signal => this.report(id, done.promise, signal) };
  }

  private async *report(id: string, done: Promise<Fields>, signal: AbortSignal): AsyncGenerator<RuntimeEvent> {
    try {
      const update = await untilAbort(done, signal);
      const status = update.status === "completed" ? "completed" : update.status === "cancelled" ? "cancelled" : "failed";
      const result = typeof update.output === "string" ? update.output : undefined;
      if (result !== undefined) yield { type: "ItemAdded", route: id, item: { id: "report", type: "agentMessage", status, text: result } };
      yield { type: "ChildEnded", id, status, result };
    } finally {
      if (this.children.get(id)?.promise === done && this.children.delete(id) && !this.running) this.changed();
    }
  }

  close(cancelled = false) {
    this.next.close();
    for (const job of this.commands.values()) job.finish?.();
    for (const child of this.children.values()) child.resolve({ status: cancelled ? "cancelled" : "failed" });
    const running = this.running;
    this.commands.clear();
    this.children.clear();
    if (running) this.changed();
  }
}
