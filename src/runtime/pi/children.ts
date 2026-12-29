import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BackgroundTask, EndStatus } from "@tenonade/protocol";
import type { RuntimeEvent } from "../driver.js";
import { blocks, Items, tool, toolKind } from "../items.js";
import { object, string, untilAbort, type Fields, type Stdio } from "../stdio.js";

// Pi 1.10.0 + pi-subagents 0.90.0。只有当前进程已加载扩展才有可用的子任务信号。
export async function hasSubagents(rpc: Stdio, signal: AbortSignal) {
  const catalog = await untilAbort(rpc.request("get_commands", {}, 5000), signal).catch(() => undefined);
  signal.throwIfAborted();
  return Array.isArray(catalog?.commands) && catalog.commands.some(row => row?.name === "subagents" &&
    row.source === "extension" && row.sourceInfo?.source === "npm:pi-subagents");
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// 只允许从本会话已知根目录推导的固定文件，忽略工具返回的任意路径和符号链接。
async function localFile(root: string, ...parts: string[]) {
  try {
    const path = join(await realpath(root), ...parts);
    if (await realpath(path) !== path) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if ((await file.stat()).isFile()) return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch { /* 原生记录可能已经清理。 */ }
}

async function history(parent: string, run: string, index: number) {
  if (!parent.endsWith(".jsonl") || !uuid.test(run)) return;
  const data = await localFile(parent.slice(0, -6), run, "run-" + index, "session.jsonl");
  if (!data) return;
  try {
    const [header, ...entries] = data.trimEnd().split("\n").map(line => JSON.parse(line));
    if (header.type !== "session" || header.parentSession !== parent || !string(header.id)) return;
    return { id: String(header.id), messages: entries.filter(e => e.type === "message").map(e => object(e.message)) };
  } catch { /* 只接受完整的原生记录。 */ }
}

function original(text: unknown) {
  return text === "[prompt redacted]" ? undefined : string(text);
}

interface Child {
  id: string;
  lane: Items;
  task?: string;
  ended?: boolean;
}

function* details(child: Child, messages: Fields[]): Generator<RuntimeEvent> {
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== "toolCall" || !string(block.id) || !string(block.name)) continue;
        if (!child.lane.items.has("tool:" + block.id)) {
          yield child.lane.put(tool("tool:" + block.id, toolKind(block.name), block.name, block.arguments));
        }
      }
    } else if (message.role === "toolResult") {
      const call = child.lane.items.get("tool:" + message.toolCallId);
      if (call?.type === "tool" && call.status === "running") yield child.lane.put({ ...call, status: message.isError ? "failed" : "completed",
        content: blocks(message.content) });
    }
  }
}

function* finish(child: Child, status: EndStatus, result?: string, reason?: string): Generator<RuntimeEvent> {
  if (child.ended) return;
  child.ended = true;
  if (result !== undefined) yield child.lane.put({ type: "agentMessage", id: "report", text: result, status: "completed" });
  yield* child.lane.finish(status);
  yield { type: "ChildEnded", id: child.id, task: child.task, status, result, reason };
}

function asyncRoot() {
  const root = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
  return root ? resolve(root) : join(tmpdir(), "pi-subagents-uid-" + process.getuid?.());
}

// 0.90.0 的异步回执不含报告。status 绑定来源，output-0.log 仅供预览，终稿取原生输出文件。
async function* observe(child: Child, run: string, call: string, parent: string, signal: AbortSignal): AsyncGenerator<RuntimeEvent> {
  let previous = -1;
  let missing = 0;
  for (;;) {
    signal.throwIfAborted();
    const raw = await localFile(asyncRoot(), "async-subagent-runs", run, "status.json");
    if (!raw) return;
    const state = JSON.parse(raw);
    if (state.runId !== run || state.sessionId !== parent || state.toolCallId !== call || state.mode !== "single") return;
    const step = state.steps?.[0];
    const active = ["starting", "running", "pending", "queued", "stopping"].includes(state.state);
    if (!active || step?.toolCount !== previous) {
      const record = await history(parent, run, 0);
      if (record) yield* details(child, record.messages);
      previous = step?.toolCount;
    }
    if (!active) {
      const status = state.state === "complete" ? "completed" : state.state === "stopped" ? "cancelled" : "failed";
      const agent = string(step?.agent);
      const result = agent && /^[\w.-]+$/.test(agent) ? string(await localFile(dirname(parent),
        "subagent-artifacts", [run, agent, "output.md"].join("_"))) : undefined;
      // 最后一份状态和输出文件由两个写入步骤发布，先看到终态时短暂等候正文。
      if (status === "completed" && !result && missing++ < 5) {
        await delay(200, undefined, { signal });
        continue;
      }
      yield* finish(child, status, result, status === "failed" ? "Pi background subtask failed" : undefined);
      return;
    }
    if (Number.isSafeInteger(state.deadlineAt) && Date.now() > state.deadlineAt) return;
    await delay(400, undefined, { signal });
  }
}

