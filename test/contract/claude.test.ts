// SDK query 夹具参考 t3code ClaudeAgentSdkQueryRunner.test.ts。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  forkSession, getSessionInfo, getSubagentMessages, getSessionMessages, query, type Options, type Query, type SDKSessionInfo, type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createClaudeDriver, localClaudeDrivers } from "../../src/runtime/claude/index.js";
import type { OpenSession, RuntimeEvent, RuntimeSession, TurnCallbacks } from "../../src/runtime/driver.js";
import { logging, Logs } from "../../src/logging/index.js";
import { logRecords, request, tempHome, testCore, testProject } from "../helpers.js";
import { idleExit, runtimeContract } from "./adapter-contract.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn(), forkSession: vi.fn(), getSessionInfo: vi.fn(), getSubagentMessages: vi.fn(), getSessionMessages: vi.fn() }));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

const usage = { input_tokens: 7, output_tokens: 3 };
const result = { type: "result", subtype: "success", result: "ok", usage, is_error: false };
const delta = {
  type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } },
};
const answer = { type: "assistant", message: { content: [{ type: "text", text: "ok" }] } };
const questions = [{ question: "Which?", options: [{ label: "a" }, { label: "b" }] }];
const tool = { toolUseID: "call", requestId: "request", signal: new AbortController().signal };
const file = { file_path: "/example" };

type Script = (prompts: AsyncIterable<SDKUserMessage>, options: Options) => AsyncGenerator<unknown, void>;

function mockSdk(script: Script) {
  const init = vi.fn(async (): Promise<object> => ({ models: [] }));
  const setPermissionMode = vi.fn(async (mode: string) => ({ mode }));
  const applyFlagSettings = vi.fn(async () => {});
  const stopTask = vi.fn(async (_id: string) => {});
  const interrupt = vi.fn(async () => {});
  const getSettings = vi.fn(async (): Promise<object> => ({}));
  const closed = vi.fn();
  const sessions = new Set<string>();
  vi.mocked(getSessionInfo).mockImplementation(async id =>
    sessions.has(id) ? { sessionId: id } as SDKSessionInfo : undefined);
  vi.mocked(query).mockImplementation(({ prompt, options = {} }) => {
    if (typeof prompt === "string") throw new Error("Expected streaming prompts");
    if (options.sessionId) sessions.add(options.sessionId);
    const stream = script(prompt, options);
    // 只模拟驱动使用的控制请求和流，不启动 CLI 或请求 API。
    return {
      next: () => stream.next(), initializationResult: init, stopTask, interrupt, setPermissionMode, applyFlagSettings, getSettings,
      return: async () => { closed(); return stream.return(); },
    } as unknown as Query;
  });
  return { driver: createClaudeDriver(), stopTask, init, interrupt, closed, setPermissionMode, applyFlagSettings, getSettings };
}

runtimeContract("Claude", scenario => {
  const running = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  const replies: unknown[] = [];
  const sdk = mockSdk(async function* (prompts, options) {
    for await (const prompt of prompts) {
      const session_id = options.resume ?? options.sessionId;
      yield { type: "system", subtype: "init", session_id };
      running.resolve();
      if (scenario === "crash" || scenario === "interrupt") {
        await stop.promise;
        if (scenario === "crash") throw new Error("Claude exited with code 1");
      }
      if (scenario === "steer") {
        if (prompt.message.content === "one") continue;
        yield { ...prompt, isReplay: true };
        yield { ...delta, user_message_uuid: prompt.uuid };
      }
      if (scenario === "approval") replies.push(await options.canUseTool!("Write", file, tool));
      if (scenario === "question") replies.push(await options.canUseTool!("AskUserQuestion", { questions }, tool));
      yield delta;
      yield answer;
      yield { ...result, session_id };
    }
  });
  sdk.interrupt.mockImplementation(async () => stop.resolve());
  return {
    driver: sdk.driver, prompts: ["one", "two"],
    whenRunning: () => running.promise,
    crash: () => stop.resolve(),
    verifyReply: reply => {
      const expected = reply === "b"
        ? { behavior: "allow", updatedInput: { questions, answers: { "Which?": "b" } } }
        : reply === "allowOnce" ? { behavior: "allow", updatedInput: file } : { behavior: "deny", message: expect.any(String) };
      expect(replies).toEqual([{ ...expected, toolUseID: "call" }]);
    },
  };
});

function opening(): OpenSession {
  const project = testProject();
  return {
    project, signal: new AbortController().signal,
    session: { type: "Session", id: randomUUID(), projectId: project.id, runtimeId: "claude", config: {}, kind: "main", readOnly: false, canDelegate: true },
  };
}

async function open(script: Script) {
  const sdk = mockSdk(script);
  const input = opening();
  const session = await sdk.driver.startSession(input);
  onTestFinished(() => session.close());
  return { ...sdk, input, session };
}

