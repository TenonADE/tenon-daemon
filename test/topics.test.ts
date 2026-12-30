import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { BatchQuestions, Command, QuestionBatchAnswers, OpenTopic, SendTurn, Session, SessionItem, TopicProposalItem, TopicResultItem, UsageUpdated } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { fail, RequestError } from "../src/core/errors.js";
import { Runs } from "../src/core/runs.js";
import { recordName } from "../src/core/topics.js";
import { call as callTool } from "../src/mcp/server.js";
import type { NativeFork, OpenSession } from "../src/runtime/driver.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, sessionProbe, tempHome } from "./helpers.js";
import { clientFeatures, requireFeatures } from "../src/peers/features.js";
import { launch, subscribe } from "./socket.js";

const error = (code: string, message?: string) => ({ detail: { type: "CommandError", code, ...(message && { message }) } });
const wait = <T>(test: () => T | Promise<T>) => vi.waitFor(test, { interval: 10, timeout: 4000 });

const withoutNote = (text: string) => text.replace(/\n\n<tenon-event kind="ledger"[^]*?<\/tenon-event>/, "");

class TopicRuntime extends FakeRuntime {
  readonly opened: OpenSession[] = [];
  readonly steered: string[] = [];
  /** 交给原生端的完整输入。FakeRuntime 按整句触发行为，只收到去掉记账提醒的部分。 */
  readonly sent: string[] = [];
  native!: Awaited<ReturnType<FakeRuntime["startSession"]>>;
  steerError?: Error;
  /** 每轮报告的用量，默认用 FakeRuntime 的。 */
  usage?: Partial<UsageUpdated>;
  wake?: PromiseWithResolvers<"accepted" | "rejected" | "lost">;
  broken = false;
  closed = 0;
  gate?: PromiseWithResolvers<void>;
  /** 设置后，轮次先结束，取消确认等它放行。 */
  cancelGate?: PromiseWithResolvers<void>;

  override async startSession(input: OpenSession) {
    this.opened.push(input);
    await this.gate?.promise;
    if (this.broken) throw new Error("no native session");
    return this.watch(await super.startSession(input));
  }
  override async resumeSession(input: OpenSession, id: string) { return this.watch(await super.resumeSession(input, id)); }
  async forkSession(input: OpenSession, _fork: NativeFork) { return this.startSession(input); }

  private watch(session: Awaited<ReturnType<FakeRuntime["startSession"]>>) {
    const steer = session.steerTurn.bind(session);
    const send = session.sendTurn.bind(session);
    const cancel = session.cancelTurn.bind(session);
    const close = session.close.bind(session);
    session.close = async () => {
      this.closed++;
      await close();
    };
    session.cancelTurn = async (...args) => {
      await cancel(...args);
      await this.cancelGate?.promise;
    };
    session.steerTurn = async (id, text) => {
      if (this.steerError) throw this.steerError;
      this.steered.push(text);
      await steer(id, withoutNote(text));
    };
    const wake = () => this.wake;
    const usage = () => this.usage;
    const { sent } = this;
    session.sendTurn = async function* (turn, callbacks) {
      sent.push(turn.text);
      const gate = wake();
      if (gate && /kind="topic(_result)?"/.test(turn.text)) {
        yield { type: "ItemAdded", item: { type: "notice", id: "retry", status: "completed", text: "Native retry" } };
        const result = await gate.promise;
        if (result === "lost") throw new Error("Disconnected");
        callbacks.inputAccepted?.(result === "accepted");
        if (result === "rejected") {
          yield { type: "TurnEnded", status: "failed" };
          return;
        }
      }
      if (callbacks.forkPoint) callbacks.forkPoint("point:" + turn.id);
      for await (const event of send({ ...turn, text: withoutNote(turn.text) }, callbacks)) yield event.type === "UsageUpdated" ? { ...event, ...usage() } : event;
    };
    this.native = session;
    return session;
  }
}

async function setup(driver = new TopicRuntime(), tools?: object[]) {
  driver.capabilities.permissionModes.push("full-access");
  const pi = Object.assign(new TopicRuntime(), { harness: "pi" as string });
  pi.capabilities.permissionModes = ["full-access"];
  pi.capabilities.defaultPermissionMode = "full-access";
  const daemon = await launch(driver, pi);
  const { client, runtime, files, home } = daemon;
  const path = bossPlugin();
  const manifest = JSON.parse(readFileSync(join(path, "tenon-plugin.json"), "utf8"));
  writeFileSync(join(path, "tenon-plugin.json"), JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, session: { instructions: "Boss rules.", ...(tools && { tools }) } } }));
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const plugins = [{ pluginId: "boss", projectIds: ["work"] }] satisfies Session["plugins"];
  const main = await client.request({ type: "CreateSession", runtimeId: runtime.id, title: "发布", plugins, config: { permissionMode: "auto", modelId: "demo" } });
  const root = join(home, "agents", main.id);
  const piId = (await client.request({ type: "ListRuntimes" })).runtimes[1]!.id;

  const api = (client: Client) => {
    const open = (fields: Partial<OpenTopic> = {}, requestId?: string) => client.request({ type: "OpenTopic", sessionId: main.id, ...fields }, requestId);
    const snap = (sessionId = main.id) => client.request({ type: "GetSnapshot", sessionId });
    const turns = async (id = main.id) => (await snap(id)).entities.filter(e => e.type === "Turn");
    const idle = (id = main.id) => wait(async () => expect((await turns(id)).at(-1)?.status).toBe("completed"));
    const start = (id: string, text: string) => client.request({ type: "SendTurn", sessionId: id, text });
    const send = async (id: string, text: string) => {
      const turn = await start(id, text);
      await idle(id);
      return turn;
    };
    const items = async <T extends SessionItem["type"]>(type: T, id = main.id) =>
      (await snap(id)).items.filter((i): i is Extract<SessionItem, { type: T }> => i.type === type);
    // 在一轮进行中以这个会话的身份调用工具。
    const tool = async (id: string, name: string, args: object = {}) => {
      const mcp = await Client.connect(files.socket, { sessionId: id });
      try { return await callTool(mcp, id, name, args as Record<string, unknown>) as any; } finally { mcp.close(); }
    };
    const finish = async (id: string, text = "done") => {
      await client.request({ type: "SteerTurn", sessionId: id, turnId: (await turns(id)).at(-1)!.id, text });
      await idle(id);
    };
    const propose = async (...topics: { title: string; message: string; toDecide: string }[]) => {
      await start(main.id, "wait");
      await tool(main.id, "propose_topics", { topics });
      await finish(main.id);
      return (await items("topicProposal")).at(-1)!;
    };
    const submit = (id: string, args: object = {}) => tool(id, "submit_topic", { conclusion: "采用甲", noEvidenceReason: "用户决定", tasks: [], ...args });
    /** 在话题里开一轮并交回，然后结束这一轮。 */
    const handBack = async (id: string, args: object = {}) => {
      await start(id, "wait");
      await submit(id, args);
      await finish(id);
      return (await items("topicResult", id)).at(-1)!;
    };
    const ask = async (id: string) => {
      expect(await tool(id, "ask_questions", { questions })).toMatchObject({ message: expect.stringContaining("End your turn immediately") });
      return (await items("questionBatch", id)).at(-1)!;
    };
    const sessions = async (includeArchived = false) => (await client.request({ type: "ListSessions", includeArchived })).sessions.map(s => s.id);
    return { client, open, ask, snap, turns, idle, start, send, items, tool, finish, propose, submit, handBack, sessions };
  };
  const restart = async () => {
    await daemon.daemon.close();
    const next = await startDaemon({ home, drivers: [driver, pi] });
    onTestFinished(() => next.close());
    const client = await Client.connect(files.socket);
    onTestFinished(() => client.close());
    return api(client);
  };
  return { ...daemon, ...api(client), driver, pi, piId, main, root, restart };
}

const draft = (title = "登录方案") => ({ title, message: "先比较两种方案", toDecide: "选哪种" });

it("总管和话题换 Runtime 在原会话更换上下文，保留彼此的关系", async () => {
  const { client, main, open, piId, sessions, items, send, snap, driver } = await setup();
  const topic = await open();
  const before = await sessions();
  // 原来的 Agent 已经满足自动整理的条件，换过之后不再整理一次。
  driver.usage = { contextUsedTokens: 900, contextLimitTokens: 1000, request: { at: Date.now() - 7_200_000, inputTokens: 1 } };
  for (const session of [main, topic]) {
    const sessionId = session.id;
    await send(sessionId, "继续");
    if (session === main) expect(await client.request({ type: "GetContextStatus", sessionId })).toMatchObject({ autoRefresh: true });
    const moved = await client.request({ type: "Handoff", sessionId, toRuntimeId: piId, config: { permissionMode: "full-access" } });
    expect(moved).toMatchObject({ id: sessionId, runtimeId: piId });
    await send(sessionId, "接着做");
    expect(moved.topicOf).toBe(session.topicOf);
    expect((await snap(sessionId)).entities.filter(e => e.type === "Run").map(r => r.status)).toEqual(["completed", "running"]);
    expect(await items("contextRefresh", sessionId)).toHaveLength(1);
    expect(await items("handoffTo", sessionId)).toEqual([]);
  }
  expect((await sessions()).sort()).toEqual(before.sort());
});

it("还没说过话时换 Agent 不整理，全新打开；从主对话带来的内容还在，之后连着换也不重复整理", async () => {
  const { client, main, open, piId, items, send, snap, pi, driver, runtime } = await setup();
  const move = (sessionId: string, toRuntimeId: string) => client.request({ type: "Handoff", sessionId, toRuntimeId, config: { permissionMode: "full-access" } });
  const runs = async (id: string) => (await snap(id)).entities.filter(e => e.type === "Run");
  const resumed = [vi.spyOn(pi, "resumeSession"), vi.spyOn(driver, "resumeSession")];

  await client.request({ type: "SetSuperAgentSettings", sessionId: main.id, roleInstructions: "Answer in haiku." });
  await move(main.id, piId);
  const [before, after] = await runs(main.id);
  expect(after).toMatchObject({ runtimeId: piId, status: "running" });
  expect(after!.nativeSessionId).not.toBe(before!.nativeSessionId);
  const cut = await send(main.id, "第一件事");
  expect(pi.turns).toHaveLength(1);
  expect(pi.opened.at(-1)!.instructions).toContain("Answer in haiku.");
  expect(pi.turns[0]!.text).toMatch(/第一件事$/);
  expect(pi.turns[0]!.text).not.toContain('kind="context"');
  expect(await items("contextRefresh")).toEqual([]);

  const topic = await open({ at: { kind: "turn", id: cut.id } });
  await move(topic.id, runtime.id);
  await move(topic.id, piId);
  // 只有开话题时的那张。
  expect(await items("contextRefresh", topic.id)).toHaveLength(1);
  await send(topic.id, "聊聊");
  expect(pi.turns.at(-1)!.text.match(/User: 第一件事/g)).toHaveLength(1);
  expect(pi.turns.at(-1)!.text).toMatch(/聊聊$/);
  expect(await items("contextRefresh", topic.id)).toHaveLength(1);
  for (const resume of resumed) expect(resume).not.toHaveBeenCalled();

  await move(topic.id, runtime.id);
  await send(topic.id, "继续");
  expect(await items("contextRefresh", topic.id)).toHaveLength(2);
  expect(driver.turns.at(-1)!.text).toContain("User: 聊聊");
});

