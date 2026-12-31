import { fork, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { contextLimit } from "../../src/runtime/codex/config.js";
import { createCodexDriver, localCodexDrivers } from "../../src/runtime/codex/index.js";
import { AppServer } from "../../src/runtime/codex/rpc.js";
import * as discovery from "../../src/runtime/discovery.js";
import * as proxySource from "../../src/runtime/proxy.js";
import type { OpenSession, RuntimeEvent, RuntimeImage, RuntimeSession, TurnCallbacks } from "../../src/runtime/driver.js";
import { inspect } from "../../src/plugins/install.js";
import { bossPlugin, recordInput, request, testCore, testProject } from "../helpers.js";
import { idleExit, runtimeContract, type Scenario } from "./adapter-contract.js";

interface Frame {
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}

function fixture(project = testProject(), ...host: string[]) {
  const frames: Frame[] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  const children: ChildProcessWithoutNullStreams[] = [];
  const driver = createCodexDriver({
    launch(env) {
      envs.push(env);
      const child = fork(new URL("../fixtures/codex-app-server.mjs", import.meta.url), host, {
        silent: true,
      }) as ChildProcessWithoutNullStreams;
      recordInput(child, frames);
      children.push(child);
      return child;
    },
  });
  onTestFinished(() => {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
  });
  const input: OpenSession = {
    project, signal: new AbortController().signal,
    session: { type: "Session", id: randomUUID(), projectId: project.id, runtimeId: "codex", kind: "main", readOnly: false, canDelegate: true, config: {} },
  };
  const requests = (method: string) => frames.filter(frame => frame.method === method);
  const replies = () => frames.filter(frame => frame.result !== undefined).map(frame => frame.result);
  const whenRunning = async () => {
    await vi.waitFor(() => expect(requests("turn/start")).toHaveLength(1));
  };
  return { driver, input, requests, replies, children, whenRunning, envs };
}

it("Codex 跨提供方和来源翻页，仅列出有输入的外部主对话", async () => {
  const { driver, input, requests, children } = fixture();
  const cwd = input.project.path;
  expect(await driver.listExternalSessions!(cwd, input.signal)).toEqual([
    { nativeSessionId: "cli", cwd, firstPrompt: "first", updatedAt: 1700000000000 },
    { nativeSessionId: "ide", cwd, firstPrompt: "first", customTitle: "Named", updatedAt: 1700000000000 },
  ]);
  const params = { cwd, modelProviders: [], sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"] };
  expect(requests("thread/list").map(r => r.params)).toEqual([params, { ...params, cursor: "more" }]);
  expect(children[0]!.exitCode).toBe(0);
});

it("探测留下的进程在代理没变时交给首个会话，变了就重新启动", async () => {
  let proxy: NodeJS.ProcessEnv = { HTTPS_PROXY: "http://a:1" };
  vi.spyOn(proxySource, "systemProxy").mockImplementation(() => proxy as Record<string, string>);
  onTestFinished(() => { vi.restoreAllMocks(); });
  const reused = fixture();
  await reused.driver.discover!(reused.input.signal);
  await (await reused.driver.startSession(reused.input)).close();
  expect(reused.children).toHaveLength(1);
  const changed = fixture();
  await changed.driver.discover!(changed.input.signal);
  proxy = { HTTPS_PROXY: "http://b:2" };
  await (await changed.driver.startSession(changed.input)).close();
  expect(changed.envs.map(env => env?.HTTPS_PROXY)).toEqual(["http://a:1", "http://b:2"]);
});

it("Codex 分页导入完整条目，分开插话，按原始时间收尾", async () => {
  const { driver, input, requests, children } = fixture();
  const turns = await driver.readExternalSession!(input.project.path, "main", input.signal);
  const params = { threadId: "main", itemsView: "full", sortDirection: "asc" };
  expect(requests("thread/turns/list").map(r => r.params)).toMatchObject([
    params, { threadId: "child", itemsView: "summary", limit: 1 }, { ...params, cursor: "next" },
  ]);
  expect(turns).toMatchObject([
    { text: "first", startedAt: 10000, status: "completed", items: [
      { type: "reasoning", text: "thinking", startedAt: 10001, endedAt: 10050 },
      { type: "tool", command: "pwd", output: "/tmp", exitCode: 0, startedAt: 10100, endedAt: 10120 },
      { type: "tool", title: "spawnAgent", rawInput: "task", content: [{ text: "report" }], startedAt: 10200, endedAt: 10300 },
    ] },
    { text: "more", startedAt: 11000, endedAt: 12000, status: "completed", items: [
      { type: "tool", kind: "edit", content: [{ type: "diff", path: "a", additions: 1 }] },
      { type: "agentMessage", text: "done", startedAt: 11000, endedAt: 12000 },
      { type: "tool", title: "image_view" },
    ] },
    { text: "next", startedAt: 13000, endedAt: 13123, status: "cancelled", items: [
      { type: "tool", status: "cancelled", startedAt: 13123, endedAt: 13123 },
    ] },
  ]);
  expect(turns[1]!.items.at(-1)).not.toHaveProperty("imageVersion");
  expect(children[0]!.exitCode).toBe(0);
});

it("Codex 只返回摘要时拒绝导入残缺历史", async () => {
  const { driver, input, children } = fixture();
  await expect(driver.readExternalSession!(input.project.path, "partial", input.signal)).rejects.toThrow("Incomplete Codex turn");
  expect(children[0]!.exitCode).toBe(0);
});

it("取消 Codex 历史读取后关闭临时进程", async () => {
  const { driver, input, requests, children } = fixture();
  const controller = new AbortController();
  const reading = driver.readExternalSession!(input.project.path, "wait", controller.signal);
  await vi.waitFor(() => expect(requests("thread/turns/list")).toHaveLength(1));
  controller.abort();
  await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  expect(children[0]!.exitCode).toBe(0);
});

const prompts = {
  multi: ["one", "two"], interrupt: ["wait"], crash: ["wait"], resume: ["first", "next"],
  approval: ["approval"], question: ["question"], steer: ["wait", "more"],
} as const satisfies Record<Scenario, readonly [string, ...string[]]>;

runtimeContract("codex", (scenario, project) => {
  const f = fixture(project);
  return {
    driver: f.driver, prompts: prompts[scenario], whenRunning: f.whenRunning,
    crash: () => { expect(f.children[0]!.kill("SIGKILL")).toBe(true); },
    async verifyReply(reply) {
      await vi.waitFor(() => expect(f.replies()).toEqual([reply === "b" ? { answers: { file: { answers: ["b"] } } }
        : { decision: reply === "allowOnce" ? "accept" : "decline" }]));
    },
  };
});

function run(session: RuntimeSession, text: string, overrides: Partial<TurnCallbacks> = {}, images?: RuntimeImage[]) {
  const turn = { type: "Turn" as const, id: randomUUID(), runId: randomUUID(), text, config: {}, status: "running" as const, images };
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected callback"); };
  const stream = session.sendTurn(turn, {
    signal: new AbortController().signal, requestPermission: unexpected, askQuestion: unexpected, ...overrides,
  });
  const events = (async () => {
    const collected: RuntimeEvent[] = [];
    for await (const event of stream) collected.push(event);
    return collected;
  })();
  return { turn, events };
}

it("Codex 读取改名通知，隔离命名使用另一进程，未确认隔离前不发正文", async () => {
  const { driver, input, requests, children } = fixture();
  const session = await driver.startSession(input);
  onTestFinished(() => session.close());
  await run(session, "native-title").events;
  expect(await session.readTitle!(input.signal)).toBe("Codex title");
  const params = { cwd: testProject().path, instructions: "Title", data: '"sample"', signal: input.signal };
  expect(await driver.generateAssist!({ ...params, model: "first" })).toEqual({ kind: "isolation_failed" });
  expect(requests("turn/start")).toHaveLength(1);
  expect(await driver.generateAssist!({ ...params, model: "demo-mini" })).toBe(params.data);
  expect(requests("thread/start").at(-1)?.params).toMatchObject({ cwd: params.cwd, model: "demo-mini", ephemeral: true,
    isolatedDynamicTools: true, dynamicTools: [], environments: [], approvalPolicy: "never", sandbox: "read-only",
    allowProviderModelFallback: false, config: { "features.api_key_model_discovery": false } });
  expect(requests("turn/start").at(-1)?.params?.threadId).not.toBe(session.nativeSessionId);
  expect(requests("turn/start").at(-1)?.params?.effort).toBe("low");
  expect(requests("turn/start").at(-1)?.params?.input).toEqual([{ type: "text", text: params.data, text_elements: [] }]);
  expect(children).toHaveLength(5);
  expect(session.alive).toBe(true);
});

it("Codex 独立调用在各自目录初始化空索引，日志分开，不加载上层项目配置", async () => {
  const { path } = testProject();
  // 只检查传给 CLI 的启动参数，记录后直接退出。
  writeFileSync(join(path, "codex"), '#!/bin/sh\nprintf "%s\\n" "$CODEX_SQLITE_HOME" "$@" "" >> launch\n', { mode: 0o700 });
  const driver = localCodexDrivers(path)[0]!;
  for (const kind of ["title", "suggestion"]) {
    const cwd = mkdtempSync(join(path, 'tenon "' + kind + '"-'));
    await expect(driver.generateAssist!({ cwd, model: "demo", instructions: "", data: "", signal: AbortSignal.timeout(5000) })).rejects.toThrow();
    const calls = readFileSync(join(cwd, "launch"), "utf8").trimEnd().split("\n\n");
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const [index, ...args] = call.split("\n");
      expect(index).toBe(cwd);
      expect(args[args.indexOf("plugins.visualize@openai-bundled.enabled=false") - 1]).toBe("-c");
      expect(args[args.indexOf("sqlite_home=" + JSON.stringify(cwd)) - 1]).toBe("-c");
      expect(args).toContain("project_root_markers=[]");
      expect(args[args.indexOf("--log-dir") + 1]).toBe(cwd);
    }
  }
});

it("Codex 命名保留 provider 配置和认证环境，只返回失败分类", async () => {
  const home = testProject().path;
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("TENON_TEST_PROVIDER_KEY", "fake");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { driver, envs } = fixture();
  const input = { model: "demo-mini", instructions: "Title", data: "quota-error", cwd: testProject().path, signal: AbortSignal.timeout(5000) };
  expect(await driver.generateAssist!(input)).toMatchObject({ kind: "quota_exhausted" });
  expect(envs[0]?.CODEX_HOME).toBe(input.cwd);
  expect(envs[1]?.CODEX_HOME).toBe(home);
  expect(envs[1]?.TENON_TEST_PROVIDER_KEY).toBe("fake");
});

it("Codex 仍在运行时只采用第一条原生改名通知", async () => {
  const f = fixture();
  const { core, call, create, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "wait-native-title" });
  await vi.waitFor(() => expect(store.session(sessionId)).toMatchObject({ title: "First title", titleSource: "generated" }));
  const live = core.runs.live.get(sessionId)!;
  await call({ type: "SteerTurn", sessionId, turnId: live.active!.turn.id, text: "finish" });
  await vi.waitFor(() => expect(live.active).toBeUndefined());
  expect(store.session(sessionId).title).toBe("First title");
  expect(f.requests("thread/read")).toHaveLength(0);
});