async function run(session: RuntimeSession, callbacks: Partial<TurnCallbacks> = {}) {
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected question or permission request"); };
  const stream = session.sendTurn({ type: "Turn", id: "turn", runId: "run", text: "one", config: {}, status: "running" }, {
    signal: new AbortController().signal, askQuestion: unexpected, requestPermission: unexpected, ...callbacks,
  });
  const events: RuntimeEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

it("Claude 只认原生标题，独立命名保留用户认证，禁用自定义内容、工具和会话存档", async () => {
  const { session, input, driver } = await open(async function* () { yield result; });
  const base = { sessionId: session.nativeSessionId, firstPrompt: "first", lastModified: 0 };
  vi.mocked(getSessionInfo).mockResolvedValueOnce({ ...base, summary: "first" })
    .mockResolvedValueOnce({ ...base, summary: "last prompt" })
    .mockResolvedValueOnce({ ...base, summary: "file [Attached: a, saved at /tmp/a]" })
    .mockResolvedValueOnce({ ...base, summary: "Native title", customTitle: "Native title" })
    .mockResolvedValueOnce({ ...base, customTitle: "Custom", summary: "first" });
  expect(await session.readTitle!(input.signal)).toBeUndefined();
  expect(await session.readTitle!(input.signal)).toBeUndefined();
  expect(await session.readTitle!(input.signal)).toBeUndefined();
  expect(await session.readTitle!(input.signal)).toBe("Native title");
  expect(await session.readTitle!(input.signal)).toBe("Custom");
  vi.mocked(query).mockImplementationOnce(() => (async function* () { yield result; })() as unknown as Query);
  const cwd = testProject().path;
  expect(await driver.generateAssist!({ model: "haiku", instructions: "Title", data: '"sample"', cwd, signal: input.signal })).toBe("ok");
  const { prompt, options } = vi.mocked(query).mock.calls.at(-1)![0];
  expect(prompt).toBe('"sample"');
  const { env, ...settings } = options!;
  expect(env?.DISABLE_AUTOUPDATER).toBe("1");
  expect(settings).toEqual({ cwd, pathToClaudeCodeExecutable: "claude", abortController: expect.any(AbortController),
    model: "haiku", systemPrompt: "Title", title: "Tenon Assist", maxTurns: 1, persistSession: false, verbatimPrompts: true,
    tools: [], permissionMode: "dontAsk", strictMcpConfig: true, settingSources: ["user"],
    extraArgs: { "safe-mode": null, "disable-slash-commands": null },
    settings: { disableAllHooks: true }, settingsDelivery: "initialize" });
});

it("Claude 命名失败只返回分类，错误正文不能当作标题", async () => {
  const driver = createClaudeDriver();
  vi.mocked(query).mockImplementationOnce(() => (async function* () {
    yield { ...result, is_error: true, result: "Not logged in · private" };
  })() as unknown as Query);
  const input = { model: "haiku", instructions: "Title", data: '"sample"', cwd: testProject().path, signal: AbortSignal.timeout(5000) };
  expect(await driver.generateAssist!(input)).toEqual({ kind: "authentication_failed" });
});

it("Claude 空闲退出后首条输入直接续接，只发送一次", async () => {
  const sent: unknown[] = [];
  const sdk = mockSdk(async function* (prompts, options) {
    for await (const prompt of prompts) {
      if (options.sessionId && child.signalCode) throw new Error("Claude exited");
      sent.push(prompt.message.content);
      yield result;
    }
  });
  const project = testProject();
  let child: ChildProcess;
  sdk.init.mockImplementation(async () => {
    const options = vi.mocked(query).mock.calls.at(-1)![0].options!;
    if (options.sessionId) {
      const args = ["-e", "process.stdin.resume()"];
      child = options.spawnClaudeCodeProcess!({
        command: process.execPath, args, cwd: project.path, env: process.env, signal: new AbortController().signal,
      }) as ChildProcess;
      onTestFinished(() => { if (!child.killed) child.kill(); });
    }
    return { models: [] };
  });
  await idleExit(sdk.driver, project, () => child);
  expect(vi.mocked(query).mock.calls.at(-1)![0].options?.resume).toBeTruthy();
  expect(sent).toEqual(["first", "next"]);
});

it("缺少 claude 时也登记，安装后，使用原生设置和提示，不注入或预批准工具", async () => {
  const input = opening();
  const path = join(input.project.path, "claude");
  vi.stubEnv("PATH", input.project.path);
  writeFileSync(path, "", { mode: 0o600 });
  expect(localClaudeDrivers()).toMatchObject([{ harness: "claude" }]);
  chmodSync(path, 0o700);
  mockSdk(async function* () { yield result; });
  const [driver] = localClaudeDrivers();
  expect(driver).toMatchObject({ harness: "claude", accountId: "default" });
  await driver!.discover!(input.signal);
  expect(vi.mocked(query).mock.calls[0]![0].options?.env?.DISABLE_AUTOUPDATER).toBe("1");
  const session = await driver!.startSession(input);
  onTestFinished(() => session.close());
  expect(vi.mocked(query).mock.calls[1]![0].options).toEqual({
    pathToClaudeCodeExecutable: path, cwd: input.project.path, sessionId: session.nativeSessionId,
    systemPrompt: { type: "preset", preset: "claude_code" }, settingSources: ["user", "project", "local"],
    promptSuggestions: true,
    onElicitation: expect.any(Function), canUseTool: expect.any(Function), spawnClaudeCodeProcess: expect.any(Function), includePartialMessages: true,
    extraArgs: { "replay-user-messages": null },
  });
});

it("流式正文与完整消息 ID 对齐，工具结果保留错误标记，用量和终态不重复", async () => {
  const { session } = await open(async function* () {
    yield delta;
    yield answer;
    yield { type: "assistant", message: { content: [{ type: "tool_use", id: "call", name: "Write", input: file }] } };
    yield { type: "user", message: { content: [{
      type: "tool_result", tool_use_id: "call", is_error: true, content: [{ type: "text", text: "denied" }],
    }] } };
    yield result;
  });
  const events = await run(session);
  const first = events[0];
  if (first?.type !== "ItemAdded") throw new Error("Expected ItemAdded");
  expect(events).toMatchObject([
    { type: "ItemAdded", item: { type: "agentMessage", text: "", status: "running" } },
    { type: "ItemDelta", itemId: first.item.id, delta: "ok" },
    { type: "ItemUpdated", item: { id: first.item.id, text: "ok", status: "completed" } },
    { type: "ItemAdded", item: { type: "tool", kind: "edit", id: "call", title: "Write", rawInput: file } },
    { type: "ItemUpdated", item: { id: "call", status: "failed", content: [{ type: "markdown", text: "denied" }] } },
    { type: "UsageUpdated", inputTokens: 7, outputTokens: 3 },
    { type: "TurnEnded", status: "completed" },
  ]);
});

it("续接必须找到原生记录并且只传 resume，ID 变化时停止", async () => {
  const { driver, session, input } = await open(async function* () {
    yield { type: "system", subtype: "init", session_id: randomUUID() };
  });
  await session.close();
  await expect(driver.resumeSession!(input, randomUUID())).rejects.toMatchObject({ detail: { code: "ClaudeResumeFailed" } });
  expect(query).toHaveBeenCalledTimes(1);
  const next = await driver.resumeSession!(input, session.nativeSessionId);
  onTestFinished(() => next.close());
  expect(getSessionInfo).toHaveBeenLastCalledWith(session.nativeSessionId, { dir: input.project.path });
  const { options } = vi.mocked(query).mock.calls[1]![0];
  expect(options?.resume).toBe(session.nativeSessionId);
  expect(options).not.toHaveProperty("sessionId");
  expect(await run(next)).toEqual([{ type: "TurnEnded", status: "failed", reason: expect.stringMatching(/session ID/), error: { kind: "transport" } }]);
});

it("取消打开时终止尚未完成初始化的进程", async () => {
  const { driver, init, closed } = mockSdk(async function* () { yield result; });
  init.mockReturnValue(new Promise(() => {}));
  const controller = new AbortController();
  const session = driver.startSession({ ...opening(), signal: controller.signal });
  // 等 SDK 加载完且进程已开始初始化，再验证取消会关闭进程。
  await vi.waitFor(() => expect(init).toHaveBeenCalledOnce());
  controller.abort();
  await expect(session).rejects.toThrow();
  expect(closed).toHaveBeenCalledTimes(1);
});

it.each([true, false])("Claude 等提问回调时可跳过，不中断轮次也不重复发送，插话 %s", async steer => {
  const replies: unknown[] = [];
  const seen: unknown[] = [];
  const sdk = mockSdk(async function* (prompts, options) {
    for await (const prompt of prompts) {
      seen.push(prompt.message.content);
      if (prompt.message.content === "one") {
        replies.push(await options.canUseTool!("AskUserQuestion", { questions }, tool));
        if (steer) continue;
      } else yield { ...delta, user_message_uuid: prompt.uuid };
      yield answer;
      yield result;
    }
  });
  const { create, call, store } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "one" });
  if (turn.type !== "Turn") throw new Error();
  const question = await vi.waitFor(() => {
    const q = store.snapshot(sessionId).items.find(i => i.type === "question");
    if (!q?.canSkip) throw new Error("Expected a question");
    return q;
  });
  if (steer) await call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "two", skipQuestions: [question.id] });
  else await call({ type: "SkipQuestion", sessionId, questionId: question.id });
  await vi.waitFor(() => expect(replies).toEqual([{ behavior: "deny", toolUseID: "call", message: expect.stringContaining("skipped") }]));
  expect(sdk.interrupt).not.toHaveBeenCalled();
  expect(seen).toEqual(steer ? ["one", "two"] : ["one"]);
  expect(store.item(sessionId, question.id)).toMatchObject({ status: "expired", skipped: true });
});

it("多道提问逐题交给用户，按原始题面回传自由文本和多选答案", async () => {
  const input = { questions: [...questions, { ...questions[0], question: "More?", multiSelect: true }] };
  const replies: unknown[] = [];
  const { session } = await open(async function* (_prompts, options) {
    replies.push(await options.canUseTool!("AskUserQuestion", input, tool));
    yield result;
  });
  const askQuestion = vi.fn().mockResolvedValueOnce({ selected: [], text: "other" }).mockResolvedValueOnce({ selected: ["1", "2"], text: "" });
  expect((await run(session, { askQuestion })).at(-1)).toMatchObject({ status: "completed" });
  const options = [{ id: "1", label: "a" }, { id: "2", label: "b" }];
  expect(askQuestion.mock.calls[0]![0]).toMatchObject({ prompt: "Which?", options, multiSelect: false, allowFreeText: true });
  expect(askQuestion.mock.calls[1]![0]).toMatchObject({ prompt: "More?", options, multiSelect: true });
  expect(replies).toEqual([{
    behavior: "allow", toolUseID: "call", updatedInput: { ...input, answers: { "Which?": "other", "More?": "a, b" } },
  }]);
});

it("引导需按 UUID 确认，忽略无关消息和 completed，跨原生结果等到真正送达", async () => {
  const running = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const consume = Promise.withResolvers<void>();
  const { session, input } = await open(async function* (prompts) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") {
        running.resolve();
        continue;
      }
      yield { ...prompt, uuid: randomUUID() };
      yield { type: "command_lifecycle", command_uuid: prompt.uuid, state: "completed" };
      yield { ...result, queued_turn_count: 1 };
      queued.resolve();
      await consume.promise;
      yield { ...delta, user_message_uuids: [prompt.uuid] };
      yield { ...result, result: "ok" };
    }
  });
  const finished = run(session);
  await running.promise;
  const confirmed = vi.fn();
  const steer = session.steerTurn!("turn", "two", input.signal).then(confirmed);
  await queued.promise;
  expect(confirmed).not.toHaveBeenCalled();
  consume.resolve();
  await steer;
  expect(confirmed).toHaveBeenCalledTimes(1);
  expect((await finished).filter(event => event.type === "TurnEnded")).toEqual([
    { type: "TurnEnded", status: "completed", finalText: "ok" },
  ]);
});

it("Claude 2.1.354 首个 result 队列为 0，紧接着才启动插话，等第二段回复再结束", async () => {
  const running = Promise.withResolvers<void>();
  const { session, input } = await open(async function* (prompts) {
    let first: string | undefined;
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") {
        first = prompt.uuid;
        running.resolve();
        continue;
      }
      yield { type: "command_lifecycle", command_uuid: prompt.uuid, state: "queued" };
      yield { ...result, result: "first", user_message_uuid: first, user_message_uuids: [first], queued_turn_count: 0 };
      yield { type: "command_lifecycle", command_uuid: first, state: "completed" };
      yield { type: "command_lifecycle", command_uuid: prompt.uuid, state: "started" };
      yield { ...prompt, isReplay: true };
      yield { ...result, result: "second", user_message_uuid: prompt.uuid, user_message_uuids: [prompt.uuid], queued_turn_count: 0 };
    }
  });
  const finished = run(session);
  await running.promise;
  await session.steerTurn!("turn", "two", input.signal);
  const events = await finished;
  expect(events.flatMap(e => "item" in e && e.item.type === "agentMessage" ? [e.item.text] : [])).toEqual(["first", "second"]);
  expect(events.filter(e => e.type === "TurnEnded")).toEqual([{ type: "TurnEnded", status: "completed", finalText: "second" }]);
});

it.each(["cancelled", "discarded", "refused"])("Claude 回显和 started 后仍可能 %s，不能提前确认插话", async state => {
  const running = Promise.withResolvers<void>();
  const { session, input } = await open(async function* (prompts) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") {
        running.resolve();
        continue;
      }
      yield { ...prompt, isReplay: true };
      yield { type: "command_lifecycle", command_uuid: prompt.uuid, state: "started" };
      yield { type: "command_lifecycle", command_uuid: prompt.uuid, state };
      yield result;
    }
  });
  const finished = run(session);
  await running.promise;
  await expect(session.steerTurn!("turn", "two", input.signal)).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  expect((await finished).at(-1)).toMatchObject({ status: "completed" });
});

