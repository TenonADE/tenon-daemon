import { fork, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionConfig } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { createAcpDriver, createAgyDriver, createCursorDriver, createGrokDriver, localAcpDrivers } from "../../src/runtime/acp/index.js";
import { agyLog } from "../../src/runtime/acp/agy-log.js";
import { offered } from "../../src/runtime/acp/dialogs.js";
import type { OpenSession, RuntimeEvent, RuntimeImage, RuntimeSession } from "../../src/runtime/driver.js";
import { createPiDriver, localPiDrivers } from "../../src/runtime/pi/index.js";
import registerMcp from "../../src/runtime/pi/mcp.js";
import { requireConfig } from "../../src/runtime/registry.js";
import { TurnInbox, type Fields, type Launch } from "../../src/runtime/stdio.js";
import { FakeRuntime } from "../fake-runtime.js";
import { recordInput, testCore, testProject } from "../helpers.js";
import { idleExit, runtimeContract, type Scenario } from "./adapter-contract.js";

const prompts = {
  multi: ["one", "two"], interrupt: ["wait"], crash: ["wait"], resume: ["first", "next"],
  approval: ["approval"], question: ["question"], steer: ["wait", "more"],
} as const satisfies Record<Scenario, readonly [string, ...string[]]>;

function fixture(harness: string, project = testProject(), flavor = harness) {
  const children: ChildProcessWithoutNullStreams[] = [];
  const frames: Fields[] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  const launches: { cwd: string; args: string[]; servers?: string }[] = [];
  const pi = harness === "pi";
  const launch: Launch = (cwd, args, env) => {
    const file = pi ? "pi-rpc.mjs" : "acp-agent.mjs";
    const mode = flavor === "pi-project" ? (cwd === project.path ? "pi-children" : "pi") : flavor;
    const child = fork(new URL("../fixtures/" + file, import.meta.url), [mode], {
      silent: true, cwd, detached: true,
    }) as ChildProcessWithoutNullStreams;
    children.push(child);
    envs.push(env);
    launches.push({ cwd, args, servers: env?.TENON_PI_MCP_SERVERS });
    recordInput(child, frames);
    // 假 Agent 自己报告的，例如它建的子进程。
    child.on("message", (frame: Fields) => frames.push(frame));
    return child;
  };
  const driver = pi ? createPiDriver("pi", launch) : harness === "agy" ? createAgyDriver("agy", launch)
    : harness === "cursor" ? createCursorDriver("cursor-agent", launch)
    : harness === "grok" ? createGrokDriver("grok", launch)
    : createAcpDriver({ harness, command: "test", args: [], launch });
  onTestFinished(() => {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
  });
  const input: OpenSession = {
    project, signal: new AbortController().signal,
    session: { type: "Session", id: "session", projectId: project.id, runtimeId: harness, kind: "main", readOnly: false, canDelegate: true, config: {} },
  };
  const sent = (method: string) => frames.filter(f => (f.method ?? f.type) === method);
  const whenRunning = () => vi.waitFor(() => expect(sent(pi ? "prompt" : "session/prompt")).toHaveLength(1));
  async function open(config: SessionConfig = {}) {
    const session = await driver.startSession({ ...input, session: { ...input.session, config } });
    onTestFinished(() => session.close());
    return session;
  }
  return { driver, input, open, children, launches, envs, frames, sent, whenRunning };
}

for (const harness of ["acp", "agy", "grok", "cursor", "pi"]) {
  runtimeContract(harness, (scenario, project) => {
    const f = fixture(harness, project);
    return {
      driver: f.driver, prompts: prompts[scenario], whenRunning: f.whenRunning,
      crash: () => { expect(f.children[0]!.kill("SIGKILL")).toBe(true); },
      async verifyReply(reply) {
        if (harness === "pi") {
          await vi.waitFor(() => expect(f.sent("extension_ui_response")).toEqual([
            { type: "extension_ui_response", id: "ui", value: "b" },
          ]));
        } else {
          const optionId = harness === "cursor" ? (reply === "allowOnce" ? "allow-once" : "reject-once")
            : reply === "allowOnce" ? "native-allow_once" : "native-reject_once";
          const expected = reply === "b" ? { action: "accept", content: { q1: "b" } } :
            { outcome: { outcome: "selected", optionId } };
          await vi.waitFor(() => expect(f.frames.filter(row => row.result).map(row => row.result)).toEqual([expected]));
        }
      },
    };
  });
}

it("Pi 跳过扩展提问返回取消，不选择第一个选项", async () => {
  const f = fixture("pi");
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "question" });
  const question = await vi.waitFor(() => {
    const q = store.snapshot(sessionId).items.find(i => i.type === "question");
    if (!q) throw new Error("Missing question");
    return q;
  });
  await call({ type: "SkipQuestion", sessionId, questionId: question.id });
  await vi.waitFor(() => expect(f.sent("extension_ui_response")).toEqual([
    { type: "extension_ui_response", id: "ui", cancelled: true },
  ]));
});

function run(native: RuntimeSession, text: string, forkPoint?: (id: string) => void, images?: RuntimeImage[]) {
  const id = randomUUID();
  const signal = new AbortController().signal;
  const reject = async (): Promise<never> => { throw new Error("Unexpected dialog"); };
  const finished = (async () => {
    const events: RuntimeEvent[] = [];
    for await (const event of native.sendTurn({ id, type: "Turn", runId: "run", config: {}, status: "running", text, images },
      { signal, requestPermission: reject, askQuestion: reject, forkPoint })) events.push(event);
    return events;
  })();
  return { id, finished, signal };
}

it.each([
  ["agy", "receipt-rejected", true], ["grok", "receipt-rejected", true], ["pi", "receipt-rejected", true],
  ["agy", "receipt-executing", false], ["agy", "receipt-logged", false],
  ["grok", "receipt-error", false], ["pi", "receipt-error", false], ["pi", "receipt-echoed", false],
] as const)("%s 回执唤醒 %s，只有明确拒收才整批重送一次", async (harness, flavor, refused) => {
  const f = fixture(harness, undefined, flavor);
  if (harness === "agy") {
    vi.stubEnv("ANTIGRAVITY_HOME", f.input.project.path);
    onTestFinished(() => { vi.unstubAllEnvs(); });
  }
  const driver = new FakeRuntime();
  const { call, create, core, store, runtime } = testCore(driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  const ids = ["first", "second"];
  for (const id of ids) await call({ type: "Delegate", sessionId, delegationId: id, targetRuntimeId: runtime.id,
    task: id, canDelegate: false });
  const pending = () => [...store.work.notifications(sessionId, false)].map(n => n.id);
  const delivered = () => ids.map(id => store.work.get(sessionId, id).receipt?.deliveredToTurnId);
  await vi.waitFor(() => expect(pending()).toEqual(ids));
  const native = await f.open();
  const parent = core.runs.live.get(sessionId)!.native;
  Object.defineProperty(parent, "alive", { get: () => native.alive });
  const wake = vi.spyOn(parent, "sendTurn").mockImplementationOnce(native.sendTurn.bind(native));
  await call({ type: "SteerTurn", sessionId, turnId: driver.turns[0]!.id, text: "go" });
  await vi.waitFor(() => expect(core.runs.live.has(sessionId)).toBe(false));
  const first = wake.mock.calls[0]![0];
  expect(pending()).toEqual(refused ? ids : []);
  expect(delivered()).toEqual(refused ? [undefined, undefined] : [first.id, first.id]);
  await call({ type: "SendTurn", sessionId, text: "resume" });
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  const retries = driver.turns.filter(turn => turn.text.includes('kind="receipt"'));
  expect(retries.map(turn => turn.text)).toEqual(refused ? [first.text] : []);
  const target = retries[0]?.id ?? first.id;
  expect(delivered()).toEqual([target, target]);
});

it.each([["directories", ["/repo"]], ["agy", undefined]])("ACP 仅在声明支持时传额外可写目录：%s", async (flavor, expected) => {
  const f = fixture("agy", undefined, flavor);
  const input = { ...f.input, additionalDirectories: ["/repo"] };
  const first = await f.driver.startSession(input);
  await first.close();
  const second = await f.driver.resumeSession!(input, first.nativeSessionId);
  onTestFinished(() => second.close());
  expect((f.sent("session/new")[0]?.params as Fields)?.additionalDirectories).toEqual(expected);
  expect((f.sent("session/resume")[0]?.params as Fields)?.additionalDirectories).toEqual(expected);
});

it.each(["agy", "grok", "pi"])("%s 读取当前会话实际返回的原生标题", async harness => {
  const f = fixture(harness);
  const native = await f.open();
  const { finished, signal } = run(native, "native-title");
  await finished;
  expect(await native.readTitle!(signal)).toBe(harness === "pi" ? "Pi title" : "ACP title");
  if (harness !== "pi") expect(f.driver.generateAssist).toBeUndefined();
});

it.each(["agy", "grok"])("%s 在首轮结束前采用 ACP 推送的标题", async harness => {
  const f = fixture(harness);
  const { core, call, create, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "wait-native-title" });
  await vi.waitFor(() => expect(store.session(sessionId)).toMatchObject({ title: "ACP title", titleSource: "generated" }));
  const live = core.runs.live.get(sessionId)!;
  await call({ type: "CancelTurn", sessionId, turnId: live.active!.turn.id });
  await vi.waitFor(() => expect(live.active).toBeUndefined());
  expect(store.session(sessionId).title).toBe("ACP title");
});

it("ACP 导入按目录翻页，过滤空会话和注入，回放不启动轮次或更改设置", async () => {
  const f = fixture("acp", testProject(), "import");
  const { project: { path: cwd }, signal } = f.input;
  const updatedAt = Date.parse("2026-12-27T00:00:00Z");
  expect(await f.driver.listExternalSessions!(cwd, signal)).toEqual([
    { nativeSessionId: "native", cwd, firstPrompt: "你好", updatedAt },
  ]);
  expect(f.sent("session/list").map(frame => frame.params)).toEqual([{ cwd }, { cwd, cursor: "next" }]);
  const turns = await f.driver.readExternalSession!(cwd, "native", signal);
  expect(turns.map(t => t.text)).toEqual(["你好", "再问", "插话"]);
  expect(turns[0]!.items).toMatchObject([
    { type: "reasoning", text: "思考", status: "completed" },
    { type: "tool", title: "read", status: "completed", rawInput: "input", content: [{ text: "result" }] },
    { type: "agentMessage", text: "回答", status: "completed" },
  ]);
  expect(turns[2]!.items).toMatchObject([{ type: "agentMessage", text: "结束" }]);
  for (const turn of turns) {
    for (const item of [turn, ...turn.items]) expect(item).toMatchObject({ startedAt: updatedAt, endedAt: updatedAt });
  }
  expect(f.sent("session/load").map(frame => frame.params)).toEqual(["empty", "native", "native"]
    .map(sessionId => ({ cwd, sessionId, mcpServers: [] })));
  expect(f.frames.filter(frame => frame.id === "reverse")).toMatchObject([{ error: { code: -32601 } }, { error: { code: -32601 } }]);
  expect(f.frames.every(frame => !frame.method || ["initialize", "session/list", "session/load"].includes(String(frame.method)))).toBe(true);
  expect(f.children).toHaveLength(2);
  expect(f.children.every(child => child.exitCode === 0)).toBe(true);
});