it.each(["取消首轮", "关闭 daemon"])("%s后回收独立的 Codex 命名进程和工作目录", async action => {
  const f = fixture();
  const { core, call, create, store, runtime } = testCore(f.driver, f.input.project);
  await call({ type: "SetAssistSettings", title: { mode: "model", runtimeId: runtime.id, model: "demo-mini" } });
  const { id: sessionId } = await create();
  const live = core.runs.live.get(sessionId)!;
  await call({ type: "SendTurn", sessionId, text: "wait" });
  await vi.waitFor(() => expect(f.requests("turn/start")).toHaveLength(2));
  const cwd = f.requests("thread/start").find(frame => frame.params?.ephemeral)?.params?.cwd as string;
  const child = f.children.at(-1)!;
  expect(existsSync(cwd)).toBe(true);
  expect(child.exitCode).toBeNull();
  if (action === "取消首轮") {
    await call({ type: "CancelTurn", sessionId, turnId: live.active!.turn.id });
    await vi.waitFor(() => expect(existsSync(cwd)).toBe(false));
    expect(live.native.alive).toBe(true);
  } else {
    await core.close();
    expect(existsSync(cwd)).toBe(false);
  }
  expect(child.exitCode).toBe(0);
  expect(store.session(sessionId)).toMatchObject({ title: "wait", titleSource: "prompt" });
});

it("缺少可执行的 codex 也登记，注册不启动进程", () => {
  const { path } = testProject();
  const binary = join(path, "codex");
  writeFileSync(binary, "not executable", { mode: 0o600 });
  expect(localCodexDrivers(path)).toMatchObject([{ harness: "codex" }]);
  const next = testProject().path;
  symlinkSync(process.execPath, join(next, "codex"));
  expect(localCodexDrivers(path + ":" + next)).toMatchObject([{
    harness: "codex", accountId: "default",
    capabilities: {
      resume: true, steer: true, permissionRequest: true, usageReport: true,
      nativeRemoteExec: false, subSessions: true, sessionMcp: true, disableBuiltinTools: false,
    },
  }]);
});

it("Codex 空闲退出后首条输入直接续接，只发送一次", async () => {
  const f = fixture();
  await idleExit(f.driver, f.input.project, () => f.children.at(-1)!);
  expect(f.requests("thread/resume")).toHaveLength(1);
  expect(f.requests("turn/start")).toHaveLength(2);
});

it("macOS 上的 Codex 0.177.4 新建时延后选择环境，发消息前确认项目并保留 MCP 和权限", async () => {
  const f = fixture(testProject(), "macos");
  const cwd = f.input.project.path;
  const tenon = { command: "/node", args: ["tenon", "mcp"], env: { TENON_HOME: cwd } };
  const config = { permissionMode: "auto-accept-edits" } as const;
  const session = await f.driver.startSession({ ...f.input, session: { ...f.input.session, config }, mcpServers: { tenon } });
  const threadId = session.nativeSessionId;
  await vi.waitFor(() => expect(f.requests("thread/read")).toMatchObject([{ params: { threadId, includeTurns: false } }]));
  expect(f.requests("thread/start")).toMatchObject([{ params: {
    cwd, environments: [], config: { mcp_servers: { tenon } }, approvalPolicy: "on-request", sandbox: "workspace-write",
  } }]);
  expect(f.requests("thread/settings/update").map(f => f.params)).toEqual([{ threadId, cwd }]);
  expect((await run(session, "first").events).at(-1)).toMatchObject({ status: "completed" });
  await session.close();
  expect(f.requests("turn/start")).toMatchObject([{ params: {
    threadId, approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "workspaceWrite" },
  } }]);
  const resumed = await f.driver.resumeSession!(f.input, threadId);
  await resumed.close();
  expect(f.requests("thread/resume")[0]?.params).not.toHaveProperty("environments");
  expect(f.requests("thread/settings/update")).toHaveLength(1);
});

it("Codex 未恢复正确的项目环境就释放新线程，不发送也不重建", async () => {
  const f = fixture(testProject(), "macos");
  const request = AppServer.prototype.request;
  const spy = vi.spyOn(AppServer.prototype, "request").mockImplementation(async function (this: AppServer, ...args) {
    if (args[0] === "thread/read") return { thread: { id: args[1]?.threadId, environments: [{ cwd: "/other" }] } };
    return request.apply(this, args);
  });
  onTestFinished(() => spy.mockRestore());
  await expect(f.driver.startSession(f.input)).rejects.toThrow("project environment");
  expect(f.requests("thread/start")).toHaveLength(1);
  expect(f.children[0]!.exitCode).toBe(0);
  expect(f.requests("turn/start")).toHaveLength(0);
});

it.each([["linux", "0.177.4"], ["macos", "0.177.5"]])("Codex %s %s 保留原生默认环境", async (os, version) => {
  const f = fixture(testProject(), os, version);
  const session = await f.driver.startSession(f.input);
  await session.close();
  expect(f.requests("thread/start").map(f => f.params)).toEqual([{ cwd: f.input.project.path }]);
  expect(f.requests("thread/settings/update")).toHaveLength(0);
  expect(f.requests("thread/read")).toHaveLength(0);
});