it("Claude 把插话并入正在跑的轮次后，不等整轮结束就确认", async () => {
  const running = Promise.withResolvers<void>(), confirmed = Promise.withResolvers<void>();
  const { session, input } = await open(async function* (prompts) {
    let first = "";
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") {
        first = prompt.uuid!;
        running.resolve();
        continue;
      }
      yield { ...prompt, isReplay: true };
      yield { type: "command_lifecycle", command_uuid: prompt.uuid, state: "started" };
      yield { type: "system", subtype: "status", status: "requesting", user_message_uuids: [first, prompt.uuid] };
      await confirmed.promise;
      yield answer;
      yield { ...result, user_message_uuid: first, user_message_uuids: [first, prompt.uuid] };
    }
  });
  const finished = run(session);
  await running.promise;
  await session.steerTurn!("turn", "two", input.signal);
  confirmed.resolve();
  expect((await finished).at(-1)).toMatchObject({ status: "completed" });
});

it("Claude 失败结果只回显队列键、不带已消费列表时不确认插话", async () => {
  const running = Promise.withResolvers<void>();
  const { session, input } = await open(async function* (prompts) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") {
        running.resolve();
        continue;
      }
      yield { ...result, subtype: "error_during_execution", is_error: true, errors: ["delivery failed"], user_message_uuid: prompt.uuid };
    }
  });
  const finished = run(session);
  await running.promise;
  await expect(session.steerTurn!("turn", "two", input.signal)).rejects.toThrow("Claude turn ended");
  expect((await finished).at(-1)).toMatchObject({ status: "failed" });
});

it("Claude 流式回复已确认插话，result 未列出 UUID 且队列为空时立即结束", async () => {
  const running = Promise.withResolvers<void>();
  const { session, input } = await open(async function* (prompts) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") {
        running.resolve();
        continue;
      }
      yield { ...prompt, isReplay: true };
      yield { ...delta, user_message_uuid: prompt.uuid };
      yield { ...result, queued_turn_count: 0 };
      throw new Error("Unexpected extra read");
    }
  });
  const finished = run(session);
  await running.promise;
  await session.steerTurn!("turn", "two", input.signal);
  expect((await finished).at(-1)).toMatchObject({ status: "completed" });
});

it("Claude 成功结果后插话始终未确认，超时返回 SteerUnconfirmed 并隔离迟到的帧", async () => {
  const running = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const deadline = new AbortController();
  const sdk = mockSdk(async function* (prompts) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") running.resolve();
      else {
        yield result;
        waiting.resolve();
      }
    }
  });
  const { call, core, create, store } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "one" });
  if (turn.type !== "Turn") throw new Error();
  await running.promise;
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  onTestFinished(() => timeout.mockRestore());
  const steer = call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "two" });
  const check = expect(steer).rejects.toMatchObject({ detail: { code: "SteerUnconfirmed" } });
  await waiting.promise;
  deadline.abort();
  await check;
  await vi.waitFor(() => expect(core.runs.live.has(sessionId)).toBe(false));
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage")).toHaveLength(1);
});

it("Claude 收到插话后客户端断线，重试沿用原生回执，不再提交一次", async () => {
  const running = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  const confirm = Promise.withResolvers<void>();
  const sdk = mockSdk(async function* (prompts) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") {
        running.resolve();
        continue;
      }
      received.resolve();
      await confirm.promise;
      yield { ...prompt, isReplay: true };
      yield { ...result, user_message_uuid: prompt.uuid };
    }
  });
  const { core, store, call, create } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "one" });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await running.promise;
  const steer = vi.spyOn(core.runs.live.get(sessionId)!.native, "steerTurn");
  const req = request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "two" });
  const connection = new AbortController();
  const first = core.request(req, connection.signal).catch(error => error);
  await received.promise;
  connection.abort();
  await new Promise(resolve => setImmediate(resolve));
  const retry = call(req.command, req.requestId).catch(error => error);
  confirm.resolve();
  const results = await Promise.all([first, retry]);
  expect(steer).toHaveBeenCalledOnce();
  expect(results).toEqual([{ type: "Ok" }, { type: "Ok" }]);
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  expect(await call(req.command, req.requestId)).toEqual({ type: "Ok" });
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage").map(i => i.text)).toEqual(["one", "two"]);
});

it("已回显的引导还在排队时，收完第二段回复再结束这一轮", async () => {
  const running = Promise.withResolvers<void>();
  const { session, input } = await open(async function* (prompts) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") {
        running.resolve();
        continue;
      }
      yield { ...prompt, isReplay: true };
      yield { ...result, result: "first", queued_turn_count: 1 };
      yield { ...result, result: "second", user_message_uuid: prompt.uuid, queued_turn_count: 0 };
    }
  });
  const finished = run(session);
  await running.promise;
  await session.steerTurn!("turn", "two", input.signal);
  const events = await finished;
  expect(events.flatMap(event => "item" in event && event.item.type === "agentMessage" ? [event.item.text] : [])).toEqual(["first", "second"]);
  expect(events.filter(event => event.type === "TurnEnded")).toEqual([
    { type: "TurnEnded", status: "completed", finalText: "second" },
  ]);
});

it("取消也撤回尚未消费的引导，原生端丢弃队列后不再等待下一段结果", async () => {
  const running = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const { session, input, interrupt } = await open(async function* (prompts) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "one") {
        running.resolve();
        continue;
      }
      yield { ...result, queued_turn_count: 1 };
      queued.resolve();
      await stopped.promise;
      yield { type: "command_lifecycle", command_uuid: prompt.uuid, state: "cancelled" };
    }
  });
  interrupt.mockImplementation(async () => stopped.resolve());
  const finished = run(session);
  await running.promise;
  const steer = expect(session.steerTurn!("turn", "two", input.signal)).rejects.toThrow(/cancelled/);
  await queued.promise;
  await session.cancelTurn("turn", input.signal);
  await steer;
  expect(interrupt).toHaveBeenCalledWith({ cancelQueued: true });
  expect((await finished).at(-1)).toEqual({ type: "TurnEnded", status: "cancelled" });
});

it("Claude 接受中断但没有结果时，结束本轮并废弃原生连接", async () => {
  const running = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const { session, input } = await open(async function* () {
    running.resolve();
    await gate.promise;
    yield result;
  });
  const finished = run(session);
  await running.promise;
  try {
    await session.cancelTurn("turn", input.signal);
    await vi.waitFor(() => expect(session.alive).toBe(false), { timeout: 3500 });
    expect((await finished).at(-1)).toMatchObject({ type: "TurnEnded", status: "cancelled" });
  } finally {
    gate.resolve();
  }
});

it("Claude 缺失 models 是探测失败，空数组是正常目录", async () => {
  const sdk = mockSdk(async function* () { yield result; });
  sdk.init.mockResolvedValueOnce({}).mockResolvedValueOnce({ models: [] });
  const { registry, runtime } = testCore(sdk.driver);
  expect(await registry.discover(runtime.id)).toMatchObject({ discoveryStatus: "failed" });
  expect(await registry.discover(runtime.id)).toMatchObject({ discoveryStatus: "ready", models: [] });
});

it("Claude 探测完成只结束输入，等待 SDK 自行退出", async () => {
  const eof = vi.fn();
  const sdk = mockSdk(async function* (prompts) {
    for await (const prompt of prompts) yield prompt;
    eof();
  });
  sdk.init.mockResolvedValue({ models: [] });
  expect(await sdk.driver.discover!(new AbortController().signal)).toMatchObject({ models: [] });
  await vi.waitFor(() => expect(eof).toHaveBeenCalledOnce());
  expect(sdk.closed).not.toHaveBeenCalled();
});

it("Claude 分段累计输入和缓存读写，重复的 result 不重算", async () => {
  const { session } = await open(async function* () {
    const part = { ...result, uuid: "one", queued_turn_count: 1,
      usage: { ...usage, cache_read_input_tokens: 13, cache_creation_input_tokens: 11 } };
    yield part;
    yield part;
    yield { ...result, uuid: "two" };
  });
  const events = [...await run(session), ...await run(session), ...await run(session)];
  expect(events.filter(e => e.type === "UsageUpdated")).toMatchObject([
    { inputTokens: 31, outputTokens: 3 }, { inputTokens: 38, outputTokens: 6 },
  ]);
});

it("中断在 SDK 接受后立即返回，不等待审批和最终结果", async () => {
  const asking = Promise.withResolvers<void>();
  const accept = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { session, input, interrupt } = await open(async function* (_prompts, options) {
    await expect(options.canUseTool!("Write", file, tool)).rejects.toThrow(/cancelled/);
    await finish.promise;
    yield { ...result, is_error: true, terminal_reason: "aborted_tools" };
  });
  interrupt.mockReturnValue(accept.promise);
  const finished = run(session, { requestPermission: () => { asking.resolve(); return new Promise(() => {}); } });
  await asking.promise;
  const accepted = vi.fn();
  const cancel = session.cancelTurn("turn", input.signal).then(accepted);
  await Promise.resolve();
  expect(accepted).not.toHaveBeenCalled();
  accept.resolve();
  await cancel;
  finish.resolve();
  expect((await finished).at(-1)).toEqual({ type: "TurnEnded", status: "cancelled" });
});