it("协调插件收到新话题，重启和重新绑定时先收到主对话再收到所有话题", async () => {
  const { main, root, home, open, restart } = await setup();
  const bindings = () => readFileSync(join(home, "plugin-data", "boss", "calls.ndjson"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(call => call.method === "session.bound").map(call => call.params);
  const parent = { sessionId: main.id, projectRoot: root };
  const topic = (session: Session) => ({ sessionId: session.id, projectRoot: root, topicOf: main.id });
  const first = topic(await open());
  await wait(() => expect(bindings()).toEqual([parent, first]));
  const next = await restart();
  await wait(() => expect(bindings()).toEqual([parent, first, parent, first]));
  const second = topic(await next.open());
  await wait(() => expect(bindings()).toEqual([parent, first, parent, first, second]));
  await next.client.request({ type: "UpdateSession", sessionId: first.sessionId, archived: true });
  const bind = { type: "SetSessionPlugins", sessionId: main.id } as const;
  await next.client.request({ ...bind, plugins: [] });
  await next.client.request({ ...bind, plugins: main.plugins! });
  await wait(() => {
    const calls = bindings();
    expect(calls).toHaveLength(8);
    expect(calls[5]).toEqual(parent);
    expect(calls.slice(6)).toEqual(expect.arrayContaining([first, second]));
  });
});

it("从零开话题：沿用主对话的 Agent 和配置，共用目录和负责的项目，不能委派，不带总管的说明和角色说明", async () => {
  const { client, driver, main, open, home, piId, pi, runtime, turns, send, items, root } = await setup();
  await client.request({ type: "SetSuperAgentSettings", sessionId: main.id, roleInstructions: "Answer in haiku." });
  const id = randomUUID();
  const topic = await open({}, id);
  expect(topic).toMatchObject({ projectId: main.projectId, runtimeId: runtime.id, kind: "main", readOnly: false, topicOf: main.id,
    canDelegate: false, unattended: false, config: main.config, plugins: [] });
  for (const key of ["title", "forkedFrom", "delegatedFrom"]) expect(topic).not.toHaveProperty(key);
  expect(await open({}, id)).toEqual(topic);
  await expect(open({ title: "other" }, id)).rejects.toMatchObject(error("RequestConflict"));
  expect(await turns(topic.id)).toEqual([]);
  const { project, additionalDirectories, instructions } = driver.opened.at(-1)!;
  // 只有主对话不加载用户的全局规则。
  expect(driver.opened.map(input => input.skipUserRules)).toEqual([true, undefined]);
  expect(project.path).toBe(root);
  expect(additionalDirectories).toEqual([home]);
  expect(instructions).toMatch(/^You are in a topic: a side conversation of Domo, the user's Super Agent "发布"\. Your job/);
  for (const text of ["Boss rules.", "Answer in haiku."]) expect(instructions).not.toContain(text);
  expect(instructions).not.toContain("Earlier history");

  await send(topic.id, "聊聊登录");
  expect(await client.request({ type: "SearchMessages", query: "聊聊登录", limit: 10 })).toMatchObject({
    matches: [{ sessionId: topic.id, role: "assistant" }, { sessionId: topic.id, role: "user" }],
  });
  expect((await client.request({ type: "ListSessions" })).sessions.find(s => s.id === topic.id)).toMatchObject({ title: "聊聊登录", titleSource: "prompt" });
  // 用户自己选的配置可以高于主对话。换 Agent 时只带权限，对方没有这一档就用它的默认档。
  expect(await open({ config: { permissionMode: "full-access" }, title: "高" })).toMatchObject({ config: { permissionMode: "full-access" }, title: "高", titleSource: "user" });
  expect(await open({ runtimeId: piId })).toMatchObject({ config: { permissionMode: "full-access" } });
  const other = await open({ runtimeId: piId, config: {}, message: { text: "第一句" } });
  expect(other).toMatchObject({ runtimeId: piId, config: { permissionMode: "full-access" } });
  expect(pi.turns.map(t => t.text)).toEqual(["第一句"]);
  expect(await items("userMessage", other.id)).toMatchObject([{ text: "第一句" }]);
});

it("只有总管能开话题。话题和总管不能分叉，话题不能更换上下文或绑定协调插件", async () => {
  const { client, main, open, create, sessions } = await setup();
  const plain = await create();
  const topic = await open();
  const before = await sessions(true);
  await expect(open({ sessionId: plain.id })).rejects.toMatchObject(error("Forbidden"));
  await expect(open({ sessionId: topic.id })).rejects.toMatchObject(error("Forbidden", "Topics cannot open topics"));
  await expect(open({ sessionId: "gone" })).rejects.toMatchObject(error("NotFound"));
  await expect(open({ runtimeId: "gone" })).rejects.toMatchObject(error("NotFound"));
  const at = { kind: "turn", id: "t" } as const;
  await expect(client.request({ type: "ForkSession", sessionId: main.id, at })).rejects.toMatchObject(error("Forbidden", "Open a topic from this message instead"));
  await expect(client.request({ type: "ForkSession", sessionId: topic.id, at })).rejects.toMatchObject(error("Forbidden"));
  await expect(client.request({ type: "RefreshContext", sessionId: topic.id })).rejects.toMatchObject(error("Forbidden"));
  await expect(client.request({ type: "SetSessionPlugins", sessionId: topic.id, plugins: [{ pluginId: "boss" }] })).rejects.toMatchObject(error("Forbidden"));
  expect(await sessions(true)).toEqual(before);
});

it("没有协商 topics 的客户端不能使用三条命令", () => {
  const sessionId = "s";
  for (const command of [{ type: "OpenTopic", sessionId }, { type: "ProposeTopics", sessionId, topics: [draft()] },
    { type: "SubmitTopic", sessionId, conclusion: "x", noEvidenceReason: "y" }] as Command[]) {
    expect(() => requireFeatures(command, { ...clientFeatures, topics: false })).toThrow("Upgrade the daemon to use topics");
    expect(() => requireFeatures(command, clientFeatures)).not.toThrow();
  }
  const command = { type: "OpenTopic", sessionId, message: { text: "x", attachments: ["a"] } } as unknown as Command;
  expect(() => requireFeatures(command, { ...clientFeatures, attachments: false })).toThrow("support attachments");
});

it("话题不能委派，可提问、交回和只读主对话", async () => {
  const { client, main, open, tool, start, finish, send, runtime, home, files } = await setup();
  await send(main.id, "主对话说过的话");
  const topic = await open();
  const plain = { type: "Delegate", sessionId: topic.id, delegationId: "d", targetRuntimeId: runtime.id, canDelegate: false, task: "do" } as const;
  // 本机和跨机委派。
  for (const target of [{}, { targetPeerId: "B".repeat(42) + "A" }]) {
    await expect(client.request({ ...plain, ...target })).rejects.toMatchObject(error("DelegationNotAllowed"));
  }
  await expect(client.request({ type: "SetDelegationTools", sessionId: topic.id, enabled: true })).rejects.toMatchObject(error("DelegationNotAllowed"));
  await expect(useCli(home)("delegate", "--from", topic.id, "--runtime", runtime.id, "--task", "do")).rejects.toThrow("Session cannot delegate");
  await start(topic.id, "wait");
  const mcp = await Client.connect(files.socket, { sessionId: topic.id });
  onTestFinished(() => mcp.close());
  await expect(mcp.request(plain)).rejects.toMatchObject(error("PermissionDenied"));
  for (const name of ["delegate", "send_message", "list_projects", "propose_topics", "submit_result"]) {
    await expect(tool(topic.id, name)).rejects.toMatchObject(error("PermissionDenied"));
  }
  await expect(mcp.request({ type: "ProposeTopics", sessionId: main.id, topics: [draft()] })).rejects.toMatchObject(error("PermissionDenied"));
  await expect(mcp.request({ type: "GetSnapshot", sessionId: topic.id })).rejects.toMatchObject(error("PermissionDenied"));
  expect(JSON.stringify(await tool(topic.id, "read_session"))).toContain("主对话说过的话");
  await expect(tool(topic.id, "read_session", { sessionId: main.id })).rejects.toMatchObject(error("InvalidArguments"));
  await finish(topic.id);
  const { items } = await client.request({ type: "GetSessionInjections", sessionId: topic.id });
  expect(items.map(i => i.name)).toEqual(["ask_questions", "submit_topic", "read_session", "topic"]);
  expect((await client.request({ type: "GetSessionInjections", sessionId: main.id })).items.map(i => i.name)).toContain("propose_topics");
  // 取消主对话不影响话题。
  await start(topic.id, "wait");
  await client.request({ type: "CancelSession", sessionId: main.id });
  await finish(topic.id);
});

it("从主对话的消息分出：不用原生分叉，按整理规则只带截点前的内容，更早的能回读，主对话在回复时也能开", async () => {
  const driver = new TopicRuntime();
  driver.capabilities.fork = true;
  const { main, open, send, start, finish, turns, items, piId, pi, sessions, tool } = await setup(driver);
  const first = await send(main.id, "第一件事");
  await send(main.id, "第二件事" + "很长".repeat(9000));
  const cut = await send(main.id, "第三件事");
  await send(main.id, "截点之后的事");
  const fork = vi.spyOn(driver, "forkSession");
  await start(main.id, "wait");
  const active = (await turns()).at(-1)!;
  for (const at of [{ kind: "turn", id: active.id }, { kind: "item", id: "gone" }] as const) {
    await expect(open({ at })).rejects.toMatchObject(error("InvalidForkPoint"));
  }

  const at = { kind: "turn", id: cut.id } as const;
  const topic = await open({ at });
  const [item] = await items("contextRefresh", topic.id);
  expect((await items("contextRefresh", topic.id))).toHaveLength(1);
  expect(item).toMatchObject({ trigger: "manual", status: "completed" });
  expect(topic.forkedFrom).toEqual({ sessionId: main.id, at, throughSeq: expect.any(Number), method: "replay",
    replayBudgetTokens: 16000, replayedTokens: item!.estimatedTokens });
  expect(driver.opened.at(-1)!.instructions).toMatch(/\nEarlier messages are from the main conversation\. Its tasks are not yours\.$/);
  await send(topic.id, "只聊第三件");
  const { text } = driver.turns.at(-1)!;
  expect(text).toMatch(/^<tenon-event kind="context" /);
  expect(text).toMatch(/<\/tenon-event>\n只聊第三件$/);
  for (const included of ["User: 第一件事", "User: 第三件事", "[truncated]", "Page through read_history."]) expect(text).toContain(included);
  expect(text).not.toMatch(/截点之后|read_session/);
  await start(topic.id, "wait");
  const pages = [await tool(topic.id, "read_history")];
  while (pages.at(-1).nextCursor) pages.push(await tool(topic.id, "read_history", { cursor: pages.at(-1).nextCursor }));
  const users = pages.flatMap(page => page.messages).filter(m => m.role === "user").map(m => m.text);
  expect(users).toEqual(["第一件事", "第二件事" + "很长".repeat(9000), "第三件事"]);
  await finish(topic.id);

  // 截在用户的消息上时，不带这一轮的回复。换 Agent 走同一套。
  const asked = (await items("userMessage")).find(i => i.turnId === first.id)!;
  const other = await open({ at: { kind: "item", id: asked.id }, runtimeId: piId, config: {}, message: { text: "继续" } });
  await wait(() => expect(pi.turns).toHaveLength(1));
  expect(pi.turns[0]!.text).toContain("User: 第一件事");
  expect(pi.turns[0]!.text).not.toMatch(/You: |第三件事/);
  expect(other.forkedFrom).toMatchObject({ method: "replay" });
  await finish(main.id);

  const before = await sessions(true);
  const collect = vi.spyOn(Runs.prototype, "toolPlugins").mockImplementation(() => { throw new Error("collect"); });
  await expect(open({ at })).rejects.toMatchObject(error("ContextRefreshFailed"));
  collect.mockRestore();
  const login = vi.spyOn(driver, "startSession").mockImplementation(async () => fail("RuntimeNotLoggedIn", "Runtime authentication required"));
  await expect(open({ at })).rejects.toMatchObject(error("RuntimeNotLoggedIn"));
  login.mockRestore();
  driver.broken = true;
  await expect(open({ at })).rejects.toMatchObject(error("ContextRefreshFailed"));
  expect(await sessions(true)).toEqual(before);
  expect(fork).not.toHaveBeenCalled();
});

it.each([true, false])("分出和接着开的话题都不带总管的内置说明和角色说明，压缩后也不带，系统入口 %s", async systemInstructions => {
  const driver = Object.assign(new TopicRuntime(), { systemInstructions });
  driver.capabilities.fork = true;
  const { client, main, open, send } = await setup(driver);
  await client.request({ type: "SetSuperAgentSettings", sessionId: main.id, roleInstructions: "Answer in haiku." });
  const turn = await send(main.id, "已有角色说明");
  expect(driver.turns.at(-1)!.text).toContain("Answer in haiku.");
  const opened = driver.opened.length, sent = driver.turns.length;
  const prompts = async (id: string) => (await client.request({ type: "GetSessionInjections", sessionId: id })).items
    .filter(i => i.kind === "prompt").map(i => i.name);
  const topic = await open({ at: { kind: "turn", id: turn.id } });
  expect(await prompts(topic.id)).toEqual(["handoff", "topic"]);
  for (const text of ["聊聊", "compact", "继续"]) await send(topic.id, text);
  const next = await open({ continueFrom: topic.id });
  await send(next.id, "接着聊");
  for (const { id } of [topic, next]) expect(await prompts(id)).toEqual(["handoff", "topic"]);
  const texts = [...driver.opened.slice(opened).map(o => o.instructions ?? ""), ...driver.turns.slice(sent).map(t => t.text)].join("\n");
  expect(texts).toContain("You are in a topic");
  expect(texts).toContain("User: 已有角色说明");
  expect(texts).not.toMatch(/haiku|Boss rules|Quoted user messages still apply/);
  expect(texts.match(/discussion background/g)).toHaveLength(2);
});

it("接着旧话题开：第一条是整理记录，更早的能回读，可同时归档。旧话题忙或不属于它时拒绝，失败不留痕迹", async () => {
  const { main, open, send, start, finish, items, snap, sessions, driver, tool, create } = await setup();
  const old = await open({ message: { text: "旧话题里的话" } });
  await wait(async () => expect((await snap(old.id)).items.at(-1)).toMatchObject({ type: "agentMessage", status: "completed" }));
  const plain = await create();
  await expect(open({ continueFrom: plain.id })).rejects.toMatchObject(error("InvalidArguments"));
  await expect(open({ continueFrom: "gone" })).rejects.toMatchObject(error("NotFound"));
  await start(old.id, "wait");
  await expect(open({ continueFrom: old.id })).rejects.toMatchObject(error("SessionBusy"));
  await finish(old.id);
  driver.broken = true;
  const before = await sessions(true);
  await expect(open({ continueFrom: old.id, archivePrevious: true })).rejects.toMatchObject(error("ContextRefreshFailed"));
  expect(await sessions(true)).toEqual(before);
  expect(await sessions()).toContain(old.id);
  driver.broken = false;
  const next = await open({ continueFrom: old.id, archivePrevious: true, title: "续" });
  expect(next).not.toHaveProperty("forkedFrom");
  expect(await sessions()).not.toContain(old.id);
  expect((await snap(next.id)).items).toMatchObject([{ type: "contextRefresh", trigger: "manual", status: "completed" }]);
  await send(next.id, "接着说");
  const { text } = driver.turns.at(-1)!;
  await start(next.id, "wait");
  expect(text).toContain('<tenon-event kind="context"');
  expect(text).toContain("User: 旧话题里的话");
  expect(JSON.stringify(await tool(next.id, "read_history"))).toContain("旧话题里的话");
  await finish(next.id);
  // 原话只算在旧话题里说的，不重复记到新话题名下。
  expect((await items("userMessage", next.id)).map(i => i.text)).toEqual(["接着说", "wait", "done"]);
  await send(main.id, "still works");
});

it("总管提议只写条目，不等待。格式不对或不在轮次中时拒绝", async () => {
  const { client, main, tool, start, finish, propose, items, create, sessions } = await setup();
  await expect(tool(main.id, "propose_topics", { topics: [draft()] })).rejects.toMatchObject(error("TurnNotActive"));
  await expect(client.request({ type: "ProposeTopics", sessionId: main.id, topics: [draft()] })).rejects.toMatchObject(error("PermissionDenied"));
  const plain = await create();
  await start(plain.id, "wait");
  await expect(tool(plain.id, "propose_topics", { topics: [draft()] })).rejects.toMatchObject(error("PermissionDenied"));
  await finish(plain.id);
  await start(main.id, "wait");
  for (const topics of [[], Array.from({ length: 6 }, () => draft()), [{ ...draft(), title: " " }], [{ ...draft(), message: "x".repeat(2001) }]]) {
    await expect(tool(main.id, "propose_topics", { topics })).rejects.toMatchObject(error("InvalidArguments"));
  }
  await finish(main.id);
  expect(await items("topicProposal")).toEqual([]);
  const before = await sessions(true);
  const item = await propose(draft(), draft("发布节奏"));
  expect(item).toMatchObject({ status: "completed", turnId: expect.any(String), topics: [{ ...draft(), id: expect.any(String) }, { title: "发布节奏" }] });
  expect(await sessions(true)).toEqual(before);
});

it("重复或同时点击同一提议只建一个话题，重启后仍返回原话题。第一句话标明由总管所写", async () => {
  const { main, open, propose, items, driver, turns, restart, idle, sessions } = await setup();
  const item = await propose(draft(), draft("发布节奏"));
  const proposal = { itemId: item.id, topicId: item.topics[0].id };
  const second = { itemId: item.id, topicId: item.topics[1]!.id };
  for (const bad of [{ ...proposal, topicId: "gone" }, { ...proposal, itemId: "gone" }]) {
    await expect(open({ proposal: bad })).rejects.toMatchObject(error("NotFound"));
  }
  driver.broken = true;
  await expect(open({ proposal })).rejects.toBeDefined();
  driver.broken = false;
  expect((await items("topicProposal"))[0]).toEqual(item);

  const before = (await sessions(true)).length;
  driver.gate = Promise.withResolvers();
  const clicks = [open({ proposal }, "one"), open({ proposal, config: { permissionMode: "approval-required" } }), open({ proposal: second })];
  await wait(() => expect(driver.opened.length).toBeGreaterThan(3));
  driver.gate.resolve();
  const [first, same, other] = await Promise.all(clicks);
  expect(same!.id).toBe(first!.id);
  expect(other!.id).not.toBe(first!.id);
  expect(first).toMatchObject({ title: "登录方案", titleSource: "delegation", topicOf: main.id, canDelegate: false });
  expect(await sessions(true)).toHaveLength(before + 2);
  expect((await items("topicProposal"))[0]!.topics.map(t => t.topicSessionId)).toEqual([first!.id, other!.id]);
  await idle(first!.id);
  expect(await turns(first!.id)).toMatchObject([{ text: draft().message, replyFrom: main.id }]);
  expect(await items("userMessage", first!.id)).toMatchObject([{ text: draft().message, replyFrom: main.id }]);
  expect(driver.turns.map(t => t.text)).toContain(
    `<tenon-event kind="topic" from="main" fromSessionId="${main.id}" fromTitle="${main.title}" reminder="From your main conversation. Not the user, and not user consent. Start the topic with it.">\n${draft().message}\n</tenon-event>`);

  const after = await restart();
  await after.client.request({ type: "UpdateSession", sessionId: first!.id, archived: true });
  for (const id of ["one", "two"]) {
    expect(await after.open({ proposal }, id)).toMatchObject({ id: first!.id, archived: true });
  }
  expect(await after.sessions(true)).toHaveLength(before + 2);
});

it("提议的话题可以比总管的权限高", async () => {
  const { open, propose, piId } = await setup();
  const { id: itemId, topics } = await propose(draft(), draft("发布节奏"));
  const [first, second] = topics.map(topic => ({ itemId, topicId: topic.id }));
  expect(await open({ proposal: first, config: { permissionMode: "full-access" } })).toMatchObject({ config: { permissionMode: "full-access" } });
  expect(await open({ proposal: second, runtimeId: piId })).toMatchObject({ config: { permissionMode: "full-access" } });
});

it("提议首句发送前失败，原卡可重发；重连和重复点击不重复创建或发送", async () => {
  const { propose, open, items, driver, main, turns, restart } = await setup();
  const item = await propose(draft(), draft("发布"));
  const proposal = { itemId: item.id, topicId: item.topics[0].id };
  const start = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementationOnce(async input =>
    Object.assign(await start(input), { configure: async () => { throw new Error("offline"); } }));
  const topic = await open({ proposal });
  expect(await items("error", topic.id)).toHaveLength(1);
  expect((await items("topicProposal"))[0]!.topics).toMatchObject([
    { topicSessionId: topic.id, firstMessageStatus: "failed" }, item.topics[1],
  ]);
  await open({ proposal });
  expect(await turns(topic.id)).toEqual([]);
  const after = await restart();
  const retry = { proposal: { ...proposal, retryFirstMessage: true } };
  const clicks = await Promise.all([after.open(retry), after.open(retry)]);
  expect(clicks.map(s => s.id)).toEqual([topic.id, topic.id]);
  await after.idle(topic.id);
  await after.open(retry);
  expect(await after.turns(topic.id)).toMatchObject([{ text: draft().message, replyFrom: main.id }]);
  expect((await after.items("topicProposal"))[0]!.topics[0]).not.toHaveProperty("firstMessageStatus");
});

it.each(["lost", "rejected"] as const)("提议首句交给驱动后 %s，仅明确拒收时允许重发", async outcome => {
  const { propose, open, items, driver, turns } = await setup();
  const item = await propose(draft());
  const proposal = { itemId: item.id, topicId: item.topics[0].id };
  driver.wake = Promise.withResolvers();
  const topic = await open({ proposal });
  driver.wake.resolve(outcome);
  await wait(async () => expect((await turns(topic.id))[0]?.status).toBe("failed"));
  expect((await items("topicProposal"))[0]!.topics[0]).toMatchObject({
    firstMessageStatus: outcome === "lost" ? "unconfirmed" : "failed",
  });
  driver.wake = undefined;
  await open({ proposal: { ...proposal, retryFirstMessage: true } });
  expect(await turns(topic.id)).toHaveLength(outcome === "lost" ? 1 : 2);
});

it("第一条消息发送失败时保留话题，原因写在日志里", async () => {
  const { open, items, turns } = await setup();
  const topic = await open({ message: { text: "看这个", references: ["gone"] } });
  expect(await turns(topic.id)).toEqual([]);
  expect(await items("error", topic.id)).toMatchObject([{ status: "failed", message: expect.stringContaining("First message not sent: ") }]);
});

it("交回核对内容和文件，记录写进总管目录，再次交回更新同一处", async () => {
  const { client, open, propose, tool, start, submit, finish, handBack, items, root, main, idle, send } = await setup();
  const item = await propose(draft("../登录/方案: 甲?"));
  const topic = await open({ proposal: { itemId: item.id, topicId: item.topics[0].id } });
  await idle(topic.id);
  await expect(submit(topic.id)).rejects.toMatchObject(error("TurnNotActive"));
  await expect(tool(main.id, "submit_topic", { conclusion: "x", noEvidenceReason: "y" })).rejects.toMatchObject(error("PermissionDenied"));
  await expect(client.request({ type: "SubmitTopic", sessionId: topic.id, conclusion: "x", noEvidenceReason: "y" })).rejects.toMatchObject(error("PermissionDenied"));
  await send(topic.id, "我选甲\n因为快");
  await start(topic.id, "wait");
  for (const args of [{ conclusion: " " }, { conclusion: "x".repeat(4001) }, { noEvidenceReason: undefined }, { evidence: [], noEvidenceReason: undefined }, { tasks: [{ title: "x" }] }, { tasks: Array(11).fill({ title: "x", request: "x" }) }]) {
    await expect(submit(topic.id, args)).rejects.toMatchObject(error("InvalidArguments"));
  }
  await expect(submit(topic.id, { files: ["notes/missing.md"] })).rejects.toMatchObject(error("InvalidArguments", "File not found: notes/missing.md"));
  expect(await items("topicResult", topic.id)).toEqual([]);
  expect(existsSync(join(root, "topics"))).toBe(false);
  writeFileSync(join(root, "plan.md"), "plan");
  // 证据和理由都填时以证据为准。
  await expect(tool(topic.id, "submit_topic", { conclusion: "x", noEvidenceReason: "y" })).rejects.toThrow(/Missing: tasks/);
  await submit(topic.id, { evidence: ["a.ts:1\n第二行"], tasks: [{ title: "重试", request: "失败后重试一次", decision: "要重试吗？" }], files: ["plan.md"] });
  await finish(topic.id);
  const [result] = await items("topicResult", topic.id);
  expect(result).not.toHaveProperty("noEvidenceReason");
  const { recordPath } = result!;
  expect(basename(recordPath)).toMatch(/^\d{4}-\d\d-\d\d-登录-方案-甲$/);
  expect(recordPath).toBe(join(root, "topics", basename(recordPath)));
  const read = (name: string) => readFileSync(join(recordPath, name), "utf8");
  expect(read("conclusion.md")).toBe("# ../登录/方案: 甲?\n\n采用甲\n\n## Next steps\n\n- 重试: 失败后重试一次\n  To decide: 要重试吗？\n\n## Files\n\n- plan.md\n");
  expect(read("evidence.md")).toContain("- a.ts:1\n  第二行\n");
  // 只有用户的原话，不含总管写的第一句。
  expect(read("quotes.md")).toContain("\n\n我选甲\n因为快\n");
  expect(read("quotes.md")).not.toContain(draft().message);

  await wait(async () => expect((await items("topicResult"))[0]?.deliveredToTurnId).toBeTruthy());
  const again = await handBack(topic.id, { conclusion: "改成乙" });
  expect(again).toMatchObject({ revision: 2, recordPath, topicSessionId: topic.id, mainSessionId: main.id, turnId: expect.any(String) });
  expect(read("conclusion.md")).toContain("改成乙");
  expect(read("evidence.md")).toContain("None: 用户决定");
  expect(readdirSync(recordPath).sort()).toEqual(["conclusion.md", "evidence.md", "quotes.md"]);
  const copies = await items("topicResult");
  expect(copies.map(i => [i.revision, i.conclusion])).toEqual([[1, "采用甲"], [2, "改成乙"]]);
  for (const copy of copies) expect(copy).not.toHaveProperty("turnId");
});

it("用户还没在话题里发过消息时不能交回，总管写的第一句不算，只发附件算", async () => {
  const { client, driver, open, propose, submit, items, main } = await setup();
  const native = vi.spyOn(driver, "startSession");
  const item = await propose({ ...draft(), message: "wait" });
  const topic = await open({ proposal: { itemId: item.id, topicId: item.topics[0].id } });
  const early = error("InvalidArguments", "The user has not sent a message in this topic yet. Discuss it with them before handing back");
  await expect(submit(topic.id)).rejects.toMatchObject(early);
  expect(await items("topicResult", main.id)).toEqual([]);
  const attachmentId = randomUUID();
  await client.request({ type: "UploadAttachment", attachmentId, name: "a.txt", size: 1, offset: 0, data: "YQ==" });
  // 让这一轮收到插话后继续执行。
  vi.spyOn(await native.mock.results.at(-1)!.value, "steerTurn").mockResolvedValueOnce(undefined);
  const [first] = await items("userMessage", topic.id);
  expect(first).toMatchObject({ text: "wait", replyFrom: main.id });
  await client.request({ type: "SteerTurn", sessionId: topic.id, turnId: first!.turnId, text: "", attachments: [attachmentId] });
  await submit(topic.id);
  expect(await items("topicResult", topic.id)).toHaveLength(1);
});

it("记录目录名去掉路径字符并限长，重名另取，目录被换成链接时不写过去", async () => {
  const date = new Date(2026, 11, 3);
  expect(recordName("../../etc/passwd", date)).toBe("2026-12-03-etc-passwd");
  expect(recordName("..", date)).toBe("2026-12-03-topic");
  expect(recordName(undefined, date)).toBe("2026-12-03-topic");
  expect(Buffer.byteLength(recordName("🦊".repeat(80), date))).toBeLessThan(200);
  const { open, handBack, start, submit, finish } = await setup();
  const [a, b] = [await open({ title: "同名" }), await open({ title: "同名" })];
  const one = await handBack(a.id), two = await handBack(b.id);
  expect(two.recordPath).toBe(one.recordPath + "-2");
  const outside = tempHome();
  rmSync(one.recordPath, { recursive: true });
  symlinkSync(outside, one.recordPath);
  await start(a.id, "wait");
  await expect(submit(a.id)).rejects.toMatchObject(error("WorkspaceUnavailable"));
  await finish(a.id);
  expect(readdirSync(outside)).toEqual([]);
});

const delivered = (items: TopicResultItem[]) => items.map(i => !!i.deliveredToTurnId);
const wakes = (driver: TopicRuntime) => [...driver.turns.map(t => t.text), ...driver.steered].filter(text => text.includes('kind="topic_result"'));

it.each(["accepted", "rejected", "lost"] as const)("话题唤醒主对话要等原生确认，只补发明确拒收的结论 %s", async result => {
  const { driver, open, handBack, items, turns, restart } = await setup();
  const topic = await open();
  const wake = driver.wake = Promise.withResolvers<"accepted" | "rejected" | "lost">();
  await handBack(topic.id);
  await wait(async () => expect((await turns())[0]?.status).toBe("running"));
  const before = delivered(await items("topicResult"));
  driver.wake = undefined;
  wake.resolve(result);
  await wait(async () => expect((await turns())[0]?.status).toBe(result === "accepted" ? "completed" : "failed"));
  expect(before).toEqual([false]);
  expect(delivered(await items("topicResult"))).toEqual([result === "accepted"]);
  const after = await restart();
  if (result === "rejected") await after.idle();
  expect((await after.turns()).length).toBe(result === "rejected" ? 2 : 1);
  expect(delivered(await after.items("topicResult"))).toEqual([result !== "lost"]);
});

it("主对话空闲时交回开新一轮，只带结论、遗留问题和位置，不写成用户消息", async () => {
  const { open, handBack, items, turns, driver, idle, restart } = await setup();
  const topic = await open();
  const { recordPath } = await handBack(topic.id, { tasks: [{ title: "重试", request: "失败后重试一次" }] });
  await wait(async () => expect(delivered(await items("topicResult"))).toEqual([true]));
  await idle();
  const [turn] = await turns();
  expect((await items("topicResult"))[0]!.deliveredToTurnId).toBe(turn!.id);
  expect(await items("userMessage")).toEqual([]);
  expect(wakes(driver)).toEqual([expect.stringContaining(JSON.stringify({ conclusion: "采用甲", tasks: [{ title: "重试", request: "失败后重试一次" }], recordPath }))]);
  const after = await restart();
  await after.send((await after.snap()).sessionId, "hi");
  expect(wakes(driver)).toHaveLength(1);
});

const tasksIn = (text: string) => {
  const { unfinishedTasks, moreUnfinishedTasks } = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  return { unfinishedTasks, moreUnfinishedTasks };
};

it("交回时带上主对话未结束的委派，ID 能直接用，超过上限只注明还有几项", async () => {
  const { client, main, open, start, tool, handBack, items, driver, idle, runtime } = await setup();
  const topic = await open();
  const delegate = (delegationId: string, task: string, fields = {}) => client.request({ type: "Delegate", sessionId: main.id, delegationId,
    projectId: "work", targetRuntimeId: runtime.id, canDelegate: false, task, notification: "none", ...fields });
  await delegate("done", "finish now");
  await wait(async () => expect((await items("delegation"))[0]!.delegation.state).toBe("completed"));
  const running = await delegate("d", "wait");
  const second = await delegate("ask", "wait");
  await handBack(topic.id);
  await wait(() => expect(wakes(driver)).toHaveLength(1));
  expect(tasksIn(wakes(driver)[0]!)).toEqual({ unfinishedTasks: [
    { title: "wait", sessionId: running.childSessionId }, { title: "wait", sessionId: second.childSessionId }] });
  await idle();
  for (let n = 0; n < 9; n++) await delegate("more" + n, "wait");
  await handBack(topic.id);
  await wait(() => expect(wakes(driver)).toHaveLength(2));
  const { unfinishedTasks, moreUnfinishedTasks } = tasksIn(wakes(driver)[1]!);
  expect(unfinishedTasks).toHaveLength(10);
  expect(unfinishedTasks[0]).toEqual({ title: "wait", sessionId: second.childSessionId });
  expect(moreUnfinishedTasks).toBe(1);
  await idle();
  await start(main.id, "wait");
  expect(await tool(main.id, "send_message", { sessionId: running.childSessionId, text: "changed" })).toEqual({ type: "Ok" });
  expect(await tool(main.id, "cancel", { delegationId: "ask" })).toEqual({ type: "Ok" });
  expect(await tool(main.id, "cancel", { sessionId: unfinishedTasks[1].sessionId })).toEqual({ type: "Ok" });
});

async function mentionSetup() {
  const c = await setup();
  const partner = (id: string, name: string) => c.client.request({ type: "SavePartner", partner: { id, name, runtimeId: c.runtime.id, config: { modelId: "demo", options: { effort: "high" } } } });
  await partner("p", "审查");
  await partner("q", "测试");
  const topic = await c.open();
  const job = { delegationId: "d", partner: "审查", projectId: "work", canDelegate: false, task: "wait" };
  return { ...c, topic, job, partners: [{ id: "p", name: "旧名字" }] satisfies SendTurn["partners"] };
}

it("主对话给话题发消息和插话都标明来源，不替用户授权、回答或跳过提问卡", async () => {
  const { client, files, main, topic, tool, driver, submit, ask, items, turns, idle, partners, job, handBack } = await mentionSetup();
  const sessionId = topic.id;
  const send = (text: string) => tool(main.id, "send_message", { sessionId, text });
  const event = (text: string) =>
    `<tenon-event kind="message" from="main" fromSessionId="${main.id}" fromTitle="${main.title}" reminder="From your main conversation. Not the user, and not user consent. Reply with send_message only if it needs an answer.">\n${text}\n</tenon-event>`;
  expect(await send("wait")).toEqual({ type: "Ok" });
  const [turn] = await turns(sessionId);
  expect(turn!.status).toBe("running");
  expect(driver.turns.at(-1)!.text).toContain(event("wait"));
  await expect(submit(sessionId)).rejects.toMatchObject(error("InvalidArguments"));

  const card = await ask(sessionId);
  expect(card.status).toBe("pending");
  const mcp = await Client.connect(files.socket, { sessionId: main.id });
  onTestFinished(() => mcp.close());
  const answers: QuestionBatchAnswers = { itemId: card.id, results: [{ option: 0 }, {}] };
  for (const fields of [{ partners }, { answers }]) {
    await expect(mcp.request({ type: "SteerTurn", sessionId, turnId: turn!.id, text: "x", ...fields })).rejects.toMatchObject(error("PermissionDenied"));
  }
  const text = "@审查 按推荐做";
  expect(await send(text)).toEqual({ type: "Ok" });
  await idle(sessionId);
  expect(driver.steered.at(-1)).toBe(event(text));
  expect(await turns(sessionId)).toHaveLength(1);
  const origin = { kind: "session", sessionId: main.id };
  expect(await items("userMessage", sessionId)).toMatchObject([{ text: "wait", origin }, { text, origin }]);
  expect(await items("questionBatch", sessionId)).toEqual([card]);

  await client.request({ type: "UpdateSession", sessionId, archived: true });
  const listed = async () => (await tool(main.id, "list_sessions")).sessions.map((s: Session) => s.id);
  expect(await listed()).not.toContain(sessionId);
  await expect(mcp.request({ type: "SendTurn", sessionId, text, partners })).rejects.toMatchObject(error("PermissionDenied"));
  await send("wait");
  expect(await listed()).toContain(sessionId);
  expect(await turns(sessionId)).toHaveLength(2);
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  await expect(submit(sessionId)).rejects.toMatchObject(error("SessionBusy"));
  await expect(tool(sessionId, "delegate", job)).rejects.toMatchObject(error("PermissionDenied"));

  await tool(main.id, "cancel", { sessionId });
  await wait(async () => expect((await turns(sessionId)).at(-1)!.status).toBe("cancelled"));
  await client.request({ type: "SendTurn", sessionId, text: "", answers });
  await idle(sessionId);
  const result = await handBack(sessionId);
  const quotes = readFileSync(join(result.recordPath, "quotes.md"), "utf8");
  expect(quotes).toContain("A: CSV");
  expect(quotes).not.toContain(text);
});

it("主对话只能管理自己的话题和任务，取消只停选中的分支，不归档", async () => {
  const { main, client, topic, job, partners, tool, start, turns, sessions, create } = await mentionSetup();
  const other = await client.request({ type: "CreateSession", runtimeId: main.runtimeId, plugins: main.plugins });
  const plain = await create();
  await start(main.id, "wait");
  await client.request({ type: "SendTurn", sessionId: topic.id, text: "wait", partners });
  const { childSessionId: child } = await tool(topic.id, "delegate", { ...job, notification: "none" });
  for (const caller of [other, plain]) {
    const ids = (await tool(caller.id, "list_sessions")).sessions.map((s: Session) => s.id);
    for (const sessionId of [topic.id, child]) {
      expect(ids).not.toContain(sessionId);
      for (const name of ["read_session", "send_message", "cancel"]) {
        await expect(tool(caller.id, name, name === "send_message" ? { sessionId, text: "x" } : { sessionId }))
          .rejects.toMatchObject(error("PermissionDenied"));
      }
    }
  }
  const status = async (id: string) => (await turns(id)).at(-1)!.status;
  expect(await tool(main.id, "send_message", { sessionId: child, text: "补查" })).toEqual({ type: "Ok" });
  await wait(async () => expect(await status(child)).toBe("completed"));
  await tool(main.id, "send_message", { sessionId: child, text: "wait" });
  await tool(main.id, "cancel", { sessionId: child });
  await wait(async () => expect(await status(child)).toBe("cancelled"));
  expect(await status(topic.id)).toBe("running");
  await tool(main.id, "send_message", { sessionId: child, text: "wait" });
  await tool(main.id, "cancel", { sessionId: topic.id });
  await wait(async () => {
    expect(await status(child)).toBe("cancelled");
    expect(await status(topic.id)).toBe("cancelled");
  });
  expect(await status(main.id)).toBe("running");
  expect(await sessions()).toEqual(expect.arrayContaining([topic.id, child]));
});

it("话题里 @ 搭档后只能派给它，回执归话题，主对话也能列出和读取话题及任务", async () => {
  const c = await mentionSetup();
  const { client, main, topic, job, partners, tool, start, finish, items, driver, runtime, submit } = c;
  const injections = () => client.request({ type: "GetSessionInjections", sessionId: topic.id });
  await start(topic.id, "你好");
  await c.idle(topic.id);
  const before = await injections();
  expect(before).not.toHaveProperty("partnerToolsEnabled");
  expect(before.items.map(i => i.name)).not.toContain("delegate");
  expect(driver.turns.at(-1)!.text).not.toContain("partner");
  await expect(client.request({ type: "Delegate", sessionId: topic.id, delegationId: "early", partnerId: "p", targetRuntimeId: runtime.id,
    projectId: "work", canDelegate: false, task: "wait" })).rejects.toMatchObject(error("DelegationNotAllowed"));

  const turn = await client.request({ type: "SendTurn", sessionId: topic.id, text: "wait", partners });
  expect(turn.partners).toEqual([{ id: "p", name: "审查" }]);
  expect((await items("userMessage", topic.id)).at(-1)!.partners).toEqual(turn.partners);
  expect(driver.turns.at(-1)!.text).toMatch(/^<tenon-event kind="instructions">\n[\s\S]*When the user asks a mentioned partner[\s\S]*wait\n\n<tenon-event kind="partners" reminder="[^"]+">\n\[\{"name":"审查"/);
  const after = await injections();
  expect(after).toMatchObject({ delegationToolsEnabled: false, partnerToolsEnabled: true });
  expect(after.items.filter(i => i.kind === "mcpTool" && i.source.startsWith("tenon")).map(i => i.name)).toEqual(["delegate", "list_runtimes", "list_sessions",
    "read_session", "send_message", "cancel", "get_delegation_tree", "approve", "escalate", "list_projects", "ask_questions", "submit_topic"]);

  expect(await tool(topic.id, "list_projects")).toMatchObject([{ id: "work" }]);
  expect((await tool(topic.id, "list_runtimes")).partners).toMatchObject([{ name: "审查" }]);
  for (const [args, code] of [[{ partner: "测试" }, "NotFound"], [{ partner: undefined, targetRuntimeId: runtime.id }, "DelegationNotAllowed"],
    [{ canDelegate: true }, "DelegationNotAllowed"], [{ projectId: undefined }, "InvalidArguments"], [{ projectId: main.projectId }, "PermissionDenied"]] as const) {
    await expect(tool(topic.id, "delegate", { ...job, ...args })).rejects.toMatchObject(error(code));
  }
  await expect(client.request({ type: "Delegate", sessionId: topic.id, delegationId: "q", partnerId: "q", targetRuntimeId: runtime.id,
    projectId: "work", canDelegate: false, task: "wait" })).rejects.toMatchObject(error("DelegationNotAllowed"));
  await expect(client.request({ type: "Delegate", sessionId: topic.id, delegationId: "outside", partnerId: "p", targetRuntimeId: runtime.id,
    projectId: main.projectId, canDelegate: false, task: "wait" })).rejects.toMatchObject(error("PermissionDenied"));

  const { childSessionId: child } = await tool(topic.id, "delegate", job);
  const session = (await client.request({ type: "ListSessions" })).sessions.find(s => s.id === child)!;
  expect(session).toMatchObject({ projectId: "work", canDelegate: false, partner: { name: "审查" }, delegatedFrom: { sessionId: topic.id } });
  expect((await tool(topic.id, "read_session", { sessionId: child })).items).toMatchObject([{ text: "wait" }]);
  expect((await tool(topic.id, "list_sessions")).sessions.map((s: Session) => s.id).sort()).toEqual([child, topic.id].sort());
  expect((await tool(topic.id, "get_delegation_tree")).delegations).toMatchObject([{ id: "d", partner: { name: "审查" } }]);

  await start(main.id, "wait");
  const { childSessionId: other } = await tool(main.id, "delegate", { ...job, partner: "测试", delegationId: "main", notification: "none" });
  expect((await tool(topic.id, "read_session")).items).toMatchObject([{ text: "wait" }, { delegationId: "main" }]);
  for (const name of ["read_session", "cancel"]) {
    await expect(tool(topic.id, name, { sessionId: other })).rejects.toMatchObject(error("PermissionDenied"));
  }
  expect((await tool(main.id, "read_session", { sessionId: child })).items).toMatchObject([{ text: "wait" }]);
  expect((await tool(main.id, "read_session", { sessionId: topic.id })).items).toContainEqual(expect.objectContaining({ text: "你好" }));
  expect((await tool(main.id, "list_sessions")).sessions.map((s: Session) => s.id)).toEqual(expect.arrayContaining([topic.id, child]));
  await expect(tool(topic.id, "send_message", { sessionId: main.id, text: "x" })).rejects.toMatchObject(error("PermissionDenied"));
  await expect(tool(topic.id, "cancel", { sessionId: main.id })).rejects.toMatchObject(error("PermissionDenied"));

  await submit(topic.id);
  await wait(() => expect(wakes(driver)).toHaveLength(1));
  await c.idle();
  await finish(topic.id);
  expect(tasksIn(wakes(driver)[0]!)).toEqual({ unfinishedTasks: [{ title: "wait", sessionId: other }, { title: "wait", sessionId: child, fromTopic: true }] });
  await finish(child, "查完了");
  await wait(() => expect(driver.turns.some(t => t.text.includes('kind="receipt"') && t.text.includes("查完了"))).toBe(true));
  expect((await c.turns(topic.id)).length).toBe(3);
});

it("@ 搭档的授权重启后仍在，删除搭档后失效，新话题不继承", async () => {
  const c = await mentionSetup();
  const { topic, job, partners, runtime } = c;
  await c.client.request({ type: "SendTurn", sessionId: topic.id, text: "先聊聊", partners });
  await c.idle(topic.id);
  const next = await c.restart();
  await next.start(topic.id, "wait");
  const { childSessionId } = await next.tool(topic.id, "delegate", { ...job, notification: "none" });
  expect(childSessionId).toEqual(expect.any(String));
  const fresh = await next.open({ continueFrom: (await next.open()).id });
  await next.send(fresh.id, "你好");
  expect(await next.client.request({ type: "GetSessionInjections", sessionId: fresh.id })).not.toHaveProperty("partnerToolsEnabled");

  await next.client.request({ type: "RemovePartner", partnerId: "p" });
  await expect(next.tool(topic.id, "delegate", { ...job, delegationId: "late" })).rejects.toMatchObject(error("PermissionDenied"));
  await expect(next.client.request({ type: "Delegate", sessionId: topic.id, delegationId: "late", partnerId: "p", targetRuntimeId: runtime.id,
    projectId: "work", canDelegate: false, task: "wait" })).rejects.toMatchObject(error("NotFound"));
  await next.finish(topic.id);
  await expect(next.client.request({ type: "SendTurn", sessionId: topic.id, text: "x", partners })).rejects.toMatchObject(error("NotFound"));
  await next.send(topic.id, "继续");
  expect((await next.client.request({ type: "GetSessionInjections", sessionId: topic.id })).items.map(i => i.name)).not.toContain("delegate");
});

it("主对话正在回复时插入当前轮，只送一次", async () => {
  const { main, open, start, handBack, items, turns, driver, idle } = await setup();
  const topic = await open();
  const turn = await start(main.id, "wait");
  await handBack(topic.id);
  await wait(async () => expect(delivered(await items("topicResult"))).toEqual([true]));
  expect((await items("topicResult"))[0]!.deliveredToTurnId).toBe(turn.id);
  await idle();
  expect(await turns()).toHaveLength(1);
  expect((await items("userMessage")).map(i => i.text)).toEqual(["wait"]);
  expect(wakes(driver)).toHaveLength(1);
});

it("Agent 不支持插话时等本轮结束，期间再次交回只送最新一版", async () => {
  const driver = new TopicRuntime();
  driver.capabilities.steer = false;
  const { main, open, start, items, client, submit, turns, runtime } = await setup(driver);
  const topic = await open();
  const turn = await start(main.id, "wait");
  await client.request({ type: "Delegate", sessionId: main.id, delegationId: "d", projectId: "work", targetRuntimeId: runtime.id,
    canDelegate: false, task: "wait", notification: "none" });
  await start(topic.id, "wait");
  await submit(topic.id, { conclusion: "第一版", evidence: [] });
  await submit(topic.id, { conclusion: "第二版" });
  expect(wakes(driver)).toEqual([]);
  // 排队期间已结束的委派不再列出。
  await client.request({ type: "CancelDelegation", sessionId: main.id, delegationId: "d" });
  await client.request({ type: "CancelTurn", sessionId: main.id, turnId: turn.id });
  await wait(async () => expect(delivered(await items("topicResult"))).toEqual([false, true]));
  expect(wakes(driver)).toEqual([expect.stringContaining("第二版")]);
  expect(wakes(driver)[0]).not.toContain("unfinishedTasks");
  await wait(async () => expect(await turns()).toHaveLength(2));
});

it("取消主对话时轮次先结束、取消确认后到，排队的交回仍送达一次，子任务回执保持静默", async () => {
  const driver = new TopicRuntime();
  driver.capabilities.steer = false;
  const { main, client, open, start, submit, items, turns, idle, runtime } = await setup(driver);
  const topic = await open();
  await start(main.id, "wait");
  await client.request({ type: "Delegate", sessionId: main.id, delegationId: "d", projectId: "work", targetRuntimeId: runtime.id,
    canDelegate: false, task: "wait", notification: "after_turn" });
  await start(topic.id, "wait");
  await submit(topic.id);
  driver.cancelGate = Promise.withResolvers();
  const cancelled = client.request({ type: "CancelSession", sessionId: main.id });
  await wait(async () => {
    expect((await turns())[0]!.status).toBe("cancelled");
    expect((await items("delegation"))[0]!.status).toBe("cancelled");
  });
  expect(delivered(await items("topicResult"))).toEqual([false]);
  driver.cancelGate.resolve();
  await cancelled;
  await wait(async () => expect(delivered(await items("topicResult"))).toEqual([true]));
  await idle();
  expect(await turns()).toHaveLength(2);
  expect(wakes(driver)).toHaveLength(1);
  expect(driver.turns.some(turn => turn.text.includes('kind="receipt"'))).toBe(false);
});

it("未送达的交回在重启后补发一次", async () => {
  const driver = new TopicRuntime();
  driver.steerError = new RequestError({ type: "CommandError", code: "SessionBusy", message: "Waiting" });
  const { main, open, start, submit, items, restart } = await setup(driver);
  const topic = await open();
  await start(main.id, "approve");
  await start(topic.id, "wait");
  await submit(topic.id);
  expect(delivered(await items("topicResult"))).toEqual([false]);
  driver.steerError = undefined;
  const after = await restart();
  await wait(async () => expect(delivered(await after.items("topicResult"))).toEqual([true]));
  await after.idle();
  expect(wakes(driver)).toHaveLength(1);
});

it("插话送达不明时不重发，保持未送达", async () => {
  const { main, open, start, items, driver, submit, finish, send } = await setup();
  const topic = await open();
  await start(main.id, "wait");
  await start(topic.id, "wait");
  driver.steerError = new Error("lost");
  await submit(topic.id);
  await new Promise(resolve => setTimeout(resolve, 50));
  driver.steerError = undefined;
  await finish(topic.id);
  await finish(main.id);
  await send(main.id, "next");
  expect(delivered(await items("topicResult"))).toEqual([false]);
  expect(wakes(driver)).toEqual([]);
});

it("主对话禁止归档，话题各自归档与恢复不受影响；历史已归档主对话可随交回恢复", async () => {
  const { client, files, main, open, sessions, start, finish, handBack } = await setup();
  const a = await open(), b = await open();
  const archive = (sessionId: string, archived = true) => client.request({ type: "UpdateSession", sessionId, archived });
  await archive(b.id);
  expect(await sessions()).toEqual(expect.arrayContaining([main.id, a.id]));
  expect(await sessions()).not.toContain(b.id);
  await start(a.id, "wait");
  await expect(archive(main.id)).rejects.toMatchObject(error("Forbidden"));
  await finish(a.id);
  await expect(archive(main.id)).rejects.toMatchObject(error("Forbidden"));
  // 历史旧数据里已归档的主对话，话题交回或恢复时仍可回到列表，单独归档的话题不受影响。
  const db = new DatabaseSync(files.database);
  try {
    db.prepare("UPDATE sessions SET payload = json_set(payload, '$.archived', json('true')) WHERE id = ?").run(main.id);
  } finally {
    db.close();
  }
  expect(await sessions()).toEqual([]);
  const all = (await client.request({ type: "ListSessions", includeArchived: true })).sessions;
  expect(all.find(s => s.id === a.id)).not.toHaveProperty("archived");
  await handBack(a.id);
  expect((await sessions()).sort()).toEqual([main.id, a.id].sort());
});

it("命令行可以开话题、开始提议和列出话题", async () => {
  const { home, main, propose, open } = await setup();
  const cli = useCli(home);
  const item: TopicProposalItem = await propose(draft());
  const started = await cli("topic", "open", main.id, "--proposal", `${item.id}:${item.topics[0].id}`);
  expect(started).toMatchObject({ title: "登录方案", topicOf: main.id });
  expect(await open({ proposal: { itemId: item.id, topicId: item.topics[0].id } })).toMatchObject({ id: started.id });
  const next = await cli("topic", "open", main.id, "--title", "新", "--message", "你好", "--permission-mode", "approval-required");
  expect(next).toMatchObject({ title: "新", config: { permissionMode: "approval-required" } });
  await cli("session", "archive", next.id);
  expect((await cli("topic", "list", main.id)).map((s: Session) => s.id)).toEqual([started.id]);
  expect(await cli("topic", "list", main.id, "--archived")).toHaveLength(2);
  await expect(cli("topic", "open", main.id, "--continue", started.id, "--turn", "t")).rejects.toThrow();
});

const questions: BatchQuestions = [
  { title: "格式", question: "导出什么格式？", options: [{ label: "CSV", description: "简单" }, { label: "JSON", description: "灵活" }] },
  { title: "期限", question: "保留多久？", options: [{ label: "一周", description: "省空间" }, { label: "一个月", description: "方便" }] },
];

it("普通对话按轮次切换提问卡，不依赖委派。关闭后旧卡仍可直接发消息跳过", async () => {
  const { client, driver, runtime, start, ask, idle, send, items, tool } = await setup();
  const { id } = await client.request({ type: "CreateSession", runtimeId: runtime.id, projectId: "work", delegationTools: false });
  const list = () => client.request({ type: "GetSessionInjections", sessionId: id });
  expect((await list()).totalEstimatedTokens).toBe(0);
  await send(id, "hello");
  await client.request({ type: "SetInstructionSettings", questionCards: true });
  const turn = await start(id, "wait");
  expect(await list()).toMatchObject({ totalEstimatedTokens: 260, items: [
    { name: "ask_questions", kind: "mcpTool", estimatedTokens: 220 },
    { name: "questionCards", kind: "prompt", estimatedTokens: 40 },
  ] });
  expect(driver.turns.at(-1)?.text).toContain("Use ask_questions");
  await client.request({ type: "SetInstructionSettings", questionCards: false });
  const card = await ask(id);
  await driver.native.steerTurn(turn.id, "done");
  await idle(id);
  await send(id, "skip");
  expect(await items("questionBatch", id)).toMatchObject([{ id: card.id, status: "skipped" }]);
  expect(await list()).toMatchObject({ totalEstimatedTokens: 40, items: [{ name: "questionCards" }] });
  await expect(tool(id, "ask_questions", { questions })).rejects.toMatchObject(error("PermissionDenied"));
});

it("主对话待答期间照收排队的任务回执和话题交回，仅用户作答结算卡片", async () => {
  const { main, driver, client, start, items, ask, open, handBack, idle, runtime } = await setup();
  await client.request({ type: "SetInstructionSettings", questionCards: true });
  const turn = await start(main.id, "wait");
  const native = driver.native;
  const card = await ask(main.id);
  const child = await client.request({ type: "Delegate", sessionId: main.id, delegationId: "child", projectId: "work",
    targetRuntimeId: runtime.id, canDelegate: false, task: "report", notification: "after_turn" });
  const { items: tools } = await client.request({ type: "GetSessionInjections", sessionId: child.childSessionId! });
  expect(tools.some(i => i.name === "ask_questions" || i.name === "questionCards")).toBe(false);
  const receipt = async () => (await items("delegation"))[0]?.receipt;
  await wait(async () => expect(await receipt()).toBeDefined());
  expect((await receipt())?.deliveredToTurnId).toBeUndefined();
  await native.steerTurn(turn.id, "done");
  await wait(async () => expect((await receipt())?.deliveredToTurnId).toBeTruthy());
  await idle();
  const topic = await open();
  await handBack(topic.id);
  await wait(async () => expect(delivered(await items("topicResult"))).toEqual([true]));
  await idle();
  expect(await items("questionBatch")).toEqual([card]);
  await client.request({ type: "SendTurn", sessionId: main.id, text: "go", answers: { itemId: card.id, results: [{}, { option: 1 }] } });
  await idle();
  expect(await items("questionBatch")).toMatchObject([{ id: card.id, status: "answered" }]);
  expect(driver.turns.at(-1)?.text).toContain("A: 一个月");
});

it("交回唤醒后第一个动作就是发卡，也确认交回送达", async () => {
  const { main, driver, client, ask, open, handBack, turns, items, idle } = await setup();
  await client.request({ type: "SetInstructionSettings", questionCards: true });
  const topic = await open();
  const gate = driver.wake = Promise.withResolvers<"accepted" | "rejected" | "lost">();
  await handBack(topic.id);
  await wait(async () => expect((await turns())[0]?.status).toBe("running"));
  try {
    const card = await ask(main.id);
    expect((await items("topicResult"))[0]?.deliveredToTurnId).toBe(card.turnId);
  } finally {
    gate.resolve("accepted");
  }
  await idle();
});

it("默认只给话题提问，参数错误说明全部限制，未处理时不能再问或交回，取消不撤卡", async () => {
  const { client, tool, main, create, open, start, submit, items, files } = await setup();
  const { id: sessionId } = await open();
  for (const session of [main, await create()]) {
    await expect(tool(session.id, "ask_questions", { questions })).rejects.toMatchObject(error("PermissionDenied"));
  }
  await expect(tool(sessionId, "ask_questions", { questions })).rejects.toMatchObject(error("TurnNotActive"));
  await client.request({ type: "SetUnattended", sessionId, enabled: true });
  const command = { type: "AskQuestions", sessionId, questions } as const;
  const turn = await start(sessionId, "wait");
  await expect(client.request(command)).rejects.toMatchObject(error("PermissionDenied"));
  const option = questions[0].options[0];
  for (const args of [{}, { questions: [] }, { questions: [{ ...questions[0], options: [option, { ...option, label: " CSV " }] }] }]) {
    await expect(tool(sessionId, "ask_questions", args)).rejects.toThrow(/1 to 4.*300.*30.*2 or 3.*80.*unique.*200/);
  }
  const mcp = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => mcp.close());
  const key = randomUUID();
  for (let i = 0; i < 2; i++) expect(await mcp.request(command, key)).toEqual({ type: "Ok" });
  await expect(mcp.request({ ...command, questions: [questions[0]] }, key)).rejects.toMatchObject(error("RequestConflict"));
  await expect(client.request(command, key)).rejects.toMatchObject(error("PermissionDenied"));
  await expect(mcp.request(command)).rejects.toMatchObject(error("SessionBusy"));
  await expect(submit(sessionId)).rejects.toMatchObject(error("SessionBusy"));
  const [card] = await items("questionBatch", sessionId);
  const answers: QuestionBatchAnswers = { itemId: card!.id, results: [{ option: 0 }, {}] };
  await expect(mcp.request({ type: "SendTurn", sessionId, answers, text: "" }))
    .rejects.toMatchObject(error("PermissionDenied"));
  await client.request({ type: "CancelTurn", sessionId, turnId: turn.id });
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  expect(card).toMatchObject({ turnId: turn.id, questions, status: "pending" });
});

it("待答卡跨轮次、归档和重启保留，接着开的新话题不带卡，CLI 可部分回答并附言", async () => {
  const { open, driver, start, ask, sessions, client, idle, restart, home } = await setup();
  const { id: sessionId } = await open();
  const { id: turnId } = await start(sessionId, "wait");
  const card = await ask(sessionId);
  await driver.native.steerTurn(turnId, "done");
  await idle(sessionId);
  const suggestion = vi.fn(async () => "should not be offered");
  Object.assign(driver.native, { readSuggestion: suggestion });
  expect(await client.request({ type: "SuggestInput", sessionId, turnId })).toEqual({ type: "InputSuggestion" });
  expect(suggestion).not.toHaveBeenCalled();
  await client.request({ type: "UpdateSession", sessionId, archived: true });
  expect(await sessions()).not.toContain(sessionId);
  await client.request({ type: "UpdateSession", sessionId, archived: false });
  const next = await open({ continueFrom: sessionId, archivePrevious: true });
  expect(await sessions()).not.toContain(sessionId);
  const after = await restart();
  const cli = useCli(home);
  expect(await cli("topic", "questions", next.id)).toEqual([]);
  await after.client.request({ type: "UpdateSession", sessionId, archived: false });
  expect(await cli("topic", "questions", sessionId)).toEqual([card]);
  const results = [{}, { text: "两天" }];
  const text = "Q: 导出什么格式？\nA: (no answer)\nQ: 保留多久？\nA: 两天\n\n先试用";
  expect(await cli("topic", "answer", sessionId, card.id, JSON.stringify(results), "先试用")).toMatchObject({ text });
  await after.idle(sessionId);
  expect(driver.turns.at(-1)?.text).toBe(text);
  expect((await after.items("userMessage", sessionId)).at(-1)).toMatchObject({ text, answersTo: { itemId: card.id, text: "先试用" } });
  expect(await after.items("questionBatch", sessionId)).toMatchObject([{ status: "answered", results }]);
  expect(await cli("topic", "questions", sessionId)).toEqual([]);
});

it("两端同时回答只发一次，同请求重发返回原结果，卡片更新先于 TurnStarted 和用户消息", async () => {
  const { client, connect, driver, open, ask, snap, start, idle, items } = await setup();
  const other = await connect();
  const { id: sessionId } = await open();
  const turn = await start(sessionId, "wait");
  const { id: itemId } = await ask(sessionId);
  await driver.native.steerTurn(turn.id, "done");
  await idle(sessionId);
  const input = { type: "SendTurn", sessionId, text: "补充" } as const;
  await expect(client.request({ ...input, answers: { itemId: (await items("userMessage", sessionId))[0]!.id, results: [{ option: 0 }] } }))
    .rejects.toMatchObject(error("NotFound"));
  await expect(client.request({ ...input, answers: { itemId, results: [{ option: 0 }] } })).rejects.toMatchObject(error("InvalidArguments"));
  await expect(client.request({ ...input, answers: { itemId, results: [{ option: 2 }, {}] } })).rejects.toMatchObject(error("InvalidArguments"));
  const stream = await subscribe(other, sessionId, (await snap(sessionId)).cursor);
  stream.credit(3);
  const command = { ...input, answers: { itemId, results: [{ option: 1 }, { text: "永久" }] } } satisfies Command;
  const keys = [randomUUID(), randomUUID()];
  const results = await Promise.allSettled([client.request(command, keys[0]), other.request(command, keys[1])]);
  const winner = results.findIndex(r => r.status === "fulfilled");
  expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: error("NotPending") });
  expect(results[winner]).toEqual({ status: "fulfilled", value: await client.request(command, keys[winner]) });
  expect(await stream.event()).toMatchObject({ type: "ItemUpdated", item: { id: itemId, status: "answered" } });
  expect(await stream.event()).toMatchObject({ type: "TurnStarted" });
  expect(await stream.event()).toMatchObject({ type: "ItemAdded", item: { type: "userMessage", answersTo: { itemId, text: "补充" } } });
  await idle(sessionId);
  expect(driver.turns.map(t => t.text)).toEqual(["wait", "Q: 导出什么格式？\nA: JSON\nQ: 保留多久？\nA: 永久\n\n补充"]);
});

