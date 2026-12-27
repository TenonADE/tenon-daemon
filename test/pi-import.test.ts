import { fork, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createPiDriver } from "../src/runtime/pi/index.js";
import { tempHome, testCore, testProject } from "./helpers.js";

const timestamp = (at: number) => new Date(at).toISOString();
const message = (role: string, content: unknown, fields = {}) => ({
  type: "message", message: { role, content, timestamp: 999, ...fields },
});
const user = (text: string) => message("user", text);
const text = (text: string) => ({ type: "text", text });
const assistant = (content: unknown[], stopReason = "stop") => message("assistant", content, { stopReason });
const bash = { type: "toolCall", name: "bash", id: "cmd", arguments: { command: "pwd" } };

function fixture() {
  const agent = tempHome(), cwd = testProject().path;
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const dir = join(agent, "sessions", "--" + cwd.slice(1).replaceAll("/", "-") + "--");
  const launches: string[][] = [];
  const driver = createPiDriver("pi", (cwd, args) => {
    launches.push(args);
    return fork(new URL("./fixtures/pi-rpc.mjs", import.meta.url), ["pi"], {
      silent: true, cwd, detached: true,
    }) as ChildProcessWithoutNullStreams;
  });
  function save(id: string, rows: object[], directory = dir, header = {}) {
    mkdirSync(directory, { recursive: true });
    const entries = [{ type: "session", id, cwd, timestamp: timestamp(0), ...header },
      ...rows.map((row, i) => ({ id: String(i + 1), parentId: i ? String(i) : null, timestamp: timestamp(i + 1), ...row }))];
    writeFileSync(join(directory, id + ".jsonl"), entries.map(e => JSON.stringify(e)).join("\n") + "\n");
  }
  const signal = new AbortController().signal;
  return { agent, dir, cwd, driver, launches, save, list: () => driver.listExternalSessions!(cwd, signal),
    read: () => driver.readExternalSession!(cwd, "native", signal) };
}

it("按文件头核对项目和 ID，跳过空记录、子代理目录、注入和无关目录，保留用户分叉", async () => {
  const { cwd, dir, list, save, launches } = fixture();
  expect(await list()).toEqual([]);
  save("empty", [message("system", "rules"), { type: "custom_message", content: "extra" },
    user("<kettu-plan>plan</kettu-plan>"), user('<tenon-event kind="instructions">rules</tenon-event>')]);
  save("child", [user("task")], join(dir, "native", "run", "run-0"));
  save("other", [user("wrong")], dir, { cwd: dir });
  save("native", [
    { type: "session_info", name: "old" }, message("user", [text("<kettu-context>rules</kettu-context>"), text("hello")]),
    { type: "session_info", name: "new" }, assistant([text("done")]), { type: "label" },
  ], dir, { parentSession: "previous.jsonl" });
  expect(await list()).toEqual([{ nativeSessionId: "native", cwd, firstPrompt: "hello", customTitle: "new", updatedAt: 4 }]);
  expect(launches).toEqual([]);
});

it("sessionDir 直接指定存储目录，环境变量优先于项目和全局设置，清空名字后不拿首句填名", async () => {
  const { agent, cwd, list, save } = fixture();
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ sessionDir: "global" }));
  save("global", [user("global"), { type: "session_info", name: "preview", autoTitle: true }], join(cwd, "global"));
  expect(await list()).toMatchObject([{ nativeSessionId: "global", customTitle: undefined }]);
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ sessionDir: "project" }));
  save("project", [user("project")], join(cwd, "project"));
  expect(await list()).toMatchObject([{ nativeSessionId: "project" }]);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", "env");
  save("env", [{ type: "session_info", name: "old" }, user("input"), { type: "session_info", name: "" }], join(cwd, "env"));
  const entries = await list();
  expect(entries).toMatchObject([{ nativeSessionId: "env", firstPrompt: "input" }]);
  expect(entries[0]?.customTitle).toBeUndefined();
});