it.each(["import-grok-list", "import-grok"])("Grok 只读原生更新，缺记录也不加载会话 %s", async flavor => {
  const f = fixture("grok", testProject(), flavor);
  const { project: { path: cwd }, signal } = f.input;
  vi.stubEnv("GROK_HOME", cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const root = join(cwd, "sessions", encodeURIComponent(cwd));
  const at = 1_798_000_000_123;
  const frame = (ms: number, sessionUpdate: string, text: string, method = "session/update") =>
    JSON.stringify({ timestamp: 1_798_000_000, timestamp_us: 1_798_000_000_000_000, method,
      params: { _meta: { agentTimestampMs: ms }, update: { sessionUpdate, _meta: { promptIndex: ms < at ? 0 : 1 }, content: { type: "text", text } } } });
  const hidden = frame(at - 1, "user_message_chunk", "隐藏", "_x.ai/session_notification");
  for (const id of ["native", "empty", "missing"]) {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "summary.json"), '{"updated_at":1,"last_active_at":2}');
    if (id === "missing") continue;
    const rows = [hidden, frame(at - 1, "user_message_chunk", "<tenon-event>隐藏</tenon-event>")];
    if (id === "native") rows.push(frame(at, "user_message_chunk", "原生首句"), frame(at + 1, "agent_message_chunk", "回"),
      frame(at + 2, "agent_message_chunk", "答"), frame(at + 3, "hook_execution", "", "_x.ai/session_notification"));
    writeFileSync(join(dir, "updates.jsonl"), rows.join("\n"));
  }
  const snapshot = () => readdirSync(root).flatMap(id => readdirSync(join(root, id)).map(file =>
    [id, file, readFileSync(join(root, id, file))]));
  const before = snapshot();
  expect(await f.driver.listExternalSessions!(cwd, signal)).toMatchObject([{ nativeSessionId: "native", firstPrompt: "原生首句" }]);
  expect(await f.driver.readExternalSession!(cwd, "native", signal)).toMatchObject([{
    text: "原生首句", startedAt: at, endedAt: at + 2,
    items: [{ type: "agentMessage", text: "回答", startedAt: at + 1, endedAt: at + 2 }],
  }]);
  expect(await f.driver.readExternalSession!(cwd, "missing", signal)).toEqual([]);
  expect(snapshot()).toEqual(before);
  expect(f.sent("session/load")).toHaveLength(0);
  expect(f.launches[0]!.args).toEqual(["agent", "--no-leader", "stdio"]);
});

