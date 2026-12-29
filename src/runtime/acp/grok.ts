import type { BackgroundTask } from "@tenonade/protocol";
import { commandName } from "../background.js";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Continuations } from "../continuations.js";
import type { RuntimeEvent, TurnCallbacks } from "../driver.js";
import { object, string, untilAbort, type Fields, type Launch, type TurnInbox } from "../stdio.js";
import type { AcpItems } from "./events.js";
import { atLeast, createAcpDriver } from "./client.js";
import { acpTool } from "./tools.js";

// Grok 的 session_summary 是摘要，标题单独保存在当前会话的 summary.json。
async function grokFile(cwd: string, id: string, file: string) {
  if (!/^[\w-]+$/.test(id)) return;
  const root = join(process.env.GROK_HOME || join(homedir(), ".grok"), "sessions");
  let group = encodeURIComponent(cwd);
  if (group.length > 255) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && (await readFile(join(root, entry.name, ".cwd"), "utf8").catch(() => "")).trimEnd() === cwd) {
        group = entry.name;
        break;
      }
    }
  }
  return join(root, group, id, file);
}

async function grokTitle(cwd: string, id: string) {
  const path = await grokFile(cwd, id, "summary.json");
  if (!path) return;
  const summary = JSON.parse(await readFile(path, "utf8"));
  return string(summary.generated_title);
}

// Grok 同时发送协议事件和宿主状态。初始化清单、队列长度及重复的结算信号都不属于会话正文。
const grokStatus = new Set([
  "_x.ai/session/setup", "_x.ai/queue/changed", "_x.ai/mcp/server_status", "_x.ai/mcp/init_progress",
  "_x.ai/mcp_initialized", "_x.ai/session/prompt_complete", "_x.ai/mcp/servers_updated",
  "_x.ai/models/update", "_x.ai/settings/update", "_x.ai/announcements/update",
]);
const grokUpdates = new Set([
  "hook_execution", "hook_run_started", "response_completed", "tool_call_delta_chunk", "turn_completed",
  "background_tasks", "subagent_progress", "last_turn_summary",
  "session_summary_generated", "pending_interaction", "interaction_resolved", "model_changed",
]);

export function createGrokDriver(command = "grok", launch?: Launch) {
  return createAcpDriver({
    harness: "grok", command, launch, systemInstructions: true,
    capabilities: { resume: true, plan: false, contextCompaction: false },
    toolMeta: "x.ai/tool", importArgs: ["agent", "--no-leader", "stdio"],
    sessionLog: { kind: "updates", path: (cwd, id) => grokFile(cwd, id, "updates.jsonl") },
    args(tools) {
      // --allow 必须放在 agent 前。共享进程不接受本次启动的权限规则。
      if (!tools?.length) return ["agent", "stdio"];
      return [...tools.flatMap(name => ["--allow", `MCPTool(tenon__${name})`]), "agent", "--no-leader", "stdio"];
    },
    notifications: {
      method: "_x.ai/session_notification", status: grokStatus, updates: grokUpdates,
      title: "session_summary_generated", readTitle: grokTitle,
    },
    initialize(info, config, tenonTools) {
      const version = string(object(info._meta).agentVersion);
      const permissions = atLeast(version, 0, 92);
      const subagents = atLeast(version, 0, 116);
      // 首轮权限随新建或续接请求一起提交，之后通过原生通知切换。
      const access = permissions && !config.planMode && config.permissionMode;
      return {
        version, subagents, background: subagents ? GrokBackground : undefined,
        meta: {
          ...(permissions && tenonTools?.includes("ask_questions") ? { askUserQuestion: false } : {}),
          ...(access ? { autoMode: access === "auto", yoloMode: access === "full-access" } : {}),
        },
        access: permissions ? { notify: {
          modes: ["approval-required", "auto", "full-access"],
          set(rpc, sessionId, mode) {
            rpc.write({ method: "_x.ai/yolo_mode_changed", params: {
              sessionId, yolo_mode: mode === "full-access", auto_mode: mode === "auto",
            } });
          },
        } } : undefined,
      };
    },
  });
}

interface Command {
  id: string;
  startedAt: number;
  finish?: (result?: Fields) => void;
}

// Grok 1.0.116 通过扩展通知交回后台结果，唤醒的 prompt 没有对应的客户端 RPC。
class GrokBackground {
  readonly next = new Continuations<Fields>();
  private wake?: string;
  private readonly jobs = new Map<string, BackgroundTask>();
  get backgroundTasks() { return [...this.jobs.values()]; }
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
      if (task && call) this.commands.set(task, { id: "tool:" + call, startedAt: Date.now() });
      return true;
    }
    if (frame.method === "_x.ai/task_completed") {
      const snapshot = object(update.task_snapshot);
      const id = String(snapshot.task_id);
      this.commands.get(id)?.finish?.(snapshot);
      this.commands.delete(id);
      if (this.jobs.delete(id)) this.changed();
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
    for (const [id, job] of this.commands) {
      const item = items.items.get(job.id);
      if (job.finish || item?.type !== "tool") continue;
      if (!this.jobs.has(id)) this.addCommand(id, job, items);
      const finish = callbacks.backgroundTool?.(item);
      job.finish = result => {
        const status = !result || result.explicitly_killed ? "cancelled" : result.exit_code === 0 ? "completed" : "failed";
        finish?.(acpTool(job.id, { status, rawOutput: result }, item));
      };
      items.items.delete(job.id);
      yield { type: "ItemUpdated", item: { ...item, status: "running" } };
    }
  }

  private addCommand(id: string, job: Command, items: AcpItems) {
    const item = items.items.get(job.id);
    if (item?.type !== "tool") return;
    const name = string(object(item.rawInput).description)?.trim() || commandName(item.command || item.title);
    this.jobs.set(id, { id, kind: "command", command: item.command, name, startedAt: job.startedAt, stoppable: false });
    this.changed();
  }

  // 启动通知只有摘要。用同一工具回执里的 ID 关联原始 prompt。
  rememberTask(update: Fields, items: AcpItems) {
    const output = object(update.rawOutput);
    if (output.type === "BackgroundTaskStarted") {
      const id = String(output.task_id);
      const job = this.commands.get(id);
      if (job) this.addCommand(id, job, items);
      return;
    }
    const text = string(output.text);
    const id = text && /^Subagent started in background\.\nsubagent_id: ([\w-]+)\n/.exec(text)?.[1];
    if (!id) return;
    const tool = items.items.get("tool:" + update.toolCallId);
    const task = tool?.type === "tool" && string(object(tool.rawInput).prompt);
    if (task) this.tasks.set(id, task);
  }

  notification(update: Fields) {
    if (update.sessionUpdate === "subagent_spawned") return this.spawn(update);
  }

  private *spawn(update: Fields): Generator<RuntimeEvent> {
    const id = String(update.subagent_id);
    const done = this.children.get(id);
    if (!done) return;
    const task = this.tasks.get(id);
    this.tasks.delete(id);
    this.jobs.set(id, { id, kind: "subagent", name: string(update.description) || task?.trim() || id,
      startedAt: Date.now(), stoppable: false });
    this.changed();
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
      if (this.children.get(id)?.promise === done) {
        this.children.delete(id);
        this.jobs.delete(id);
        this.changed();
      }
    }
  }

  close(cancelled = false) {
    this.next.close();
    for (const job of this.commands.values()) job.finish?.();
    for (const child of this.children.values()) child.resolve({ status: cancelled ? "cancelled" : "failed" });
    const running = this.running;
    this.commands.clear();
    this.jobs.clear();
    this.children.clear();
    if (running) this.changed();
  }
}