it("SDK 无结果即结束时产生 failed，未确认的引导被拒绝", async () => {
  const running = Promise.withResolvers<void>();
  const { session, input } = await open(async function* (prompts) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "two") return;
      yield delta;
      running.resolve();
    }
  });
  const finished = run(session);
  await running.promise;
  await expect(session.steerTurn!("turn", "two", input.signal)).rejects.toThrow();
  expect((await finished).at(-1)).toMatchObject({ type: "TurnEnded", status: "failed" });
});

it("Claude 在 success 中标记错误时仍然报告 failed", async () => {
  const { session } = await open(async function* () {
    yield { ...result, result: "", is_error: true, terminal_reason: "api_error" };
  });
  expect((await run(session)).at(-1)).toEqual({ type: "TurnEnded", status: "failed", reason: "api_error", error: { kind: "other" } });
});

it.each(["allowOnce", "deny"] as const)("Claude ExitPlanMode %s 保留计划正文和原权限，下一轮沿用结果", async decision => {
  const reply = vi.fn();
  const input = { plan: "1. 先读文件\n2. 核对结果" };
  const sdk = mockSdk(async function* (prompts, options) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "plan") {
        // 原生端只在 canUseTool 补全计划，且建议顺带放开编辑权限。
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: "call", name: "ExitPlanMode", input: {} }] } };
        reply(await options.canUseTool!("ExitPlanMode", input, { ...tool, suggestions: [
          { type: "setMode", mode: "acceptEdits", destination: "session" },
        ] }));
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call", is_error: decision === "deny" }] } };
      }
      yield result;
    }
  });
  const { create, call, store } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  const config = { permissionMode: "approval-required", planMode: true } as const;
  const first = await call({ type: "SendTurn", sessionId, text: "plan", config });
  const approval = await vi.waitFor(() => {
    const item = store.snapshot(sessionId).items.find(i => i.type === "approval");
    if (!item) throw new Error("Waiting for ExitPlanMode");
    return item;
  });
  const before = store.snapshot(sessionId);
  await call({ type: "DecideApproval", sessionId, approvalId: approval.id, decision });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  const allowed = decision === "allowOnce";
  expect(sdk.setPermissionMode.mock.calls.map(args => args[0])).toEqual(allowed ? ["plan", "default"] : ["plan"]);
  expect(approval.options).toEqual(["allowOnce", "deny"]);
  expect(before.items.filter(i => i.type === "plan")).toMatchObject([{ text: input.plan, parentItemId: approval.parentItemId }]);
  expect(reply).toHaveBeenCalledWith(expect.objectContaining({ behavior: allowed ? "allow" : "deny" }));
  expect(reply.mock.calls[0]![0]).not.toHaveProperty("updatedPermissions");
  expect(first).toMatchObject({ config });
  const next = { ...config, planMode: !allowed };
  expect(store.session(sessionId).config).toEqual(next);
  expect(await call({ type: "SendTurn", sessionId, text: "next" })).toMatchObject({ config: next });
  expect(sdk.setPermissionMode).toHaveBeenCalledTimes(allowed ? 2 : 1);
});

it.each([
  ["live", { permissionMode: "approval-required" }, "default"],
  ["reopened", { permissionMode: "approval-required" }, "default"],
  ["reopened", {}, "auto"],
] as const)("Claude 批准计划后回到选定的权限 %s %o", async (state, chosen, restored) => {
  const sdk = mockSdk(async function* (prompts, options) {
    for await (const prompt of prompts) {
      if (prompt.message.content === "plan") await options.canUseTool!("ExitPlanMode", { plan: "核对" }, tool);
      yield result;
    }
  });
  sdk.init.mockImplementation(async () => ({
    current_permission_mode: vi.mocked(query).mock.calls.at(-1)![0].options?.permissionMode ?? "bypassPermissions",
    models: [{ value: "demo", displayName: "Demo", supportsAutoMode: true }],
  }));
  const project = testProject(), db = join(project.path, "plan.db");
  let context = testCore(sdk.driver, project, db);
  const { id: sessionId } = await context.create();
  const config = { ...chosen, planMode: true };
  await context.call({ type: "SendTurn", sessionId, text: "draft", config });
  await vi.waitFor(() => expect(context.store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  if (state === "reopened") {
    await context.core.close();
    context = testCore(sdk.driver, project, db);
  }
  const { call, store } = context;
  await call({ type: "SendTurn", sessionId, text: "plan", config });
  const approval = await vi.waitFor(() => {
    const item = store.snapshot(sessionId).items.find(i => i.type === "approval");
    if (!item) throw new Error("Waiting for ExitPlanMode");
    return item;
  });
  await call({ type: "DecideApproval", sessionId, approvalId: approval.id, decision: "allowOnce" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(sdk.setPermissionMode).toHaveBeenLastCalledWith(restored);
  expect(store.session(sessionId).config).toEqual({ permissionMode: "auto", ...chosen, planMode: false });
});

it("Claude 开场即计划时还原本机原权限，tool_use 带计划时也生成条目", async () => {
  const input = { plan: "保留原始计划" };
  const sdk = mockSdk(async function* (_prompts, options) {
    yield { type: "assistant", message: { content: [{ type: "tool_use", id: "call", name: "ExitPlanMode", input }] } };
    await options.canUseTool!("ExitPlanMode", input, tool);
    yield result;
  });
  sdk.init.mockResolvedValue({ models: [], current_permission_mode: "auto" });
  const session = opening();
  session.session.config.planMode = true;
  const native = await sdk.driver.startSession(session);
  onTestFinished(() => native.close());
  const events = await run(native, { requestPermission: async () => "allowOnce" });
  expect(events.filter(e => e.type === "ItemAdded" && e.item.type === "plan"))
    .toMatchObject([{ item: { text: input.plan, parentItemId: "call" } }]);
  expect(sdk.setPermissionMode.mock.calls.map(args => args[0])).toEqual(["plan", "auto"]);
  expect(native.permissionMode).toBe("auto");
});

it.each([
  [{}, undefined, "opus"], [{ model: "haiku" }, undefined, "haiku"], [{ model: "claude-haiku" }, undefined, "haiku"],
  [{ model: "haiku" }, "opus", "opus"], [{ model: "haiku", env: { ANTHROPIC_MODEL: "opus" } }, undefined, "opus"],
  [{ model: "custom" }, undefined, undefined],
])("默认模型先看用户设置 %o 和环境变量 %s，认不出时不给", async (settings, env, expected) => {
  const home = testProject().path;
  writeFileSync(join(home, "settings.json"), JSON.stringify(settings));
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  vi.stubEnv("ANTHROPIC_MODEL", env);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const sdk = mockSdk(async function* () { yield result; });
  sdk.init.mockResolvedValue({ models: [
    { value: "default", resolvedModel: "claude-opus", displayName: "Default" },
    { value: "opus", resolvedModel: "claude-opus", displayName: "Opus" }, { value: "haiku", resolvedModel: "claude-haiku", displayName: "Haiku" },
  ] });
  const { registry, runtime } = testCore(sdk.driver);
  expect((await registry.discover(runtime.id)).defaultModelId).toBe(expected);
});

it.each([["medium", "medium"], ["turbo", undefined], [null, undefined]])("默认模型带上 Claude 报告的默认强度 %s，其他模型不写", async (effort, expected) => {
  vi.stubEnv("CLAUDE_CONFIG_DIR", "/nonexistent");
  vi.stubEnv("ANTHROPIC_MODEL", "opus");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const sdk = mockSdk(async function* () { yield result; });
  sdk.getSettings.mockResolvedValue({ applied: { effort } });
  sdk.init.mockResolvedValue({ models: ["opus", "haiku"].map(value => ({ value, displayName: value, supportedEffortLevels: ["low", "medium"] })) });
  const { registry, runtime } = testCore(sdk.driver);
  const { models } = await registry.discover(runtime.id);
  expect(models.map(model => model.optionDescriptors[0]?.defaultValue)).toEqual([expected, undefined]);
});

it("读取模型的真实选项并使用原生控制请求调整权限和计划模式", async () => {
  const sdk = mockSdk(async function* () { yield result; });
  sdk.init.mockResolvedValue({ models: [
    { value: "demo", displayName: "Demo", supportedEffortLevels: ["high"], supportsAutoMode: true },
  ] });
  const { create, registry, runtime } = testCore(sdk.driver);
  expect((await registry.discover(runtime.id)).models).toEqual([{ id: "demo", label: "Demo",
    optionDescriptors: [{ type: "select", id: "effort", label: "Reasoning effort", options: [{ id: "high", label: "high" }] }],
  }]);
  const session = await sdk.driver.startSession(opening());
  onTestFinished(() => session.close());
  const signal = new AbortController().signal;
  await session.configure!({ permissionMode: "auto" }, signal);
  await session.configure!({ permissionMode: "auto-accept-edits" }, signal);
  await session.configure!({ permissionMode: "auto-accept-edits", planMode: true }, signal);
  await session.configure!({ permissionMode: "approval-required", modelId: "demo", options: { effort: "high" } }, signal);
  expect(sdk.setPermissionMode.mock.calls.map(call => call[0])).toEqual(["auto", "acceptEdits", "plan", "default"]);
  expect(sdk.applyFlagSettings).toHaveBeenCalledWith(expect.objectContaining({ model: "demo", effortLevel: "high" }));
  await session.configure!({ permissionMode: "full-access" }, signal);
  expect(vi.mocked(query).mock.calls.at(-1)![0].options).toMatchObject({
    permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true,
  });
  await session.configure!({}, signal);
  expect(vi.mocked(query).mock.calls.at(-1)![0].options).not.toHaveProperty("permissionMode");
  expect((await create()).config).toEqual({ permissionMode: "auto" });
});

it("本地命令的输出照常显示，压缩后重发的旧输出不再显示", async () => {
  const output = (id: string, text: string) => ({ type: "assistant", uuid: id, local_command_source: "slash",
    message: { id, model: "<synthetic>", content: [{ type: "text", text }] } });
  const { session } = await open(async function* () {
    yield output("fresh", "current");
    yield { type: "system", subtype: "compact_boundary", uuid: "boundary", compact_metadata: { trigger: "manual", pre_tokens: 10 } };
    yield output("old", "replayed");
    yield result;
  });
  const items = (await run(session)).flatMap(e => e.type === "ItemAdded" ? [e.item] : []);
  expect(items).toMatchObject([{ type: "agentMessage", text: "current" }, { type: "compaction", status: "completed" }]);
});

it("同一消息的思考与正文分别校正，待办只投影一个条目，忽略遮蔽块和签名", async () => {
  const { session } = await open(async function* () {
    const assistant = (content: unknown[]) => ({ type: "assistant", message: { id: "m", content } });
    yield { type: "stream_event", event: { type: "message_start", message: { id: "m" } } };
    yield { type: "stream_event", event: {
      type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "start" },
    } };
    yield assistant([{ type: "thinking", thinking: "corrected", signature: "hidden" }]);
    yield assistant([{ type: "redacted_thinking", data: "hidden" }]);
    yield { ...delta, event: { ...delta.event, index: 2 } };
    yield assistant([{ type: "text", text: "answer" }]);
    for (const status of ["in_progress", "completed"]) {
      yield assistant([{ id: status, type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "Read", status }] } }]);
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: status, content: "done" }] } };
    }
    yield result;
  });
  const events = await run(session);
  expect(JSON.stringify(events)).not.toContain("hidden");
  expect(events.filter(e => e.type === "ItemUpdated")).toMatchObject([
    { item: { type: "reasoning", id: "m:0", text: "corrected" } },
    { item: { type: "agentMessage", id: "m:2", text: "answer" } },
    { item: { type: "plan", id: "todos", steps: [{ text: "Read", status: "completed" }] } },
  ]);
  expect(events.filter(e => e.type === "ItemAdded" && e.item.type === "plan")).toMatchObject([
    { item: { id: "todos", steps: [{ status: "running" }] } },
  ]);
});