it("Codex 拒绝 turn/start 时恢复提问卡，已接收后失败即使没有输出也保留回答", async () => {
  const f = fixture();
  const { core, call, store, runtime } = testCore(f.driver, f.input.project);
  const path = bossPlugin(), { signal } = f.input;
  const { digest } = await inspect(path, signal);
  await core.plugins.install({ type: "InstallPlugin", path, digest }, signal);
  await core.plugins.setEnabled({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const main = await call({ type: "CreateSession", runtimeId: runtime.id, plugins: [{ pluginId: "boss" }] });
  if (main.type !== "Session") throw new Error();
  const topic = await call({ type: "OpenTopic", sessionId: main.id, message: { text: "wait" } });
  if (topic.type !== "Session") throw new Error();
  const sessionId = topic.id;
  await core.request(request({ type: "AskQuestions", sessionId, questions: [{ question: "格式？", title: "格式",
    options: [{ label: "CSV", description: "简单" }, { label: "JSON", description: "灵活" }] }] }), signal, sessionId);
  const card = () => store.snapshot(sessionId).items.find(i => i.type === "questionBatch")!;
  const { id: itemId, turnId } = card();
  await call({ type: "CancelTurn", sessionId, turnId });
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  for (const text of ["reject-start", "fail-after-start"]) {
    const turn = await call({ type: "SendTurn", sessionId, text, answers: { itemId, results: [{ option: 1 }] } });
    if (turn.type !== "Turn") throw new Error();
    await vi.waitFor(() => expect(store.snapshot(sessionId).entities.find(e => e.type === "Turn" && e.id === turn.id))
      .toMatchObject({ status: "failed", ...(text === "reject-start" && { reason: "Codex turn/start: turn refused" }) }));
    if (text === "reject-start") {
      expect(card().status).toBe("pending");
      expect(card()).not.toHaveProperty("results");
    } else expect(card()).toMatchObject({ status: "answered", results: [{ option: 1 }] });
  }
});

it("Codex 收到输入后断线不自动重发，只有显式新输入才续接", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const command = { type: "SendTurn", sessionId, text: "wait" } as const;
  const turn = await call(command, "single");
  await f.whenRunning();
  f.children.at(-1)!.kill("SIGKILL");
  await vi.waitFor(() => expect(store.lastRun(sessionId).status).toBe("failed"));
  expect(await call(command, "single")).toEqual(turn);
  expect(f.requests("thread/resume")).toHaveLength(0);
  await call({ ...command, text: "next" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(f.requests("turn/start")).toMatchObject(["wait", "next"].map(text => ({ params: { input: [{ text }] } })));
});

it("每个会话独占一个进程，互不影响，关闭时等进程退出", async () => {
  const f = fixture();
  const [one, two] = await Promise.all([f.driver.startSession(f.input), f.driver.startSession(f.input)]);
  expect(f.children).toHaveLength(2);
  // IPC 观察记录与 stdout 的 RPC 响应独立到达。
  await vi.waitFor(() => expect(f.requests("thread/start")).toHaveLength(2));
  expect(f.requests("initialize")).toHaveLength(2);
  expect(f.requests("thread/start").map(frame => frame.params)).toEqual(
    Array(2).fill({ cwd: f.input.project.path }),
  );
  const a = run(one, "wait");
  const b = run(two, "中文🦊\u2028next");
  expect(await b.events).toMatchObject([
    { type: "ItemAdded", item: { id: "msg", type: "agentMessage", text: "" } },
    { type: "ItemDelta", itemId: "msg", delta: b.turn.text },
    { type: "ItemUpdated", item: { id: "msg", type: "agentMessage", text: b.turn.text } },
    { type: "UsageUpdated", inputTokens: 17, outputTokens: 5 },
    { type: "TurnEnded", status: "completed" },
  ]);
  await two.close();
  expect(f.children.filter(child => child.exitCode === null)).toHaveLength(1);
  await one.cancelTurn(a.turn.id, f.input.signal);
  expect(await a.events).toMatchObject([
    { type: "ItemAdded" }, { type: "ItemDelta", delta: "wait" },
    { type: "ItemUpdated", item: { status: "cancelled" } }, { type: "TurnEnded", status: "cancelled" },
  ]);
  await one.close();
  expect(f.children.map(child => child.exitCode)).toEqual([0, 0]);
});

it("映射命令、补丁与 MCP，忽略重复终态", async () => {
  const f = fixture();
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  expect(await run(session, "tools").events).toMatchObject([
    { type: "ItemAdded" }, { type: "ItemDelta" },
    { type: "ItemAdded", item: { title: "exec_command", id: "cmd", command: "pwd", kind: "execute" } },
    { type: "ItemUpdated", item: { id: "cmd", status: "completed", output: "/project" } },
    { type: "ItemAdded", item: { title: "apply_patch", id: "patch", kind: "edit" } },
    { type: "ItemUpdated", item: { id: "patch", status: "completed", content: [{ type: "diff", path: "a.txt" }] } },
    { type: "ItemAdded", item: { title: "docs / get", id: "mcp", rawInput: { id: 1 } } },
    { type: "ItemUpdated", item: { id: "mcp", status: "failed", content: [{ text: "missing" }] } },
    { type: "ItemUpdated", item: { type: "agentMessage", text: "tools" } },
    { type: "UsageUpdated", inputTokens: 17, outputTokens: 5 },
    { type: "TurnEnded", status: "completed" },
  ]);
});

it.each(["allowOnce", "deny"] as const)("补丁审批仅按用户的 %s 决定回复一次", async choice => {
  const f = fixture();
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  const decision = Promise.withResolvers<typeof choice>();
  const requestPermission = vi.fn(() => decision.promise);
  const { events } = run(session, "patch", { requestPermission });
  await vi.waitFor(() => expect(requestPermission).toHaveBeenCalledWith(expect.objectContaining({
    prompt: expect.not.stringContaining("a.txt"), tool: expect.objectContaining({ id: "tool",
      content: [expect.objectContaining({ type: "diff", path: "a.txt" })] }),
  })));
  expect(f.replies()).toEqual([]);
  decision.resolve(choice);
  expect((await events).at(-1)).toMatchObject({ status: "completed" });
  await vi.waitFor(() => expect(f.replies()).toEqual([{ decision: choice === "allowOnce" ? "accept" : "decline" }]));
});

it("Codex 取消只终止本轮启动且没有退出凭据的命令，迟到和重复通知只处理一次，限时等待", async () => {
  const f = fixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  const pending = run(session, "commands");
  await f.whenRunning();
  await session.cancelTurn(pending.turn.id, f.input.signal);
  expect((await pending.events).at(-1)).toMatchObject({ status: "cancelled" });
  const stopped = f.requests("thread/backgroundTerminals/terminate").map(frame => frame.params);
  expect(stopped).toEqual(["live", "unknown", "late"].map(processId => ({ threadId: session.nativeSessionId, processId })));
  expect(f.requests("thread/backgroundTerminals/clean")).toEqual([]);
  expect(warn).toHaveBeenCalledWith("Codex command termination unconfirmed", "unknown");
  expect((await run(session, "next").events).at(-1)).toMatchObject({ status: "completed" });
});

it("Codex 忽略中断时废弃单个连接，其他共享线程仍能发送", async () => {
  const f = fixture();
  const one = await f.driver.startSession(f.input);
  const two = await f.driver.startSession(f.input);
  onTestFinished(async () => { await one.close(); await two.close(); });
  const pending = run(one, "unresponsive");
  await f.whenRunning();
  await one.cancelTurn(pending.turn.id, AbortSignal.timeout(3500));
  expect((await pending.events).at(-1)).toMatchObject({ status: "cancelled" });
  expect(one.alive).toBe(false);
  expect((await run(two, "next").events).at(-1)).toMatchObject({ status: "completed" });
});

it("中断等待审批的轮次无需等待回调，也不会自动作决定", async () => {
  const f = fixture();
  const { create, store, call } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", text: "approval", sessionId });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  const last = () => store.events(sessionId, 0, store.highWater(sessionId)).at(-1);
  await vi.waitFor(() => expect(last()).toMatchObject({ type: "ItemAdded", item: { type: "approval" } }));
  await call({ type: "CancelTurn", sessionId, turnId: turn.id });
  await vi.waitFor(() => expect(last()).toMatchObject({ type: "TurnEnded", status: "cancelled" }));
  expect(f.replies()).toEqual([]);
});

it("普通插话只结算点名的 Codex 异步问题，拒收时保留问题，原话只发一次", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", text: "async-question", sessionId });
  if (turn.type !== "Turn") throw new Error("Missing turn");
  const question = () => store.snapshot(sessionId).items.find(i => i.type === "question");
  await vi.waitFor(() => expect(question()).toBeDefined());
  const id = question()!.id;
  const steer = { type: "SteerTurn" as const, sessionId, turnId: turn.id, skipQuestions: [id] };
  await expect(call({ ...steer, text: "compact" })).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  expect(question()).toMatchObject({ status: "pending" });
  const sent = call({ ...steer, text: "hold" });
  await vi.waitFor(() => expect(f.requests("turn/steer")).toHaveLength(2));
  expect(question()).toMatchObject({ status: "pending" });
  await expect(call({ type: "AnswerQuestion", sessionId, questionId: id, answer: { selected: [], text: "late" } }))
    .rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  f.children[0]!.send(true);
  await sent;
  await vi.waitFor(() => expect(question()).toMatchObject({ status: "expired", skipped: true }));
  expect(f.requests("turn/steer")).toHaveLength(2);
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage").map(i => i.text)).toEqual(["async-question", "hold"]);
  await expect(call({ type: "SkipQuestion", sessionId, questionId: id })).rejects.toMatchObject({ detail: { code: "NotPending" } });
});

it("Codex 只发图片也能跳过提问，附件失效时保留问题", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project, join(f.input.project.path, "test.db"));
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", text: "async-question", sessionId });
  if (turn.type !== "Turn") throw new Error();
  const question = () => store.snapshot(sessionId).items.find(i => i.type === "question");
  await vi.waitFor(() => expect(question()).toBeDefined());
  const attachmentId = randomUUID();
  const command = { type: "SteerTurn" as const, sessionId, turnId: turn.id, skipQuestions: [question()!.id],
    text: "", attachments: [attachmentId] as [string] };
  await expect(call(command)).rejects.toMatchObject({ detail: { code: "AttachmentNotFound" } });
  expect(question()?.status).toBe("pending");
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  await call({ type: "UploadAttachment", attachmentId, name: "example.png", size: png.length, offset: 0, data: png.toString("base64") });
  await call(command);
  expect(question()).toMatchObject({ status: "expired", skipped: true });
  expect(f.requests("turn/steer").map(f => f.params)).toMatchObject([{ input: [{ type: "text" }, { type: "localImage" }] }]);
  expect(store.snapshot(sessionId).items.findLast(i => i.type === "userMessage")).toMatchObject({
    text: "", attachments: [{ id: attachmentId }],
  });
});

it("Codex 同批异步问题先答一题再直接插话，已答内容和原话只交付一次", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const questions = () => store.snapshot(sessionId).items.filter(i => i.type === "question");
  const turn = await call({ type: "SendTurn", text: "async-batch", sessionId });
  if (turn.type !== "Turn") throw new Error();
  await vi.waitFor(() => expect(questions()).toHaveLength(1));
  await call({ type: "AnswerQuestion", sessionId, questionId: questions()[0]!.id, answer: { selected: [], text: "first" } });
  await vi.waitFor(() => expect(questions()).toHaveLength(2));
  await call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "继续", skipQuestions: [questions()[1]!.id] });
  expect(f.requests("turn/steer").map(f => f.params)).toMatchObject([{ input: [{ text: "first\n继续" }] }]);
  expect(questions()).toMatchObject([{ status: "answered", answer: { text: "first" } }, { status: "expired", skipped: true }]);
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage").map(i => i.text)).toEqual(["async-batch", "继续"]);
});

it.each(["async-question", "question"])("点跳过原生提问不替用户选项，重复提交只发一次 %s", async text => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const question = () => store.snapshot(sessionId).items.find(i => i.type === "question");
  await call({ type: "SendTurn", text, sessionId });
  await vi.waitFor(() => expect(question()).toBeDefined());
  const skip = { type: "SkipQuestion", sessionId, questionId: question()!.id } as const;
  await call(skip, "skip");
  await call(skip, "skip");
  expect(question()).toMatchObject({ status: "expired", skipped: true });
  expect(question()).not.toHaveProperty("answer");
  if (text === "question") await vi.waitFor(() => expect(f.replies()).toContainEqual({ answers: {} }));
  else {
    expect(f.requests("turn/steer")).toHaveLength(1);
    expect(f.requests("turn/steer")[0]!.params).toMatchObject({ input: [{ text: expect.stringContaining("skipped") }] });
  }
});

it("Codex 异步回答等待确认时关闭 daemon，保留未确认的回答", async () => {
  const f = fixture();
  const { create, call, store, core } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const question = () => store.snapshot(sessionId).items.find(i => i.type === "question");
  await call({ type: "SendTurn", text: "async-question", sessionId });
  await vi.waitFor(() => expect(question()).toBeDefined());
  const result = call({ type: "AnswerQuestion", sessionId, questionId: question()!.id,
    answer: { selected: [], text: "hold" } }).catch(error => error);
  await vi.waitFor(() => expect(f.requests("turn/steer")).toHaveLength(1));
  const closed = core.close().then(() => true);
  const done = await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 500, false))]);
  if (!done) f.children[0]!.send(true);
  await closed;
  expect(done).toBe(true);
  expect(await result).toMatchObject({ detail: { code: "Cancelled" } });
  expect(question()).toMatchObject({ status: "expired", submission: { answer: { text: "hold" } } });
});

