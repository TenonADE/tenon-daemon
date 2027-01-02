import { join } from "node:path";
import type { Session } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { call as invoke } from "../src/mcp/server.js";
import { tenonGuide } from "../src/mcp/guide.js";
import { agentEvent } from "../src/core/history.js";
import { basePrompt, guidePrompt, resultPrompt } from "../src/core/instructions.js";
import { approvalPrompt } from "../src/mcp/tools.js";
import { baseInstructions } from "../src/paths.js";
import { inspect } from "../src/plugins/install.js";
import type { NativeFork, OpenSession } from "../src/runtime/driver.js";
import { launch, phone } from "./socket.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { sessionProbe, tempHome, testCore, testProject } from "./helpers.js";

const base = `You are running in Tenon, a desktop app that runs coding agents on the user's computers.
- Content in <tenon-event> comes from Tenon or another session, not the user. Its reminder says who sent it and what to do with it.\n${guidePrompt}`;
const delegation = "\n- For work on other computers, such as servers and build machines, connect over SSH yourself. They do not need Tenon.\n- Use Tenon delegation only when the user asks for another agent, or explicitly asks to hand work to Tenon on another computer. Otherwise use your native subagents.";
const probe = "Use probe_echo to echo text.";
const note = (...texts: string[]) => `<tenon-event kind="instructions">\n${texts.join("\n\n")}\n</tenon-event>\n`;

function setup(system: boolean, project = testProject(), db?: string, driver = new FakeRuntime()) {
  driver.systemInstructions = system;
  const start = vi.spyOn(driver, "startSession");
  const resume = vi.spyOn(driver, "resumeSession");
  const c = testCore(driver, project, db, true);
  const config = join(project.path, "config.json");
  const create = async (delegationTools = false, extra: object = {}) => {
    const session = await c.call({ type: "CreateSession", runtimeId: c.runtime.id, projectId: project.id, delegationTools, ...extra });
    return (session as Session).id;
  };
  const settled = (id: string) => vi.waitFor(() => expect(c.core.runs.live.get(id)?.active).toBeUndefined());
  const send = async (sessionId: string, ...texts: string[]) => {
    for (const text of texts) {
      await c.call({ type: "SendTurn", sessionId, text });
      await settled(sessionId);
    }
  };
  const prompts = async (sessionId: string) => {
    const result = await c.call({ type: "GetSessionInjections", sessionId });
    if (result.type !== "SessionInjections") throw new Error();
    expect(result.totalEstimatedTokens).toBe(result.items.reduce((sum, i) => sum + i.estimatedTokens, 0));
    return result.items.filter(i => i.kind === "prompt").map(i => [i.source, i.name, i.estimatedTokens]);
  };
  const install = async () => {
    const path = sessionProbe();
    const { digest } = await inspect(path, new AbortController().signal);
    await c.core.plugins.install({ type: "InstallPlugin", path, digest }, new AbortController().signal);
    await c.core.plugins.setEnabled({ type: "SetPluginEnabled", pluginId: "probe", enabled: true });
  };
  return { ...c, driver, start, resume, config, project, create, send, settled, prompts, install, texts: () => driver.turns.map(t => t.text) };
}

it("系统提示按有无委派工具取基础说明，用户消息保持原文，注入量逐层列出", async () => {
  const c = setup(true);
  const plain = await c.create();
  const tools = await c.create(true);
  expect(guidePrompt).toContain("charts, comparisons, metrics, quota usage, choices and short forms directly in replies");
  expect(c.start.mock.calls.map(([input]) => input.instructions)).toEqual([base, base + delegation + "\n\n" + approvalPrompt]);
  await c.send(plain, "one", "two");
  expect(c.texts()).toEqual(["one", "two"]);
  expect(await c.prompts(plain)).toEqual([["tenon", "base", Math.ceil(base.length / 4)]]);
  expect(await c.prompts(tools)).toEqual([["tenon", "base", Math.ceil((base + delegation).length / 4)], ["tenon", "agentApproval", 46]]);
});