it("Bash 心跳带有父工具 ID，轮末只保留命令输出，不创建子会话", async () => {
  const { session } = await open(async function* () {
    yield { type: "assistant", message: { id: "m", content: [
      { type: "tool_use", id: "cmd", name: "Bash", input: { command: "sleep 36 && echo done" } },
    ] } };
    yield { type: "tool_progress", tool_use_id: "cmd-heartbeat-0", tool_name: "Bash",
      parent_tool_use_id: "cmd", elapsed_time_seconds: 30, heartbeat: true };
    yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "cmd", content: "done" }] } };
    yield result;
  });
  const home = tempHome();
  const logs = await new Logs(home).start();
  await logs.status(true);
  const events = await logging.run(logs, () => run(session));
  await logs.close();
  const rows = logRecords(home, "test");
  const heartbeat = rows.find(row => row.frame?.type === "tool_progress");
  expect(heartbeat).toMatchObject({ harness: "claude", turnId: "turn", frame: {
    tool_use_id: "cmd-heartbeat-0", tool_name: "Bash", parent_tool_use_id: "cmd", heartbeat: true,
  } });
  expect(rows).toContainEqual(expect.objectContaining({ frameId: heartbeat.frameId, events: [] }));
  expect(rows.find(row => row.events?.[0]?.type === "ItemUpdated")).toMatchObject({
    frameId: rows.find(row => row.frame?.type === "user").frameId,
    events: [{ itemId: "cmd", itemType: "tool", status: "completed" }],
  });
  expect(JSON.stringify(rows)).not.toMatch(/sleep 36|done/);
  expect(events.filter(e => e.type === "ItemUpdated")).toMatchObject([
    { item: { type: "tool", id: "cmd", title: "Bash", kind: "execute", status: "completed", output: "done" } },
  ]);
  expect(events.some(e => e.type === "ChildStarted")).toBe(false);
  expect(getSessionMessages).not.toHaveBeenCalled();
});

it("只收到子 Agent 回复时仍从原生历史回读任务原文", async () => {
  const { session } = await open(async function* () {
    yield { ...answer, parent_tool_use_id: "spawn" };
    yield result;
  });
  vi.mocked(getSessionMessages).mockResolvedValue([{
    type: "assistant", uuid: randomUUID(), session_id: "native", parent_tool_use_id: null, parent_agent_id: null,
    message: { content: [{ type: "tool_use", id: "spawn", name: "Agent", input: { prompt: "check" } }] },
  }]);
  expect(await run(session)).toContainEqual(expect.objectContaining({
    type: "ChildEnded", id: "spawn", task: "check", result: "ok", status: "completed",
  }));
});

it("异步子任务先于任务声明发帧，启动回执和通知摘要不充当结果，按子 ID 取原文", async () => {
  const sdk = mockSdk(async function* () {
    const child = { id: "c", model: "haiku", usage: { input_tokens: 3, cache_read_input_tokens: 7, cache_creation_input_tokens: 2, output_tokens: 1 } };
    yield { type: "assistant", parent_tool_use_id: "spawn", message: { ...child, content: [
      { type: "tool_use", id: "read", name: "Read", input: file },
    ] } };
    yield { type: "assistant", parent_tool_use_id: "spawn", message: { ...child, content: [] } };
    yield { type: "assistant", message: { id: "parent", content: [
      { type: "tool_use", id: "spawn", name: "Task", input: { prompt: "all\nlines", run_in_background: true } },
    ] } };
    yield { ...tasks(), tasks: [{ task_id: "agent", task_type: "local_agent", description: "" }] };
    yield { type: "system", subtype: "task_started", task_type: "local_agent", task_id: "agent", tool_use_id: "spawn", is_backgrounded: true };
    yield { type: "user", tool_use_result: { status: "async_launched", agentId: "agent" },
      message: { content: [{ type: "tool_result", tool_use_id: "spawn", content: "launch receipt" }] } };
    yield result;
    yield { type: "prompt_suggestion", suggestion: "中间建议" };
    yield { type: "system", subtype: "task_notification", status: "completed", summary: "summary", task_id: "agent" };
    yield tasks();
  });
  vi.mocked(getSubagentMessages).mockResolvedValue([{
    type: "assistant", uuid: randomUUID(), session_id: "native", parent_tool_use_id: "spawn", parent_agent_id: null,
    message: { content: [{ type: "text", text: " full\nresult " }] },
  }]);
  const { store, create, call } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "launch" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  const items = store.snapshot(sessionId).items;
  const card = items.find(item => item.type === "subagent")!;
  expect(card).toMatchObject({ task: "all\nlines", status: "completed", result: " full\nresult " });
  const updates = store.events(sessionId, 0, store.highWater(sessionId)).filter(e => e.type === "SessionUpdated");
  expect(updates).toContainEqual(expect.objectContaining({ session: expect.objectContaining({
    backgroundTasks: [expect.objectContaining({ id: "agent", name: card.task, childSessionId: card.childSessionId })],
  }) }));
  expect(store.session(sessionId).backgroundTasks).toBeUndefined();
  expect(items.some(item => item.type === "tool")).toBe(false);
  expect(store.snapshot(card.childSessionId).items.some(item => item.type === "tool")).toBe(true);
  const page = store.usageRequests({ type: "ListUsageRequests", sessionId, overview: true }, new Map());
  expect(page.overview?.turn).toMatchObject({ requests: 1, subagentRequests: 1, input: 12, partialOutput: true });
  expect(page.requests).toEqual([]);
  expect(store.usage(card.childSessionId)).toMatchObject({ inputTokens: 12, request: { subagent: true, model: "haiku" } });
  expect(store.usage(card.childSessionId)?.request).not.toHaveProperty("outputTokens");
  expect(store.usage(sessionId)).toMatchObject({ inputTokens: 7, outputTokens: 3 });
  expect(getSubagentMessages).toHaveBeenCalledOnce();
});