it.each(["hold", "dropped", "retry"])("Codex 异步提问等插话回执，拒收才重试，送达不明保留回答 %s", async text => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const questions = () => store.snapshot(sessionId).items.filter(i => i.type === "question");
  const submit = (index: number, text: string) => call({ type: "AnswerQuestion", sessionId,
    questionId: questions()[index]!.id, answer: { selected: [], text } });
  await call({ type: "SendTurn", text: text === "hold" ? "async-batch" : "async-question", sessionId });
  await vi.waitFor(() => expect(questions()).toHaveLength(1));
  if (text === "hold") {
    await submit(0, "first");
    await vi.waitFor(() => expect(questions()).toHaveLength(2));
    expect(questions()[0]).toMatchObject({ status: "pending", submission: { answer: { text: "first" } } });
  }
  const result = submit(questions().length - 1, text).catch(error => error);
  await vi.waitFor(() => expect(f.requests("turn/steer").length).toBeGreaterThan(0));
  if (text === "hold") {
    expect(questions().map(q => q.status)).toEqual(["pending", "pending"]);
    await expect(submit(1, text)).rejects.toMatchObject({ detail: { code: "NotPending" } });
    f.children[0]!.send(true);
  }
  if (text === "dropped") {
    expect(await result).toMatchObject({ detail: { code: "SteerUnconfirmed" } });
    expect(questions()[0]).toMatchObject({ status: "expired", submission: { answer: { text } } });
  } else {
    expect(await result).toEqual({ type: "Ok" });
    expect(questions().map(q => q.answer?.text)).toEqual(text === "hold" ? ["first", text] : [text]);
    expect(questions().every(q => q.status === "answered" && !q.submission)).toBe(true);
  }
  expect(f.requests("turn/steer")).toHaveLength(text === "retry" ? 2 : 1);
});

it("steer 的用户消息可早于响应，RPC 成功但没收到对应消息时拒绝", async () => {
  const f = fixture();
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  for (const text of ["early", "dropped"]) {
    const { turn, events } = run(session, "wait");
    const steer = session.steerTurn!(turn.id, text, f.input.signal);
    if (text === "early") await steer;
    else await expect(steer).rejects.toThrow("not delivered");
    expect((await events).filter(event => event.type === "ItemUpdated" && event.item.type === "agentMessage")).toHaveLength(1);
  }
});