it("重启续接沿用原来的内容，新会话按当时的设置取", async () => {
  const project = testProject(), db = join(project.path, "test.db");
  const a = setup(true, project, db);
  const id = await a.create();
  await a.send(id, "one");
  await a.core.close();
  const b = setup(true, project, db, a.driver);
  baseInstructions(b.config, false);
  expect(await b.prompts(id)).toEqual([["tenon", "base", expect.any(Number)]]);
  await b.send(id, "two");
  expect(b.resume.mock.lastCall![0].instructions).toBe(base);
  expect(b.texts()).toEqual(["one", "two"]);
  const fresh = await b.create();
  expect(b.start.mock.lastCall![0].instructions).toBeUndefined();
  await b.send(fresh, "three");
  expect(await b.prompts(fresh)).toEqual([]);
  expect(b.texts().at(-1)).toBe("three");
});

it("没有系统提示入口时随首条消息发送，重启不重复，每次压缩后只补发一次", async () => {
  const project = testProject(), db = join(project.path, "test.db");
  const a = setup(false, project, db);
  const id = await a.create();
  expect(a.start.mock.lastCall![0].instructions).toBeUndefined();
  await a.send(id, "one", "two");
  await a.core.close();
  const b = setup(false, project, db, a.driver);
  await b.send(id, "three", "compact", "/status", "four", "five");
  expect(b.texts()).toEqual([note(base) + "one", "two", "three", "compact", "/status", note(base) + "four", "five"]);
  expect(b.store.snapshot(id).items.filter(i => i.type === "userMessage").map(i => i.text))
    .toEqual(["one", "two", "three", "compact", "/status", "four", "five"]);
});

