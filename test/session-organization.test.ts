import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command, ListChanged, Session, SessionItem, UpdateSession } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { clientFeatures, requireFeatures } from "../src/peers/features.js";
import { Store } from "../src/storage/store.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, request, tempHome, testCore } from "./helpers.js";
import { remotePair } from "./remote-pair.js";
import { launch } from "./socket.js";

const code = (code: string) => ({ detail: { code } });
const later = Date.now() + 3_600_000;
const config = {};

async function setup() {
  const driver = new FakeRuntime();
  const context = testCore(driver);
  const { id } = await context.create();
  const change = (fields: Partial<UpdateSession>, sessionId = id) =>
    context.call({ type: "UpdateSession", sessionId, ...fields }) as Promise<Session>;
  return { ...context, driver, id, change };
}

/** 只写库的会话，不经过 Runtime。 */
function memory(file = ":memory:") {
  const store = new Store(file);
  const seed = (id: string, fields: Partial<Session> = {}) => store.commit(id, [{ type: "SessionCreated", session: { type: "Session", id,
    projectId: "work", runtimeId: "r", kind: "main", readOnly: false, canDelegate: true, config, ...fields } }]);
  const update = (sessionId: string, fields: Partial<UpdateSession>) => {
    const command = { type: "UpdateSession", sessionId, ...fields } as const;
    return store.updateSession(request(command), command);
  };
  return { store, seed, update };
}

it("三种置顶互相替换，重复设置不改时间，旧客户端的 pinned 对应全局置顶", async () => {
  const { change, call, runtime } = await setup();
  const clock = vi.spyOn(Date, "now");
  onTestFinished(() => { clock.mockRestore(); });
  const at = (time: number, fields: Partial<UpdateSession>, sessionId?: string) => {
    clock.mockReturnValue(time);
    return change(fields, sessionId);
  };
  const project = await at(1000, { pin: "project" });
  expect(project.pin).toEqual({ scope: "project", at: 1000 });
  expect(project.pinned).toBeUndefined();
  expect(await at(2000, { pinned: true })).toMatchObject({ pinned: true, pin: { scope: "global", at: 2000 } });
  for (const same of [{ pinned: true }, { pin: "global" }] as const) expect((await at(3000, same)).pin!.at).toBe(2000);
  const device = await at(4000, { pin: "device" });
  expect(device.pin).toEqual({ scope: "device", at: 4000 });
  expect(device.pinned).toBeUndefined();
  expect((await at(5000, { pinned: false })).pin).toBeUndefined();

  const scratch = await call({ type: "CreateSession", runtimeId: runtime.id }) as Session;
  await expect(at(6000, { pin: "project" }, scratch.id)).rejects.toMatchObject(code("InvalidArguments"));
  expect((await at(6000, { pin: "device" }, scratch.id)).pin).toEqual({ scope: "device", at: 6000 });
});

it("旧库里只有 pinned 的置顶仍是全局置顶，可以换成其他置顶或取消", () => {
  const file = join(tempHome(), "tenon.db");
  const old = memory(file);
  for (const id of ["a", "b"]) old.seed(id, { pinned: true });
  old.store.close();
  const { store, update } = memory(file);
  onTestFinished(() => store.close());
  expect(store.listSessions().map(s => [s.pinned, s.pin])).toEqual([[true, undefined], [true, undefined]]);
  expect(update("a", { pinned: true }).pin).toBeUndefined();
  update("a", { pin: "project" });
  update("b", { pin: null });
  expect(store.session("a").pin!.scope).toBe("project");
  for (const id of ["a", "b"]) expect(store.session(id).pinned).toBeUndefined();
});

it("跑完或其他 agent 发消息不取消稍后提醒，用户发新消息或插话时取消", async () => {
  const { id, change, call, create, core, driver, store } = await setup();
  const snoozed = () => store.session(id).snoozedUntil;
  const completed = () => vi.waitFor(() => expect(store.activity(id).status).toBe("completed"));
  const { id: turnId } = await call({ type: "SendTurn", sessionId: id, text: "wait" }) as { id: string };
  await driver.ready.promise;
  await change({ snoozedUntil: later });
  await call({ type: "SteerTurn", sessionId: id, turnId, text: "done" });
  expect(snoozed()).toBeUndefined();
  await completed();

  await change({ snoozedUntil: later });
  const { id: agent } = await create();
  await core.request(request({ type: "SendSessionMessage", sessionId: id, text: "hi" }), new AbortController().signal, agent);
  await completed();
  expect(snoozed()).toBe(later);
  await call({ type: "SendTurn", sessionId: id, text: "hi" });
  expect(snoozed()).toBeUndefined();
  await completed();
  await change({ snoozedUntil: later });
  expect((await change({ snoozedUntil: null })).snoozedUntil).toBeUndefined();
});

