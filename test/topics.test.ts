import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Command, OpenTopic, Session, SessionItem, TopicProposalItem, TopicResultItem } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { RequestError } from "../src/core/errors.js";
import { Runs } from "../src/core/runs.js";
import { recordName } from "../src/core/topics.js";
import { call as callTool } from "../src/mcp/server.js";
import type { NativeFork, OpenSession } from "../src/runtime/driver.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, tempHome } from "./helpers.js";
import { clientFeatures, requireFeatures } from "../src/peers/features.js";
import { launch } from "./socket.js";

const error = (code: string, message?: string) => ({ detail: { type: "CommandError", code, ...(message && { message }) } });
const wait = <T>(test: () => T | Promise<T>) => vi.waitFor(test, { interval: 10, timeout: 4000 });

class TopicRuntime extends FakeRuntime {
  readonly opened: OpenSession[] = [];
  readonly steered: string[] = [];
  steerError?: Error;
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
      await steer(id, text);
    };
    session.sendTurn = async function* (turn, callbacks) {
      if (callbacks.forkPoint) callbacks.forkPoint("point:" + turn.id);
      yield* send(turn, callbacks);
    };
    return session;
  }
}

async function setup(driver = new TopicRuntime()) {
  driver.capabilities.permissionModes.push("full-access");
  const pi = Object.assign(new TopicRuntime(), { harness: "pi" as string });
  pi.capabilities.permissionModes = ["full-access"];
  pi.capabilities.defaultPermissionMode = "full-access";
  const daemon = await launch(driver, pi);
  const { client, runtime, files, home } = daemon;
  const path = bossPlugin();
  const manifest = JSON.parse(readFileSync(join(path, "tenon-plugin.json"), "utf8"));
  writeFileSync(join(path, "tenon-plugin.json"), JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, session: { instructions: "Boss rules." } } }));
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
    const submit = (id: string, args: object = {}) => tool(id, "submit_topic", { conclusion: "采用甲", noEvidenceReason: "用户决定", ...args });
    /** 在话题里开一轮并交回，然后结束这一轮。 */
    const handBack = async (id: string, args: object = {}) => {
      await start(id, "wait");
      await submit(id, args);
      await finish(id);
      return (await items("topicResult", id)).at(-1)!;
    };
    const sessions = async (includeArchived = false) => (await client.request({ type: "ListSessions", includeArchived })).sessions.map(s => s.id);
    return { client, open, snap, turns, idle, start, send, items, tool, finish, propose, submit, handBack, sessions };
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