export class PiChildren {
  private readonly calls = new Map<string, Fields>();
  private readonly children = new Map<string, Child>();
  private readonly seen = new Set<string>();

  constructor(private readonly parent: string) {}

  private readonly running = new Map<string, BackgroundTask>();
  onBackgroundChange?: () => void;
  get backgroundTasks() { return [...this.running.values()]; }
  get background() { return this.running.size > 0; }

  close() {
    this.running.clear();
    this.onBackgroundChange?.();
  }

  private async *watch(child: Child, run: string, call: string, signal: AbortSignal) {
    this.running.set(child.id, { id: child.id, kind: "subagent", name: child.task?.trim() || run,
      startedAt: Date.now(), stoppable: false });
    this.onBackgroundChange?.();
    try {
      yield* observe(child, run, call, this.parent, signal);
    } finally {
      if (this.running.delete(child.id)) this.onBackgroundChange?.();
    }
  }

  async *read(event: Fields): AsyncGenerator<RuntimeEvent> {
    if (event.toolName !== "subagent") return;
    const call = string(event.toolCallId);
    if (!call) return;
    if (event.type === "tool_execution_start") {
      const args = object(event.args);
      if (!args.action || args.action === "resume") this.calls.set(call, args);
      return;
    }
    const input = this.calls.get(call);
    if (!input || event.type !== "tool_execution_update" && event.type !== "tool_execution_end") return;
    const done = event.type === "tool_execution_end";
    if (done) this.calls.delete(call);
    const data = object(object(done ? event.result : event.partialResult).details);
    const run = string(data.runId);
    if (!run || !uuid.test(run) || input.id === run) return;
    if (data.asyncId) {
      if (!done || event.isError || data.asyncId !== run || data.mode !== "single" || data.toolCallId !== call) return;
      const id = run + ":0";
      if (this.seen.has(id)) return;
      this.seen.add(id);
      const task = original(input.action === "resume" ? input.message : input.task);
      const child: Child = { id, task, lane: new Items(id) };
      const record = await history(this.parent, run, 0);
      yield { type: "ChildStarted", id, task, nativeSessionId: record?.id,
        watch: signal => this.watch(child, run, call, signal) };
      return;
    }
    if (!Array.isArray(data.results)) return;
    for (const [i, row] of data.results.entries()) {
      const index = Number.isSafeInteger(row?.index) && row.index >= 0 ? row.index : i;
      const id = run + ":" + index;
      let child = this.children.get(id);
      if (!child && this.seen.has(id)) continue;
      const record = !child || done ? await history(this.parent, run, index) : undefined;
      if (!child) {
        const args = Array.isArray(input.tasks) ? object(input.tasks[index]) : input;
        const task = original(args.action === "resume" ? args.message : args.task) ?? original(row?.task);
        child = { id, task, lane: new Items(id) };
        this.children.set(id, child);
        this.seen.add(id);
        yield { type: "ChildStarted", id, task, nativeSessionId: record?.id };
      }
      if (!done) continue;
      this.children.delete(id);
      if (record) yield* details(child, record.messages);
      const failed = event.isError || row.exitCode !== 0;
      let result = string(row.finalOutput);
      if (!result && typeof row.agent === "string" && /^[\w.-]+$/.test(row.agent)) {
        result = string(await localFile(dirname(this.parent), "subagent-artifacts", [run, row.agent, index, "output.md"].join("_")));
      }
      yield* finish(child, failed ? "failed" : "completed", result, failed ? "Pi subtask failed" : undefined);
    }
  }
}