it("Codex 受理插话后一直不回显时限时返回未确认，迟到的回显不补记或重发", async () => {
  const f = fixture();
  const { core, create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", text: "wait", sessionId });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  const steer = { type: "SteerTurn", sessionId, turnId: turn.id, text: "hold" } as const;
  const rpc = vi.spyOn(AppServer.prototype, "request");
  onTestFinished(() => { rpc.mockRestore(); vi.useRealTimers(); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const settled = vi.fn();
  void call(steer, "held").then(settled, settled);
  await vi.waitFor(() => expect(f.requests("turn/steer")).toHaveLength(1));
  const index = rpc.mock.calls.findIndex(([method]) => method === "turn/steer");
  await rpc.mock.results[index]!.value;
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  vi.useRealTimers();
  expect(settled.mock.calls).toMatchObject([[{ detail: { code: "SteerUnconfirmed" } }]]);
  expect(core.runs.live.get(sessionId)?.active?.turn.id).toBe(turn.id);
  f.children[0]!.send(true);
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  await expect(call(steer, "held")).rejects.toMatchObject({ detail: { code: "SteerUnconfirmed" } });
  expect(f.requests("turn/steer")).toHaveLength(1);
  expect(store.snapshot(sessionId).items.filter(item => item.type === "userMessage").map(item => item.text)).toEqual(["wait"]);
});

it.each([
  [{ code: -32600, message: "no active turn to steer" }, "TurnNotActive"],
  [{ code: -32600, message: "expected active turn id `a` but found `b`" }, "TurnNotActive"],
  [{ code: -32600, message: "thread not found: a" }, "TurnNotActive"],
  [{ code: -32600, message: "cannot steer a review turn" }, "SessionBusy"],
  [{ code: -32600, message: "Server is draining", data: { reason: "serverShuttingDown" } }, "SessionBusy"],
  [{ code: -32602, message: "Invalid params" }, "SessionBusy"],
  [{ code: -32603, message: "failed to steer turn: agent died" }, "SteerUnconfirmed"],
  [{ code: -32600, message: "unknown failure" }, "SteerUnconfirmed"],
  [false, "SteerUnconfirmed"],
] as const)("Codex 轮次先结束时仍以迟到的插话 RPC 区分拒收和送达不明 %#", async (error, code) => {
  const f = fixture();
  const { core, create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", text: "wait", sessionId });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  const settled = vi.fn();
  const result = call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "late-steer" }).catch(e => e).finally(settled);
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  expect(settled).not.toHaveBeenCalled();
  f.children[0]!.send(error);
  expect(await result).toMatchObject({ detail: { code } });
  expect(store.snapshot(sessionId).items.filter(item => item.type === "userMessage")).toHaveLength(1);
});

it("Codex 明确拒绝给压缩轮次插话时立即报忙，原轮仍可继续", async () => {
  const f = fixture();
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  const { turn, events } = run(session, "wait");
  await expect(session.steerTurn!(turn.id, "compact", f.input.signal)).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await session.steerTurn!(turn.id, "last", f.input.signal);
  expect((await events).at(-1)).toMatchObject({ status: "completed" });
});

it("原生消息紧接轮次结束时，内核仍记入一次已送达的引导输入", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", text: "wait", sessionId });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "last" });
  await vi.waitFor(() => expect(store.events(sessionId, 0, store.highWater(sessionId)).at(-1)).toMatchObject({
    type: "TurnEnded", status: "completed",
  }));
  expect(store.snapshot(sessionId).items.filter(item => item.type === "userMessage").map(item => item.text))
    .toEqual(["wait", "last"]);
});

it("续接核对原生 ID，未指定权限时沿用本机设置", async () => {
  const f = fixture();
  await expect(f.driver.resumeSession!(f.input, "missing")).rejects.toMatchObject({
    detail: { code: "CodexResumeFailed", message: expect.stringContaining("Unknown native thread") },
  });
  await expect(f.driver.resumeSession!(f.input, "changed")).rejects.toThrow("different thread ID");
  const resumed = await f.driver.resumeSession!(f.input, "auto");
  await resumed.close();
  expect(f.requests("thread/start")).toHaveLength(0);
});

it("取消一次打开后关闭它的进程，保留其他会话", async () => {
  const f = fixture();
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  const controller = new AbortController();
  const opening = f.driver.resumeSession!({ ...f.input, signal: controller.signal }, "delayed");
  await vi.waitFor(() => expect(f.requests("thread/resume")).toHaveLength(1));
  controller.abort();
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  expect(f.children[1]!.exitCode).toBe(0);
  expect((await run(session, "still alive").events).at(-1)).toMatchObject({ status: "completed" });
});

it.each(["loaded", "other", "unresponsive", "stuck"])("macOS 续接只为已载入的目标线程多等一次原回执 %s", async scenario => {
  const f = fixture(testProject(), "macos");
  const active = await f.driver.startSession(f.input);
  onTestFinished(() => active.close());
  const request = AppServer.prototype.request;
  const progress = vi.fn(() => {
    if (scenario === "unresponsive") throw new Error("thread/loaded/list: timed out");
    return { data: [scenario === "other" ? active.nativeSessionId : "delayed"] };
  });
  const spy = vi.spyOn(AppServer.prototype, "request").mockImplementation(async function (this: AppServer, ...args) {
    if (args[0] === "thread/loaded/list") return progress();
    return request.apply(this, args);
  });
  onTestFinished(() => { spy.mockRestore(); vi.useRealTimers(); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = f.driver.resumeSession!(f.input, "delayed").catch((error: Error) => error);
  await vi.waitFor(() => expect(f.requests("thread/resume")).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(progress).toHaveBeenCalledOnce();
  if (scenario === "stuck") await vi.advanceTimersByTimeAsync(30_000);
  vi.useRealTimers();
  await vi.waitFor(() => expect(f.requests("thread/resume")).toHaveLength(1));
  if (scenario === "loaded") {
    f.children[1]!.send("release");
    const resumed = await pending;
    if (resumed instanceof Error) throw resumed;
    expect(resumed.nativeSessionId).toBe("delayed");
    await resumed.close();
  } else {
    expect(await pending).toMatchObject({ detail: { code: "CodexResumeFailed", message: expect.stringContaining("timed out") } });
  }
  expect(progress).toHaveBeenCalledOnce();
  expect(f.requests("turn/start")).toHaveLength(0);
  expect((await run(active, "next").events).at(-1)).toMatchObject({ status: "completed" });
});

it("Codex 模型超时保留旧值，下一次使用重试，正常空目录可以缓存", async () => {
  const f = fixture();
  const { registry, runtime } = testCore(f.driver, f.input.project);
  const request = AppServer.prototype.request;
  let count = 0;
  const rpc = vi.spyOn(AppServer.prototype, "request").mockImplementation(async function (this: AppServer, ...args) {
    if (args[0] === "model/list") {
      count++;
      if (count === 1) throw new Error("model/list timed out");
      if (count === 2) return { data: [{ model: "partial" }], nextCursor: "more" };
      if (count === 3) return {};
      return { data: [] };
    }
    return request.apply(this, args);
  });
  onTestFinished(() => rpc.mockRestore());
  const models = [{ id: "cached", label: "Cached", optionDescriptors: [] }];
  runtime.models = models;
  expect(await registry.discover(runtime.id)).toMatchObject({
    discoveryStatus: "failed", discoveryError: "model/list timed out", models,
  });
  expect(await registry.discover(runtime.id)).toMatchObject({ discoveryStatus: "failed", models });
  expect(await registry.discover(runtime.id)).toMatchObject({ discoveryStatus: "ready", models: [] });
  expect(await registry.discover(runtime.id)).not.toHaveProperty("discoveryError");
  expect(count).toBe(4);
});

it.each([
  [{}, "first", "high", "priority"], [{ model: "second", model_reasoning_effort: "low", service_tier: "flex" }, "second", "low", "flex"],
  [{ model: "custom", model_reasoning_effort: "unknown", service_tier: "fast" }, "custom", "high", "priority"],
])("Codex 的默认模型、深度和速度以实际生效的配置为准 %j", async (config, model, effort, serviceTier) => {
  vi.stubEnv("CODEX_TEST_CONFIG", JSON.stringify(config));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const f = fixture();
  const { registry, runtime } = testCore(f.driver, f.input.project);
  const { defaultModelId, models } = await registry.discover(runtime.id);
  expect(defaultModelId).toBe(model);
  expect(models.map(({ id }) => id)).toContain(model);
  expect(models[0]!.optionDescriptors).toMatchObject([{ id: "effort", defaultValue: effort }, { id: "serviceTier", defaultValue: serviceTier }]);
});

it.each([
  [{}, 380000], [{ model_context_window: 400000 }, 400000], [{ model_context_window: 420000 }, 380000],
  [{ model_context_window: 400000, model_auto_compact_token_limit: 200000 }, 200000],
])("Codex 上下文占用按用户设置的大小算 %j", (config, limit) => {
  expect(contextLimit(config, 380000)).toBe(limit);
});

it("Codex 只提供模型支持的速度，单轮覆盖后恢复本机设置", async () => {
  const f = fixture();
  const { registry, runtime, create, call, store } = testCore(f.driver, f.input.project);
  await registry.discover(runtime.id);
  expect(runtime.models[0]?.optionDescriptors.find(d => d.id === "serviceTier")).toEqual({
    type: "select", id: "serviceTier", label: "Speed", options: [
      { id: "default", label: "Standard" }, { id: "priority", label: "Fast" }, { id: "flex", label: "Flex" },
    ], defaultValue: "priority",
  });
  expect(runtime.models[1]?.optionDescriptors).toEqual([]);
  const { id: sessionId } = await create();
  await expect(call({ type: "SendTurn", text: "no", sessionId,
    config: { modelId: "second", options: { serviceTier: "priority" } } })).rejects.toMatchObject({
    detail: { code: "InvalidSessionConfig" },
  });
  for (const serviceTier of [undefined, "priority", "flex", "default", undefined]) {
    const config = { modelId: "first", ...(serviceTier ? { options: { serviceTier } } : {}) };
    await call({ type: "SendTurn", text: serviceTier ?? "local", sessionId, config });
    await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  }
  expect(f.requests("turn/start").map(row => row.params?.serviceTierForTurn)).toEqual([undefined, "priority", "flex", "default", undefined]);
  expect(f.requests("thread/settings/update")).toHaveLength(1);
  for (const method of ["thread/start", "thread/settings/update", "turn/start"]) {
    for (const row of f.requests(method)) expect(row.params).not.toHaveProperty("serviceTier");
  }
});

it("原生模型分页、选项和模式更新在发送前完成，清空时回到默认档位", async () => {
  const f = fixture();
  const { registry, runtime, create, call, store } = testCore(f.driver, f.input.project);
  await registry.discover(runtime.id);
  expect(runtime.models).toMatchObject([
    { id: "first", optionDescriptors: [{ id: "effort", defaultValue: "high" }, { id: "serviceTier" }] },
    { id: "second", optionDescriptors: [] },
  ]);
  expect(runtime.capabilities.planMode).toBe(true);
  const { id: sessionId } = await create();
  const config = { modelId: "first", options: { effort: "high" }, planMode: true, permissionMode: "auto" } as const;
  const first = await call({ type: "SendTurn", sessionId, text: "one", config });
  expect(first).toMatchObject({ config });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  await call({ type: "SendTurn", sessionId, text: "two", config: {} });
  await vi.waitFor(() => expect(f.requests("thread/settings/update")).toMatchObject([
    { params: { collaborationMode: { mode: "plan", settings: { model: "first", reasoning_effort: "high", developer_instructions: null } } } },
    { params: { collaborationMode: { mode: "default" } } },
  ]));
  await vi.waitFor(() => expect(f.requests("turn/start")).toMatchObject([
    { params: { approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandboxPolicy: { type: "workspaceWrite" } } },
    { params: { approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandboxPolicy: { type: "workspaceWrite" } } },
  ]));
});

it("完全放开已生效但更新回执丢失，下一轮先续接受限线程，每轮都带权限", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const config = { permissionMode: "approval-required" } as const;
  await call({ type: "SendTurn", sessionId, text: "first", config });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  const previous = store.lastRun(sessionId);
  const request = AppServer.prototype.request;
  const lost = vi.spyOn(AppServer.prototype, "request").mockImplementationOnce(async function (this: AppServer, ...args) {
    await request.apply(this, args);
    throw new Error("Codex thread/settings/update: timed out");
  });
  try {
    await expect(call({ type: "SendTurn", sessionId, text: "never send", config: { permissionMode: "full-access" } }))
      .rejects.toThrow();
    expect(lost).toHaveBeenCalledWith("thread/settings/update", expect.objectContaining({ approvalPolicy: "never" }));
  } finally {
    lost.mockRestore();
  }
  expect(store.session(sessionId).config).toEqual(config);
  await call({ type: "SendTurn", sessionId, text: "next" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(f.requests("thread/resume")).toMatchObject([{ params: {
    threadId: previous.nativeSessionId, approvalPolicy: "untrusted", sandbox: "read-only", approvalsReviewer: "user",
  } }]);
  expect(f.requests("turn/start")).toMatchObject(["first", "next"].map(text => ({ params: {
    input: [{ text }], approvalPolicy: "untrusted", approvalsReviewer: "user",
    sandboxPolicy: { type: "readOnly", networkAccess: false },
  } })));
  expect(store.lastRun(sessionId).id).not.toBe(previous.id);
});

it.each(["child-async", "child-form"])("子 Agent 首次提问就计数，回答后子轮可以紧接着结束 %s", async text => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id } = await create();
  await call({ type: "SendTurn", sessionId: id, text });
  const card = () => store.snapshot(id).items.find(i => i.type === "subagent")!;
  await vi.waitFor(() => expect(card()).toMatchObject({ status: "running", toolCount: 1 }));
  const sessionId = card().childSessionId;
  const question = await vi.waitFor(() => {
    const q = store.snapshot(sessionId).items.find(i => i.type === "question");
    expect(q).toBeDefined();
    return q!;
  });
  if (text === "child-form") return;
  await call({ type: "AnswerQuestion", sessionId, questionId: question.id, answer: { selected: [], text: "yes" } });
  await vi.waitFor(() => expect(store.snapshot(id).entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(card()).toMatchObject({ status: "completed", result: "done" });
  expect(store.snapshot(sessionId).items.find(i => i.type === "tool")).toMatchObject({ status: "completed" });
});

it.each([
  ["child-async-background", "yes"], ["child-async-background", "dropped"], ["child-async-late", "yes"], ["child-async-late", "dropped"],
])("主 Agent 那一轮先结束，之前和之后的子 Agent 提问都能回答，没有回显时不算已回答 %s %s", async (scene, text) => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id } = await create();
  await call({ type: "SendTurn", sessionId: id, text: scene });
  await vi.waitFor(() => expect(store.snapshot(id).entities.at(-1)).toMatchObject({ status: "completed" }));
  const card = () => store.snapshot(id).items.find(i => i.type === "subagent")!;
  expect(card()).toMatchObject({ status: "running" });
  const sessionId = card().childSessionId;
  const question = () => store.snapshot(sessionId).items.find(i => i.type === "question")!;
  if (scene === "child-async-late") {
    expect(question()).toBeUndefined();
    f.children[0]!.send("ask");
  }
  await vi.waitFor(() => expect(question()).toBeDefined());
  const answer = call({ type: "AnswerQuestion", sessionId, questionId: question().id, answer: { selected: [], text } });
  if (text === "yes") await expect(answer).resolves.toMatchObject({ type: "Ok" });
  else await expect(answer).rejects.toMatchObject({ detail: { code: "SteerUnconfirmed" } });
  expect(f.requests("turn/steer")).toMatchObject([{ params: { threadId: "sub", expectedTurnId: "q", input: [{ text }] } }]);
  await vi.waitFor(() => expect(card()).toMatchObject({ status: "completed", result: "done" }));
  expect(question()).toMatchObject({ status: text === "yes" ? "answered" : "expired" });
  expect(store.session(id).background).toBeUndefined();
});

it("已完成的子 Agent 再次被派活时另建一张卡，新一轮的审批照常送达", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id } = await create();
  await call({ type: "SendTurn", sessionId: id, text: "child-again" });
  const cards = () => store.snapshot(id).items.filter(i => i.type === "subagent");
  await vi.waitFor(() => expect(cards()).toMatchObject([
    { status: "completed", task: "first task", result: "first result" }, { status: "running", taskPending: true, toolCount: 1 },
  ]));
  const sessionId = cards()[1]!.childSessionId;
  const approval = await vi.waitFor(() => {
    const item = store.snapshot(sessionId).items.find(i => i.type === "approval");
    expect(item).toBeDefined();
    return item!;
  });
  await call({ type: "DecideApproval", sessionId, approvalId: approval.id, decision: "allowOnce" });
  await vi.waitFor(() => expect(store.snapshot(id).entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(cards()).toMatchObject([
    { status: "completed", task: "first task", result: "first result" },
    { status: "completed", task: "second task", result: "second result" },
  ]);
});

it("后台子线程没有启动原文时从原生历史补回任务", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "background-empty" });
  const snapshot = () => store.snapshot(sessionId);
  await vi.waitFor(() => expect(snapshot().entities.at(-1)).toMatchObject({ status: "completed" }));
  f.children[0]!.send("command");
  f.children[0]!.send("child");
  await vi.waitFor(() => expect(snapshot().items.find(i => i.type === "subagent")).toMatchObject({
    status: "completed", task: "real task", result: "child result",
  }));
});

it("回复时单独停止 Codex 后台命令，子任务仍能打开，重复停止成功", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const jobs = () => store.session(sessionId).backgroundTasks;
  await call({ type: "SendTurn", sessionId, text: "background" });
  await vi.waitFor(() => expect(jobs()).toMatchObject([
    { kind: "command", stoppable: true, command: "sleep 3" },
    { kind: "subagent", name: "Check", childSessionId: expect.any(String) },
  ]));
  const [command, child] = jobs()!;
  await call({ type: "SendTurn", sessionId, text: "wait" });
  await vi.waitFor(() => expect(f.requests("turn/start")).toHaveLength(2));
  for (let i = 0; i < 2; i++) await call({ type: "StopBackgroundTask", sessionId, taskId: command!.id });
  expect(f.requests("thread/backgroundTerminals/terminate")).toMatchObject([{ params: { processId: "391" } }]);
  expect(f.requests("turn/interrupt")).toHaveLength(0);
  expect(jobs()).toEqual([child]);
  expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "running" });
});