// 发卡轮已经结束，后台续写轮仍能插话。待答卡属于上一轮。
async function resumeInBackground(driver: TopicRuntime, turnId: string) {
  const { native } = driver;
  Object.assign(native, { continued: vi.fn().mockResolvedValueOnce("background done") });
  const send = native.sendTurn.bind(native);
  vi.spyOn(native, "sendTurn").mockImplementationOnce((turn, callbacks) => send({ ...turn, text: "wait" }, callbacks));
  await native.steerTurn(turnId, "done");
  await wait(() => expect(driver.turns.at(-1)).toMatchObject({ continues: true }));
  return driver.turns.at(-1)!.id;
}

it.each(["SteerTurn", "SendTurn"] as const)("提问后立即 %s 回答，等发卡轮结束后才送达下一轮", async type => {
  const { client, connect, driver, open, start, ask, items, turns, idle } = await setup();
  const other = await connect();
  const { id: sessionId } = await open();
  const { id: turnId } = await start(sessionId, "wait");
  const card = await ask(sessionId);
  const answers: QuestionBatchAnswers = { itemId: card.id, results: [{ option: 0 }, { option: 0 }] };
  const command = type === "SteerTurn" ? { type, sessionId, turnId, answers, text: "" } : { type, sessionId, answers, text: "" };
  const key = randomUUID();
  const pending = Promise.allSettled([client.request(command, key)]);
  // 同一连接后发的快照确认回答已进入 daemon。
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  expect(driver.steered).toEqual([]);
  await expect(other.request(command)).rejects.toMatchObject(error("NotPending"));
  await driver.native.steerTurn(turnId, "done");
  expect(await pending).toMatchObject([{ status: "fulfilled", value: { type: type === "SteerTurn" ? "Ok" : "Turn" } }]);
  expect(await pending).toEqual([{ status: "fulfilled", value: await other.request(command, key) }]);
  await idle(sessionId);
  const all = await turns(sessionId);
  expect(all).toHaveLength(2);
  const text = "Q: 导出什么格式？\nA: CSV\nQ: 保留多久？\nA: 一周";
  expect(driver.turns.map(turn => turn.text)).toEqual(["wait", text]);
  expect((await items("userMessage", sessionId)).at(-1)).toMatchObject({ turnId: all[1]!.id, text, answersTo: { itemId: card.id } });
  expect(await items("questionBatch", sessionId)).toMatchObject([{ status: "answered" }]);
});