it("会话或原生子会话等用户处理，或会话出错时，取消稍后提醒", () => {
  const { store, seed, update } = memory();
  onTestFinished(() => store.close());
  seed("s");
  seed("child", { kind: "subagent", readOnly: true, canDelegate: false, parentSessionId: "s", parentItemId: "card" });
  const start = (id: string, turn: string) => store.commit(id, [
    { type: "RunStarted", run: { type: "Run", id: turn + ":run", sessionId: id, runtimeId: "r", nativeSessionId: "n", status: "running" } },
    { type: "TurnStarted", turn: { type: "Turn", id: turn, runId: turn + ":run", text: "x", config, status: "running" } },
  ]);
  const ask = (id: string, turnId: string) => {
    const tool: SessionItem = { type: "tool", id: "tool", turnId, kind: "read", status: "pending", title: "Read", rawInput: null, content: [], locations: [] };
    const approval: SessionItem = { type: "approval", id: "a", turnId, parentItemId: "tool", prompt: "Read?", status: "pending", options: ["allowOnce", "deny"] };
    store.commit(id, [{ type: "ItemAdded", item: tool }, { type: "ItemAdded", item: approval }]);
    return () => store.commit(id, [{ type: "ItemUpdated", item: { ...approval, status: "answered", decision: "deny", decidedBy: "user" } }]);
  };
  const snoozed = () => store.session("s").snoozedUntil;
  start("s", "main");
  start("child", "native");
  for (const [id, turn] of [["s", "main"], ["child", "native"]] as const) {
    update("s", { snoozedUntil: later });
    const answer = ask(id, turn);
    expect(snoozed()).toBeUndefined();
    // 等待期间重新设置的提醒，处理完仍然有效。
    update("s", { snoozedUntil: later });
    answer();
    expect(snoozed()).toBe(later);
  }
  store.commit("child", [{ type: "TurnEnded", turnId: "native", status: "failed" }]);
  expect(snoozed()).toBe(later);
  store.commit("s", [{ type: "TurnEnded", turnId: "main", status: "failed" }]);
  expect(snoozed()).toBeUndefined();
});

it("对话分组推给其他客户端，加入沿用已有名字，改名和解散包含已归档的成员，重启后保留", async () => {
  const { client, connect, create, home, daemon, driver } = await launch();
  const watcher = await connect();
  const changes: ListChanged["list"][] = [];
  watcher.on("list", list => changes.push(list));
  await watcher.request({ type: "ListSessions", subscribe: true });
  const pushed = async () => {
    await vi.waitFor(() => expect(changes).toContain("sessions"));
    changes.length = 0;
  };
  const groups = async (from = watcher) => Object.fromEntries((await from.request({ type: "ListSessions", includeArchived: true })).sessions
    .map(s => [s.id, s.group?.name]));
  const [{ id: a }, { id: b }] = [await create(), await create()];
  await pushed();
  const join = (sessionId: string, name: string) => client.request({ type: "UpdateSession", sessionId, group: { id: "g", name } });
  const first = await join(a, " 登录 ");
  expect(first.group).toEqual({ id: "g", name: "登录", updatedAt: expect.any(Number) });
  expect((await join(b, "旧名字")).group).toEqual(first.group);
  await client.request({ type: "UpdateSession", sessionId: b, archived: true });
  await pushed();
  await client.request({ type: "UpdateGroup", list: "sessions", groupId: "g", name: "登录改版" });
  await pushed();
  expect(await groups()).toEqual({ [a]: "登录改版", [b]: "登录改版" });
  await client.request({ type: "UpdateSession", sessionId: a, snoozedUntil: later });

  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  const again = await connect();
  expect(await groups(again)).toEqual({ [a]: "登录改版", [b]: "登录改版" });
  expect((await again.request({ type: "ListSessions" })).sessions).toMatchObject([{ id: a, snoozedUntil: later }]);
  expect(await again.request({ type: "UpdateGroup", list: "sessions", groupId: "g", name: null })).toEqual({ type: "Ok" });
  expect(await again.request({ type: "UpdateGroup", list: "sessions", groupId: "g", name: "没有成员" })).toEqual({ type: "Ok" });
  expect(await groups(again)).toEqual({ [a]: undefined, [b]: undefined });
});