it("超长单行两侧的标题和时间都能读取，断尾不影响导入", async () => {
  const { dir, save, list, read } = fixture();
  const large = "长".repeat(100_000);
  save("native", [user("start"), assistant([text(large)]), { type: "session_info", name: "middle" },
    { type: "custom", data: large }, user("last"), assistant([], "error")]);
  appendFileSync(join(dir, "native.jsonl"), '{"type":"message","id":');
  expect(await list()).toMatchObject([{ firstPrompt: "start", customTitle: "middle", updatedAt: 6 }]);
  expect(await read()).toMatchObject([{ endedAt: 2 }, { endedAt: 6, status: "cancelled", items: [] }]);
});

it("从最后一条记录回溯，保留压缩前原文、块顺序和各行时间，工具按调用 ID 回填", async () => {
  const { save, read } = fixture();
  save("native", [
    user("first"), assistant([text("reply")]), user("dropped"), assistant([text("obsolete")]),
    { type: "compaction", parentId: "2", summary: "short", tokensBefore: 90, firstKeptEntryId: "2" },
    { type: "custom_message", content: "injected" }, user("<kettu-plan>plan</kettu-plan>"),
    user('<skill name="docs" location="/docs">\ninstructions\n</skill>\n\ncheck'),
    assistant([{ type: "thinking", thinking: "think" }, bash, text("note"),
      { type: "toolCall", id: "read", name: "read", arguments: { path: "file" } }], "toolUse"),
    message("toolResult", [text("denied")], { toolCallId: "read", toolName: "read", isError: true }),
    message("toolResult", [text("result")], { toolCallId: "cmd", toolName: "bash" }),
    assistant([{ type: "thinking", redacted: true, thinking: "hidden" }, text("done")]),
    { type: "model_change" },
  ]);
  expect(await read()).toMatchObject([
    { text: "first", startedAt: 1, endedAt: 5, status: "completed", items: [
      { type: "agentMessage", text: "reply", startedAt: 2, endedAt: 2 },
      { type: "compaction", summary: "short", beforeTokens: 90, startedAt: 5, status: "completed" },
    ] },
    { text: "/skill:docs check", startedAt: 8, endedAt: 12, status: "completed", items: [
      { type: "reasoning", text: "think", startedAt: 9 },
      { type: "tool", command: "pwd", output: "result", startedAt: 9, endedAt: 11, status: "completed" },
      { type: "agentMessage", text: "note" },
      { type: "tool", locations: [{ path: "file" }], content: [{ text: "denied" }], startedAt: 9, endedAt: 10, status: "failed" },
      { type: "agentMessage", text: "done", startedAt: 12 },
    ] },
  ]);
});

it("中断、缺工具结果和未回复的输入都以取消结束", async () => {
  const { save, read } = fixture();
  save("native", [user("a"), assistant([text("partial")], "aborted"), user("b"), assistant([bash], "toolUse"), user("c")]);
  expect(await read()).toMatchObject([
    { status: "cancelled", endedAt: 2, items: [{ status: "cancelled" }] },
    { status: "cancelled", endedAt: 4, items: [{ status: "cancelled", command: "pwd", endedAt: 4 }] },
    { status: "cancelled", endedAt: 5, items: [] },
  ]);
});

it("导入后按原生 ID 去重，续聊传给 Pi --session", async () => {
  const { save, cwd, driver, launches } = fixture();
  save("native", [user("hello"), assistant([text("done")])]);
  const { call, store, runtime } = testCore(driver, testProject(cwd));
  const session = await call({ type: "ImportSession", projectId: "work", runtimeId: runtime.id, nativeSessionId: "native" });
  if (session.type !== "Session") throw new Error();
  expect(store.lastRun(session.id).nativeSessionId).toBe("native");
  expect(await call({ type: "ListImportableSessions", projectId: "work" })).toMatchObject({ sessions: [] });
  await call({ type: "SendTurn", sessionId: session.id, text: "continue" });
  expect(launches.filter(args => args.includes("--session"))).toEqual([["--mode", "rpc", "--session", "native"]]);
});