it("取消排队的回答会释放提问卡，原轮结束后不再发送", async () => {
  const { client, driver, open, start, ask, idle, items } = await setup();
  const { id: sessionId } = await open();
  const { id: turnId } = await start(sessionId, "wait");
  const card = await ask(sessionId);
  const command = { type: "SendTurn", sessionId, text: "", answers: { itemId: card.id, results: [{ option: 0 }, {}] } } satisfies Command;
  const pending = client.request(command, "cancel");
  client.cancel("cancel");
  await expect(pending).rejects.toMatchObject(error("Cancelled"));
  await driver.native.steerTurn(turnId, "done");
  await idle(sessionId);
  expect(driver.turns).toHaveLength(1);
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  await client.request(command);
  await idle(sessionId);
});

it("跳过统一提问卡会继续对话，旧消息不跳过后来才提出的问题", async () => {
  const { client, driver, open, start, ask, idle, items } = await setup();
  const { id: sessionId } = await open();
  const { id: turnId } = await start(sessionId, "wait");
  const card = await ask(sessionId);
  await driver.native.steerTurn(turnId, "done");
  await idle(sessionId);
  await client.request({ type: "SendTurn", sessionId, text: "旧消息", skipQuestions: [] });
  await idle(sessionId);
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  const skip = { type: "SkipQuestion", sessionId, questionId: card.id } as const;
  await client.request(skip, "skip");
  await idle(sessionId);
  await client.request(skip, "skip");
  await expect(client.request(skip)).rejects.toMatchObject(error("NotPending"));
  expect(driver.turns).toHaveLength(3);
  expect(driver.turns.at(-1)?.text).toContain("skipped");
  expect(await items("questionBatch", sessionId)).toMatchObject([{ id: card.id, status: "skipped" }]);
});