it("只中断指定后台子线程，终端仍在运行", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "background" });
  await vi.waitFor(() => expect(store.session(sessionId).backgroundTasks).toHaveLength(2));
  await call({ type: "StopBackgroundTask", sessionId, taskId: "child" });
  await vi.waitFor(() => expect(store.session(sessionId).backgroundTasks).toMatchObject([{ kind: "command" }]));
  expect(f.requests("turn/interrupt")).toMatchObject([{ params: { threadId: "child", turnId: "sub" } }]);
  expect(f.requests("thread/backgroundTerminals/terminate")).toHaveLength(0);
});

it("Codex 后台命令和子线程跨轮各自收尾，不误取消或重复开轮", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "background" });
  const snapshot = () => store.snapshot(sessionId);
  await vi.waitFor(() => expect(snapshot().entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(store.session(sessionId).background).toBe(true);
  expect(snapshot().items.filter(i => i.type === "subagent")).toMatchObject([{ status: "running" }]);
  const command = () => snapshot().items.find(i => i.type === "tool");
  expect(command()?.status).toBe("running");
  await call({ type: "SendTurn", sessionId, text: "wait" });
  await vi.waitFor(() => expect(f.requests("turn/start")).toHaveLength(2));
  await expect(call({ type: "UpdateSession", sessionId, archived: true, stopBackground: true }))
    .rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  f.children[0]!.send("command");
  await vi.waitFor(() => expect(command()).toMatchObject({ status: "completed", output: "late", exitCode: 0 }));
  expect(store.session(sessionId).background).toBe(true);
  f.children[0]!.send("child");
  await vi.waitFor(() => expect(snapshot().items.filter(i => i.type === "subagent")).toMatchObject([
    { status: "completed", result: "child result", durationMs: 8100, toolCount: 0 },
  ]));
  expect(store.session(sessionId).background).toBeUndefined();
  expect(snapshot().entities.at(-1)).toMatchObject({ status: "running" });
});

it("Codex 审批过的后台命令没有进程标识也要确认归档，结束后正常收尾", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "approved-background" });
  const snapshot = () => store.snapshot(sessionId);
  const archive = { type: "UpdateSession", sessionId, archived: true } as const;
  const approval = await vi.waitFor(() => {
    const item = snapshot().items.find(i => i.type === "approval");
    expect(item).toBeDefined();
    return item!;
  });
  await expect(call({ ...archive, stopBackground: true })).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await call({ type: "DecideApproval", sessionId, approvalId: approval.id, decision: "allowOnce" });
  await vi.waitFor(() => expect(snapshot().entities.at(-1)).toMatchObject({ status: "completed" }));
  await expect(call(archive)).rejects.toMatchObject({ detail: { code: "BackgroundRunning" } });
  expect(store.session(sessionId).backgroundTasks).toMatchObject([{ stoppable: false }]);
  f.children[0]!.send("done");
  await vi.waitFor(() => expect(snapshot().items.find(i => i.type === "tool")?.status).toBe("completed"));
  await expect(call(archive)).resolves.toMatchObject({ archived: true });
});

it("Codex 归档先确认后台命令和子线程，移除项目仍被阻止", async () => {
  const f = fixture();
  const { create, call, store, core } = testCore(f.driver, f.input.project);
  const { id: sessionId, projectId } = await create();
  await call({ type: "SendTurn", sessionId, text: "background" });
  await vi.waitFor(() => expect(store.session(sessionId).background).toBe(true));
  const archive = { type: "UpdateSession", sessionId, archived: true } as const;
  await expect(core.removeProject(projectId)).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await expect(call(archive)).rejects.toMatchObject({ detail: { code: "BackgroundRunning", sessionId } });
  const child = store.snapshot(sessionId).items.find(i => i.type === "subagent")!;
  await expect(call({ ...archive, stopBackground: true })).resolves.toMatchObject({ archived: true });
  expect(store.snapshot(sessionId).items.filter(i => i.type === "tool" || i.type === "subagent"))
    .toMatchObject([{ status: "cancelled" }, { status: "cancelled" }]);
  expect(store.snapshot(child.childSessionId).entities.at(-1)).toMatchObject({ status: "cancelled" });
  expect(store.session(sessionId).background).toBeUndefined();
});

it("Codex 空闲时进程断开，收起后台标记并结束未交回的命令和子任务", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "background" });
  await vi.waitFor(() => expect(store.session(sessionId).background).toBe(true));
  f.children[0]!.kill("SIGKILL");
  await vi.waitFor(() => expect(store.session(sessionId).background).toBeUndefined());
  expect(store.session(sessionId).backgroundTasks).toBeUndefined();
  expect(store.snapshot(sessionId).items.map(item => item.status)).not.toContain("running");
});

it("Codex 紧接主回复的原生续写记为新一轮，不发第二次输入", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "wake" });
  const snapshot = () => store.snapshot(sessionId);
  await vi.waitFor(() => expect(snapshot().items.filter(i => i.type === "agentMessage").map(i => i.text))
    .toEqual(["primary", "resumed"]));
  expect(snapshot().entities.filter(i => i.type === "Turn")).toMatchObject([{ status: "completed" }, { status: "completed" }]);
  expect(snapshot().items.filter(i => i.type === "userMessage")).toHaveLength(1);
  expect(f.requests("turn/start")).toHaveLength(1);
});

it("两个原生子线程独立消费同名事件，wait 不重复建卡，回读缺失的终稿", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "subagents" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  const cards = store.snapshot(sessionId).items.filter(item => item.type === "subagent");
  expect(cards).toMatchObject([
    { status: "completed", task: "Check all lines\nwithout summarizing", result: "first result\nraw" },
    { status: "completed", result: "second result from history" },
  ]);
  await vi.waitFor(() => expect(f.requests("thread/read")).toMatchObject([
    { params: { threadId: "second", includeTurns: true } },
    { params: { threadId: store.lastRun(sessionId).nativeSessionId, includeTurns: false } },
  ]));
  for (const [index, card] of cards.entries()) {
    const child = store.snapshot(card.childSessionId);
    expect(card.toolCount).toBe(1);
    const id = index === 0 ? "first" : "second";
    expect(child.entities[1]).toMatchObject({ nativeSessionId: id, status: "completed" });
    expect(child.items.find(item => item.type === "tool")).toMatchObject({ output: id + "\n", exitCode: 0 });
    for (const command of [
      { type: "SendTurn", text: "forbidden" }, { type: "SteerTurn", text: "forbidden", turnId: "id" },
      { type: "CancelTurn", turnId: "id" }, { type: "Handoff", toRuntimeId: "other" },
    ] as const) {
      await expect(call({ ...command, sessionId: child.sessionId })).rejects.toMatchObject({ detail: { code: "ReadOnlySession" } });
    }
  }
});

it.each([
  ["auto", { type: "workspaceWrite", networkAccess: false, writableRoots: ["/repo"] }],
  ["approval-required", { type: "readOnly" }],
  ["full-access", { type: "dangerFullAccess" }],
] as const)("Codex 首轮就把额外可写目录并入 %s 的沙盒，只影响可写工作区档", async (permissionMode, sandboxPolicy) => {
  const f = fixture();
  const session = await f.driver.startSession({ ...f.input, additionalDirectories: ["/repo"], session: { ...f.input.session, config: { permissionMode } } });
  onTestFinished(() => session.close());
  await run(session, "one").events;
  await run(session, "two").events;
  for (const { params } of f.requests("turn/start")) expect(params).toMatchObject({ sandboxPolicy });
  if (permissionMode !== "auto") expect(JSON.stringify(f.requests("turn/start"))).not.toContain("/repo");
});

it.each([[undefined, false], [{ network_access: true }, true]])("Codex 自动档能不能联网沿用用户的配置 %o，更新和发送都带上", async (sandbox_workspace_write, networkAccess) => {
  vi.stubEnv("CODEX_TEST_CONFIG", JSON.stringify({ sandbox_workspace_write }));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const f = fixture();
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  await session.configure!({ permissionMode: "auto" }, new AbortController().signal);
  await run(session, "one").events;
  for (const method of ["thread/settings/update", "turn/start"]) {
    expect(f.requests(method)).toMatchObject([{ params: { sandboxPolicy: { type: "workspaceWrite", networkAccess } } }]);
  }
});

it("一次请求包含选项、自填与密文，原生端收到原文，回显不写入日志", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "secret" });
  const pending = () => store.snapshot(sessionId).items.find(item => item.type === "question" && item.status === "pending");
  const answer = async (text: string, selected: string[]) => {
    const question = await vi.waitFor(() => {
      expect(pending()).toBeDefined();
      return pending()!;
    });
    await call({ type: "AnswerQuestion", sessionId, questionId: question.id, answer: { text, selected } });
  };
  await answer("more", ["1"]);
  const value = "sentinel-" + randomUUID();
  await answer(value, []);
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  expect(f.replies()).toEqual([{ answers: { file: { answers: ["One", "more"] }, password: { answers: [value] } } }]);
  expect(JSON.stringify(store.events(sessionId, 0, store.highWater(sessionId)))).not.toContain(value);
});

