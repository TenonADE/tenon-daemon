import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AgyChildren } from "../../src/runtime/acp/children.js";
import { tempHome } from "../helpers.js";

afterEach(() => { vi.unstubAllEnvs(); });

async function collect<T>(stream: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function fixture() {
  const home = tempHome();
  const source = randomUUID();
  const child = randomUUID();
  vi.stubEnv("ANTIGRAVITY_HOME", home);
  function log(id: string, step_index: number, type: string, extra: object) {
    const folder = join(home, "brain", id, ".system_generated", "logs");
    mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, "transcript.jsonl"), JSON.stringify({ type, source: "MODEL", step_index, status: "DONE", ...extra }) + "\n");
  }
  const create = (id: string) => ({ content: "Created At: time\nCompleted At: time\nCreated the following subagent:\n" +
    JSON.stringify({ conversationId: id, logAbsoluteUri: "file:///other/transcript.jsonl" }, null, 2) + "\nNext" });
  function link(id: string, parent: string, task: string) {
    log(id, 0, "SYSTEM_MESSAGE", { source: "SYSTEM", content: "<SYSTEM_MESSAGE>\n[Message] timestamp=now sender=" +
      parent + " priority=MESSAGE_PRIORITY_HIGH content=" + task + "\n</SYSTEM_MESSAGE>" });
  }
  const launch = (task: string) => ({ tool_calls: [{ name: "invoke_subagent", args: { Prompt: JSON.stringify(task) } }] });
  const call = { name: "invoke_subagent", rawInput: { Prompt: "task\n1" }, toolCallId: "a" };
  const f = new AgyChildren(source, 0);
  return { f, source, child, call, create, link, launch, log };
}

it("agy 原生创建记录与父 ID 双向匹配，去重更新和终稿，按直接父会话关联嵌套任务", async () => {
  const { f, source, child, call, create, link, launch, log } = fixture();
  f.observe(call);
  f.observe({ ...call, status: "completed" });
  log(source, 0, "PLANNER_RESPONSE", launch("task\n1"));
  log(source, 1, "GENERIC", create(child));
  log(source, 2, "GENERIC", create(child));
  link(child, source, "task\n1");
  const nested = randomUUID();
  log(child, 1, "PLANNER_RESPONSE", launch("nested"));
  log(child, 2, "GENERIC", create(nested));
  link(nested, child, "nested");
  log(nested, 1, "PLANNER_RESPONSE", { content: "inner report" });
  const start = await collect(f.read());
  expect(start).toMatchObject([
    { type: "ChildStarted", id: child, task: "task\n1", nativeSessionId: child },
    { type: "ChildStarted", id: nested, route: child, task: "nested" },
    { type: "ItemAdded", route: nested, item: { type: "agentMessage", text: "inner report" } },
  ]);
  expect(await collect(f.read())).toEqual([]);
  log(child, 3, "PLANNER_RESPONSE", { tool_calls: [{ name: "send_message", args: { Message: '"progress"' } }] });
  log(child, 4, "GENERIC", { content: "Message sent" });
  log(child, 5, "PLANNER_RESPONSE", { content: "  final\n" });
  log(child, 5, "PLANNER_RESPONSE", { content: "duplicate" });
  const end = await collect(f.finish("completed"));
  expect(end.filter(e => e.type === "ChildEnded")).toMatchObject([
    { route: child, id: nested, result: "inner report" }, { id: child, result: "  final\n" },
  ]);
  expect(end.filter(e => e.type === "ItemAdded" && e.item.type === "agentMessage")).toHaveLength(1);
});

it("agy 启动、管理和等待不产生虚假任务，错误来源和消息送达回执不能作为子任务报告", async () => {
  const { f, source, child, call, create, link, launch, log } = fixture();
  f.observe({ name: "manage_subagents", toolCallId: "manage" });
  f.observe({ name: "wait", toolCallId: "wait" });
  f.observe(call);
  expect(await collect(f.read())).toEqual([]);
  log(source, 0, "PLANNER_RESPONSE", launch("task\n1"));
  log(source, 1, "GENERIC", create("../../other"));
  log(source, 2, "GENERIC", create(child));
  link(child, "unrelated", "task\n1");
  log(child, 1, "PLANNER_RESPONSE", { content: "private" });
  log(source, 3, "SYSTEM_MESSAGE", { content: "Message sent: completion summary" });
  const result = await collect(f.finish("completed"));
  expect(result).toMatchObject([{ type: "ChildStarted", id: child }, { type: "ChildEnded", id: child, result: undefined }]);
  expect(JSON.stringify(result)).not.toContain("private");
});

it("agy 子任务的 run_command 归为运行命令，带上命令和目录", async () => {
  const { f, source, child, call, create, link, launch, log } = fixture();
  f.observe(call);
  log(source, 0, "PLANNER_RESPONSE", launch("task\n1"));
  log(source, 1, "GENERIC", create(child));
  link(child, source, "task\n1");
  log(child, 1, "PLANNER_RESPONSE", { tool_calls: [{ name: "run_command", args: { CommandLine: '"ls -la"', Cwd: '"/tmp"', WaitMsBeforeAsync: "500" } }] });
  expect(await collect(f.read())).toMatchObject([
    { type: "ChildStarted" },
    { type: "ItemAdded", route: child, item: { kind: "execute", title: "run_command", command: "ls -la", cwd: "/tmp" } },
  ]);
});