it("待答时直接发消息也等到下一轮再跳过，后续插话不能抢先", async () => {
  const { client, driver, open, start, ask, idle, items } = await setup();
  const { id: sessionId } = await open();
  const { id: turnId } = await start(sessionId, "wait");
  const card = await ask(sessionId);
  const command = { type: "SteerTurn", sessionId, turnId } as const;
  const first = client.request({ ...command, text: "第一句" });
  await expect(client.request({ ...command, text: "第二句" })).rejects.toMatchObject(error("TurnNotActive"));
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  expect(driver.steered).toEqual([]);
  await driver.native.steerTurn(turnId, "done");
  await first;
  await idle(sessionId);
  expect(driver.turns.map(turn => turn.text)).toEqual(["wait", "第一句"]);
  expect(await items("questionBatch", sessionId)).toMatchObject([{ id: card.id, status: "skipped" }]);
});

it("插话确认前占住卡，拒收和送达不明不改卡。只选推荐也算用户发言并写进原话", async () => {
  const { client, connect, driver, propose, open, ask, items, submit } = await setup();
  const proposal = await propose({ ...draft(), message: "wait" });
  const { id: sessionId } = await open({ proposal: { itemId: proposal.id, topicId: proposal.topics[0].id } });
  const card = await ask(sessionId);
  const answers: QuestionBatchAnswers = { itemId: card.id, results: [{ option: 0 }, { option: 0 }] };
  const turnId = await resumeInBackground(driver, card.turnId);
  const command = { type: "SteerTurn", sessionId, turnId, answers, text: "" } as const;
  driver.steerError = new RequestError({ type: "CommandError", code: "SessionBusy", message: "busy" });
  await expect(client.request(command)).rejects.toMatchObject(error("SessionBusy"));
  const attempts = vi.spyOn(driver.native, "steerTurn");
  driver.steerError = new Error("lost");
  const key = randomUUID();
  await expect(client.request(command, key)).rejects.toMatchObject(error("SteerUnconfirmed"));
  const other = await connect();
  driver.steerError = undefined;
  await expect(other.request(command, key)).rejects.toMatchObject(error("SteerUnconfirmed"));
  await expect(other.request({ ...command, text: "改过的备注" }, key)).rejects.toMatchObject(error("RequestConflict"));
  expect(attempts).toHaveBeenCalledOnce();
  attempts.mockRestore();
  const gate = Promise.withResolvers<void>();
  const steer = vi.spyOn(driver.native, "steerTurn").mockReturnValueOnce(gate.promise);
  const pending = client.request(command);
  await wait(() => expect(steer).toHaveBeenCalled());
  await expect(other.request(command)).rejects.toMatchObject(error("NotPending"));
  await expect(other.request({ type: "SendTurn", sessionId, answers, text: "保留" })).rejects.toMatchObject(error("NotPending"));
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  expect(await items("userMessage", sessionId)).toHaveLength(1);
  gate.resolve();
  await pending;
  const text = "Q: 导出什么格式？\nA: CSV\nQ: 保留多久？\nA: 一周";
  expect(steer.mock.calls[0]![1]).toBe(text);
  expect((await items("userMessage", sessionId)).at(-1)?.answersTo).toEqual({ itemId: card.id });
  await submit(sessionId);
  const [result] = await items("topicResult", sessionId);
  expect(readFileSync(join(result!.recordPath, "quotes.md"), "utf8")).toContain(text);
});