it("agy 列表只读到第一条真实输入，导入仍加载会话", async () => {
  const f = fixture("agy", testProject(), "import-time");
  const { project: { path: cwd }, signal } = f.input;
  vi.stubEnv("ANTIGRAVITY_HOME", cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const id of ["native", "empty"]) {
    const dir = join(cwd, "brain", id, ".system_generated/logs");
    mkdirSync(dir, { recursive: true });
    const rows = id === "empty" ? [] : ["<tenon-event>隐藏</tenon-event>", "原生首句", "后文"].map(text =>
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\n" + text + "\n</USER_REQUEST>" }));
    writeFileSync(join(dir, "transcript.jsonl"), rows.join("\n"));
  }
  expect(await f.driver.listExternalSessions!(cwd, signal)).toMatchObject([{ nativeSessionId: "native", firstPrompt: "原生首句" }]);
  expect(f.sent("session/load")).toHaveLength(0);
  expect(f.launches[0]!.args).toEqual(["acp"]);
  const turns = await f.driver.readExternalSession!(cwd, "native", signal);
  expect(f.sent("session/load")).toHaveLength(1);
  expect(turns[0]).toMatchObject({ startedAt: 10, endedAt: 20, items: [
    { startedAt: 12, endedAt: 13 }, { startedAt: 14, endedAt: 20 }, { startedAt: 16, endedAt: 17 },
  ] });
  expect(turns[2]).toMatchObject({ startedAt: 19, endedAt: 21 });
});

it.each(["legacy", "import-no-load"])("ACP 缺少 list 或 load 时只握手 %s", async flavor => {
  const f = fixture("acp", testProject(), flavor);
  expect(await f.driver.listExternalSessions!(f.input.project.path, f.input.signal)).toEqual([]);
  expect(f.frames.map(frame => frame.method)).toEqual(["initialize"]);
  expect(f.children[0]!.exitCode).toBe(0);
});

it.each(["import-wait", "import-fail"])("ACP 回放取消或失败后释放进程 %s", async flavor => {
  const f = fixture("acp", testProject(), flavor);
  const stop = new AbortController();
  const read = f.driver.readExternalSession!(f.input.project.path, "native", stop.signal);
  if (flavor === "import-wait") {
    await vi.waitFor(() => expect(f.sent("session/load")).toHaveLength(1));
    stop.abort();
  }
  await expect(read).rejects.toThrow(flavor === "import-wait" ? /abort/i : /load failed/);
  expect(f.children[0]!.exitCode).toBe(0);
});

it("Grok 只读当前会话生成的标题，不把摘要当标题", async () => {
  const home = testProject().path;
  vi.stubEnv("GROK_HOME", home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const f = fixture("grok");
  const native = await f.open();
  const dir = join(home, "sessions", encodeURIComponent(f.input.project.path), native.nativeSessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "summary.json"), JSON.stringify({ generated_title: "Short title", session_summary: "Long summary" }));
  const { finished, signal } = run(native, "summary");
  await finished;
  expect(await native.readTitle!(signal)).toBe("Short title");
});

it("Pi 命名进程隔离工具和存档，模型不匹配时不发送提示", async () => {
  const home = testProject().path;
  vi.stubEnv("PI_CODING_AGENT_DIR", home);
  vi.stubEnv("TENON_TEST_PROVIDER_KEY", "fake");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const f = fixture("pi");
  const params = { cwd: testProject().path, signal: f.input.signal, instructions: "Title", data: '"sample"' };
  expect(await f.driver.generateAssist!({ ...params, model: "two/b" })).toEqual({ kind: "isolation_failed" });
  expect(f.sent("prompt")).toHaveLength(0);
  expect(await f.driver.generateAssist!({ ...params, model: "one/a" })).toBe(params.data);
  expect(f.sent("prompt")).toMatchObject([{ message: params.data }]);
  expect(f.launches[1]!.args).toEqual(expect.arrayContaining(["--no-session", "--no-tools", "--no-extensions",
    "--no-mcp", "--no-skills", "--no-context-files", "--no-approve", "--no-prompt-templates", "--offline"]));
  expect(f.envs[1]?.PI_SKIP_VERSION_CHECK).toBe("1");
  expect(f.envs[1]?.PI_CODING_AGENT_DIR).toBe(home);
  expect(f.envs[1]?.TENON_TEST_PROVIDER_KEY).toBe("fake");
  expect(f.launches[1]!.servers).toBeUndefined();
  expect(await f.driver.generateAssist!({ ...params, model: "one/a", data: "quota-error" })).toMatchObject({ kind: "quota_exhausted" });
});

const mcpServers = {
  tenon: { command: "/node", args: ["cli.js", "mcp", "--run", "one"], env: { TENON_HOME: "/a b", ELECTRON_RUN_AS_NODE: "1" } },
};

it.each([["agy", "AGY_CLI_DISABLE_AUTO_UPDATE"], ["grok", "GROK_DISABLE_AUTOUPDATER"], ["pi", "PI_SKIP_VERSION_CHECK"]] as const)(
  "%s 只在探测中禁用自动更新，会话与续接继承原环境", async (harness, flag) => {
    vi.stubEnv(flag, undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const f = fixture(harness);
    const input = { ...f.input, mcpServers };
    await f.driver.discover!(input.signal);
    const first = await f.driver.startSession(input);
    await first.close();
    const resumed = await f.driver.resumeSession!(input, first.nativeSessionId);
    await resumed.close();
    expect(f.envs.map(env => env?.[flag])).toEqual(["1", undefined, undefined]);
    expect(process.env.TENON_PI_MCP_SERVERS).toBeUndefined();
  },
);

it.each(["agy", "grok", "pi"])("%s 空闲退出后首条输入直接续接，只发送一次", async harness => {
  const f = fixture(harness);
  await idleExit(f.driver, f.input.project, () => f.children.at(-1)!);
  if (harness === "pi") expect(f.launches.at(-1)?.args).toContain("--session");
  else expect(f.sent("session/resume")).toHaveLength(1);
  expect(f.sent(harness === "pi" ? "prompt" : "session/prompt")).toHaveLength(2);
});

it.each(["agy", "grok", "cursor"])("%s 新建和续接传入本次 Run 的 stdio 服务，权限重开沿用同一份", async harness => {
  const f = fixture(harness);
  expect(f.driver.capabilities.sessionMcp).toBe(true);
  const input = { ...f.input, mcpServers };
  const first = await f.driver.startSession(input);
  onTestFinished(() => first.close());
  const server = { name: "tenon", command: "/node", args: mcpServers.tenon.args,
    env: [{ name: "TENON_HOME", value: "/a b" }, { name: "ELECTRON_RUN_AS_NODE", value: "1" }] };
  // 原生响应走 stdout，夹具观察请求走 IPC，两条管道的到达顺序不固定。
  await vi.waitFor(() => expect(f.sent("session/new")[0]?.params).toEqual({ cwd: input.project.path, mcpServers: [server] }));
  if (harness === "agy") {
    await first.configure!({ permissionMode: "full-access" }, input.signal);
    expect(first.permissionMode).toBe("full-access");
    await vi.waitFor(() => expect(f.sent("session/resume")[0]?.params).toMatchObject({ sessionId: "native", mcpServers: [server] }));
  }
  await first.close();
  const next = { ...mcpServers.tenon, args: ["cli.js", "mcp", "--run", "two"] };
  const second = await f.driver.resumeSession!({ ...input, mcpServers: { tenon: next } }, "native");
  onTestFinished(() => second.close());
  await vi.waitFor(() => expect(f.sent(harness === "cursor" ? "session/load" : "session/resume").at(-1)?.params).toEqual({
    cwd: input.project.path, sessionId: "native", mcpServers: [{ ...server, args: next.args }],
  }));
});

it("agy 仍请求批准时只放行本次注册的 Tenon 工具，不接受同名工具、仿冒命令和持久授权", async () => {
  const f = fixture("agy");
  const input = { ...f.input, mcpServers, tenonTools: ["ask_questions", "submit_topic", "read_session", "memory_list", "memory_search", "memory_item", "task", "session_reference"] };
  const native = await f.driver.startSession(input);
  onTestFinished(() => native.close());
  const ask = async (tool: string, extra = {}) => {
    const text = "mcp-permission:" + JSON.stringify({ server: "tenon", tool, ...extra });
    const prompt = vi.fn(async () => "deny" as const);
    const turn = { type: "Turn" as const, id: randomUUID(), runId: "run", config: {}, status: "running" as const, text };
    for await (const _ of native.sendTurn(turn, { signal: input.signal, requestPermission: prompt, askQuestion: vi.fn() })) { /* 读完本轮 */ }
    return prompt.mock.calls.length;
  };
  expect(await ask("ask_questions")).toBe(0);
  expect(await ask("submit_topic")).toBe(0);
  expect(await ask("read_session")).toBe(0);
  expect(await ask("memory_search")).toBe(0);
  expect(await ask("memory_list")).toBe(0);
  expect(await ask("memory_item", { args: { op: "read" } })).toBe(0);
  expect(await ask("memory_item", { args: { op: "delete" } })).toBe(1);
  expect(await ask("task", { args: JSON.stringify({ op: "list" }) })).toBe(0);
  expect(await ask("task", { args: { op: "close" } })).toBe(0);
  expect(await ask("session_reference", { args: { sessionId: "s" } })).toBe(0);
  expect(await ask("ask_questions", { server: "third-party" })).toBe(1);
  expect(await ask("ask_questions", { name: "run_command" })).toBe(1);
  expect(await ask("ask_questions", { always: true })).toBe(1);
  expect(await ask("submit_result")).toBe(1);
  expect(await ask("approve")).toBe(1);
  expect(await ask("delegate")).toBe(1);
  expect(f.frames.flatMap(frame => frame.result ? [frame.result] : [])).toContainEqual({ outcome: { outcome: "selected", optionId: "allow" } });
});

it.each(["agy", "grok"])("%s 按本轮清单声明提问和交回免审批，重开时保留", async harness => {
  const f = fixture(harness);
  const input = { ...f.input, mcpServers: { ...mcpServers, other: mcpServers.tenon } };
  const plain = harness === "agy" ? ["acp"] : ["agent", "stdio"];
  const topic = harness === "agy"
    ? ["--settings", JSON.stringify({ permissions: { allow: ["mcp(tenon/ask_questions)", "mcp(tenon/submit_topic)"] } }), "acp"]
    : ["--allow", "MCPTool(tenon__ask_questions)", "--allow", "MCPTool(tenon__submit_topic)", "agent", "--no-leader", "stdio"];
  await (await f.driver.startSession(input)).close();
  await (await f.driver.startSession({ ...input, session: { ...input.session, plugins: [{ pluginId: "super-agent" }] } })).close();
  const local = await f.driver.startSession({ ...input, tenonTools: ["ask_questions", "submit_topic"] });
  if (harness === "agy") await local.configure!({ permissionMode: "full-access" }, input.signal);
  await local.close();
  await (await f.driver.resumeSession!({ ...input, tenonTools: ["ask_questions", "submit_topic"] }, "native")).close();
  await (await f.driver.startSession({ ...input, tenonTools: ["ask_questions"] })).close();
  const cards = harness === "agy" ? ["--settings", JSON.stringify({ permissions: { allow: ["mcp(tenon/ask_questions)"] } }), "acp"]
    : ["--allow", "MCPTool(tenon__ask_questions)", "agent", "--no-leader", "stdio"];
  expect(f.launches.map(l => l.args)).toEqual([plain, plain, topic,
    ...(harness === "agy" ? [[...topic, "--dangerously-skip-permissions"]] : []), topic, cards]);
});

it("Pi 只在指定的进程加载会话扩展，续接时注册本次服务并保留原始参数", async () => {
  const f = fixture("pi");
  expect(f.driver.capabilities).toMatchObject({ sessionMcp: true, defaultPermissionMode: "full-access" });
  const input = { ...f.input, mcpServers };
  const first = await f.driver.startSession(input);
  expect(first.permissionMode).toBe("full-access");
  await first.close();
  const next = await f.driver.resumeSession!(input, "native");
  onTestFinished(() => next.close());
  expect(next.permissionMode).toBe("full-access");
  const extension = expect.stringMatching(/\/runtime\/pi\/mcp\.js$/);
  expect(f.launches.map(l => l.args)).toEqual([
    ["--mode", "rpc", "--extension", extension],
    ["--mode", "rpc", "--session", "native", "--extension", extension],
  ]);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const { servers } of f.launches) {
    vi.stubEnv("TENON_PI_MCP_SERVERS", servers);
    const registerMcpServer = vi.fn();
    const on = vi.fn();
    registerMcp({ registerMcpServer, on });
    expect(registerMcpServer).toHaveBeenCalledExactlyOnceWith("tenon", { ...mcpServers.tenon, exposure: "deferred" });
    expect(process.env.TENON_PI_MCP_SERVERS).toBeUndefined();
    // Responses 请求缺少 strict 时，可选参数会变成必填。已有的取值、其他工具和其他格式不改。
    const [event, handler] = on.mock.lastCall!;
    expect(event).toBe("before_provider_request");
    const parameters = { type: "object", required: ["text"] };
    const tenon = { type: "function", name: "mcp__tenon__send_message", parameters };
    const others = [{ ...tenon, strict: true }, { ...tenon, name: "bash" }, { type: "function", function: tenon }];
    const payload = JSON.parse(JSON.stringify({ tools: [tenon, ...others] }));
    handler({ payload });
    expect(payload.tools).toEqual([{ ...tenon, strict: false }, ...others]);
    expect(() => handler({ payload: {} })).not.toThrow();
  }
});

it.each(["agy", "grok", "pi"])("%s 回执只取最后一条回复原文，排除工具、思考和上一轮", async harness => {
  const f = fixture(harness);
  const native = await f.open();
  expect((await run(native, "mapping").finished).at(-1)).toMatchObject({
    type: "TurnEnded", finalText: harness === "pi" ? "correct" : "后\u2028说",
  });
  expect((await run(native, "reply").finished).at(-1)).toMatchObject({ finalText: "  终稿\n第二行  " });
  expect((await run(native, "tool-only").finished).at(-1)).toMatchObject({ finalText: "" });
});

it.each(["agy", "pi"])("%s 委派卡片和回执使用轮末原生档位", async harness => {
  const f = fixture(harness);
  const source = new FakeRuntime();
  source.capabilities.defaultPermissionMode = "auto";
  const { registry, create, call, store } = testCore(source, f.input.project);
  const target = registry.register(f.driver);
  await call({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  const { id: sessionId } = await create();
  const task = harness === "agy" ? "mode-changed" : "reply";
  const result = await call({ type: "Delegate", canDelegate: false, sessionId, targetRuntimeId: target.id, task, delegationId: "test" });
  expect(result).toMatchObject({ permissionMode: harness === "agy" ? "auto" : "full-access" });
  if (harness === "pi") {
    expect(result).toMatchObject({ state: "queued", permissionRequest: { harness, parentMode: "auto" } });
    await call({ type: "DecideDelegation", sessionId, delegationId: "test", decision: "allowOnce" });
  }
  const permissionMode = harness === "agy" ? "auto-accept-edits" : "full-access";
  await vi.waitFor(() => expect(store.snapshot(sessionId).items[0]).toMatchObject({
    type: "delegation", delegation: { permissionMode, state: "completed" },
    receipt: { permissionMode, text: harness === "agy" ? "已切换" : "  终稿\n第二行  " },
  }));
});

it("Pi 报告新会话实际会用的模型和强度", async () => {
  const f = fixture("pi");
  const { registry, runtime } = testCore(f.driver, f.input.project);
  const { defaultModelId, models } = await registry.discover(runtime.id);
  expect(defaultModelId).toBe("one/a");
  expect(models?.find(({ id }) => id === "one/a")?.optionDescriptors[0]).toMatchObject({ id: "thinking", defaultValue: "medium" });
});

it.each(["agy", "grok", "pi"])("%s 探测不能把损坏的模型目录缓存成空目录", async harness => {
  const f = fixture(harness, testProject(), "malformed");
  const { registry, runtime } = testCore(f.driver, f.input.project);
  expect(await registry.discover(runtime.id)).toMatchObject({ discoveryStatus: "failed", discoveryError: expect.any(String) });
});

it("缺少 CLI 时也登记四个驱动，不启动进程", () => {
  const { path } = testProject();
  writeFileSync(join(path, "agy"), "", { mode: 0o600 });
  expect(localAcpDrivers(path)).toMatchObject([{ harness: "agy" }, { harness: "grok" }, { harness: "cursor" }]);
  expect(localPiDrivers(path)).toMatchObject([{ harness: "pi" }]);
  const other = testProject().path;
  for (const name of ["agy", "grok", "cursor-agent", "pi"]) symlinkSync(process.execPath, join(other, name));
  const drivers = localAcpDrivers(path + ":" + other);
  expect([...drivers, ...localPiDrivers(other)].map(d => d.harness)).toEqual(["agy", "grok", "cursor", "pi"]);
  expect(drivers[2]!.cli!()).toBe(join(other, "cursor-agent"));
  expect(drivers[2]!.capabilities).toMatchObject({ checkCliUpdate: false, updateCli: false });
});

it.each(["agy", "pi"])("%s 原生帧经内核还原 v2 条目和增量，拒绝串会话", async harness => {
  const f = fixture(harness);
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "mapping" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  const { items, cursor, usage } = store.snapshot(sessionId);
  const events = store.events(sessionId, 0, cursor);
  expect(items.some(item => item.status === "running" || item.status === "pending")).toBe(false);
  expect(events.filter(e => e.type === "TurnEnded")).toHaveLength(1);
  expect(events.some(e => e.type === "ItemDelta" && e.field === "output")).toBe(true);
  expect(items.filter(item => item.type === "compaction")).toMatchObject([{ status: "completed", summary: harness === "pi" ? "compact" : "摘要" }]);
  const tools = items.filter(item => item.type === "tool");
  if (harness === "pi") {
    expect(items.filter(item => item.type === "agentMessage")).toMatchObject([{ text: "correct" }]);
    expect(items.filter(item => item.type === "reasoning")).toMatchObject([{ text: "final" }]);
    expect(tools).toMatchObject([{ kind: "execute", command: "pwd", output: "abc", exitCode: 0 },
      { kind: "edit", content: [{ type: "diff", additions: 1, deletions: 1 }] }]);
    expect(usage).toMatchObject({ inputTokens: 7, outputTokens: 3, contextLimitTokens: 8000, contextUsedTokens: 20 });
    expect(f.launches).toEqual([
      { cwd: expect.stringContaining("tenon-pi-"), args: ["--mode", "rpc", "--no-session"] },
      { cwd: f.input.project.path, args: ["--mode", "rpc"] },
    ]);
  } else {
    expect(items.filter(item => item.type === "agentMessage")).toMatchObject([{ text: "先做" }, { text: "后\u2028说" }]);
    expect(items.filter(item => item.type === "reasoning")).toMatchObject([{ text: "想法" }]);
    expect(items.filter(item => item.type === "plan")).toMatchObject([{ status: "completed", steps: [{ text: "两段", status: "completed" }] }]);
    expect(tools.map(item => item.kind)).toEqual(["edit", "execute", "read", "delete", "move", "search", "think", "fetch", "switch_mode", "other"]);
    expect(tools[0]).toMatchObject({ rawInput: [1, false, null], locations: [{ path: "/workspace/a", line: 1 }],
      content: [{ type: "diff", hunks: [{ oldStart: 1, oldText: "old\n" }, { oldStart: 3, newText: "b" }], additions: 2, deletions: 2 },
        { type: "ref", uri: "file:///workspace/a" }, { type: "markdown", text: "done" }] });
    expect(tools[1]).toMatchObject({ command: "pwd", output: "/workspace\n", exitCode: 0 });
    expect(usage).toMatchObject({ inputTokens: 4, outputTokens: 2, contextUsedTokens: 8, contextLimitTokens: 100 });
    expect(items.filter(item => item.type === "notice")).toMatchObject([{ text: expect.stringContaining("future_update") }]);
    expect(JSON.stringify(events)).not.toContain("do-not-log");
    expect(f.sent("session/new").map(frame => frame.params)).toEqual([
      { cwd: expect.stringContaining("tenon-acp-"), mcpServers: [] },
      { cwd: f.input.project.path, mcpServers: [] },
    ]);
    expect(f.sent("session/prompt")[0]?.params).toEqual({ sessionId: "native", prompt: [{ type: "text", text: "mapping" }] });
  }
});

it("原生选项只回传对应的 optionId，同一拒绝优先本次，持久选项不猜测", () => {
  const choices = offered([
    { optionId: "always", kind: "allow_always", name: "All commands" },
    { optionId: "session", kind: "allow_always", name: "This session" },
    { optionId: "no", kind: "reject_always" }, { optionId: "unknown", kind: "unknown" },
  ]);
  expect([...choices.keys()]).toEqual(["allowAlways", "allowSession", "deny"]);
  expect(choices.get("deny")?.id).toBe("no");
  expect(offered([{ optionId: "no", kind: "reject_once" }, { optionId: "always", kind: "reject_always" }]).get("deny")?.id).toBe("no");
  expect(offered(["a", "b"].map(optionId => ({ optionId, kind: "allow_always" }))).size).toBe(0);
});

it("agy 读取分组模型、按原生选项切换权限和计划，进出完全放开均用同 ID 续接", async () => {
  const f = fixture("agy");
  const native = await f.open({ permissionMode: "auto", modelId: "pro", options: { effort: "high", fast: true } });
  expect(native.permissionMode).toBe("auto");
  expect(native.models?.map(m => m.id)).toEqual(["basic", "pro"]);
  expect(native.capabilities?.permissionModes).toEqual(["approval-required", "auto-accept-edits", "auto", "full-access"]);
  expect(f.sent("session/set_config_option").map(r => r.params)).toMatchObject([
    { configId: "model", value: "pro" }, { configId: "effort", value: "high" },
    { configId: "fast", type: "boolean", value: true }, { configId: "access", value: "auto" },
  ]);
  await native.configure!({ permissionMode: "auto-accept-edits", planMode: true }, f.input.signal);
  expect(native.permissionMode).toBe("approval-required");
  await native.configure!({ permissionMode: "auto-accept-edits" }, f.input.signal);
  expect(native.permissionMode).toBe("auto-accept-edits");
  await native.configure!({}, f.input.signal);
  expect(native.permissionMode).toBe("approval-required");
  expect(f.sent("session/set_config_option").slice(-3).map(r => r.params)).toMatchObject([
    { value: "plan" }, { value: "accept-edits" }, { value: "default" },
  ]);
  await native.configure!({ permissionMode: "full-access" }, f.input.signal);
  await native.configure!({}, f.input.signal);
  expect(f.launches.map(row => row.args)).toEqual([["acp"], ["acp", "--dangerously-skip-permissions"], ["acp"]]);
  expect(f.sent("session/resume")).toHaveLength(2);
  const events = await run(native, "next").finished;
  expect(JSON.stringify(events)).not.toContain("history");
});

it("agy 只声明 autoReview 但未提供 auto 时拒绝输入，不降级权限", async () => {
  const f = fixture("agy", undefined, "review-only");
  const { create, call, store, runtime } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await expect(call({ type: "SendTurn", sessionId, text: "not sent", config: { permissionMode: "auto" } }))
    .rejects.toMatchObject({ detail: {
      type: "UnsupportedCapability", runtimeId: runtime.id, capability: "permissionModes", permissionMode: "auto",
    } });
  expect(runtime.capabilities.permissionModes).toEqual(["approval-required", "auto-accept-edits", "full-access"]);
  expect(store.events(sessionId, 0, store.highWater(sessionId)).some(e => e.type === "TurnStarted")).toBe(false);
  expect(f.sent("session/prompt")).toHaveLength(0);
});

it("Grok 不覆盖省略的权限，按会话发送 auto 和完全放开，拒绝未提供的自动编辑", async () => {
  const f = fixture("grok");
  const native = await f.open();
  expect(f.launches[0]?.args).toEqual(["agent", "stdio"]);
  const method = "_x.ai/yolo_mode_changed";
  expect(f.sent(method)).toEqual([]);
  expect(native.permissionMode).toBeUndefined();
  for (const config of [{ permissionMode: "auto" }, { permissionMode: "full-access" }, { planMode: true }, {}] as const) {
    await native.configure!(config, f.input.signal);
    expect(native.permissionMode).toBe("permissionMode" in config ? config.permissionMode : "approval-required");
  }
  const events = await run(native, "bytes").finished;
  expect(events.findLast(e => "item" in e && e.item.type === "tool")).toMatchObject({
    item: { status: "completed", kind: "execute", command: "printf '输出'", output: "输出\n", exitCode: 0, cwd: "/workspace" },
  });
  expect(f.sent(method).map(row => row.params)).toEqual([
    { sessionId: "native", auto_mode: true, yolo_mode: false }, { sessionId: "native", auto_mode: false, yolo_mode: true },
    { sessionId: "native", auto_mode: false, yolo_mode: false }, { sessionId: "native", auto_mode: false, yolo_mode: false },
  ]);
  await expect(native.configure!({ permissionMode: "auto-accept-edits" }, f.input.signal)).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "permissionModes", permissionMode: "auto-accept-edits" },
  });
});

