import type { Command, Delegate, DelegationItem, SessionPlugin, Snapshot, Turn } from "@tenonade/protocol";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { resultPrompt, resultReminder } from "../src/core/instructions.js";
import { call as callTool } from "../src/mcp/server.js";
import type { OpenSession } from "../src/runtime/driver.js";
import { taskText } from "./fixtures/task.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, tempHome, testCore, testProject } from "./helpers.js";
import { remotePair } from "./remote-pair.js";
import { launch } from "./socket.js";

const wait = <T>(test: () => T | Promise<T>) => vi.waitFor(test, { interval: 10, timeout: 4000 });
const plugins: SessionPlugin[] = [{ pluginId: "boss", projectIds: ["work"] }];

// 每轮都停住等测试放行，便于在轮次中途提交。
class Paused extends FakeRuntime {
  readonly texts: string[] = [];
  auto = false;

  override async startSession(input: OpenSession) { return this.pause(await super.startSession(input)); }
  override async resumeSession(input: OpenSession, id: string) { return this.pause(await super.resumeSession(input, id)); }

  private pause<T extends Awaited<ReturnType<FakeRuntime["startSession"]>>>(session: T) {
    const send = session.sendTurn.bind(session);
    session.sendTurn = (turn: Turn, callbacks) => {
      const text = taskText(turn.text);
      this.texts.push(text);
      const own = !text.includes("<tenon-event") && /(?:^|\n)(huge|approve)$/.exec(text)?.[1];
      return send({ ...turn, text: own || (this.auto || text.includes('kind="receipt"') || text.includes('kind="plugin"') ? "ok" : "wait") }, callbacks);
    };
    const steer = session.steerTurn.bind(session);
    // 模拟插件提醒插话失败，消息要留到重启后。
    session.steerTurn = async (id, text) => {
      if (text.includes('kind="plugin"')) throw new Error("Steer failed");
      return steer(id, text);
    };
    return session;
  }
}

async function install(client: Client) {
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
}

const turns = ({ entities }: Snapshot) => entities.filter(e => e.type === "Turn");

function tools(client: Client, socket: string) {
  const snap = (sessionId: string) => client.request({ type: "GetSnapshot", sessionId });
  const running = (id: string, count: number) => wait(async () => {
    const all = turns(await snap(id));
    expect(all).toHaveLength(count);
    expect(all.at(-1)!.status).toBe("running");
    return all.at(-1)!;
  });
  // 放行当前轮次，text 成为它的最后回复。
  const finish = async (id: string, text = "full reply") => {
    const turn = turns(await snap(id)).at(-1)!;
    return client.request({ type: "SteerTurn", sessionId: id, turnId: turn.id, text });
  };
  const mcp = async (sessionId: string, name: string, args: object = {}) => {
    const local = await Client.connect(socket, { sessionId });
    try { return await callTool(local, sessionId, name, args as Record<string, unknown>) as Record<string, any>; } finally { local.close(); }
  };
  const card = async (id: string, delegationId = "d") => (await snap(id)).items.find((i): i is DelegationItem =>
    i.type === "delegation" && i.delegation.id === delegationId)!;
  return { snap, running, finish, mcp, card };
}