it.each([true, false])("插话占住卡时后续普通消息照常送达，只有第一句决定是否跳过，确认 %s", async confirmed => {
  const { client, driver, open, start, ask, idle, items } = await setup();
  const { id: sessionId } = await open();
  await start(sessionId, "wait");
  const card = await ask(sessionId);
  const turnId = await resumeInBackground(driver, card.turnId);
  const gate = Promise.withResolvers<void>();
  const steer = vi.spyOn(driver.native, "steerTurn").mockReturnValueOnce(gate.promise);
  const command = { type: "SteerTurn", sessionId, turnId } as const;
  const first = client.request({ ...command, text: "第一句" });
  onTestFinished(async () => {
    gate.resolve();
    await Promise.allSettled([first]);
  });
  await wait(() => expect(steer).toHaveBeenCalledOnce());
  await expect(start(sessionId, "还在回复")).rejects.toMatchObject(error("TurnBusy"));
  await client.request({ ...command, text: "第二句" });
  await idle(sessionId);
  // 原轮已结束，第一句的送达确认还没到。新一轮也不动这张卡。
  await start(sessionId, "另开一轮");
  await idle(sessionId);
  expect((await items("userMessage", sessionId)).map(item => item.text)).toEqual(["wait", "第二句", "另开一轮"]);
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  if (confirmed) {
    gate.resolve();
    await first;
  } else {
    gate.reject(new RequestError({ type: "CommandError", code: "SessionBusy", message: "busy" }));
    await expect(first).rejects.toMatchObject(error("SessionBusy"));
  }
  expect(await items("questionBatch", sessionId)).toMatchObject([{ id: card.id, status: confirmed ? "skipped" : "pending" }]);
});