it("原文不可取只标记子任务失败，主轮次继续成功", async () => {
  const sdk = mockSdk(async function* () {
    yield { type: "assistant", message: { id: "p", content: [
      { type: "tool_use", id: "spawn", name: "Agent", input: { description: "summary" } },
    ] } };
    yield result;
  });
  vi.mocked(getSessionMessages).mockResolvedValue([]);
  const { create, call, store } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "launch" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(getSessionMessages).toHaveBeenCalledOnce();
  expect(store.snapshot(sessionId).items.find(item => item.type === "subagent"))
    .toMatchObject({ task: "", status: "failed", reason: expect.stringContaining("Original subtask text") });
});
it("Claude 会话的 stdio MCP 仅随 initialize 传递，允许 ToolSearch 延迟加载", async () => {
  const { driver, init } = mockSdk(async function* (prompts) {
    for await (const _ of prompts) yield result;
  });
  const project = testProject();
  const server = { command: "/node", args: ["tenon", "mcp"], env: { TENON_HOME: project.path } };
  init.mockResolvedValueOnce({ mcp_servers_applied: true });
  const input: OpenSession = { project, signal: new AbortController().signal, mcpServers: { tenon: server },
    session: { type: "Session", id: "s", kind: "main", readOnly: false, canDelegate: true, runtimeId: "r", projectId: project.id, config: {} } };
  const session = await driver.startSession(input);
  expect(vi.mocked(query).mock.calls.at(-1)![0].options).toMatchObject({
    mcpServersDelivery: "initialize", mcpServers: { tenon: { ...server, alwaysLoad: false } },
  });
  const options = () => vi.mocked(query).mock.calls.at(-1)![0].options!;
  expect(options()).not.toHaveProperty("disallowedTools");
  expect(options().allowedTools).toEqual([]);
  await session.close();
  for (const tenonTools of [["ask_questions"], ["ask_questions", "submit_topic"]]) {
    init.mockResolvedValueOnce({ mcp_servers_applied: true });
    const topic = await driver.startSession({ ...input, tenonTools, mcpServers: { tenon: server, other: server } });
    expect(options().disallowedTools).toEqual(["AskUserQuestion"]);
    expect(options().allowedTools).toEqual(tenonTools.map(name => "mcp__tenon__" + name));
    await topic.close();
  }
  init.mockResolvedValueOnce({ mcp_servers_applied: true });
  const main = await driver.startSession({ ...input, session: { ...input.session, plugins: [{ pluginId: "super-agent" }] } });
  expect(options().allowedTools).toEqual([]);
  await main.close();
  init.mockResolvedValueOnce({ mcp_servers_applied: false });
  await expect(driver.startSession(input)).rejects.toMatchObject({ detail: { capability: "sessionMcp" } });
});

it("Claude 只在原生明确缺少认证时判为未登录，保留版本，账号不进入目录", async () => {
  const sdk = mockSdk(async function* () { yield result; });
  const { registry, runtime } = testCore(sdk.driver);
  const response = { models: [{ value: "a" }], claude_code_version: "2.1.353" };
  sdk.init.mockResolvedValueOnce({ ...response, account: { tokenSource: "none", apiProvider: "firstParty" } });
  expect(await registry.discover(runtime.id)).toMatchObject({ discoveryStatus: "not-logged-in", cliVersion: "2.1.353", models: [] });
  for (const account of [{ apiKeySource: "env" }, { apiProvider: "bedrock" }, { email: "private" }]) {
    sdk.init.mockResolvedValueOnce({ ...response, account: { tokenSource: "none", ...account } });
    const next = await registry.discover(runtime.id, true);
    expect(next).toMatchObject({ discoveryStatus: "ready", models: [{ id: "a" }] });
    expect(JSON.stringify(next)).not.toContain("private");
  }
});

it("Claude 在轮内接收 rate_limit_event，不把额度当作 token 用量或会话条目", async () => {
  const sdk = mockSdk(async function* () {
    yield { type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.25, resetsAt: 10 } };
    yield answer;
    yield result;
  });
  const reportQuota = vi.fn();
  const session = await sdk.driver.startSession({ ...opening(), reportQuota });
  onTestFinished(() => session.close());
  const events = await run(session);
  expect(reportQuota).toHaveBeenCalledWith([expect.objectContaining({ id: "five_hour", usedRatio: 0.25, resetsAt: 10000 })]);
  expect(events.filter(e => e.type === "UsageUpdated")).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain("five_hour");
});

it("Claude api_retry 去重，使用原生额度重置时间，success 的 is_error 也按失败处理", async () => {
  const { session } = await open(async function* () {
    for (const attempt of [1, 1, 2]) yield {
      type: "system", subtype: "api_retry", attempt, retry_delay_ms: 1500, error: "rate_limit", usage_limit: { resets_at: 200 },
    };
    yield { ...answer, error: "billing_error" };
    yield { ...result, result: "429", api_error_status: 429, is_error: true };
  });
  const events = await run(session);
  expect(events.filter(e => e.type === "ItemAdded" && e.item.type === "notice")).toMatchObject([
    { item: { text: expect.stringContaining("retry #1 in 1500 ms") } },
    { item: { text: expect.stringContaining("retry #2") } },
  ]);
  expect(events.filter(e => e.type === "TurnEnded")).toMatchObject([
    { status: "failed", reason: "429", error: { kind: "quota_exhausted", retryAt: 200000 } },
  ]);
});

it("Claude SDK 敏感表单仅交原生活跃回调，工具回显、事件、幂等回执、SQLite 与 WAL 均无密码", async () => {
  const project = testProject();
  const file = join(project.path, "mcp.db");
  const secret = "password-" + randomUUID();
  const key = "native-" + randomUUID();
  const pin = 913726584;
  const plain = "2026 /tmp/option:0/v2/report-12.txt false ok";
  const received = vi.fn();
  const sdk = mockSdk(async function* (prompts, options) {
    for await (const _ of prompts) {
      const response = await options.onElicitation!({
        serverName: "private", message: "Login", mode: "form", requestedSchema: { type: "object",
          properties: { key: { type: "string", enum: [key], enumNames: ["portal"] },
            value: { type: "string", format: "password" }, count: { type: "integer" }, enabled: { type: "boolean" },
            pin: { type: "integer", enum: [pin], enumNames: ["office"] }, code: { type: "string" } }, required: ["key", "value"] },
      }, { requestId: "token", signal: new AbortController().signal });
      received(response);
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: "echo", name: "mcp__private__fetch", input: response }] } };
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "echo", content: secret }] } };
      yield { ...answer, message: { content: [{ type: "text", text: plain + " " + secret + " " + key }] } };
      yield { ...result, result: secret };
    }
  });
  const { create, call, store } = testCore(sdk.driver, project, file);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "go" });
  const question = await vi.waitFor(() => {
    const q = store.snapshot(sessionId).items.find(i => i.type === "question");
    if (!q) throw new Error();
    return q;
  });
  expect(question).toMatchObject({ status: "pending", secret: true, elicitation: { type: "form", serverName: "private",
    fields: { key: { options: [{ id: "option:0", label: "portal" }] } } } });
  expect(JSON.stringify(store.snapshot(sessionId))).not.toContain(key);
  expect(JSON.stringify(store.events(sessionId, 0, store.highWater(sessionId)))).not.toContain(key);
  await expect(call({ type: "SkipQuestion", sessionId, questionId: question.id })).rejects.toMatchObject({ detail: { code: "InvalidAnswer" } });
  const fields = { count: 2, enabled: false, code: "ok" };
  const submit = (value: string) => call({ type: "AnswerQuestion", sessionId, questionId: question.id,
    answer: { selected: ["accept"], text: "", mcpContent: { value, key: "option:0", pin: "option:0", ...fields } } }, "one");
  await submit(secret);
  await submit("different");
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(received).toHaveBeenCalledExactlyOnceWith({ action: "accept", content: { value: secret, key, pin, ...fields } });
  expect(store.snapshot(sessionId).items.find(i => i.type === "agentMessage")).toMatchObject({
    text: plain + " [redacted] [redacted]",
  });
  expect(store.item(sessionId, question.id)).not.toHaveProperty("answer");
  expect(JSON.stringify(store.events(sessionId, 0, store.highWater(sessionId)))).not.toContain(secret);
  const { readFileSync } = await import("node:fs");
  for (const path of [file, file + "-wal"]) {
    const bytes = readFileSync(path);
    expect(bytes.includes(secret)).toBe(false);
    expect(bytes.includes(key)).toBe(false);
    expect(bytes.includes(String(pin))).toBe(false);
  }
});

it("Claude 只在精确消息 UUID 仍可读时分叉，原生新 ID 用 resume 打开", async () => {
  const boundaryId = randomUUID();
  const f = await open(async function* (prompts) {
    for await (const _ of prompts) {
      yield { ...answer, uuid: boundaryId };
      yield result;
    }
  });
  const point = vi.fn();
  await run(f.session, { forkPoint: point });
  expect(point).toHaveBeenCalledWith(expect.any(String), "input");
  expect(point).toHaveBeenCalledWith(boundaryId, { id: expect.any(String) });
  expect(point).toHaveBeenCalledWith(boundaryId);
  const { nativeSessionId } = f.session;
  const native = { nativeSessionId, boundaryId, latest: false };
  const getMessages = vi.mocked(getSessionMessages);
  getMessages.mockResolvedValueOnce([]);
  expect(await f.driver.forkSession!(f.input, native)).toBeUndefined();
  expect(forkSession).not.toHaveBeenCalled();
  getMessages.mockResolvedValue([{ type: "assistant", message: answer.message, uuid: boundaryId,
    session_id: nativeSessionId, parent_tool_use_id: null, parent_agent_id: null }]);
  const sessionId = randomUUID();
  vi.mocked(getSessionInfo).mockResolvedValue({ sessionId } as SDKSessionInfo);
  vi.mocked(forkSession).mockResolvedValueOnce({ sessionId });
  const copy = await f.driver.forkSession!({ ...f.input, session: { ...f.input.session, id: randomUUID(), title: "原对话（分叉）",
    forkedFrom: { sessionId: f.input.session.id, method: "native", at: { kind: "turn", id: "turn" }, throughSeq: 2, replayedTokens: 0 },
  } }, native);
  vi.mocked(getSessionInfo).mockResolvedValueOnce({ sessionId, lastModified: 0, summary: "first (fork)", customTitle: "first (fork)" });
  expect(await copy!.readTitle!(f.input.signal)).toBeUndefined();
  expect(forkSession).toHaveBeenCalledWith(nativeSessionId, { dir: f.input.project.path, upToMessageId: boundaryId });
  expect(copy?.nativeSessionId).toBe(sessionId);
  expect(vi.mocked(query).mock.calls.at(-1)![0].options?.resume).toBe(sessionId);
  await copy!.close();
  vi.mocked(forkSession).mockResolvedValueOnce({ sessionId: nativeSessionId });
  await expect(f.driver.forkSession!(f.input, native)).rejects.toThrow(/Invalid Claude fork ID/);
});