it("Grok 委派首轮随会话请求指定自动审批，续接可切换完全放开", async () => {
  const f = fixture("grok");
  const native = await f.open({ permissionMode: "auto" });
  expect(f.sent("session/new")[0]?.params).toMatchObject({ _meta: { yoloMode: false, autoMode: true } });
  expect(native.permissionMode).toBe("auto");
  await native.close();
  const next = await f.driver.resumeSession!({
    ...f.input, session: { ...f.input.session, config: { permissionMode: "full-access" } },
  }, "native");
  onTestFinished(() => next.close());
  expect(f.sent("session/resume")[0]?.params).toMatchObject({ _meta: { yoloMode: true, autoMode: false } });
  expect(next.permissionMode).toBe("full-access");
});

it("旧版 ACP 只声明 load 时加载旧会话并忽略历史，模型与模式用旧版方法切换", async () => {
  const f = fixture("acp", undefined, "legacy");
  const native = await f.driver.resumeSession!(f.input, "native");
  onTestFinished(() => native.close());
  expect(native.permissionMode).toBe("approval-required");
  await native.configure!({ modelId: "b", planMode: true }, f.input.signal);
  const events = await run(native, "next").finished;
  expect(JSON.stringify(events)).not.toContain("history");
  expect(f.sent("session/load")).toHaveLength(1);
  expect(f.sent("session/set_model")).toHaveLength(1);
  expect(f.sent("session/set_mode")).toHaveLength(1);
  expect((await run(native, "fail").finished).at(-1)).toMatchObject({ type: "TurnEnded", status: "failed", finalText: "" });
});

it("原生会话 ID 变化或忽略请求档位时拒绝打开，不发送输入", async () => {
  const f = fixture("agy", undefined, "wrong");
  await expect(f.driver.resumeSession!(f.input, "native")).rejects.toMatchObject({ detail: { code: "AcpResumeFailed" } });
  const g = fixture("agy", undefined, "ignored");
  await expect(g.open({ permissionMode: "auto" })).rejects.toMatchObject({ detail: { type: "UnsupportedCapability" } });
  expect(g.sent("session/prompt")).toHaveLength(0);
});