it("Super Agent 和话题不能进分组或稍后提醒，Super Agent 派出的任务都可以", async () => {
  const { client, runtime } = await launch();
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const main = await client.request({ type: "CreateSession", runtimeId: runtime.id, plugins: [{ pluginId: "boss", projectIds: ["work"] }] });
  const topic = await client.request({ type: "OpenTopic", sessionId: main.id });
  const { childSessionId } = await client.request({ type: "Delegate", sessionId: main.id, delegationId: "d", canDelegate: false,
    projectId: "work", targetRuntimeId: runtime.id, task: "done", notification: "none" });
  const update = (sessionId: string, fields: Partial<UpdateSession>) => client.request({ type: "UpdateSession", sessionId, ...fields });
  const group = { id: "g", name: "登录" };
  for (const id of [main.id, topic.id]) {
    for (const fields of [{ group }, { snoozedUntil: later }]) await expect(update(id, fields)).rejects.toMatchObject(code("Forbidden"));
  }
  expect(await update(childSessionId!, { snoozedUntil: later, pin: "project", group })).toMatchObject({ snoozedUntil: later, group });
});

it("项目分组推给其他客户端，移除的项目重新添加后回到分组", async () => {
  const { client, connect, home, files } = await launch();
  for (const name of ["a", "b"]) mkdirSync(join(home, name));
  writeFileSync(files.config, JSON.stringify({ projects: [join(home, "a"), { id: "b", path: join(home, "b") }] }));
  const watcher = await connect();
  const changed = vi.fn();
  watcher.on("list", changed);
  await watcher.request({ type: "ListProjects", subscribe: true });
  const groups = async () => (await watcher.request({ type: "ListProjects" })).projects.map(p => p.group?.name);
  const update = (projectId: string, name: string) => client.request({ type: "UpdateProject", projectId, group: { id: "g", name } });
  const first = await update(join(home, "a"), "Tenon");
  expect(first).toMatchObject({ name: "a", group: { id: "g", name: "Tenon", updatedAt: expect.any(Number) } });
  expect((await update("b", "旧名字")).group).toEqual(first.group);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith("projects"));
  await client.request({ type: "RemoveProject", projectId: "b" });
  changed.mockClear();
  await client.request({ type: "UpdateGroup", list: "projects", groupId: "g", name: "产品" });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith("projects"));
  await client.request({ type: "AddProject", path: join(home, "b") });
  expect(await groups()).toEqual(["产品", "产品"]);
  expect((await client.request({ type: "UpdateProject", projectId: "b", group: null })).group).toBeUndefined();
  await client.request({ type: "UpdateGroup", list: "projects", groupId: "g", name: null });
  expect(await groups()).toEqual([undefined, undefined]);
});

it("两台电脑的项目用同一个分组 ID，各存自己的成员，改名时间晚的是最新名字", async () => {
  const { a, b } = await remotePair();
  const all = [a.client, b];
  await a.client.request({ type: "UpdateProject", projectId: "work", group: { id: "g", name: "Tenon" } });
  await b.request({ type: "UpdateProject", projectId: "match", group: { id: "g", name: "Tenon" } });
  const list = async (client: Client) => (await client.request({ type: "ListProjects" })).projects.flatMap(p => p.group ?? []);
  const [mine] = await list(a.client);
  const [theirs] = await list(b);
  const now = vi.spyOn(Date, "now").mockReturnValue(Math.max(mine!.updatedAt, theirs!.updatedAt) + 1000);
  const renamed = { type: "UpdateGroup", list: "projects", groupId: "g", name: "产品" } as const;
  await b.request(renamed);
  const [fresh] = await list(b);
  expect(await list(a.client)).toEqual([mine]);
  expect(fresh).toMatchObject({ id: "g", name: "产品" });
  expect(fresh!.updatedAt).toBeGreaterThan(theirs!.updatedAt);
  // 名字没变时不改时间。
  now.mockReturnValue(fresh!.updatedAt + 1000);
  await b.request(renamed);
  now.mockRestore();
  expect(await list(b)).toEqual([fresh]);
  await Promise.all(all.map(client => client.request({ ...renamed, name: null })));
  for (const client of all) expect(await list(client)).toEqual([]);
});

it("没有协商 sessionOrganization 时拒绝新命令和新字段，agent 不能使用", async () => {
  const old = { ...clientFeatures, sessionOrganization: false };
  const group = { id: "g", name: "登录" };
  for (const command of [
    { type: "UpdateGroup", list: "sessions", groupId: "g", name: null }, { type: "UpdateProject", projectId: "p", group },
    ...[{ pin: null }, { snoozedUntil: null }, { group }].map(fields => ({ type: "UpdateSession", sessionId: "s", ...fields })),
  ] as Command[]) {
    expect(() => requireFeatures(command, old)).toThrow("snooze or group");
    expect(() => requireFeatures(command, clientFeatures)).not.toThrow();
  }
  expect(() => requireFeatures({ type: "UpdateSession", sessionId: "s", pinned: true }, old)).not.toThrow();
  const { files, create } = await launch();
  const { id: sessionId } = await create();
  const agent = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => agent.close());
  expect(agent.features.sessionOrganization).toBe(false);
});