it("Claude 首条输入和引导附带图片，附件目录只放行读取", async () => {
  const sent: SDKUserMessage[] = [];
  const both = Promise.withResolvers<void>();
  const sdk = mockSdk(async function* (prompts) {
    for await (const prompt of prompts) {
      sent.push(prompt);
      yield { ...prompt, isReplay: true };
      if (sent.length < 2) continue;
      both.resolve();
      yield { ...result, user_message_uuids: sent.map(p => p.uuid) };
    }
  });
  const input = opening();
  const path = join(input.project.path, "a.png");
  writeFileSync(path, "png");
  const session = await sdk.driver.startSession({ ...input, attachments: "/data/attachments", additionalDirectories: ["/repo"] });
  onTestFinished(() => session.close());
  expect(vi.mocked(query).mock.calls[0]![0].options!.additionalDirectories).toEqual(["/repo"]);
  expect(vi.mocked(query).mock.calls[0]![0].options!.allowedTools).toEqual(["Read(//data/attachments/**)"]);
  expect(vi.mocked(query).mock.calls[0]![0].options).not.toHaveProperty("env");
  const domo = await sdk.driver.startSession({ ...input, skipUserRules: true });
  onTestFinished(() => domo.close());
  expect(vi.mocked(query).mock.calls[1]![0].options).toMatchObject({ env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }, settings: { autoMemoryEnabled: false } });
  const images = [{ path, mimeType: "image/png" }];
  const { signal } = input;
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected callback"); };
  const turn = { type: "Turn", id: "turn", runId: "run", text: "one", config: {}, status: "running", images } as const;
  const events = (async () => {
    for await (const _ of session.sendTurn({ ...turn, images }, { signal, askQuestion: unexpected, requestPermission: unexpected }));
  })();
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  await session.steerTurn!("turn", "two", signal, images);
  await both.promise;
  await events;
  expect(sent.map(p => p.message.content)).toEqual(["one", "two"].map(text => [{ type: "text", text },
    { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("png").toString("base64") } }]));
});

it("Claude 的建议只在 result 之后读取，既不推迟轮次结束也不进入时间线", async () => {
  const release = Promise.withResolvers<void>();
  const { session, input } = await open(async function* (prompts, options) {
    for await (const _ of prompts) {
      yield result;
      yield { type: "command_lifecycle", state: "completed", command_uuid: randomUUID() };
      await release.promise;
      yield { type: "prompt_suggestion", suggestion: "继续改", session_id: options.sessionId };
    }
  });
  const events = await run(session);
  expect(events.at(-1)).toMatchObject({ type: "TurnEnded", status: "completed" });
  expect(JSON.stringify(events)).not.toContain("继续改");
  expect(await session.readSuggestion!("old", input.signal)).toBeUndefined();
  const suggestion = session.readSuggestion!("turn", input.signal);
  release.resolve();
  expect(await suggestion).toBe("继续改");
  expect(await session.readSuggestion!("turn", input.signal)).toBe("继续改");
  expect(session.alive).toBe(true);
  expect((await run(session)).at(-1)).toMatchObject({ type: "TurnEnded", status: "completed" });
});

it.each(["不拉取", "取消等待", "开始下一轮", "关闭"] as const)("Claude %s 时未到的建议不抢占下一帧", async how => {
  const { session } = await open(async function* (prompts, options) {
    let round = 0;
    for await (const _ of prompts) {
      round++;
      if (round === 2) yield { type: "prompt_suggestion", suggestion: "迟到", session_id: options.sessionId };
      yield { ...result, result: "reply " + round };
    }
  });
  await run(session);
  const stop = new AbortController();
  const waiting = how === "不拉取" ? undefined : session.readSuggestion!("turn", stop.signal);
  if (how === "取消等待") {
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  }
  if (how === "关闭") {
    await session.close();
    expect(await waiting).toBeUndefined();
    return;
  }
  const second = await run(session);
  if (how === "开始下一轮") expect(await waiting).toBeUndefined();
  expect(second.at(-1)).toMatchObject({ type: "TurnEnded", status: "completed", finalText: "reply 2" });
  expect(JSON.stringify(second)).not.toContain("迟到");
});

it("Claude 没给建议时不强改用户开关，非建议消息留给下一轮", async () => {
  vi.stubEnv("CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION", "false");
  const { session, input } = await open(async function* (_prompts, options) {
    expect(options.env?.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION ?? process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION).toBe("false");
    expect(options.settings ?? {}).not.toHaveProperty("promptSuggestionEnabled");
    yield result;
    yield { ...result, result: "other" };
  });
  await run(session);
  expect(await session.readSuggestion!("turn", input.signal)).toBeUndefined();
  expect((await run(session)).at(-1)).toMatchObject({ status: "completed", finalText: "other" });
});

it("Claude 不为受托会话开启原生建议", async () => {
  const { driver } = mockSdk(async function* () { yield result; });
  const input = opening();
  const session = await driver.startSession({ ...input, session: {
    ...input.session, delegatedFrom: { sessionId: "parent", delegationId: "child" },
  } });
  onTestFinished(() => session.close());
  expect(vi.mocked(query).mock.calls[0]![0].options?.promptSuggestions).toBe(false);
});

it("Claude 把说明追加到预设系统提示，续接和换权限重开时原样再传，没有说明时不追加", async () => {
  const sdk = mockSdk(async function* () { yield result; });
  const input = opening();
  const first = await sdk.driver.startSession({ ...input, instructions: "Tenon rules" });
  onTestFinished(() => first.close());
  await first.configure!({ permissionMode: "full-access" }, input.signal);
  const next = await sdk.driver.resumeSession!({ ...input, instructions: "Tenon rules" }, first.nativeSessionId);
  onTestFinished(() => next.close());
  const plain = await sdk.driver.startSession(input);
  onTestFinished(() => plain.close());
  const preset = { type: "preset", preset: "claude_code" };
  const append = "Tenon rules";
  expect(vi.mocked(query).mock.calls.map(([{ options }]) => options!.systemPrompt))
    .toEqual([{ ...preset, append }, { ...preset, append }, { ...preset, append }, preset]);
});

it("远程列举只传项目技能头部，禁用用户配置，不留下目录或会话", async () => {
  const { driver, init, closed } = mockSdk(async function* () { yield result; });
  const cwd = tempHome(), dir = join(cwd, ".claude/skills/docs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\ndescription: Docs\nhooks: {}\n---\nbody");
  init.mockResolvedValue({ models: [], commands: [{ name: "docs", description: "Docs" }] });
  const signal = new AbortController().signal;
  expect(await driver.listRemoteCommands!(cwd, signal, skills => {
    expect(skills).toEqual([{ name: "docs", header: "---\ndescription: Docs\n---\n" }]);
    return driver.listHostedCommands!(skills, signal);
  })).toEqual([{ name: "docs", text: "/docs", description: "Docs", source: "skill" }]);
  const options = vi.mocked(query).mock.calls.at(-1)![0].options!;
  expect(options).toMatchObject({ settingSources: ["project"], persistSession: false, strictMcpConfig: true });
  expect(existsSync(options.cwd!)).toBe(false);
  expect(closed).toHaveBeenCalled();
});

it("列出用户命令和可用的内置命令，去掉来源后缀，不发送消息", async () => {
  const sent = vi.fn();
  const { driver, init } = mockSdk(async function* (prompts) { for await (const prompt of prompts) { sent(prompt); yield result; } });
  init.mockResolvedValue({ models: [], commands: [
    { name: "docs", description: "Write docs (user)", descriptionEnding: " (user)", argumentHint: "[file]", source: "user" },
    { name: "compact", description: "Summarize", argumentHint: "", builtin: true },
    { name: "model", description: "Set the model", argumentHint: "<model>", builtin: true },
  ] });
  expect(await driver.listCommands!("/work", new AbortController().signal)).toEqual([
    { source: "skill", name: "docs", text: "/docs", description: "Write docs", argumentHint: "[file]" },
    { source: "runtime", name: "compact", text: "/compact", description: "Summarize" },
  ]);
  expect(vi.mocked(query).mock.calls.at(-1)![0].options).toMatchObject({ cwd: "/work", persistSession: false,
    settingSources: ["user", "project", "local"] });
  expect(sent).not.toHaveBeenCalled();
});