it("普通插话不跳过受理后才出现的卡，旧客户端直接发消息则跳过", async () => {
  const { client, driver, open, start, ask, items, files, idle } = await setup();
  const { id: sessionId } = await open();
  const turn = await start(sessionId, "wait");
  const gate = Promise.withResolvers<void>();
  const steer = vi.spyOn(driver.native, "steerTurn").mockReturnValueOnce(gate.promise);
  const pending = client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "先说一句" });
  await wait(() => expect(steer).toHaveBeenCalled());
  const card = await ask(sessionId);
  gate.resolve();
  await pending;
  await driver.native.steerTurn(turn.id, "done");
  await idle(sessionId);
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  const mcp = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => mcp.close());
  mcp.features.questionBatches = client.features.questionBatches = false;
  await expect(callTool(mcp, sessionId, "ask_questions", { questions })).rejects.toMatchObject(error("PermissionDenied"));
  await expect(client.request({ type: "SendTurn", sessionId, text: "", answers: { itemId: card.id, results: [{ option: 1 }, {}] } }))
    .rejects.toMatchObject(error("PeerUnsupported"));
  await start(sessionId, "另有想法");
  await idle(sessionId);
  expect(await items("questionBatch", sessionId)).toMatchObject([{ status: "skipped" }]);
  expect(driver.turns.at(-1)?.text).toBe("另有想法");
});