it("serverRequest/resolved 使待审批原子失效，不代答", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "expired" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).items.find(item => item.type === "approval"))
    .toMatchObject({ status: "expired", options: ["allowOnce", "deny"] }));
  expect(f.replies()).toEqual([]);
});
it("Codex 的启动与续接只覆盖目标线程的 mcp_servers，同进程普通线程保持零注入", async () => {
  const f = fixture();
  const tenon = { command: "/node", args: ["tenon", "mcp"], env: { TENON_HOME: f.input.project.path } };
  const input = { ...f.input, mcpServers: { tenon } };
  const one = await f.driver.startSession(input);
  const two = await f.driver.startSession(f.input);
  await one.close();
  const three = await f.driver.resumeSession!(input, one.nativeSessionId);
  await vi.waitFor(() => expect(f.requests("thread/resume")).toHaveLength(1));
  const overrides = { config: { mcp_servers: { tenon } } };
  expect(f.requests("thread/start")[0]?.params).toMatchObject(overrides);
  expect(f.requests("thread/start")[1]?.params).not.toHaveProperty("config");
  expect(f.requests("thread/resume")[0]?.params).toMatchObject(overrides);
  expect(f.requests("thread/start")[0]?.params?.config).toEqual(overrides.config);
  const main = await f.driver.startSession({ ...input, session: { ...input.session, plugins: [{ pluginId: "super-agent" }] } });
  await main.close();
  expect(f.requests("thread/start").at(-1)?.params?.config).toEqual(overrides.config);
  await (await f.driver.startSession({ ...input, tenonTools: ["submit_result", "memory_item", "task"] })).close();
  expect(f.requests("thread/start").at(-1)?.params?.config).toEqual({
    mcp_servers: { tenon: { ...tenon, tools: { submit_result: { approval_mode: "approve" }, task: { approval_mode: "approve" } } } },
  });
  const topic = { ...input, mcpServers: { tenon, other: tenon }, tenonTools: ["ask_questions", "submit_topic"] };
  await (await f.driver.startSession({ ...topic, tenonTools: ["ask_questions"] })).close();
  expect(f.requests("thread/start").at(-1)?.params?.config).toEqual({
    mcp_servers: { tenon: { ...tenon, tools: { ask_questions: { approval_mode: "approve" } } }, other: tenon },
    "tools.experimental_request_user_input.enabled": false, "features.default_mode_request_user_input": false,
  });
  const native = await f.driver.startSession(topic);
  await native.close();
  await (await f.driver.resumeSession!({ ...input, mcpServers: topic.mcpServers, tenonTools: topic.tenonTools }, native.nativeSessionId)).close();
  const tools = { ask_questions: { approval_mode: "approve" }, submit_topic: { approval_mode: "approve" } };
  for (const method of ["thread/start", "thread/resume"]) {
    expect(f.requests(method).at(-1)?.params?.config).toEqual({ mcp_servers: { tenon: { ...tenon, tools }, other: tenon },
      "tools.experimental_request_user_input.enabled": false, "features.default_mode_request_user_input": false });
  }
  await three.close();
  await two.close();
});

it("Codex 用 account/read 核实未登录，不刷新凭据，不从空模型目录推断认证", async () => {
  const f = fixture();
  const { registry, runtime } = testCore(f.driver);
  const request = AppServer.prototype.request;
  const spy = vi.spyOn(AppServer.prototype, "request").mockImplementation(async function (this: AppServer, ...args) {
    if (args[0] === "account/read") return { account: null, requiresOpenaiAuth: true };
    return request.apply(this, args);
  });
  onTestFinished(() => spy.mockRestore());
  expect(await registry.discover(runtime.id)).toMatchObject({ discoveryStatus: "not-logged-in", models: [], cliVersion: "0.177.4" });
  expect(f.requests("model/list")).toHaveLength(0);
  expect(spy.mock.calls.find(args => args[0] === "account/read")?.[1]).toEqual({ refreshToken: false });
});

it("Codex 冷启动的账号路由等待纳入整次探测，独立能力查询不被阻塞，首个会话沿用已就绪进程", async () => {
  const f = fixture();
  const { registry, runtime, create } = testCore(f.driver, f.input.project);
  const write = AppServer.prototype.write;
  const account = Promise.withResolvers<() => void>();
  const spy = vi.spyOn(AppServer.prototype, "write").mockImplementation(function (this: AppServer, frame) {
    if (frame.method === "account/read") account.resolve(() => write.call(this, frame));
    else write.call(this, frame);
  });
  onTestFinished(() => { spy.mockRestore(); vi.useRealTimers(); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const discovery = registry.discover(runtime.id);
  const release = await account.promise;
  // codex-cli 0.177.4 的 workspaceRoutingReady 可以晚于初始化响应 9 秒。
  await vi.advanceTimersByTimeAsync(9_000);
  const methods = spy.mock.calls.map(([frame]) => frame.method);
  release();
  spy.mockRestore();
  vi.useRealTimers();
  expect(await discovery).toMatchObject({ discoveryStatus: "ready" });
  expect(methods).toEqual(expect.arrayContaining(["configRequirements/read", "collaborationMode/list"]));
  await create();
  expect(f.children).toHaveLength(1);
  expect(f.requests("account/read")).toHaveLength(1);
  await vi.waitFor(() => expect(f.requests("thread/start")).toHaveLength(1));
  expect(await registry.discover(runtime.id, true)).toMatchObject({ discoveryStatus: "ready" });
  expect(f.children).toHaveLength(2);
  expect(f.children[0]!.exitCode).toBeNull();
  // 刷新留下的就绪进程交给下一个会话。
  expect(f.children[1]!.exitCode).toBeNull();
  await create();
  expect(f.children).toHaveLength(2);
});

it("Codex 刷新和 daemon 关闭都会释放尚未接手会话的探测进程", async () => {
  const f = fixture();
  const { registry, runtime, core } = testCore(f.driver);
  await registry.discover(runtime.id);
  expect(f.children[0]!.exitCode).toBeNull();
  await registry.discover(runtime.id, true);
  expect(f.children[0]!.exitCode).toBe(0);
  expect(f.children[1]!.exitCode).toBeNull();
  await core.close();
  await vi.waitFor(() => expect(f.children[1]!.exitCode).toBe(0));
});

it("Codex 后台探测和额度查询的环境不会进入会话进程", async () => {
  // Codex 当前没有禁用自动更新的变量，用标记验证进程边界。
  const env = vi.spyOn(discovery, "probeEnv").mockReturnValue({ TENON_TEST_PROBE: "1" });
  onTestFinished(() => env.mockRestore());
  const f = fixture();
  await f.driver.discover!(f.input.signal);
  const first = await f.driver.startSession(f.input);
  await f.driver.refreshQuota!(f.input.signal);
  const second = await f.driver.startSession(f.input);
  expect(f.envs.map(env => env?.TENON_TEST_PROBE === "1")).toEqual([true, false, true, false]);
  await first.close();
  await second.close();
});

it("Codex 账号级稀疏通知不需要 threadId，原生查询独立返回窗口", async () => {
  const f = fixture();
  const reportQuota = vi.fn();
  const session = await f.driver.startSession({ ...f.input, reportQuota });
  onTestFinished(() => session.close());
  await run(session, "quota").events;
  expect(reportQuota).toHaveBeenCalledWith([expect.objectContaining({ source: "response", id: "codex:primary", usedRatio: 0 })]);
  expect(await f.driver.refreshQuota!(new AbortController().signal)).toMatchObject([
    { source: "query", id: "codex:secondary", usedRatio: 0.5 },
  ]);
});

it("Codex 原生重试只写同轮 notice，结构化失败类别和恢复时间保留到快照", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "retries" });
  const events = () => store.events(sessionId, 0, store.highWater(sessionId));
  await vi.waitFor(() => expect(events().at(-1)).toMatchObject({ type: "TurnEnded", status: "completed" }));
  const notices = events().filter(e => e.type === "ItemAdded" && e.item.type === "notice");
  expect(notices).toHaveLength(2);
  expect(f.requests("turn/start")).toHaveLength(1);
  await call({ type: "SendTurn", sessionId, text: "quota-error" });
  const error = { kind: "quota_exhausted", retryAt: 500000 };
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "failed", error }));
  expect(events().filter(e => e.type === "TurnEnded")).toMatchObject([{ status: "completed" }, { status: "failed", error }]);
  expect(store.snapshot(sessionId).items.filter(i => i.type === "error")).toHaveLength(1);
  expect(f.requests("turn/start")).toHaveLength(2);
});

it("一次 MCP 表单一份回调，非法回答不消耗请求，零、false、空串和多选原样交付", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver);
  const { id: sessionId } = await create();
  await call({ type: "SetUnattended", sessionId, enabled: true });
  await call({ type: "SendTurn", sessionId, text: "mcp-form" });
  const pending = await vi.waitFor(() => {
    const question = store.snapshot(sessionId).items.find(i => i.type === "question");
    if (!question) throw new Error("waiting");
    return question;
  });
  expect(pending).toMatchObject({ status: "pending", secret: false, multiSelect: false, allowFreeText: false,
    elicitation: { type: "form", serverName: "reports", fields: {
      format: { kind: "select", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] },
      count: { kind: "integer", required: true, minimum: 0, maximum: 5 }, parts: { kind: "multiSelect", minItems: 1 },
    } } });
  const content = { count: 0, share: false, title: "", parts: ["y", "x"], email: "a@example.org", format: "b" };
  const submit = (mcpContent?: Record<string, string | number | boolean | string[]>, selected = ["accept"]) =>
    call({ type: "AnswerQuestion", sessionId, questionId: pending.id, answer: { text: "", selected, mcpContent } });
  for (const data of [undefined, {}, { ...content, count: 1.2 }, { ...content, count: 6 }, { ...content, parts: ["x", "x"] },
    { ...content, share: "false" }, { ...content, title: "🦊🦊" }, { ...content, format: "B" },
    { ...content, email: "oops" }, { ...content, unknown: 0 }]) {
    await expect(submit(data)).rejects.toMatchObject({ detail: { code: "InvalidAnswer" } });
  }
  await expect(submit(content, ["decline"])).rejects.toMatchObject({ detail: { code: "InvalidAnswer" } });
  expect(f.replies()).toEqual([]);
  await submit(content);
  await expect(submit(content)).rejects.toMatchObject({ detail: { code: "NotPending" } });
  await vi.waitFor(() => expect(f.replies()).toEqual([{ action: "accept", content }]));
  expect(store.snapshot(sessionId).items.filter(i => i.type === "question")).toMatchObject([
    { status: "answered", answer: { mcpContent: content } },
  ]);
});

it("无人值守下带展示名和标题的普通空表单仍等用户提交", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver);
  const { id: sessionId } = await create();
  await call({ type: "SetUnattended", sessionId, enabled: true });
  await call({ type: "SendTurn", sessionId, text: "mcp-empty" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).items.at(-1)).toMatchObject({
    type: "question", status: "pending", elicitation: { type: "form", fields: {} },
  }));
  expect(f.replies()).toEqual([]);
  const questionId = store.snapshot(sessionId).items.at(-1)!.id;
  await call({ type: "AnswerQuestion", sessionId, questionId, answer: { selected: ["accept"], text: "", mcpContent: {} } });
  await vi.waitFor(() => expect(f.replies()).toEqual([{ action: "accept", content: {} }]));
});