it("模型切换后选项被拒绝，下一次沿用原配置时先恢复默认模型", async () => {
  const f = fixture("agy", undefined, "partial");
  const { call, create, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await expect(call({ type: "SendTurn", sessionId, text: "not sent", config: {
    modelId: "pro", options: { effort: "high" },
  } })).rejects.toMatchObject({ detail: { code: "InvalidSessionConfig" } });
  expect(store.session(sessionId).config).toEqual({ permissionMode: "auto" });
  expect(f.sent("session/prompt")).toHaveLength(0);
  await call({ type: "SendTurn", sessionId, text: "next" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(f.sent("session/set_config_option").map(r => r.params)).toMatchObject([
    { value: "auto" }, { value: "pro" }, { value: "high" }, { value: "basic" },
  ]);
});

it.each(["pi", "grok"])("%s 通过注册表拒绝不支持的权限档位，不产生轮次", async harness => {
  const f = fixture(harness);
  const { call, runtime } = testCore(f.driver, f.input.project);
  await expect(call({ type: "CreateSession", projectId: f.input.project.id, runtimeId: runtime.id,
    config: { permissionMode: "auto-accept-edits" } })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", runtimeId: runtime.id, capability: "permissionModes", permissionMode: "auto-accept-edits" },
  });
  expect(f.sent(harness === "pi" ? "prompt" : "session/prompt")).toHaveLength(0);
});

it.each(["agy", "pi"])("%s 忽略取消时终止进程树，收口为 cancelled 后续接", async harness => {
  const f = fixture(harness, testProject(), "hung");
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const first = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (first.type !== "Turn") throw new Error("Expected turn");
  await f.whenRunning();
  const child = f.children.at(-1)!;
  const descendant = harness === "agy" ? await vi.waitFor(() => {
    const pid = f.sent("descendant")[0]?.pid;
    if (typeof pid !== "number") throw new Error("Waiting for descendant");
    return pid;
  }) : undefined;
  const cancel = call({ type: "CancelTurn", sessionId, turnId: first.id });
  const ends = () => store.events(sessionId, 0, store.highWater(sessionId)).filter(e => e.type === "TurnEnded");
  await vi.waitFor(() => expect(ends()).toMatchObject([{ turnId: first.id, status: "cancelled" }]), { timeout: 3500 });
  await cancel;
  await vi.waitFor(() => expect(child.signalCode).toBeTruthy());
  expect(store.lastRun(sessionId).status).toBe("cancelled");
  if (descendant) await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow());
  if (harness === "pi") expect(f.sent("abort")).toHaveLength(1);
  await call({ type: "SendTurn", sessionId, text: "next" });
  await vi.waitFor(() => expect(ends()).toMatchObject([{ status: "cancelled" }, { status: "completed" }]));
  expect(store.lastRun(sessionId)).toMatchObject({ id: expect.not.stringMatching(first.runId), nativeSessionId: "native" });
});

it("收到原生终态跳出事件流后，迟到的断线通知不能写入已关闭的流", async () => {
  const inbox = new TurnInbox("turn");
  inbox.push({ type: "agent_settled" });
  for await (const event of inbox.events) {
    expect(event).toEqual({ type: "agent_settled" });
    break;
  }
  expect(() => inbox.push(new Error("disconnected"))).not.toThrow();
});

it("Pi 清队列失败仍发送 abort，只结束一次", async () => {
  const f = fixture("pi", testProject(), "queue-error");
  const native = await f.open();
  const pending = run(native, "wait");
  await f.whenRunning();
  await native.cancelTurn(pending.id, pending.signal);
  expect(f.frames.slice(-2).map(m => m.type)).toEqual(["clear_queue", "abort"]);
  expect((await pending.finished).filter(e => e.type === "TurnEnded")).toMatchObject([{ status: "cancelled" }]);
});

it("取消待审批的轮次立即撤回请求，不自动选择拒绝或批准", async () => {
  const f = fixture("grok");
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "approval" });
  if (turn.type !== "Turn") throw new Error();
  const item = () => store.snapshot(sessionId).items.find(i => i.type === "approval");
  await vi.waitFor(() => expect(item()?.status).toBe("pending"));
  await call({ type: "CancelTurn", sessionId, turnId: turn.id });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "cancelled" }));
  expect(item()?.status).toBe("expired");
  expect(f.sent("session/cancel")).toHaveLength(1);
  expect(JSON.stringify(f.frames)).not.toContain('"outcome":"selected"');
  await vi.waitFor(() => expect(f.frames.filter(frame => frame.result)).toMatchObject([
    { result: { outcome: { outcome: "cancelled" } } },
  ]));
});

it("ACP 单独撤回 RPC 请求，原审批失效且轮次继续", async () => {
  const f = fixture("agy");
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "withdraw" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  const item = store.snapshot(sessionId).items.find(i => i.type === "approval")!;
  expect(item.status).toBe("expired");
  await expect(call({ type: "DecideApproval", sessionId, approvalId: item.id, decision: "allowOnce" }))
    .rejects.toMatchObject({ detail: { code: "NotPending" } });
  expect(f.frames.filter(frame => frame.error)).toMatchObject([{ error: { code: -32800 } }]);
});

it("Pi 入队前拒绝的扩展命令可以排队，输入处理器已消费的不能自动重发", async () => {
  const f = fixture("pi");
  const { core, create, call } = testCore(f.driver, f.input.project);
  const first = await create(), second = await create();
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await f.whenRunning();
  const steer = (text: string) => call({ type: "SteerTurn", sessionId, turnId: turn.id, text });
  const live = core.runs.live.get(sessionId)!;
  live.references = true;
  live.active!.turn.references = [first.id];
  await expect(call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "handled", references: [second.id] }))
    .rejects.toMatchObject({ detail: { code: "SteerUnconfirmed" } });
  expect(live.active!.turn.references).toEqual([first.id]);
  const result = steer("/demo").catch(e => e);
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  f.children.at(-1)!.send("release");
  expect(await result).toMatchObject({ detail: { code: "SessionBusy" } });
});

it("Pi 调整模型和强度后可恢复原值，不支持审批和计划，未收到回显的引导在中断后失败", async () => {
  const f = fixture("pi");
  const native = await f.open({ modelId: "two/b", options: { thinking: "max" } });
  await native.configure!({}, f.input.signal);
  expect(f.sent("set_model").map(m => m.provider)).toEqual(["two", "one"]);
  expect(f.sent("set_thinking_level").map(m => m.level)).toEqual(["max", "medium"]);
  await expect(native.configure!({ permissionMode: "auto" }, f.input.signal)).rejects.toMatchObject({ detail: { type: "UnsupportedCapability" } });
  await expect(native.configure!({ planMode: true }, f.input.signal)).rejects.toMatchObject({ detail: { capability: "planMode" } });
  const pending = run(native, "wait");
  await f.whenRunning();
  const steer = expect(native.steerTurn!(pending.id, "missing", pending.signal)).rejects.toThrow("not delivered");
  await vi.waitFor(() => expect(f.sent("steer")).toHaveLength(1));
  await native.cancelTurn(pending.id, pending.signal);
  await steer;
  expect((await pending.finished).at(-1)).toMatchObject({ status: "cancelled" });
  expect(f.frames.slice(-2).map(m => m.type)).toEqual(["clear_queue", "abort"]);
});

it.each(["agy", "grok", "pi"])("%s 结构化额度错误优先于 429，原生重试不重复收尾", async harness => {
  const f = fixture(harness);
  const results = await run(await f.open(), "quota-error").finished;
  expect(results.filter(e => e.type === "TurnEnded")).toMatchObject([
    { status: "failed", error: { kind: "quota_exhausted", retryAt: 123000 } },
  ]);
  if (harness === "pi") expect(results.filter(e => e.type === "ItemAdded" && e.item.type === "notice")).toHaveLength(1);
});

it("Pi 从原生叶子定位，fork 排除下一条输入，clone 包含当前分支，跳过已放弃的分支", async () => {
  const f = fixture("pi", testProject(), "pi-fork");
  const original = await f.open();
  const point = vi.fn();
  await run(original, "one", point).finished;
  expect(point).toHaveBeenCalledWith("tail");
  const copy = (boundaryId: string) => f.driver.forkSession!(f.input, {
    nativeSessionId: original.nativeSessionId, boundaryId, latest: boundaryId === "tail",
  });
  for (const id of ["abandoned", "missing", "user"]) expect(await copy(id)).toBeUndefined();
  const fork = await copy("first");
  expect(fork?.nativeSessionId).toBe("forked");
  expect(f.sent("fork")).toMatchObject([{ entryId: "user" }]);
  await fork!.close();
  const clone = await copy("tail");
  expect(clone?.nativeSessionId).toBe("cloned");
  expect(f.sent("clone")).toHaveLength(1);
  await clone!.close();
  expect(original.nativeSessionId).toBe("native");
  expect(original.alive).toBe(true);
  expect(f.launches.at(-1)?.args).toContain("--session");
});

it.each(["same", "cancel"])("Pi 原生分叉被取消或沿用旧 ID 时报错 %s", async flavor => {
  const f = fixture("pi", testProject(), flavor);
  await expect(f.driver.forkSession!(f.input, { nativeSessionId: "native", boundaryId: "tail", latest: true }))
    .rejects.toThrow(/Pi fork/);
  expect(f.sent("clone")).toHaveLength(1);
});

it("agy 仅在支持 session/fork 的最新轮末、原生记录没变且新 ID 不同时使用原生分叉", async () => {
  const f = fixture("agy", testProject(), "agy-v4");
  const root = f.input.project.path;
  vi.stubEnv("ANTIGRAVITY_HOME", root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const dir = join(root, "brain/native/.system_generated/logs");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "transcript.jsonl");
  writeFileSync(file, "{}\n");
  const point = { nativeSessionId: "native", boundaryId: (await agyLog("native"))!.stamp, latest: true };
  expect((await f.driver.discover!(f.input.signal)).capabilities?.fork).toBe(true);
  const fork = f.driver.forkSession!;
  const copy = await fork({ ...f.input, mcpServers }, point);
  expect(copy?.nativeSessionId).toBe("copy");
  await copy!.close();
  expect(f.sent("session/fork")).toMatchObject([{ params: {
    sessionId: "native", cwd: root, mcpServers: [{ name: "tenon", args: mcpServers.tenon.args }],
  } }]);
  const g = fixture("agy", f.input.project, "agy-v4-same");
  await expect(g.driver.forkSession!(g.input, point)).rejects.toThrow(/session ID/);
  expect(await fork(f.input, { ...point, latest: false })).toBeUndefined();
  expect(await fork(f.input, { ...point, nativeSessionId: "missing" })).toBeUndefined();
  writeFileSync(file, "{}\n{}\n");
  expect(await fork(f.input, point)).toBeUndefined();
  expect(f.sent("session/fork")).toHaveLength(1);
  symlinkSync(join(root, "brain/native"), join(root, "brain/link"));
  expect(await agyLog("link")).toBeUndefined();
  expect(await agyLog("../native")).toBeUndefined();
});