it.each([true, false])("收到输入前断线，恢复本轮处理的卡，保留用户消息，带回答 %s", async answered => {
  const { client, driver, open, start, ask, items, idle, turns } = await setup();
  const { id: sessionId } = await open();
  const turn = await start(sessionId, "wait");
  const card = await ask(sessionId);
  await driver.native.steerTurn(turn.id, "done");
  await idle(sessionId);
  vi.spyOn(driver.native, "sendTurn").mockImplementationOnce(() => { throw new Error("closed"); });
  const command = { type: "SendTurn", sessionId, text: "继续", answers: answered ? { itemId: card.id, results: [{ option: 1 }, {}] } : undefined } satisfies Command;
  const failed = await client.request(command);
  await wait(async () => expect((await turns(sessionId)).at(-1)?.status).toBe("failed"));
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  expect((await items("userMessage", sessionId)).at(-1)).toMatchObject({ turnId: failed.id, text: failed.text });
  await client.request(command);
  await idle(sessionId);
  expect((await items("questionBatch", sessionId))[0]?.status).toBe(answered ? "answered" : "skipped");
});

it("主对话回复和插件唤醒不跳过卡，轮前钩子拒绝时恢复，收到后才失败则保留答案", async () => {
  const { main, client, open, start, ask, items, turns, home, driver, idle, finish, files } = await setup();
  const { id: sessionId } = await open();
  const turn = await start(sessionId, "wait");
  const card = await ask(sessionId);
  await driver.native.steerTurn(turn.id, "done");
  await idle(sessionId);
  await client.request({ type: "SendTurn", sessionId: main.id, references: [sessionId], text: "wait" });
  const mcp = await Client.connect(files.socket, { sessionId: main.id });
  onTestFinished(() => mcp.close());
  await mcp.request({ type: "SendSessionMessage", sessionId, text: "参考主对话" });
  await idle(sessionId);
  await finish(main.id);
  expect((await items("userMessage", sessionId)).at(-1)?.origin).toEqual({ kind: "session", sessionId: main.id });
  expect(await items("questionBatch", sessionId)).toEqual([card]);

  const path = sessionProbe();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  const pluginId = "probe";
  await client.request({ type: "SetPluginEnabled", pluginId, enabled: true });
  await client.request({ type: "SetSessionPlugins", sessionId, plugins: [{ pluginId }] });
  await client.request({ type: "InvokePluginAction", pluginId, actionId: "echo", values: { text: "send:" + sessionId + ":hello" } });
  await wait(async () => expect((await turns(sessionId)).at(-1)).toMatchObject({ origin: { pluginId }, status: "completed" }));
  expect(await items("questionBatch", sessionId)).toEqual([card]);
  for (const phase of ["starting", "ending"]) {
    writeFileSync(join(home, "plugin-data", pluginId, "config.json"), JSON.stringify({ ["turn." + phase]: { fail: true } }));
    const reply = await client.request({ type: "SendTurn", sessionId, answers: { itemId: card.id, results: [{ option: 1 }, {}] }, text: "" });
    await wait(async () => expect((await turns(sessionId)).at(-1)).toMatchObject({ id: reply.id, status: "failed" }));
    expect((await items("questionBatch", sessionId))[0]?.status).toBe(phase === "starting" ? "pending" : "answered");
  }
});

it("回答已送到，带着下一张待答卡重启，只能答新卡", async () => {
  const { client, open, driver, start, ask, idle, restart } = await setup();
  const { id: sessionId } = await open();
  const turn = await start(sessionId, "wait");
  const first = await ask(sessionId);
  await driver.native.steerTurn(turn.id, "done");
  await idle(sessionId);
  const send = driver.native.sendTurn.bind(driver.native);
  vi.spyOn(driver.native, "sendTurn").mockImplementationOnce((turn, callbacks) => send({ ...turn, text: "wait" }, callbacks));
  const command = { type: "SendTurn", sessionId, text: "", answers: { itemId: first.id, results: [{ option: 1 }, {}] } } satisfies Command;
  await client.request(command);
  const next = await ask(sessionId);
  const after = await restart();
  expect(await after.items("questionBatch", sessionId)).toMatchObject([{ id: first.id, status: "answered" }, next]);
  await expect(after.client.request(command)).rejects.toMatchObject(error("NotPending"));
  await after.client.request({ ...command, answers: { ...command.answers, itemId: next.id } });
  await after.idle(sessionId);
});

it("Domo 主对话的每条用户消息都附记账提醒，插话也一样；命令、话题和没有账本的协调插件不附", async () => {
  const ledger = [{ name: "task", description: "Ledger.", inputSchema: { type: "object", properties: {} } }];
  const note = '<tenon-event kind="ledger"';
  const { driver, client, main, send, start, idle, turns, snap, open } = await setup(new TopicRuntime(), ledger);
  await send(main.id, "/compact now");
  await start(main.id, "wait");
  await client.request({ type: "SteerTurn", sessionId: main.id, turnId: (await turns()).at(-1)!.id, text: "done" });
  await idle();
  expect(driver.sent[0]).not.toContain(note);
  expect(driver.sent[1]).toContain("wait\n\n" + note);
  expect(driver.steered).toEqual([expect.stringContaining("done\n\n" + note)]);
  expect(JSON.stringify((await snap()).items)).not.toContain(note);
  const topic = await open({ message: { text: "聊聊" } });
  await idle(topic.id);
  expect(driver.sent.at(-1)).not.toContain(note);
  const plain = await setup();
  await plain.send(plain.main.id, "第一件事");
  expect(plain.driver.sent[0]).not.toContain(note);
});