async function setup(boss = true) {
  const driver = new Paused();
  const daemon = await launch(driver);
  const { client, runtime, files } = daemon;
  await install(client);
  const { id: root } = await client.request({ type: "CreateSession", runtimeId: runtime.id, ...(boss ? { plugins } : { projectId: "work" }) });
  const command: Delegate = { type: "Delegate", sessionId: root, delegationId: "d", targetRuntimeId: runtime.id, canDelegate: true, task: "work" };
  const delegate = async (fields: Partial<Delegate> = {}) => (await client.request({ ...command, ...fields })).childSessionId!;
  const wakes = () => driver.texts.filter(text => text.includes('kind="receipt"'));
  const reminders = () => driver.texts.filter(text => text.includes(resultReminder));
  // 等到没有轮次在跑，再确认唤醒次数不再增加。
  const settled = async (count: number) => {
    await wait(async () => {
      expect(wakes()).toHaveLength(count);
      expect(turns(await tools(client, files.socket).snap(root)).every(t => t.status !== "running")).toBe(true);
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(wakes()).toHaveLength(count);
  };
  return { ...daemon, ...tools(client, files.socket), driver, root, command, delegate, wakes, reminders, settled };
}

it("子会话带说明和工具，同轮以最后一次提交为准，总管只收摘要", async () => {
  const { delegate, driver, mcp, finish, card, root, settled, wakes, reminders, client } = await setup();
  const start = vi.spyOn(driver, "startSession");
  const child = await delegate();
  expect(driver.texts).toEqual(["work"]);
  expect(start.mock.lastCall![0].instructions).toContain(resultPrompt);
  const { items } = await client.request({ type: "GetSessionInjections", sessionId: child });
  expect(items.map(i => i.name)).toEqual(expect.arrayContaining(["submit_result", "submitResult"]));
  await mcp(child, "submit_result", { outcome: "partial", summary: "first" });
  await expect(mcp(child, "submit_result", { outcome: "done", summary: "x".repeat(1201) }))
    .rejects.toMatchObject({ detail: { code: "InvalidArguments", message: expect.stringContaining("1200") } });
  await mcp(child, "submit_result", { outcome: "done", summary: "second", openIssues: ["no tests"], decision: "Ship it?" });
  await finish(child, "SECRET FULL REPLY");
  await settled(1);
  expect(reminders()).toEqual([]);
  expect(wakes()[0]).toContain('"outcome":"done"');
  expect(wakes()[0]).toMatch(/"summary":"second"[^]*read_session with this delegationId and revision/);
  expect(wakes()[0]).not.toMatch(/SECRET|first/);
  expect((await card(root)).receipt).toMatchObject({ revision: 1, text: "SECRET FULL REPLY",
    summary: { submitted: true, outcome: "done", text: "second", openIssues: ["no tests"], decision: "Ship it?" } });
  expect(await mcp(root, "read_session", { delegationId: "d" })).toEqual({ items: [{ type: "reply", revision: 1, status: "completed",
    text: "SECRET FULL REPLY" }] });
});

it("漏交时提醒一次，补交后只唤醒一次，回执仍对应原来那一轮。下一轮照此处理", async () => {
  const { delegate, mcp, finish, card, root, settled, reminders, running, snap, wakes } = await setup();
  const child = await delegate();
  const [work] = turns(await snap(child));
  await finish(child, "the answer");
  await running(child, 2);
  expect(reminders()).toHaveLength(1);
  expect((await card(root)).delegation).toMatchObject({ state: "running", revision: 0 });
  expect((await snap(child)).items.filter(i => i.type === "userMessage" && i.text.includes("tenon-event"))).toEqual([]);
  await mcp(child, "submit_result", { outcome: "blocked", summary: "need a key" });
  await finish(child, "submitted");
  await settled(1);
  expect((await card(root)).receipt).toMatchObject({ revision: 1, turnId: work!.id, status: "completed", text: "the answer",
    summary: { submitted: true, outcome: "blocked", text: "need a key" } });

  await mcp(root, "send_message", { sessionId: child, text: "again" });
  await running(child, 3);
  await finish(child, "answer two " + "长".repeat(3000));
  await running(child, 4);
  await finish(child, "ignored");
  await settled(2);
  expect(reminders()).toHaveLength(2);
  const { receipt } = await card(root);
  expect(receipt).toMatchObject({ revision: 2, summary: { submitted: false, text: expect.stringMatching(/^answer two 长+…$/) } });
  expect([...receipt!.summary!.text]).toHaveLength(1200);
  expect(wakes()[1]).toContain("No result was submitted");
});

it("用户直接聊天、取消、出错和后台委派都不提醒，直接截取", async () => {
  const { delegate, client, driver, finish, card, root, settled, reminders, running, snap, wakes, runtime, mcp } = await setup();
  const child = await delegate();
  await client.request({ type: "CancelTurn", sessionId: child, turnId: turns(await snap(child))[0]!.id });
  await settled(1);
  expect((await card(root)).receipt).toMatchObject({ status: "cancelled", summary: { submitted: false, text: "" } });

  await client.request({ type: "SendTurn", sessionId: child, text: "user chat" });
  await finish(child, "chat reply");
  await settled(2);
  expect((await card(root)).receipt).toMatchObject({ revision: 2, summary: { submitted: false, text: "chat reply" } });

  // 自己派出的下级还没结束，稍后会再开一轮。
  await mcp(root, "send_message", { sessionId: child, text: "delegate more" });
  await running(child, 3);
  await client.request({ type: "Delegate", sessionId: child, delegationId: "nested", targetRuntimeId: runtime.id, canDelegate: false, task: "leaf" });
  await finish(child, "waiting for leaf");
  await settled(3);
  expect(reminders()).toEqual([]);
  // 下级不是总管直接派出的，沿用全文回执，也没有提交工具。
  const leaf = (await card(child, "nested")).delegation.childSessionId!;
  expect(driver.texts.at(-2)).toBe("leaf");
  await expect(mcp(leaf, "submit_result", { outcome: "done", summary: "x" })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  await finish(leaf, "leaf text");
  await wait(() => expect(wakes().at(-1)).toContain('"text":"leaf text"'));
  // 下级交差后子会话续了一轮，这一轮没有后台工作，照常提醒。
  await wait(() => expect(reminders()).toHaveLength(1));
});

it("运行出错不提醒，原因随摘要送达", async () => {
  const { delegate, driver, card, root, settled, reminders } = await setup();
  const start = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await start(input), {
    async *sendTurn() { yield { type: "TurnEnded", status: "failed", reason: "Model overloaded" } as const; },
  }));
  await delegate();
  await settled(1);
  expect(reminders()).toEqual([]);
  expect((await card(root)).receipt).toMatchObject({ status: "failed", reason: "Model overloaded", summary: { submitted: false } });
});

it("没有总管的会话保持全文回执，不注入工具和说明，也不提醒", async () => {
  const { delegate, driver, finish, card, root, settled, reminders, wakes, mcp, client } = await setup(false);
  const child = await delegate();
  expect(driver.texts).toEqual(["work"]);
  await expect(mcp(child, "submit_result", { outcome: "done", summary: "x" })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  await expect(client.request({ type: "SubmitResult", sessionId: child, outcome: "done", summary: "x" } as Command))
    .rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  await finish(child, "full text");
  await settled(1);
  expect(reminders()).toEqual([]);
  expect(wakes()[0]).toContain('"text":"full text"');
  expect((await card(root)).receipt).not.toHaveProperty("summary");
});

it("大回复不进总管上下文，按委派 ID 分页读回全文", async () => {
  const { delegate, client, driver, reminders, wakes, mcp, root } = await setup();
  const child = await delegate({ task: "huge" });
  await wait(() => expect(reminders()).toHaveLength(1));
  await client.request({ type: "SteerTurn", sessionId: child, turnId: driver.turns.at(-1)!.id, text: "done" });
  await wait(() => expect(wakes()).toHaveLength(1));
  expect(wakes()[0]!.length).toBeLessThan(3000);
  expect(JSON.stringify(await mcp(root, "read_session", { sessionId: root })).length).toBeLessThan(6000);
  const full = '🦊中文\n"\\'.repeat(150_000);
  let page = await mcp(root, "read_session", { delegationId: "d" });
  let text = page.items[0].text;
  for (let i = 0; i < 2; i++) {
    page = await mcp(root, "read_session", { delegationId: "d", cursor: page.nextCursor });
    text = page.items[0].text + text;
  }
  expect(text.length).toBeGreaterThan(60_000);
  expect(full.endsWith(text)).toBe(true);

  // 旧版回执在日志里是分段存的，按版本读回时要先拼完整。
  const latest = await mcp(root, "read_session", { delegationId: "d" });
  await client.request({ type: "SendTurn", sessionId: child, text: "again" });
  await client.request({ type: "SteerTurn", sessionId: child, turnId: driver.turns.at(-1)!.id, text: "short" });
  await wait(() => expect(wakes()).toHaveLength(2));
  expect((await mcp(root, "read_session", { delegationId: "d" })).items[0].text).toBe("short");
  expect(await mcp(root, "read_session", { delegationId: "d", revision: 1 })).toEqual(latest);
}, 15_000);

it("总管忙时排了两份回执，按版本读回各自的全文，不受事件积压上限影响", async () => {
  const { delegate, client, mcp, finish, card, root, settled, wakes, snap } = await setup();
  await client.request({ type: "SendTurn", sessionId: root, text: "busy" });
  const child = await delegate();
  await mcp(child, "submit_result", { outcome: "done", summary: "first" });
  await finish(child, "full one");
  await wait(async () => expect((await card(root)).delegation.revision).toBe(1));
  await client.request({ type: "SendTurn", sessionId: child, text: "user chat" });
  await finish(child, "full two");
  await wait(async () => expect((await card(root)).delegation.revision).toBe(2));
  expect(wakes()).toEqual([]);
  await finish(root, "burst");
  await settled(1);
  expect(wakes()[0]).toMatch(/"revision":1.*"summary":"first"/);
  expect(wakes()[0]).toMatch(/"revision":2.*"summary":"full two"/);
  expect((await snap(root)).cursor).toBeGreaterThan(5000);
  const read = (args: object) => mcp(root, "read_session", args);
  expect((await read({ delegationId: "d", revision: 1 })).items).toMatchObject([{ revision: 1, text: "full one" }]);
  expect((await read({ delegationId: "d", revision: 2 })).items).toMatchObject([{ revision: 2, text: "full two" }]);
  expect((await read({ delegationId: "d" })).items).toMatchObject([{ revision: 2, text: "full two" }]);
  await expect(read({ delegationId: "d", revision: 3 })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  for (const args of [{ delegationId: "d", revision: "1" }, { sessionId: child, revision: 1 }]) {
    await expect(read(args)).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  }
});

it("重启后补发未送达的回执和插件提醒，再次重启不重复。退出时在跑的子任务也有交代", async () => {
  const { delegate, driver, mcp, finish, client, root, home, files, daemon, wakes } = await setup();
  await client.request({ type: "SendTurn", sessionId: root, text: "busy" });
  const child = await delegate();
  const other = await delegate({ delegationId: "running" });
  await mcp(child, "submit_result", { outcome: "done", summary: "ready before restart" });
  await finish(child);
  await wait(async () => expect((await tools(client, files.socket).card(root)).delegation.revision).toBe(1));
  await client.request({ type: "InvokePluginAction", pluginId: "boss", actionId: "echo", values: { text: `send:${root}:check the queue` } });
  expect(wakes()).toEqual([]);
  await daemon.close();
  driver.auto = true;

  const again = async () => {
    const next = await startDaemon({ home, drivers: [driver] });
    onTestFinished(() => next.close());
    const local = await Client.connect(files.socket);
    onTestFinished(() => local.close());
    return { next, ...tools(local, files.socket) };
  };
  const first = await again();
  const sent = () => driver.texts.filter(text => text.includes("check the queue"));
  await wait(() => {
    expect(wakes()).toHaveLength(1);
    expect(sent()).toHaveLength(1);
  });
  expect(wakes()[0]).toContain("ready before restart");
  expect(wakes()[0]).toContain('"delegationId":"running"');
  expect((await first.card(root)).receipt?.deliveredToTurnId).toBe((await first.card(root, "running")).receipt?.deliveredToTurnId);
  expect((await first.card(root, "running")).receipt).toMatchObject({ status: "cancelled", reason: "Daemon stopped",
    deliveredToTurnId: expect.any(String) });
  expect(turns(await first.snap(other))).toHaveLength(1);
  await wait(async () => expect(turns(await first.snap(root)).at(-1)!.status).toBe("completed"));
  await first.next.close();
  const second = await again();
  await wait(async () => expect((await second.snap(root)).items.length).toBeGreaterThan(0));
  await new Promise(resolve => setTimeout(resolve, 200));
  expect([wakes().length, sent().length]).toEqual([1, 1]);
});

it("提醒轮中途崩溃，重启后按原来那一轮补发一次截取的摘要", async () => {
  const driver = new Paused();
  const home = tempHome();
  const project = testProject(home);
  const file = join(home, "live.db"), copy = join(home, "crash.db");
  const { core, call, create, runtime, store } = testCore(driver, project, file);
  const scope = core.runs.scope.bind(core.runs);
  vi.spyOn(core.runs, "scope").mockImplementation(session => ({ ...scope(session), coordinator: !session.delegatedFrom }));
  const { id: root } = await create();
  const edge = await call({ type: "Delegate", sessionId: root, delegationId: "d", targetRuntimeId: runtime.id, canDelegate: false, task: "work" });
  if (edge.type !== "Delegation") throw new Error("Missing delegation");
  const child = edge.childSessionId!;
  const [work] = turns(store.snapshot(child));
  await call({ type: "SteerTurn", sessionId: child, turnId: work!.id, text: "answer before crash" });
  await wait(() => expect(driver.texts.at(-1)).toContain(resultReminder));
  expect(store.work.get(root, "d").delegation.state).toBe("running");
  // 运行中的数据库副本等同于突然断电后的现场。
  const db = new DatabaseSync(file);
  db.exec(`VACUUM INTO '${copy}'`);
  db.close();
  const wakes = () => driver.texts.filter(text => text.includes('kind="receipt"'));
  expect(wakes()).toEqual([]);
  const after = testCore(driver, project, copy);
  await wait(() => expect(wakes()).toHaveLength(1));
  expect(wakes()[0]).toContain("answer before crash");
  expect(after.store.work.get(root, "d")).toMatchObject({ delegation: { state: "completed", revision: 1 },
    receipt: { turnId: work!.id, status: "completed", summary: { submitted: false }, deliveredToTurnId: expect.any(String) } });
});

async function remote() {
  const pair = await remotePair();
  const { a, b, invitation, peerId, runtimeId, online, driver } = pair;
  await install(a.client);
  await a.client.request({ type: "PairPeer", link: invitation });
  await b.request({ type: "SetPeerGrant", peerId: a.identity.peerId, enabled: true, access: "full" });
  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: true });
  await online();
  const { id: root } = await a.client.request({ type: "CreateSession", runtimeId: a.runtime.id,
    config: { permissionMode: "auto" }, plugins });
  const delegate = async (task: string) => (await a.client.request({ type: "Delegate", sessionId: root, delegationId: "d", targetPeerId: peerId,
    projectId: "match", sourceProjectId: "work", targetRuntimeId: runtimeId, canDelegate: false, task })).childSessionId!;
  const origin = a.driver.turns;
  const wakes = () => origin.filter(turn => turn.text.includes('kind="receipt"')).map(turn => turn.text);
  return { ...pair, ...tools(a.client, a.files.socket), root, delegate, wakes, far: tools(b, pair.targetHome + "/daemon.sock"), driver };
}

it("跨机子会话在对端提醒，提醒有结果后才交一份回执", async () => {
  const { delegate, driver, wakes, card, root, b, mcp } = await remote();
  const start = vi.spyOn(driver, "startSession");
  const child = await delegate("work");
  await wait(() => expect(wakes()).toHaveLength(1));
  expect(driver.turns.map(turn => taskText(turn.text))).toEqual(["work", expect.stringContaining(resultReminder)]);
  expect(start.mock.lastCall![0].instructions).toContain(resultPrompt);
  expect((await b.request({ type: "GetSnapshot", sessionId: child })).entities[0]).toMatchObject({ delegatedFrom: { submitResult: true } });
  expect((await card(root)).receipt).toMatchObject({ revision: 1, text: "work", summary: { submitted: false } });
  expect(wakes()[0]).toContain("No result was submitted");

  await b.request({ type: "SendTurn", sessionId: child, text: "second" });
  await wait(() => expect(wakes()).toHaveLength(2));
  expect((await mcp(root, "read_session", { delegationId: "d", revision: 1 })).items).toMatchObject([{ revision: 1, text: "work" }]);
  expect((await mcp(root, "read_session", { delegationId: "d" })).items).toMatchObject([{ revision: 2, text: "second" }]);
});

it("对端版本旧时忽略新字段，本机截取全文回执", async () => {
  const { a, delegate, driver, wakes, card, root, mcp } = await remote();
  const request = a.daemon.peers.request.bind(a.daemon.peers);
  vi.spyOn(a.daemon.peers, "request").mockImplementation(((peer: string, command: Command) => request(peer,
    command.type === "AcceptRemoteDelegation" ? { ...command, submitResult: undefined } : command)) as typeof request);
  const task = "长回复".repeat(2000);
  await delegate(task);
  await wait(() => expect(wakes()).toHaveLength(1));
  expect(driver.turns).toHaveLength(1);
  expect((await card(root)).receipt).toMatchObject({ text: task, summary: { submitted: false } });
  expect(wakes()[0]!.length).toBeLessThan(2000);
  expect((await mcp(root, "read_session", { delegationId: "d" })).items[0].text).toBe(task);
});

it("断线提醒在状态恢复前后至多一次，恢复后只等内核回执", async () => {
  const { a, delegate, wakes, card, root, peerId, online, driver, b } = await remote();
  const child = await delegate("wait-long");
  await wait(() => expect(wakes()).toHaveLength(1));
  expect(driver.turns.length).toBeGreaterThan(0);
  await b.request({ type: "SendTurn", sessionId: child, text: "wait" });
  await wait(async () => expect((await card(root)).delegation.state).toBe("running"));
  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: false });
  await wait(async () => expect((await card(root)).delegation.state).toBe("unknown"));
  const remind = () => a.client.request({ type: "InvokePluginAction", pluginId: "boss", actionId: "echo", values: { text: `unknown:${root}:d` } });
  const reminded = () => a.driver.turns.filter(turn => turn.text.includes("still unknown")).length;
  await remind();
  await remind();
  await wait(() => expect(reminded()).toBe(1));
  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: true });
  await online();
  await wait(async () => expect((await card(root)).delegation.state).toBe("running"));
  await remind();
  const active = turns(await b.request({ type: "GetSnapshot", sessionId: child })).at(-1)!;
  await b.request({ type: "SteerTurn", sessionId: child, turnId: active.id, text: "back" });
  await wait(() => expect(wakes()).toHaveLength(2));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect([wakes().length, reminded()]).toEqual([2, 1]);
});