it("agy 同轮合并三次 prompt，先收到的 end_turn 不能提前结束，按实际用量合计", async () => {
  const f = fixture("agy");
  const c = testCore(f.driver, f.input.project);
  const { id: sessionId } = await c.create();
  expect(c.runtime.capabilities.steer).toBe(true);
  const turn = await c.call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error();
  await f.whenRunning();
  const steer = (text: string) => c.call({ type: "SteerTurn", sessionId, turnId: turn.id, text });
  await steer("still-running");
  const events = () => c.store.events(sessionId, 0, 200).filter(e => e.type === "TurnEnded");
  expect(events()).toHaveLength(0);
  await steer("last");
  await vi.waitFor(() => expect(events()).toMatchObject([{ status: "completed", turnId: turn.id }]));
  const snap = c.store.snapshot(sessionId);
  expect(snap.items.filter(i => i.type === "userMessage").map(i => i.text)).toEqual(["wait", "still-running", "last"]);
  expect(snap.usage).toMatchObject({ inputTokens: 12, outputTokens: 6 });
  await expect(steer("late")).rejects.toMatchObject({ detail: { code: "TurnNotActive" } });
});

it.each(["quota-error", "log-only-error"])("agy 已送达的插话执行失败时保留错误并只结算一次 %s", async text => {
  const f = fixture("agy");
  const root = f.input.project.path;
  vi.stubEnv("ANTIGRAVITY_HOME", root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error();
  await f.whenRunning();
  if (text === "log-only-error") {
    const dir = join(root, "brain/native/.system_generated/logs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "transcript.jsonl"), ["wait", text].map((s, step_index) => JSON.stringify({
      type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", step_index, content: "<USER_REQUEST>\n" + s + "\n</USER_REQUEST>",
    }) + "\n").join(""));
  }
  expect(await call({ type: "SteerTurn", sessionId, turnId: turn.id, text })).toEqual({ type: "Ok" });
  const error = { kind: "quota_exhausted", retryAt: 123000 };
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.find(e => e.type === "Turn")).toMatchObject({
    status: "failed", error,
  }));
  const events = store.events(sessionId, 0, store.highWater(sessionId));
  expect(events.filter(e => e.type === "TurnEnded" || e.type === "ItemAdded" && e.item.type === "userMessage")).toMatchObject([
    { item: { text: "wait" } }, { item: { text, turnId: turn.id } }, { type: "TurnEnded", turnId: turn.id, status: "failed", error },
  ]);
});

it("agy 缺回显时 RPC 成功不写用户消息，原生拒绝不结束首条 prompt，取消能释放等待", async () => {
  const f = fixture("agy");
  const c = testCore(f.driver, f.input.project);
  const { id: sessionId } = await c.create();
  async function send() {
    const t = await c.call({ type: "SendTurn", sessionId, text: "wait" });
    if (t.type !== "Turn") throw new Error();
    return (text: string) => c.call({ type: "SteerTurn", sessionId, turnId: t.id, text });
  }
  const steer = await send();
  await f.whenRunning();
  await expect(steer("reject-steer")).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await expect(steer("no-ack")).rejects.toMatchObject({ detail: { code: "SteerUnconfirmed" } });
  await vi.waitFor(() => expect(c.store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  const next = await send();
  await vi.waitFor(() => expect(f.sent("session/prompt")).toHaveLength(4));
  const result = expect(next("waiting-no-ack")).rejects.toMatchObject({ detail: { code: "SteerUnconfirmed" } });
  await vi.waitFor(() => expect(f.sent("session/prompt")).toHaveLength(5));
  await c.call({ type: "CancelSession", sessionId });
  await result;
  expect(c.store.snapshot(sessionId).items.filter(i => i.type === "userMessage").map(i => i.text)).toEqual(["wait", "wait"]);
});

it.each(["approval", "question"])("agy 等待 %s 时插话报 SessionBusy，不发送原生请求", async text => {
  const f = fixture("agy");
  const c = testCore(f.driver, f.input.project);
  const { id: sessionId } = await c.create();
  const t = await c.call({ type: "SendTurn", sessionId, text });
  if (t.type !== "Turn") throw new Error();
  await vi.waitFor(() => expect(c.store.snapshot(sessionId).items).toContainEqual(expect.objectContaining({ type: text, status: "pending" })));
  await expect(c.call({ type: "SteerTurn", sessionId, turnId: t.id, text: "more" })).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  expect(f.sent("session/prompt")).toHaveLength(1);
  await c.call({ type: "CancelSession", sessionId });
});

it("agy 只有已验证版本声明插话，原生记录要匹配本轮、完整行和独立的输入步骤", async () => {
  const old = fixture("agy", testProject(), "pre-steer");
  expect((await old.driver.discover!(old.input.signal)).capabilities?.steer).toBe(false);
  const f = fixture("agy", testProject(), "agy-v4");
  const root = f.input.project.path;
  vi.stubEnv("ANTIGRAVITY_HOME", root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const dir = join(root, "brain/native/.system_generated/logs");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "transcript.jsonl");
  const row = (step_index: number, text: string) => JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT",
    status: "DONE", step_index, content: "<USER_REQUEST>\n" + text + "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>" }) + "\n";
  writeFileSync(path, row(0, "wait") + row(1, "waiting-no-ack"));
  const native = await f.open();
  const point = vi.fn();
  const { id, signal, finished } = run(native, "wait", point);
  await f.whenRunning();
  const ack = vi.fn();
  const steer = () => native.steerTurn!(id, "waiting-no-ack", signal).then(ack);
  const first = steer();
  await vi.waitFor(() => expect(f.sent("session/prompt")).toHaveLength(2));
  const input = row(3, "waiting-no-ack");
  appendFileSync(path, row(2, "wait") + input.slice(0, -1));
  await new Promise(resolve => setTimeout(resolve, 180));
  expect(ack).not.toHaveBeenCalled();
  appendFileSync(path, "\n");
  await first;
  const second = steer();
  appendFileSync(path, input);
  await new Promise(resolve => setTimeout(resolve, 180));
  expect(ack).toHaveBeenCalledTimes(1);
  appendFileSync(path, row(4, "waiting-no-ack"));
  await second;
  await native.steerTurn!(id, "done", signal);
  expect((await finished).at(-1)?.type).toBe("TurnEnded");
  expect(ack).toHaveBeenCalledTimes(2);
  expect(point).toHaveBeenCalledWith((await agyLog("native"))!.stamp);
});

it.each([["pi-children", "child"], ["pi-project", "child"], ["pi-children", "no-report"]])(
  "Pi 按会话实际加载的扩展记录子任务，重复进度和管理工具不复制子会话 %s %s", async (flavor, text) => {
  const vanilla = fixture("pi");
  expect((await vanilla.driver.discover!(vanilla.input.signal)).capabilities).toMatchObject({ subagents: false, subSessions: false });
  const f = fixture("pi", undefined, flavor);
  const { create, call, store, runtime } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const global = flavor === "pi-children";
  expect(runtime.capabilities).toMatchObject({ subagents: global, subSessions: global });
  await call({ type: "SendTurn", sessionId, text });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  const cards = store.snapshot(sessionId).items.filter(i => i.type === "subagent");
  expect(cards).toHaveLength(1);
  const card = cards[0]!;
  expect(card.task).toBe("full task");
  expect(store.session(card.childSessionId)).toMatchObject({ readOnly: true, canDelegate: false, parentSessionId: sessionId });
  const reports = store.snapshot(card.childSessionId).items.filter(i => i.type === "agentMessage");
  if (text === "child") {
    expect(card).toMatchObject({ status: "completed", result: " exact report\n" });
    expect(reports).toMatchObject([{ text: " exact report\n" }]);
  } else {
    expect(card).toMatchObject({ status: "failed", reason: expect.stringContaining("Original subtask result") });
    expect(card).not.toHaveProperty("result");
    expect(reports).toHaveLength(0);
  }
});

it.each(["background", "background-child"])("Grok 归档确认后取消 %s", async text => {
  const f = fixture("grok");
  const { create, call, store, core } = testCore(f.driver, f.input.project);
  const { id: sessionId, projectId } = await create();
  await call({ type: "SendTurn", sessionId, text });
  await vi.waitFor(() => expect(store.session(sessionId).background).toBe(true));
  const archive = { type: "UpdateSession", sessionId, archived: true } as const;
  await expect(core.removeProject(projectId)).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await expect(call(archive)).rejects.toMatchObject({ detail: { code: "BackgroundRunning", sessionId } });
  const item = store.snapshot(sessionId).items.find(i => i.status === "running")!;
  await expect(call({ ...archive, stopBackground: true })).resolves.toMatchObject({ archived: true });
  expect(store.item(sessionId, item.id)?.status).toBe("cancelled");
  expect(store.session(sessionId).background).toBeUndefined();
});

it("Grok 后台子任务保留任务原文和终稿，主会话单独接收子任务唤醒的续写", async () => {
  const f = fixture("grok");
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "background-child" });
  const snapshot = () => store.snapshot(sessionId);
  await vi.waitFor(() => expect(snapshot().entities.at(-1)).toMatchObject({ status: "completed" }));
  const cards = () => snapshot().items.filter(i => i.type === "subagent");
  expect(cards()).toMatchObject([{ task: "Check all lines", status: "running" }]);
  expect(store.session(sessionId).backgroundTasks).toMatchObject([{ kind: "subagent", childSessionId: expect.any(String), stoppable: false }]);
  expect(store.session(sessionId).background).toBe(true);
  f.children.at(-1)!.send("done");
  await vi.waitFor(() => expect(snapshot().entities.filter(i => i.type === "Turn")).toMatchObject([
    { status: "completed" }, { status: "completed" },
  ]));
  expect(cards()).toMatchObject([{ status: "completed", result: "CHILD_OK" }]);
  expect(store.snapshot(cards()[0]!.childSessionId).items).toMatchObject([{ text: "Check all lines" }, { text: "CHILD_OK" }]);
  expect(store.session(sessionId).background).toBeUndefined();
  expect(snapshot().items.filter(i => i.type === "agentMessage").map(i => i.text)).toEqual(["primary", "resumed"]);
  expect(f.sent("session/prompt")).toHaveLength(1);
});