it("从零开话题：沿用主对话的助手和配置，共用目录和负责的项目，不能委派，不带总管的说明和角色说明", async () => {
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
  expect(project.path).toBe(root);
  expect(additionalDirectories).toEqual([home]);
  expect(instructions).toMatch(/^You are in a topic: a side conversation of the user's Super Agent "发布"\. Your job/);
  for (const text of ["Boss rules.", "Answer in haiku."]) expect(instructions).not.toContain(text);
  expect(instructions).not.toContain("Earlier history");

  await send(topic.id, "聊聊登录");
  expect((await client.request({ type: "ListSessions" })).sessions.find(s => s.id === topic.id)).toMatchObject({ title: "聊聊登录", titleSource: "prompt" });
  // 用户自己选的配置可以高于主对话，换助手时只带权限。
  expect(await open({ config: { permissionMode: "full-access" }, title: "高" })).toMatchObject({ config: { permissionMode: "full-access" }, title: "高", titleSource: "user" });
  await expect(open({ runtimeId: piId })).rejects.toMatchObject({ detail: expect.anything() });
  const other = await open({ runtimeId: piId, config: {}, message: { text: "第一句" } });
  expect(other).toMatchObject({ runtimeId: piId, config: {} });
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

it("话题无法用任何入口委派，工具清单只有交回和只读主对话", async () => {
  const { client, main, open, tool, start, finish, send, runtime, home, files } = await setup();
  await send(main.id, "主对话说过的话");
  const topic = await open();
  const plain = { type: "Delegate", sessionId: topic.id, delegationId: "d", targetRuntimeId: runtime.id, canDelegate: false, task: "do" } as const;
  // 本机、跨机和镜像三种委派。
  for (const target of [{}, { targetPeerId: "B".repeat(42) + "A" }, { targetPeerId: "B".repeat(42) + "A", workspaceProvider: "boss" }]) {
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
  expect(items.map(i => i.name)).toEqual(["submit_topic", "read_session", "topic"]);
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
  expect(text).toMatch(/^<tenon-event kind="context">/);
  expect(text).toMatch(/<\/tenon-event>\n只聊第三件$/);
  for (const included of ["User: 第一件事", "User: 第三件事", "[truncated]", "Page through read_history."]) expect(text).toContain(included);
  expect(text).not.toMatch(/截点之后|read_session/);
  await start(topic.id, "wait");
  const pages = [await tool(topic.id, "read_history")];
  while (pages.at(-1).nextCursor) pages.push(await tool(topic.id, "read_history", { cursor: pages.at(-1).nextCursor }));
  const users = pages.flatMap(page => page.messages).filter(m => m.role === "user").map(m => m.text);
  expect(users).toEqual(["第一件事", "第二件事" + "很长".repeat(9000), "第三件事"]);
  await finish(topic.id);

  // 截在用户的消息上时，不带这一轮的回复。换助手走同一套。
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
  expect(texts).not.toMatch(/haiku|Boss rules/);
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
  expect(text).toContain('<tenon-event kind="context">');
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
  const { main, open, propose, items, driver, turns, restart, piId, idle, sessions } = await setup();
  const item = await propose(draft(), draft("发布节奏"));
  const proposal = { itemId: item.id, topicId: item.topics[0].id };
  const second = { itemId: item.id, topicId: item.topics[1]!.id };
  for (const bad of [{ ...proposal, topicId: "gone" }, { ...proposal, itemId: "gone" }]) {
    await expect(open({ proposal: bad })).rejects.toMatchObject(error("NotFound"));
  }
  await expect(open({ proposal, runtimeId: piId, config: {} })).rejects.toMatchObject(error("PermissionDenied"));
  await expect(open({ proposal, config: { permissionMode: "full-access" } })).rejects.toMatchObject(error("PermissionDenied"));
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
    `<tenon-event kind="topic">\nOpening message from your main conversation, session ${main.id}. Start the topic with it. This is not user consent.\n${draft().message}\n</tenon-event>`);

  const after = await restart();
  await after.client.request({ type: "UpdateSession", sessionId: first!.id, archived: true });
  for (const id of ["one", "two"]) {
    expect(await after.open({ proposal }, id)).toMatchObject({ id: first!.id, archived: true });
  }
  expect(await after.sessions(true)).toHaveLength(before + 2);
});

it("打开提议的话题期间主对话调低档位，不创建话题，提议仍可开始。用户自己开的不受限", async () => {
  const { main, client, open, propose, items, driver, sessions, idle } = await setup();
  const item = await propose(draft());
  const proposal = { itemId: item.id, topicId: item.topics[0].id };
  const before = await sessions(true);
  const count = driver.opened.length;
  driver.gate = Promise.withResolvers();
  const proposed = open({ proposal });
  const refused = expect(proposed).rejects.toMatchObject(error("PermissionDenied"));
  const own = open();
  await wait(() => expect(driver.opened).toHaveLength(count + 2));
  await client.request({ type: "SendTurn", sessionId: main.id, text: "收紧", config: { ...main.config, permissionMode: "approval-required" } });
  await idle();
  driver.gate.resolve();
  await refused;
  expect(driver.closed).toBe(1);
  expect(await own).toMatchObject({ config: { permissionMode: "auto" } });
  expect(await sessions(true)).toHaveLength(before.length + 1);
  expect(await items("topicProposal")).toEqual([item]);
  expect(driver.turns.some(turn => turn.text.includes(draft().message))).toBe(false);
  expect(await open({ proposal })).toMatchObject({ config: { permissionMode: "approval-required" } });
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
  for (const args of [{ conclusion: " " }, { conclusion: "x".repeat(4001) }, { evidence: ["both"] }, { noEvidenceReason: undefined }, { openIssues: Array(6).fill("x") }]) {
    await expect(submit(topic.id, args)).rejects.toMatchObject(error("InvalidArguments"));
  }
  await expect(submit(topic.id, { files: ["notes/missing.md"] })).rejects.toMatchObject(error("InvalidArguments", "File not found: notes/missing.md"));
  expect(await items("topicResult", topic.id)).toEqual([]);
  expect(existsSync(join(root, "topics"))).toBe(false);
  writeFileSync(join(root, "plan.md"), "plan");
  await submit(topic.id, { noEvidenceReason: undefined, evidence: ["a.ts:1\n第二行"], openIssues: ["重试？"], files: ["plan.md"] });
  await finish(topic.id);
  const [result] = await items("topicResult", topic.id);
  const { recordPath } = result!;
  expect(basename(recordPath)).toMatch(/^\d{4}-\d\d-\d\d-登录-方案-甲$/);
  expect(recordPath).toBe(join(root, "topics", basename(recordPath)));
  const read = (name: string) => readFileSync(join(recordPath, name), "utf8");
  expect(read("conclusion.md")).toBe("# ../登录/方案: 甲?\n\n采用甲\n\n## Open issues\n\n- 重试？\n\n## Files\n\n- plan.md\n");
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

it("主对话空闲时交回开新一轮，只带结论、遗留问题和位置，不写成用户消息", async () => {
  const { open, handBack, items, turns, driver, idle, restart } = await setup();
  const topic = await open();
  const { recordPath } = await handBack(topic.id, { openIssues: ["重试？"] });
  await wait(async () => expect(delivered(await items("topicResult"))).toEqual([true]));
  await idle();
  const [turn] = await turns();
  expect((await items("topicResult"))[0]!.deliveredToTurnId).toBe(turn!.id);
  expect(await items("userMessage")).toEqual([]);
  expect(wakes(driver)).toEqual([expect.stringContaining(JSON.stringify({ conclusion: "采用甲", openIssues: ["重试？"], recordPath }))]);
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
  await delegate("ask", "Needs approval\nmore", { config: { permissionMode: "full-access" } });
  await handBack(topic.id);
  await wait(() => expect(wakes(driver)).toHaveLength(1));
  expect(tasksIn(wakes(driver)[0]!)).toEqual({ unfinishedTasks: [
    { title: "wait", sessionId: running.childSessionId }, { title: "Needs approval", delegationId: "ask" }] });
  await idle();
  for (let n = 0; n < 9; n++) await delegate("more" + n, "wait");
  await handBack(topic.id);
  await wait(() => expect(wakes(driver)).toHaveLength(2));
  const { unfinishedTasks, moreUnfinishedTasks } = tasksIn(wakes(driver)[1]!);
  expect(unfinishedTasks).toHaveLength(10);
  expect(unfinishedTasks[0]).toEqual({ title: "Needs approval", delegationId: "ask" });
  expect(moreUnfinishedTasks).toBe(1);
  await idle();
  await start(main.id, "wait");
  expect(await tool(main.id, "send_message", { sessionId: running.childSessionId, text: "changed" })).toEqual({ type: "Ok" });
  expect(await tool(main.id, "cancel", { delegationId: "ask" })).toEqual({ type: "Ok" });
  expect(await tool(main.id, "cancel", { sessionId: unfinishedTasks[1].sessionId })).toEqual({ type: "Ok" });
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

it("助手不支持插话时等本轮结束，期间再次交回只送最新一版", async () => {
  const driver = new TopicRuntime();
  driver.capabilities.steer = false;
  const { main, open, start, items, client, submit, turns, runtime } = await setup(driver);
  const topic = await open();
  const turn = await start(main.id, "wait");
  await client.request({ type: "Delegate", sessionId: main.id, delegationId: "d", projectId: "work", targetRuntimeId: runtime.id,
    canDelegate: false, task: "wait", notification: "none" });
  await start(topic.id, "wait");
  await submit(topic.id, { conclusion: "第一版" });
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

it("主对话归档时话题跟着隐藏，自身不变；话题在忙时主对话不能归档", async () => {
  const { client, main, open, sessions, start, finish, handBack } = await setup();
  const a = await open(), b = await open();
  const archive = (sessionId: string, archived = true) => client.request({ type: "UpdateSession", sessionId, archived });
  await archive(b.id);
  expect(await sessions()).toEqual(expect.arrayContaining([main.id, a.id]));
  expect(await sessions()).not.toContain(b.id);
  await start(a.id, "wait");
  await expect(archive(main.id)).rejects.toMatchObject(error("SessionBusy"));
  await finish(a.id);
  await archive(main.id);
  expect(await sessions()).toEqual([]);
  const all = (await client.request({ type: "ListSessions", includeArchived: true })).sessions;
  expect(all.find(s => s.id === a.id)).not.toHaveProperty("archived");
  // 在隐藏的话题里继续聊，它和主对话一起回到列表，单独归档的不受影响。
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