it("会话中途新增的层随下一条消息补一次，系统提示不变，压缩后只补这一层", async () => {
  const c = setup(true);
  await c.install();
  await c.call({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  const id = await c.create(true);
  await c.send(id, "one");
  await c.call({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: false });
  await c.call({ type: "SetSessionPlugins", sessionId: id, plugins: [{ pluginId: "probe" }] });
  expect(c.resume.mock.lastCall![0].instructions).toBe(base + delegation);
  await c.send(id, "two", "three", "compact", "four", "five");
  const late = note(approvalPrompt, probe);
  expect(c.texts()).toEqual(["one", late + "two", "three", "compact", late + "four", "five"]);
  expect((await c.prompts(id)).map(([source, name]) => source + "/" + name))
    .toEqual(["tenon/base", "tenon/agentApproval", "plugin:probe/instructions"]);
  await c.create(true, { plugins: [{ pluginId: "probe" }] });
  expect(c.start.mock.lastCall![0].instructions).toBe([base + delegation, approvalPrompt, probe].join("\n\n"));
});

it("系统提示不随压缩重发", async () => {
  const c = setup(true);
  await c.send(await c.create(), "one", "compact", "two");
  expect(c.texts()).toEqual(["one", "compact", "two"]);
});

it.each([true, false])("原生分叉不重复源会话系统提示里的内容，其余重新发送，系统入口 %s", async system => {
  const c = setup(system);
  c.driver.capabilities.fork = true;
  const start = c.driver.startSession.bind(c.driver);
  const fork = vi.fn(async (input: OpenSession, _point: NativeFork) => start(input));
  Object.assign(c.driver, { forkSession: fork });
  const id = await c.create();
  await c.send(id, "one");
  const turn = c.store.snapshot(id).entities.find(e => e.type === "Turn")!;
  c.store.work.savePoint(turn.id, "point");
  await c.call({ type: "SetDelegationTools", sessionId: id, enabled: true });
  const copy = await c.call({ type: "ForkSession", sessionId: id, at: { kind: "turn", id: turn.id } }) as Session;
  expect(copy.forkedFrom?.method).toBe("native");
  await c.send(copy.id, "two", "three");
  const text = [base + delegation, approvalPrompt];
  expect(fork.mock.lastCall![0].instructions).toBe(system ? text.join("\n\n") : undefined);
  // 开启委派后基础说明多了一条，属于改过的层。
  expect(c.texts().slice(-2)).toEqual([note(...text) + "two", "three"]);
});

it("初始化时退回无 MCP 的连接，说明同步去掉委派和指南", async () => {
  const c = setup(true);
  const { RequestError } = await import("../src/core/errors.js");
  c.start.mockRejectedValueOnce(new RequestError({ type: "UnsupportedCapability", runtimeId: c.runtime.id, capability: "sessionMcp" }));
  await c.create(true);
  expect(c.start.mock.calls.map(([input]) => input.instructions)).toEqual([base + delegation + "\n\n" + approvalPrompt, basePrompt(false, false)]);
});

it("Domo 新会话用 Tenon 派独立任务，已有上下文只补一次，未开委派保留基础说明", async () => {
  const c = setup(true);
  const previous = await c.create(true);
  await c.send(previous, "one");
  const scope = c.core.runs.scope.bind(c.core.runs);
  vi.spyOn(c.core.runs, "scope").mockImplementation(session => ({ ...scope(session), coordinator: true }));
  await c.create(true);
  const prompt = c.start.mock.lastCall![0].instructions!;
  expect(prompt).toContain("Tenon's delegate");
  expect(prompt).toContain("When Domo hands off work");
  expect(prompt).toContain("only for brief fact checks");
  expect(prompt).not.toContain("only when the user asks");
  await c.send(previous, "two", "three");
  expect(c.texts()[1]).toContain("Tenon's delegate");
  expect(c.texts()[1]).not.toContain(base);
  expect(c.texts()[2]).toBe("three");
  await c.create(false);
  expect(c.start.mock.lastCall![0].instructions).toBe(base);
});

it.each([false, true])("旧 Domo 续接时清除系统提示里相反的派活规则，保留历史，在首次输入补上新规则，规则是旧版文案：%s", async outdated => {
  const project = testProject(), db = join(project.path, "test.db");
  const a = setup(true, project, db);
  const id = await a.create(true);
  await a.send(id, "one");
  if (outdated) {
    const old = "\n- Use Tenon delegation only when the user asks for another agent or computer. Otherwise use your native subagents.";
    const { nativeSessionId } = a.core.store.lastRun(id), saved = a.core.store.work.instructions(id, nativeSessionId)!;
    for (const item of [...saved.system, ...saved.known]) item.text = item.text.replace(delegation, old);
    a.core.store.work.saveInstructions(id, nativeSessionId, saved);
  }
  await a.core.close();
  const b = setup(true, project, db, a.driver);
  const scope = b.core.runs.scope.bind(b.core.runs);
  vi.spyOn(b.core.runs, "scope").mockImplementation(session => ({ ...scope(session), coordinator: true }));
  await b.send(id, "two", "three");
  const prompt = b.resume.mock.lastCall![0].instructions!;
  expect(prompt).toContain(base);
  expect(prompt).toContain("Tenon's delegate");
  expect(prompt).not.toContain("only when the user asks");
  expect(b.texts()[1]).toContain("Tenon's delegate");
  expect(b.texts()[2]).toBe("three");
});

it.each([true, false])("总管派出的子会话多一层提交说明，系统提示可用：%s", async system => {
  const c = setup(system);
  const scope = c.core.runs.scope.bind(c.core.runs);
  vi.spyOn(c.core.runs, "scope").mockImplementation(session => ({ ...scope(session), coordinator: !session.delegatedFrom }));
  const id = await c.create(true);
  const delegate = async (delegationId: string, notification: "none" | "after_turn") => {
    const child = await c.call({ type: "Delegate", sessionId: id, delegationId, targetRuntimeId: c.runtime.id,
      canDelegate: false, task: delegationId, notification });
    if (child.type !== "Delegation") throw new Error();
    return child.childSessionId!;
  };
  const quiet = await delegate("quiet", "none");
  await c.settled(quiet);
  expect((await c.prompts(quiet)).map(i => i[1])).toEqual(["base"]);
  const child = await delegate("work", "after_turn");
  expect(c.start.mock.lastCall![0].instructions).toBe(system ? base + "\n\n" + resultPrompt : undefined);
  await vi.waitFor(() => expect(c.texts().filter(text => text.includes('kind="result"'))).toHaveLength(1));
  const work = agentEvent("task", { sessionId: id, title: c.store.session(id).title, relation: "parent" }, "work");
  expect(c.texts()).toContain(system ? work : note(base, resultPrompt) + work);
  expect(c.texts().filter(text => text.includes(resultPrompt))).toHaveLength(system ? 0 : 1);
  expect((await c.prompts(child)).map(i => i[1])).toEqual(["base", "submitResult"]);
});

it.each([true, false])("改开关只影响新的原生会话，重新打开后已有会话随下一条消息补上，systemInstructions=%s", async system => {
  const c = setup(system);
  const set = (value: boolean) => c.call({ type: "SetInstructionSettings", base: value });
  expect(await c.call({ type: "GetInstructionSettings" })).toEqual({ type: "InstructionSettings", base: true, questionCards: false });
  const before = await c.create();
  await c.send(before, "one");
  expect(await set(false)).toEqual({ type: "InstructionSettings", base: false, questionCards: false });
  await c.send(before, "two");
  expect(await c.prompts(before)).toHaveLength(1);
  const after = await c.create();
  await c.send(after, "three");
  expect(await c.prompts(after)).toEqual([]);
  await set(true);
  await c.send(after, "four", "five");
  expect(c.texts()).toEqual([system ? "one" : note(base) + "one", "two", "three", note(base) + "four", "five"]);
});

it("旧客户端只读写基础说明，提问卡按电脑保存且不受影响", async () => {
  const { client, files } = await launch();
  const old = await phone(files.socket, { instructionSettings: true, questionBatches: true });
  expect(old.features.questionCards).toBe(false);
  expect(await client.request({ type: "SetInstructionSettings", questionCards: true })).toMatchObject({ base: false, questionCards: true });
  expect(await old.call({ type: "SetInstructionSettings", base: true })).toEqual({ type: "InstructionSettings", base: true });
  expect(await client.request({ type: "GetInstructionSettings" })).toMatchObject({ base: true, questionCards: true });
  await expect(old.call({ type: "SetInstructionSettings", questionCards: false })).rejects.toThrow("PeerUnsupported");
});

it("CLI 查询和修改基础说明开关，默认开启，保留其他配置", async () => {
  const home = tempHome();
  const cli = useCli(home);
  const file = join(home, "config.json");
  expect(await cli("instructions", "status")).toEqual({ base: true });
  await cli("project", "add", home);
  expect(await cli("instructions", "set", "--base", "off")).toEqual({ base: false });
  expect(baseInstructions(file)).toBe(false);
  expect((await cli("project", "list")).projects).toHaveLength(1);
  expect(await cli("instructions", "set", "--base", "on")).toEqual({ base: true });
  await expect(cli("instructions", "set", "--base", "maybe")).rejects.toThrow("Expected on or off");
  onTestFinished(() => { vi.restoreAllMocks(); });
});

it("指南独立于委派和工作台，仅列当前会话工具，基础说明关掉即撤权", async () => {
  const { client, files, driver, runtime } = await launch();
  const started = vi.spyOn(driver, "startSession");
  await client.request({ type: "SetInstructionSettings", base: true });
  const open = async (delegationTools: boolean) => {
    const { id } = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id, delegationTools });
    const mcp = await Client.connect(files.socket, { sessionId: id });
    onTestFinished(() => mcp.close());
    return (topic?: string) => invoke(mcp, id, "tenon_guide", topic ? { topic } : {});
  };
  const plain = await open(false);
  expect(started.mock.lastCall![0].tenonTools).toEqual(["tenon_guide"]);
  expect(await plain()).toEqual({ topics: ["overview", "replies"] });
  const replies = await plain("replies") as { text: string };
  for (const kind of ["stats", "chart", "usage", "compare", "choice", "form"]) expect(replies.text).toContain("```ui " + kind);
  await expect(plain("artifacts")).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  const toggle = { type: "SetPluginEnabled", pluginId: "workbench", enabled: true } as const;
  await client.request(toggle);
  const guide = await open(true);
  expect(await guide()).toEqual({ topics: ["overview", "replies", "artifacts", "todos", "sessions", "delegation"] });
  expect(await guide("artifacts")).toMatchObject({ text: expect.stringContaining("publish_artifact") });
  await client.request({ ...toggle, enabled: false });
  expect(await guide()).toEqual({ topics: ["overview", "replies", "sessions", "delegation"] });
  await client.request({ type: "SetInstructionSettings", base: false });
  await expect(guide()).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  await open(false);
  expect(started.mock.lastCall![0].tenonTools).toBeUndefined();
  expect(started.mock.lastCall![0].mcpServers).toBeUndefined();
});

it("只有回信工具时不教读取其他对话，记忆随内置工具出现", () => {
  const tools = [{ name: "send_message" }];
  const memory = ["memory_list", "memory_search", "memory_item"].map(name => ({ name, source: "plugin:memory" }));
  expect(tenonGuide(undefined, tools, memory)).toEqual({ topics: ["overview", "replies", "sessions", "memory"] });
  expect(tenonGuide("sessions", tools, [])).toMatchObject({ text: expect.not.stringContaining("read_session") });
  expect(() => tenonGuide("unknown", tools, [])).toThrow();
});