it("Grok 后台终端写回原命令，自发续写按原生 prompt ID 结算一次", async () => {
  const f = fixture("grok");
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "background" });
  const snapshot = () => store.snapshot(sessionId);
  await vi.waitFor(() => expect(snapshot().entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(store.session(sessionId).backgroundTasks).toMatchObject([{ kind: "command", command: "sleep 9", stoppable: false }]);
  expect(store.session(sessionId).background).toBe(true);
  const tools = () => snapshot().items.filter(i => i.type === "tool");
  expect(tools()).toMatchObject([{ status: "running" }]);
  f.children.at(-1)!.send("done");
  await vi.waitFor(() => expect(snapshot().entities.filter(i => i.type === "Turn")).toMatchObject([
    { status: "completed" }, { status: "completed", text: expect.stringContaining("background_task") },
  ]));
  expect(store.session(sessionId).background).toBeUndefined();
  expect(tools()).toMatchObject([{ status: "completed", output: "OK", exitCode: 0 }]);
  expect(snapshot().items.filter(i => i.type === "agentMessage").map(i => i.text)).toEqual(["primary", "resumed"]);
  expect(snapshot().items.filter(i => i.type === "userMessage")).toHaveLength(1);
  expect(snapshot().usage).toMatchObject({ inputTokens: 13, outputTokens: 5 });
  expect(f.sent("session/prompt")).toHaveLength(1);
});

it("Pi 只发一次 prompt，接收 agent_settled 后由扩展触发的独立回复", async () => {
  const f = fixture("pi");
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "wake" });
  const snapshot = () => store.snapshot(sessionId);
  await vi.waitFor(() => expect(snapshot().items.filter(i => i.type === "agentMessage").map(i => i.text))
    .toEqual(["primary", "resumed"]));
  expect(snapshot().entities.filter(i => i.type === "Turn")).toMatchObject([{ status: "completed" }, { status: "completed" }]);
  expect(snapshot().items.filter(i => i.type === "userMessage")).toHaveLength(1);
  expect(f.sent("prompt")).toHaveLength(1);
});

async function background() {
  const f = fixture("pi", undefined, "pi-children");
  const root = f.input.project.path;
  const runId = "00001111-2026-0000-0000-000000000002";
  vi.stubEnv("PI_SUBAGENTS_TEMP_ROOT", root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const run = join(root, "async-subagent-runs", runId);
  const artifacts = join(root, "subagent-artifacts");
  const session = join(root, "session", runId, "run-0");
  for (const dir of [run, artifacts, session]) mkdirSync(dir, { recursive: true });
  const status = (state: string, toolCallId = "background-tool") => writeFileSync(join(run, "status.json"), JSON.stringify({
    runId, toolCallId, sessionId: join(root, "session.jsonl"), mode: "single", state,
    steps: [{ agent: "worker", toolCount: state === "running" ? 1 : 2 }],
  }));
  const output = join(artifacts, runId + "_worker_output.md");
  const file = join(session, "session.jsonl");
  writeFileSync(file, [
    { type: "session", id: "underlying", parentSession: join(root, "session.jsonl") },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "read", name: "read", arguments: { path: "p" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "read", content: "ok" } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  status("running");
  const c = testCore(f.driver, f.input.project);
  const { id: sessionId } = await c.create();
  const send = async (text: string) => {
    await c.call({ type: "SendTurn", sessionId, text });
    await vi.waitFor(() => expect(c.store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  };
  await send("background");
  const cards = () => c.store.snapshot(sessionId).items.filter(i => i.type === "subagent");
  expect(cards()).toMatchObject([{ status: "running", task: "resume original" }]);
  const child = cards()[0]!.childSessionId;
  expect(c.store.lastRun(child).nativeSessionId).toBe("underlying");
  return { ...c, file, status, cards, output, send, child, sessionId };
}

it("Pi 后台任务在父轮结束后继续，跨轮进度和原生终稿各一份，原文文件晚到也能读回", async () => {
  const { store, child, cards, send, status, output, sessionId } = await background();
  expect(store.session(sessionId).backgroundTasks).toMatchObject([{ kind: "subagent", childSessionId: expect.any(String), stoppable: false }]);
  expect(store.session(sessionId).background).toBe(true);
  await send("continue");
  expect(store.session(sessionId).background).toBe(true);
  expect(cards()[0]?.status).toBe("running");
  // 父轮结束不保证后台观察已读到工具结果，按子会话提交检查进度。
  const tools = () => store.snapshot(child).items.filter(i => i.type === "tool");
  const progress = Promise.withResolvers<void>();
  const observe = () => {
    if (tools().some(item => item.status === "completed")) progress.resolve();
  };
  const unsubscribe = store.subscribe(child, observe);
  observe();
  await progress.promise;
  unsubscribe();
  expect(tools()).toMatchObject([{ status: "completed" }]);
  status("complete");
  await new Promise(resolve => setTimeout(resolve, 470));
  writeFileSync(output, "  actual output\n");
  await vi.waitFor(() => expect(cards()).toMatchObject([{ result: "  actual output\n", status: "completed" }]));
  expect(store.session(sessionId).background).toBeUndefined();
  expect(store.snapshot(child).items.map(i => i.type)).toEqual(["userMessage", "tool", "agentMessage"]);
  expect(store.snapshot(child).entities.at(-1)).toMatchObject({ status: "completed" });
  expect(store.snapshot(sessionId).items.filter(i => i.type === "agentMessage").map(i => i.text)).toEqual(["parent", "continue"]);
});

it("Pi 后台回读必须匹配原始工具请求，错误的任务记录不写入子会话", async () => {
  const { cards, child, store, output, status } = await background();
  writeFileSync(output, "foreign");
  status("complete", "foreign");
  await vi.waitFor(() => expect(cards()).toMatchObject([{ status: "failed", reason: expect.any(String) }]));
  expect(JSON.stringify(store.snapshot(child))).not.toContain("foreign");
});

it("daemon 关停中止 Pi 观察，后台卡片与只读轮次一同结束", async () => {
  const { core, cards, child, store } = await background();
  await core.close();
  expect(cards()).toMatchObject([{ status: "failed", reason: expect.any(String) }]);
  expect(store.snapshot(child).entities.at(-1)).toMatchObject({ status: "failed" });
});

it.each(["agy", "grok", "cursor", "pi"])("%s 首条输入附带图片，支持引导时同样附带", async harness => {
  const f = fixture(harness);
  const path = join(f.input.project.path, "a.png");
  writeFileSync(path, "png");
  const images = [{ path, mimeType: "image/png" }];
  const image = { type: "image", mimeType: "image/png", data: Buffer.from("png").toString("base64") };
  const native = await f.open();
  const steer = harness === "agy" || harness === "pi";
  const { id, finished, signal } = run(native, steer ? "wait" : "one", undefined, images);
  await f.whenRunning();
  if (steer) await native.steerTurn!(id, "more", signal, images);
  await finished;
  if (harness === "pi") {
    expect(f.sent("prompt")[0]).toMatchObject({ message: "wait", images: [image] });
    expect(f.sent("steer")[0]).toMatchObject({ message: "more", images: [image] });
  } else {
    expect(f.sent("session/prompt").map(row => (row.params as Fields).prompt)).toEqual(
      (steer ? ["wait", "more"] : ["one"]).map(text => [{ type: "text", text }, image]));
  }
});

it("Pi 用 --append-system-prompt 送说明，保留用户的 APPEND_SYSTEM.md，续接时原样再传", async () => {
  const f = fixture("pi");
  const home = f.input.project.path;
  vi.stubEnv("PI_CODING_AGENT_DIR", home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const input = { ...f.input, instructions: "Tenon rules" };
  await (await f.driver.startSession(input)).close();
  const file = join(home, "APPEND_SYSTEM.md");
  writeFileSync(file, "User rule");
  await (await f.driver.resumeSession!(input, "native")).close();
  await (await f.driver.startSession(f.input)).close();
  await (await f.driver.startSession({ ...f.input, skipUserRules: true })).close();
  const ours = ["--append-system-prompt", "Tenon rules"];
  expect(f.launches.map(l => l.args)).toEqual([
    ["--mode", "rpc", ...ours], ["--mode", "rpc", "--session", "native", "--append-system-prompt", file, ...ours], ["--mode", "rpc"],
    ["--mode", "rpc", "--no-context-files"],
  ]);
});

it("Grok 新建时用 _meta.rules 送说明，与权限同传，续接沿用原生保存的内容", async () => {
  const f = fixture("grok");
  const input = { ...f.input, instructions: "Tenon rules",
    session: { ...f.input.session, config: { permissionMode: "full-access" as const } } };
  await (await f.driver.startSession(input)).close();
  await (await f.driver.resumeSession!(input, "native")).close();
  const access = { autoMode: false, yoloMode: true };
  expect(f.sent("session/new")[0]!.params).toMatchObject({ _meta: { ...access, rules: "Tenon rules" } });
  expect((f.sent("session/resume")[0]!.params as Fields)._meta).toEqual(access);
  const topic = { ...input, tenonTools: ["ask_questions", "submit_topic"] };
  await (await f.driver.startSession(topic)).close();
  await (await f.driver.resumeSession!(topic, "native")).close();
  for (const method of ["session/new", "session/resume"]) {
    expect(f.sent(method)[1]!.params).toMatchObject({ _meta: { ...access, askUserQuestion: false } });
  }
});

it("agy 首条消息带说明，原生记录出现 CHECKPOINT 后下一条补发一次", async () => {
  const f = fixture("agy");
  const root = f.input.project.path;
  vi.stubEnv("ANTIGRAVITY_HOME", root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const dir = join(root, "brain/native/.system_generated/logs");
  const file = join(dir, "transcript.jsonl");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, "");
  // 假 ACP 端不启动 MCP 进程，在这里模拟首次读取指南工具清单。
  const { create, call, store, core } = testCore(f.driver, f.input.project, ":memory:", true);
  const opening = create();
  await vi.waitFor(() => expect(core.runs.preparing.size).toBe(1));
  const pending = [...core.runs.preparing.values()][0]!;
  expect(pending.catalog().items.some(item => item.name === "tenon_guide")).toBe(true);
  pending.ready();
  const { id: sessionId } = await opening;
  const send = async (text: string) => {
    const turn = await call({ type: "SendTurn", sessionId, text });
    if (turn.type !== "Turn") throw new Error();
    return () => vi.waitFor(() => expect(store.snapshot(sessionId).entities.find(e => e.type === "Turn" && e.id === turn.id))
      .toMatchObject({ status: "completed" }));
  };
  await (await send("one"))();
  await (await send("two"))();
  const done = await send("wait");
  await vi.waitFor(() => expect(f.sent("session/prompt")).toHaveLength(3));
  appendFileSync(file, JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 7, content: "summary" }) + "\n");
  const { id: turnId } = store.snapshot(sessionId).entities.findLast(e => e.type === "Turn")!;
  await call({ type: "SteerTurn", sessionId, turnId, text: "more" });
  await done();
  expect(store.snapshot(sessionId).items.filter(i => i.type === "compaction")).toMatchObject([{ status: "completed" }]);
  await (await send("four"))();
  await (await send("five"))();
  const note = expect.stringMatching(/^<tenon-event kind="instructions">\nYou are running in Tenon[^]*<\/tenon-event>\n(one|four)$/);
  expect(f.sent("session/prompt").map(r => (r.params as { prompt: { text: string }[] }).prompt[0]!.text))
    .toEqual([note, "two", "wait", "more", note, "five"]);
});

it("agy 首条输入在原生记录里被截短时仍能确认插话", async () => {
  const f = fixture("agy");
  const root = f.input.project.path;
  vi.stubEnv("ANTIGRAVITY_HOME", root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { create, call } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error();
  await f.whenRunning();
  const dir = join(root, "brain/native/.system_generated/logs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "transcript.jsonl"), ["a\n<truncated 900 bytes>\nb", "log-only"].map((s, step_index) => JSON.stringify({
    type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", step_index, content: "<USER_REQUEST>\n" + s + "\n</USER_REQUEST>",
    ...(step_index === 0 && { truncated_fields: ["content"] }),
  }) + "\n").join(""));
  expect(await call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "log-only" })).toEqual({ type: "Ok" });
});