it("MCP URL 等人确认，不携带 content，不能用无人值守放行或在后台打开", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver);
  const { id: sessionId } = await create();
  await call({ type: "SetUnattended", sessionId, enabled: true });
  await call({ type: "SendTurn", sessionId, text: "mcp-url" });
  await vi.waitFor(() => expect(store.snapshot(sessionId).items.at(-1)).toMatchObject({ type: "question", status: "pending",
    elicitation: { type: "url", serverName: "auth", url: "https://example.org/confirm" } }));
  expect(f.replies()).toEqual([]);
  const questionId = store.snapshot(sessionId).items.at(-1)!.id;
  await call({ type: "AnswerQuestion", sessionId, questionId, answer: { selected: ["accept"], text: "" } });
  await vi.waitFor(() => expect(f.replies()).toEqual([{ action: "accept" }]));
});

it.each(["mcp-permission", "mcp-tool"])("只有额外授权 %s 可由无人值守代批，按原生范围回传", async text => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver);
  const { id: sessionId } = await create();
  await call({ type: "SetUnattended", sessionId, enabled: true });
  await call({ type: "SendTurn", sessionId, text });
  const grant = text === "mcp-permission";
  await vi.waitFor(() => expect(f.replies()).toEqual([
    grant ? { permissions: { network: { enabled: true } }, scope: "turn" } : { action: "accept", content: {} },
  ]));
  expect(store.snapshot(sessionId).items.find(i => i.type === "approval")).toMatchObject({
    decidedBy: "unattended", decision: "allowOnce", mcpServerName: grant ? "tools" : "files",
  });
});

it("无法表示的必填类型报告 UnsupportedElicitation 并拒绝，不自动提交空表单", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "mcp-invalid" });
  await vi.waitFor(() => expect(f.replies()).toEqual([{ action: "decline" }]));
  expect(store.snapshot(sessionId).items.find(i => i.type === "error")).toMatchObject({
    message: expect.stringContaining("UnsupportedElicitation"),
  });
});

it("Codex 预读轮次并按 lastTurnId 包含式截断，拒绝新线程越过指定轮次", async () => {
  const f = fixture();
  const fork = (nativeSessionId: string, boundaryId = "same") =>
    f.driver.forkSession!(f.input, { nativeSessionId, boundaryId, latest: false });
  expect(await fork("old", "missing")).toBeUndefined();
  expect(f.requests("thread/fork")).toHaveLength(0);
  const copy = await fork("old");
  expect(copy?.nativeSessionId).toBeTruthy();
  expect(copy?.nativeSessionId).not.toBe("old");
  expect(f.requests("thread/fork")).toMatchObject([{ params: { cwd: f.input.project.path, threadId: "old",
    lastTurnId: "same", deferGoalContinuation: true } }]);
  const forkPoint = vi.fn();
  await run(copy!, "go", { forkPoint }).events;
  expect(forkPoint).toHaveBeenCalledWith(expect.any(String));
  await copy!.close();
  await expect(fork("wrong")).rejects.toThrow(/boundary/);
  await expect(fork("failed")).rejects.toThrow(/fork unavailable/);
  expect(f.requests("thread/start")).toHaveLength(0);
});

it("Codex 首条输入和引导附带本地图片", async () => {
  const f = fixture();
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  const images = [{ path: "/data/a.png", mimeType: "image/png" }];
  const { turn, events } = run(session, "wait", {}, images);
  await f.whenRunning();
  await session.steerTurn!(turn.id, "more", f.input.signal, images);
  await events;
  for (const [method, text] of [["turn/start", "wait"], ["turn/steer", "more"]] as const) {
    expect(f.requests(method)[0]!.params!.input).toEqual([
      { type: "text", text, text_elements: [] }, { type: "localImage", path: "/data/a.png" },
    ]);
  }
});

it("Codex 新建和续接都带说明，保留用户自己的 developer_instructions，没有说明时不覆盖", async () => {
  const f = fixture();
  const first = await f.driver.startSession({ ...f.input, instructions: "Tenon rules" });
  await first.close();
  const next = await f.driver.resumeSession!({ ...f.input, instructions: "Tenon rules" }, first.nativeSessionId);
  await next.close();
  const plain = await f.driver.startSession(f.input);
  await plain.close();
  const developerInstructions = "User rule.\n\nTenon rules";
  expect(f.requests("thread/start")[0]!.params).toMatchObject({ developerInstructions });
  expect(f.requests("thread/resume")[0]!.params).toMatchObject({ developerInstructions });
  expect(f.requests("thread/start")[1]!.params).not.toHaveProperty("developerInstructions");
  expect(f.requests("config/read").map(r => r.params)).toEqual(
    Array(3).fill({ cwd: f.input.project.path, includeLayers: false }));
});

it("列出 Codex 原生命令和启用的技能，同名技能带上路径", async () => {
  const f = fixture();
  expect(await f.driver.listCommands!("/work", f.input.signal)).toEqual([
    { source: "runtime", name: "compact", text: "/compact" },
    { source: "runtime", name: "review", text: "/review", argumentHint: "[instructions]" },
    { source: "skill", name: "docs", text: "$docs", description: "Write docs" },
    { source: "skill", name: "same", text: "[$same](/a/same/SKILL.md)", description: "Repo" },
    { source: "skill", name: "same", text: "[$same](/b/same/SKILL.md)", description: "User" },
  ]);
  expect(f.requests("skills/list")[0]!.params).toEqual({ cwds: ["/work"] });
  expect(f.requests("thread/start")).toEqual([]);
});

it("Codex 原生压缩可中断，参数和附件不会被丢弃或当成普通消息发给模型", async () => {
  const f = fixture();
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  const threadId = session.nativeSessionId;
  const accepted = vi.fn();
  const { turn, events } = run(session, "/compact ", { inputAccepted: accepted });
  await vi.waitFor(() => expect(accepted).toHaveBeenCalledWith(true));
  expect(f.requests("thread/compact/start").map(r => r.params)).toEqual([{ threadId }]);
  await session.cancelTurn(turn.id, f.input.signal);
  expect((await events).at(-1)).toMatchObject({ type: "TurnEnded", status: "cancelled" });
  expect(f.requests("turn/interrupt")[0]?.params).toEqual({ threadId, turnId: "compact-turn" });
  expect((await run(session, "/compact keep names").events).at(-1)).toMatchObject({ status: "failed" });
  expect((await run(session, "/compact", {}, [{ path: "/photo.png", mimeType: "image/png" }]).events).at(-1)).toMatchObject({ status: "failed" });
  expect(f.requests("thread/compact/start")).toHaveLength(1);
  expect(f.requests("turn/start")).toHaveLength(0);
  expect((await run(session, "/compact-notes").events).at(-1)).toMatchObject({ status: "completed", finalText: "/compact-notes" });
});

it("Codex 拒绝压缩时结束本轮，不重发成聊天消息，下一轮可继续", async () => {
  const f = fixture();
  const session = await f.driver.resumeSession!(f.input, "refuse-compact");
  onTestFinished(() => session.close());
  const accepted = vi.fn();
  const events = await run(session, "/compact", { inputAccepted: accepted }).events;
  expect(events.at(-1)).toMatchObject({ status: "failed", reason: expect.stringContaining("Compact refused") });
  expect(accepted).toHaveBeenCalledWith(false);
  expect(f.requests("turn/start")).toHaveLength(0);
  expect((await run(session, "正常消息").events).at(-1)).toMatchObject({ status: "completed" });
});

it("Codex /review 在当前线程审查未提交改动或自定义要求", async () => {
  const f = fixture();
  const session = await f.driver.startSession(f.input);
  onTestFinished(() => session.close());
  const threadId = session.nativeSessionId;
  for (const text of ["/review", "/review 检查导入"]) {
    const events = await run(session, text).events;
    expect(events.at(-1)).toMatchObject({ status: "completed", finalText: "Review complete" });
    expect(events.filter(e => e.type === "ItemAdded" && e.item.type === "agentMessage")).toHaveLength(1);
  }
  expect(f.requests("review/start").map(r => r.params)).toEqual([
    { threadId, delivery: "inline", target: { type: "uncommittedChanges" } },
    { threadId, delivery: "inline", target: { type: "custom", instructions: "检查导入" } },
  ]);
  expect(f.requests("turn/start")).toHaveLength(0);
});

it("会话开着时切换工具，先等旧进程释放线程再续接", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const send = async (text: string) => {
    await call({ type: "SendTurn", sessionId, text });
    await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ type: "Turn", text, status: "completed" }));
  };
  await send("one");
  const { nativeSessionId } = store.lastRun(sessionId);
  await call({ type: "SetDelegationTools", sessionId, enabled: true });
  expect(f.children.map(child => child.exitCode)).toEqual([0, null]);
  expect(store.lastRun(sessionId)).toMatchObject({ nativeSessionId, status: "running" });
  await send("two");
  expect(f.requests("thread/resume")).toMatchObject([{ params: { threadId: nativeSessionId, config: { mcp_servers: {} } } }]);
});

it("切换时新进程续接失败，会话仍可用，下一条消息自动重连", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const done = (text: string) => vi.waitFor(() =>
    expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ type: "Turn", text, status: "completed" }));
  await call({ type: "SendTurn", sessionId, text: "one" });
  await done("one");
  const { nativeSessionId } = store.lastRun(sessionId);
  const marker = join(f.input.project.path, "fail-resume");
  writeFileSync(marker, "");
  await expect(call({ type: "SetDelegationTools", sessionId, enabled: true })).rejects.toMatchObject({ detail: { code: "CodexResumeFailed" } });
  rmSync(marker);
  await call({ type: "SendTurn", sessionId, text: "two" });
  await done("two");
  expect(store.lastRun(sessionId).nativeSessionId).toBe(nativeSessionId);
});

it("归档空闲会话时退出它的进程，再发消息按原生 ID 续接", async () => {
  const f = fixture();
  const { create, call, store } = testCore(f.driver, f.input.project);
  const { id: sessionId } = await create();
  const send = async (text: string) => {
    await call({ type: "SendTurn", sessionId, text });
    await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ type: "Turn", text, status: "completed" }));
  };
  await send("one");
  const { nativeSessionId } = store.lastRun(sessionId);
  await call({ type: "UpdateSession", sessionId, archived: true });
  expect(f.children.map(child => child.exitCode)).toEqual([0]);
  expect(store.lastRun(sessionId).status).toBe("completed");
  expect(store.session(sessionId).archived).toBe(true);
  await send("two");
  expect(f.requests("thread/resume")).toMatchObject([{ params: { threadId: nativeSessionId } }]);
  expect(store.session(sessionId).archived).toBeUndefined();
});
