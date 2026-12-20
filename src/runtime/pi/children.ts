import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { EndStatus } from "@tenonade/protocol";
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
        yield child.lane.put(tool("tool:" + block.id, toolKind(block.name), block.name, block.arguments));
      }
    } else if (message.role === "toolResult") {
      const call = child.lane.items.get("tool:" + message.toolCallId);
      if (call?.type === "tool") yield child.lane.put({ ...call, status: message.isError ? "failed" : "completed",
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

export class PiChildren {
  private readonly calls = new Map<string, Fields>();
  private readonly children = new Map<string, Child>();

  constructor(private readonly parent: string) {}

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
    if (!run || !uuid.test(run) || data.asyncId || input.id === run || !Array.isArray(data.results)) return;
    for (const [i, row] of data.results.entries()) {
      const index = Number.isSafeInteger(row?.index) && row.index >= 0 ? row.index : i;
      const id = run + ":" + index;
      let child = this.children.get(id);
      if (child?.ended) continue;
      const record = !child || done ? await history(this.parent, run, index) : undefined;
      if (!child) {
        const args = Array.isArray(input.tasks) ? object(input.tasks[index]) : input;
        const task = original(args.action === "resume" ? args.message : args.task) ?? original(row?.task);
        child = { id, task, lane: new Items(id) };
        this.children.set(id, child);
        yield { type: "ChildStarted", id, task, nativeSessionId: record?.id };
      }
      if (!done) continue;
      if (record) yield* details(child, record.messages);
      const failed = event.isError || row.exitCode !== 0;
      let result = string(row.finalOutput);
      if (!result && typeof row.agent === "string" && /^[\w.-]+$/.test(row.agent)) {
        result = string(await localFile(dirname(this.parent), "subagent-artifacts", [run, row.agent, index, "output.md"].join("_")));
      }
      yield* finish(child, failed ? "failed" : "completed", result, failed ? "Pi 子任务执行失败" : undefined);
    }
  }
}