it("Pi 手动压缩走 compact RPC，保留附加要求，失败后仍能发消息", async () => {
  const f = fixture("pi");
  const session = await f.open();
  await run(session, "先讨论方案").finished;
  expect(await run(session, "/compact 保留进度\n尤其是测试结果").finished).toMatchObject([
    { type: "ItemAdded", item: { type: "compaction", status: "running" } },
    { type: "ItemUpdated", item: { type: "compaction", status: "completed", summary: "Summary", afterTokens: 30 } },
    { type: "TurnEnded", status: "completed" },
  ]);
  expect((await run(session, "/compact ").finished).at(-1)).toMatchObject({ status: "completed" });
  expect((await run(session, "/compact fail").finished).at(-1)).toMatchObject({ status: "failed", reason: expect.stringContaining("Nothing to compact") });
  expect(f.sent("compact").map(frame => frame.customInstructions)).toEqual(["保留进度\n尤其是测试结果", undefined, "fail"]);
  expect((await run(session, "/compact-notes").finished).at(-1)).toMatchObject({ status: "completed" });
  expect(f.sent("prompt")).toMatchObject([{ message: "先讨论方案" }, { message: "/compact-notes" }]);
});

it("Pi 手动压缩时插话退回排队，取消后可以继续发送", async () => {
  const f = fixture("pi");
  const session = await f.open();
  const turn = run(session, "/compact wait");
  await vi.waitFor(() => expect(f.sent("compact")).toHaveLength(1));
  await expect(session.steerTurn!(turn.id, "more", turn.signal)).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  expect(f.sent("steer")).toHaveLength(0);
  await session.cancelTurn(turn.id, turn.signal);
  expect((await turn.finished).at(-1)).toMatchObject({ status: "cancelled" });
  expect((await run(session, "more").finished).at(-1)).toMatchObject({ status: "completed", finalText: "more" });
});

it("只列非终端环境可用的命令，不发送消息", async () => {
  const pi = fixture("pi");
  expect(await pi.driver.listCommands!(pi.input.project.path, pi.input.signal)).toEqual([
    { source: "runtime", name: "compact", text: "/compact", argumentHint: "[instructions]" },
    { source: "skill", name: "skill:docs", text: "/skill:docs", description: "Write docs" },
    { source: "skill", name: "review", text: "/review" },
  ]);
  expect(pi.launches[0]!.args).toEqual(expect.arrayContaining(["--no-session", "--no-extensions", "--no-mcp"]));
  const acp = fixture("agy", undefined, "commands");
  expect(acp.driver.listCommands).toBeUndefined();
  const native = await acp.open();
  await vi.waitFor(() => expect(native.nativeCommands).toEqual([
    { source: "runtime", name: "plan", text: "/plan", description: "Plan first", argumentHint: "<task>" },
    { source: "runtime", name: "docs", text: "/docs", description: "Write docs" },
  ]));
  expect([...pi.sent("prompt"), ...acp.sent("session/prompt")]).toEqual([]);
});

it("Cursor 只读探测每个模型的选项，实际会话才切换模型、推理、fast 和计划模式", async () => {
  const f = fixture("cursor");
  const { registry, runtime } = testCore(f.driver, f.input.project);
  const found = await registry.discover(runtime.id);
  expect(found).toMatchObject({ discoveryStatus: "ready", capabilities: {
    permissionModes: [], planMode: true, plan: false, usageReport: false, resume: true, imageInput: true, sessionMcp: true,
  }, models: [
    { id: "basic", label: "Basic", optionDescriptors: [] },
    { id: "pro", label: "Pro", optionDescriptors: [
      { id: "reasoning_effort", type: "select", defaultValue: "low", options: [{ id: "low" }, { id: "high" }] },
      { id: "fast", type: "select", defaultValue: "false", options: [{ id: "false" }, { id: "true" }] },
    ] },
  ] });
  expect(found.defaultModelId).toBeUndefined();
  expect(f.frames.map(frame => frame.method)).toEqual(["initialize", "cursor/list_available_models"]);
  const native = await f.open();
  const { signal } = f.input;
  await vi.waitFor(() => expect(native.nativeCommands).toMatchObject([{ name: "review" }]));
  const config = { modelId: "pro", options: { reasoning_effort: "high", fast: "true" }, planMode: true };
  requireConfig(found, config, native);
  expect(() => requireConfig(found, { ...config, modelId: "basic" }, native)).toThrow("Invalid model option");
  await native.configure!(config, signal);
  await native.configure!({ modelId: "pro", planMode: false }, signal);
  await vi.waitFor(() => expect(f.sent("session/set_config_option").map(frame => frame.params)).toMatchObject([
    { configId: "model", value: "pro" }, { configId: "reasoning_effort", value: "high" }, { configId: "fast", value: "true" },
    { configId: "mode", value: "plan" }, { configId: "reasoning_effort", value: "low" }, { configId: "fast", value: "false" },
    { configId: "mode", value: "agent" },
  ]));
  await expect(native.configure!({ modelId: "pro", permissionMode: "full-access" }, signal))
    .rejects.toMatchObject({ detail: { type: "UnsupportedCapability", permissionMode: "full-access" } });
  expect(f.launches.map(row => row.args)).toEqual([["--trust", "acp"], ["--trust", "acp"]]);
});

it("Cursor 模型目录要求认证时标为未登录", async () => {
  const login = fixture("cursor", undefined, "cursor-login");
  expect(await login.driver.discover!(login.input.signal)).toMatchObject({ status: "not-logged-in" });
});

it("Cursor 导入本项目完整历史，以原 ID load 续聊，回放不重复写入", async () => {
  const f = fixture("cursor");
  const { store, runtime, call } = testCore(f.driver, f.input.project);
  const projectId = f.input.project.id;
  expect(await call({ type: "ListImportableSessions", projectId })).toMatchObject({
    sessions: [{ nativeSessionId: "native", title: "你好", runtimeId: runtime.id }],
  });
  const imported = await call({ type: "ImportSession", projectId, runtimeId: runtime.id, nativeSessionId: "native" });
  if (imported.type !== "Session") throw new Error("Expected imported session");
  const sessionId = imported.id;
  const history = store.snapshot(sessionId).items;
  expect(history).toMatchObject([
    { type: "userMessage", text: "你好" }, { type: "reasoning", text: "思考" },
    { type: "tool", status: "completed", rawInput: "input", content: [{ text: "result" }] },
    { type: "agentMessage", text: "回答" }, { type: "userMessage", text: "再问" },
    { type: "userMessage", text: "插话" }, { type: "agentMessage", text: "结束" },
  ]);
  for (const row of f.sent("session/load")) expect(row.params).toMatchObject({ mcpServers: [] });
  const before = f.sent("session/load").length;
  await call({ type: "SendTurn", sessionId, text: "continue" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).items).toMatchObject([
    ...history, { type: "userMessage" }, { type: "agentMessage", text: "continue", status: "completed" },
  ]));
  for (const { args } of f.launches) expect(args).toEqual(["--trust", "acp"]);
  expect(f.sent("session/load")).toHaveLength(before + 1);
  expect(f.sent("session/load").at(-1)?.params).toMatchObject({ sessionId: "native" });
  expect(f.sent("session/resume")).toHaveLength(0);
  expect(f.sent("session/new")).toHaveLength(0);
});

it("Cursor 旧版 load 没有用户回放时不列出", async () => {
  const f = fixture("cursor", undefined, "cursor-old");
  expect(await f.driver.listExternalSessions!(f.input.project.path, f.input.signal)).toEqual([]);
});

it("委派给 Cursor 保留原生权限并返回回复", async () => {
  const f = fixture("cursor");
  const source = new FakeRuntime();
  source.capabilities.defaultPermissionMode = "full-access";
  const { registry, create, call, store } = testCore(source, f.input.project);
  const target = registry.register(f.driver);
  const { id: sessionId } = await create();
  const result = await call({ type: "Delegate", canDelegate: false, sessionId, targetRuntimeId: target.id,
    task: "reply", delegationId: "cursor-task" });
  expect(result).toMatchObject({ permissionMode: "runtime-default" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).items[0]).toMatchObject({
    type: "delegation", delegation: { state: "completed" }, receipt: { permissionMode: "runtime-default", text: "  终稿\n第二行  " },
  }));
  expect(f.sent("session/set_config_option")).toHaveLength(0);
});

it("Cursor 只有用户明确选择始终允许才传 allow-always", async () => {
  const f = fixture("cursor");
  const native = await f.open();
  const { signal } = f.input;
  const events: RuntimeEvent[] = [];
  for await (const event of native.sendTurn({
    id: "turn", type: "Turn", runId: "run", config: {}, status: "running", text: "approval",
  }, {
    signal, askQuestion: async () => { throw new Error("Unexpected dialog"); },
    requestPermission: async request => {
      expect(request.options).toEqual(["allowOnce", "allowAlways", "deny"]);
      return "allowAlways";
    },
  })) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: "TurnEnded", status: "completed" });
  await vi.waitFor(() => expect(f.frames.filter(row => row.result)).toMatchObject([
    { result: { outcome: { outcome: "selected", optionId: "allow-always" } } },
  ]));
});
