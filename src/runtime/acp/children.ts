import type { EndStatus } from "@tenonade/protocol";
import type { RuntimeEvent, RuntimeTool } from "../driver.js";
import { Items, tool, toolKind } from "../items.js";
import { object, string, type Fields } from "../stdio.js";
import { AgyReader } from "./agy-log.js";

interface Child {
  reader: AgyReader;
  lane: Items;
  pending: (RuntimeTool | undefined)[];
  task?: string;
  result?: string;
  parent?: string;
  linked?: boolean;
}

function createdId(text: string) {
  const marker = /^(?:Created At: [^\n]+\n)?(?:Completed At: [^\n]+\n)?Created the following subagent:\n(\{[\s\S]*?\n\})\n/.exec(text);
  if (!marker) return;
  try {
    const id = string(JSON.parse(marker[1]!).conversationId);
    if (id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return id;
  } catch { /* 非原生创建记录。 */ }
}

function args(value: unknown) {
  return Object.fromEntries(Object.entries(object(value)).map(([key, raw]) => {
    try { return [key, typeof raw === "string" ? JSON.parse(raw) : raw]; }
    catch { return [key, raw]; }
  }));
}

// ACP 的启动回执没有子会话 ID。以同一段原生日志的创建记录和子日志里的父会话来回核对。
export class AgyChildren {
  private readonly root: AgyReader;
  private readonly children = new Map<string, Child>();
  private readonly calls = new Map<string, { task?: string; used?: boolean }>();
  private readonly launches = new Map<string, { task?: string }[]>();

  constructor(sessionId: string, offset: number) {
    this.root = new AgyReader(sessionId, offset);
  }

  observe(update: Fields) {
    if (update.name !== "invoke_subagent" || !string(update.toolCallId)) return;
    const id = String(update.toolCallId);
    const call = this.calls.get(id) ?? {};
    call.task ??= string(object(update.rawInput ?? update.args).Prompt);
    this.calls.set(id, call);
  }

  get watching() { return this.calls.size > 0; }

  private step(reader: AgyReader, row: Fields, events: RuntimeEvent[], child?: Child) {
    const source = reader.sessionId;
    const text = string(row.content);
    if (child && !child.linked) {
      if (row.type !== "SYSTEM_MESSAGE" || !text) return;
      const message = /\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=([\s\S]*)\n<\/SYSTEM_MESSAGE>/.exec(text);
      if (!message || message[1] !== (child.parent ?? this.root.sessionId)) return;
      if (child.task && message[2] !== child.task) return;
      child.task ??= message[2];
      child.linked = true;
    }
    if (row.source !== "MODEL") return;
    if (row.type === "PLANNER_RESPONSE") {
      const tools = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      const launches = [];
      for (const [i, entry] of tools.entries()) {
        const name = string(entry?.name);
        if (!name) continue;
        const input = args(entry.args);
        if (name === "invoke_subagent") {
          launches.push({ task: string(input.Prompt) });
          child?.pending.push(undefined);
        } else if (child) {
          const call = tool("tool:" + row.step_index + ":" + i, toolKind(name), name, input);
          const command = name === "run_command" && string(input.CommandLine);
          if (command) Object.assign(call, { kind: "execute", command, cwd: string(input.Cwd), output: "" });
          child.pending.push(call);
          events.push(child.lane.put(call));
        }
      }
      this.launches.set(source, launches);
      if (child) {
        child.result = tools.length ? undefined : text;
        if (text) events.push(child.lane.put({ id: "message:" + row.step_index, type: "agentMessage", text, status: "completed" }));
      }
    } else if (row.type === "GENERIC" && text) {
      const call = child?.pending.shift();
      if (call && child) {
        events.push(child.lane.put({ ...call, status: "completed" }));
        return;
      }
      const id = createdId(text);
      if (!id || id === this.root.sessionId || this.children.has(id)) return;
      const launch = this.launches.get(source)?.shift();
      if (!launch) return;
      if (!child) {
        const call = [...this.calls.values()].find(c => !c.used && (!c.task || !launch.task || c.task === launch.task));
        if (!call) return;
        call.used = true;
        launch.task ??= call.task;
      }
      const parent = child?.reader.sessionId;
      this.children.set(id, { reader: new AgyReader(id), lane: new Items(id), pending: [], parent, task: launch.task });
      events.push({ type: "ChildStarted", id, task: launch.task, nativeSessionId: id, route: parent });
    }
  }

  async *read(): AsyncGenerator<RuntimeEvent> {
    if (!this.watching) return;
    const events: RuntimeEvent[] = [];
    await this.root.read(row => this.step(this.root, row, events));
    for (const child of this.children.values()) {
      await child.reader.read(row => this.step(child.reader, row, events, child));
    }
    yield* events;
  }

  async *finish(status: EndStatus): AsyncGenerator<RuntimeEvent> {
    yield* this.read();
    for (const [id, child] of [...this.children].reverse()) {
      yield { type: "ChildEnded", id, route: child.parent, status: child.result ? "completed" : status,
        task: child.task, result: child.result };
    }
  }
}