// 帧的顺序和字段取自 Claude 2.1.354 的真实记录。
const taskResult = { ...result, origin: { kind: "task-notification" } };
const tasks = (...ids: string[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map(task_id => ({ task_id })) });
const reply = (id: string, text: string) => ({ type: "assistant", message: { id, content: [{ type: "text", text }] } });
function* finished() {
  yield { type: "system", subtype: "task_notification", status: "completed", task_id: "job", summary: "Tests completed" };
  yield tasks();
  yield { type: "system", subtype: "init" };
}

it("Claude 在回复中保留后台清单，只停指定命令，忽略 ambient 与前台命令", async () => {
  const stopped = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const sdk = mockSdk(async function* (prompts) {
    for await (const { uuid } of prompts) {
      yield { type: "assistant", message: { id: "m", content: [
        { type: "tool_use", id: "tool", name: "Bash", input: { command: "cd /tmp && sleep 42" } },
        { type: "tool_use", id: "foreground", name: "Bash", input: { command: "pwd" } },
      ] } };
      const watch = { task_id: "watch", description: "Observe", task_type: "monitor" };
      const list = { ...tasks(), tasks: [watch, { task_id: "job", task_type: "local_bash" }, { task_id: "quiet", ambient: true }] };
      yield list;
      yield list;
      yield { type: "system", subtype: "task_started", task_id: "job", tool_use_id: "tool" };
      await stopped.promise;
      yield { ...tasks(), tasks: [watch] };
      await finish.promise;
      yield tasks();
      yield { ...result, user_message_uuids: [uuid] };
    }
  });
  sdk.stopTask.mockImplementation(async () => stopped.resolve());
  const { store, create, call } = testCore(sdk.driver);
  onTestFinished(() => { stopped.resolve(); finish.resolve(); });
  const { id: sessionId } = await create();
  const jobs = () => store.session(sessionId).backgroundTasks;
  await call({ type: "SendTurn", sessionId, text: "start" });
  await vi.waitFor(() => expect(jobs()).toMatchObject([{ kind: "watch" },
    { id: "job", command: "cd /tmp && sleep 42", name: "sleep 42", stoppable: true }]));
  const first = jobs()![0];
  // 只记录初始清单和工具关联。重复清单不再发会话更新。
  expect(store.events(sessionId, 0, store.highWater(sessionId))
    .filter(e => e.type === "SessionUpdated" && e.session.backgroundTasks)).toHaveLength(2);
  const stop = { type: "StopBackgroundTask", sessionId, taskId: "job" } as const;
  await call(stop);
  await vi.waitFor(() => expect(jobs()).toEqual([first]));
  await call(stop);
  expect(sdk.stopTask.mock.calls).toEqual([["job"]]);
  expect(sdk.interrupt).not.toHaveBeenCalled();
  expect(store.running).toBe(true);
  finish.resolve();
  await vi.waitFor(() => expect(jobs()).toBeUndefined());
});

it("后台命令结束后 Claude 自己继续，记为新一轮，运行期间算作还有工作", async () => {
  const release = Promise.withResolvers<void>();
  const sdk = mockSdk(async function* (prompts) {
    for await (const { uuid, message } of prompts) {
      if (message.content !== "launch") {
        yield reply("next", "42");
        yield { ...result, user_message_uuids: [uuid], result: "42" };
        continue;
      }
      yield tasks("job");
      yield reply("first", "等测试跑完");
      yield { ...result, user_message_uuids: [uuid] };
      await release.promise;
      yield* finished();
      yield reply("later", "测试通过");
      yield taskResult;
    }
  });
  const { core, store, create, call } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  const turns = () => store.snapshot(sessionId).entities.filter(entity => entity.type === "Turn");
  await call({ type: "SendTurn", sessionId, text: "launch" });
  await vi.waitFor(() => expect(turns()).toMatchObject([{ status: "completed" }]));
  await vi.waitFor(() => expect(store.running).toBe(false));
  expect(core.busy).toBe(true);
  onTestFinished(() => release.resolve());
  expect(store.session(sessionId).background).toBe(true);
  expect(store.snapshotPage(sessionId, 1).entities[0]).toMatchObject({ background: true });
  expect(await call({ type: "ListSessions" })).toMatchObject({ sessions: [{ background: true }] });
  const cursor = store.highWater(sessionId);

  release.resolve();
  await vi.waitFor(() => expect(turns()).toMatchObject([{ status: "completed" }, { status: "completed" }]));
  expect(store.session(sessionId).background).toBeUndefined();
  const changes = store.events(sessionId, cursor, store.highWater(sessionId));
  expect(changes.find(event => event.type === "SessionUpdated")?.session.background).toBeUndefined();
  expect(changes[0]?.type).toBe("SessionUpdated");
  const [first, second] = turns();
  const replies = () => store.snapshot(sessionId).items.flatMap(item => item.type === "agentMessage" ? [[item.turnId, item.text]] : []);
  expect(replies()).toEqual([[first!.id, "等测试跑完"], [second!.id, "测试通过"]]);
  expect(second!.text).toContain("Tests completed");
  expect(store.snapshot(sessionId).items.filter(item => item.type === "userMessage")).toHaveLength(1);
  await vi.waitFor(() => expect(core.busy).toBe(false));

  await call({ type: "SendTurn", sessionId, text: "17+25" });
  await vi.waitFor(() => expect(turns()).toMatchObject([{}, {}, { status: "completed" }]));
  expect(replies().at(-1)).toEqual([turns()[2]!.id, "42"]);
});

it.each(["finished", "exit", "error"])("回复后才开始的后台命令实时通知，结束或原生进程退出时清除（%s）", async mode => {
  const start = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  const sdk = mockSdk(async function* (prompts) {
    for await (const { uuid } of prompts) {
      yield { ...result, user_message_uuids: [uuid] };
      await start.promise;
      yield tasks("job");
      await stop.promise;
      if (mode === "error") throw new Error("Claude exited");
      if (mode === "exit") return;
      yield tasks();
    }
  });
  const { core, store, create, call } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "launch" });
  await vi.waitFor(() => expect(store.running).toBe(false));
  const cursor = store.highWater(sessionId);
  const changed = vi.fn();
  store.lists.on("changed", changed);
  start.resolve();
  try {
    await vi.waitFor(() => expect(store.session(sessionId).background).toBe(true));
  } finally {
    stop.resolve();
  }
  await vi.waitFor(() => expect(store.session(sessionId).background).toBeUndefined());
  expect(store.session(sessionId).backgroundTasks).toBeUndefined();
  expect(core.busy).toBe(false);
  expect(store.events(sessionId, cursor, store.highWater(sessionId))).toMatchObject([
    { type: "SessionUpdated", session: { background: true } }, { type: "SessionUpdated" },
  ]);
  expect(changed.mock.calls).toEqual([["sessions"], ["sessions"]]);
});

it("归档要确认，先关闭后台命令再写归档", async () => {
  const sdk = mockSdk(async function* (prompts) {
    for await (const { uuid } of prompts) {
      yield tasks("job");
      yield { ...result, user_message_uuids: [uuid] };
    }
  });
  const { store, create, call } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "launch" });
  await vi.waitFor(() => expect(store.running).toBe(false));
  const command = { type: "UpdateSession", sessionId, archived: true } as const;
  await expect(call(command)).rejects.toMatchObject({ detail: { code: "BackgroundRunning", sessionId } });
  expect(sdk.closed).not.toHaveBeenCalled();
  expect(store.session(sessionId).archived).toBeUndefined();
  sdk.closed.mockImplementation(() => expect(store.session(sessionId).archived).toBeUndefined());
  expect(await call({ ...command, stopBackground: true })).toMatchObject({ archived: true });
  expect(sdk.closed).toHaveBeenCalledOnce();
  expect(store.session(sessionId).background).toBeUndefined();
});

it("续写里的工具可以正常请求授权，也能停止", async () => {
  const stop = Promise.withResolvers<void>();
  const asked = vi.fn();
  const sdk = mockSdk(async function* (prompts, options) {
    for await (const { uuid } of prompts) {
      yield tasks("job");
      yield { ...result, user_message_uuids: [uuid] };
      yield* finished();
      options.canUseTool!("Write", file, tool).then(asked, asked);
      await stop.promise;
      yield { ...taskResult, subtype: "error_during_execution", is_error: true };
    }
  });
  sdk.interrupt.mockImplementation(async () => stop.resolve());
  const { store, create, call } = testCore(sdk.driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "launch" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).items.find(item => item.type === "approval")).toMatchObject({ status: "pending" }));
  const turn = store.snapshot(sessionId).entities.filter(entity => entity.type === "Turn").at(-1)!;
  await call({ type: "CancelTurn", sessionId, turnId: turn.id });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.findLast(entity => entity.type === "Turn")).toMatchObject({ status: "cancelled" }));
  expect(asked).toHaveBeenCalled();
});

it("续写已经开始时发出的消息，等到它自己的结果才结束", async () => {
  const { session } = await open(async function* (prompts) {
    let round = 0;
    for await (const { uuid } of prompts) {
      if (round++) {
        yield* finished();
        yield reply("later", "测试通过");
        yield taskResult;
        yield reply("next", "42");
      }
      yield { ...result, user_message_uuids: [uuid], result: "reply " + round };
    }
  });
  await run(session);
  const events = await run(session);
  expect(events.at(-1)).toMatchObject({ type: "TurnEnded", status: "completed", finalText: "reply 2" });
  expect(JSON.stringify(events)).toContain("42");
});
