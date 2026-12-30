import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { delegationItemStatus } from "@tenonade/protocol";
import type { Command, Delegate, ListChanged, Session, UpdateSession } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { clientFeatures, requireFeatures } from "../src/peers/features.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore } from "./helpers.js";
import { launch } from "./socket.js";

const busy = { detail: { code: "SessionBusy" } };

async function setup() {
  const context = testCore(new FakeRuntime());
  const { call, create, store, runtime } = context;
  const root = (await create()).id;
  const change = (sessionId: string, fields: Partial<UpdateSession>) =>
    call({ type: "UpdateSession", sessionId, ...fields }) as Promise<Session>;
  const delegate = async (sessionId: string, delegationId: string, task = "done", options: Partial<Delegate> = {}) => {
    const result = await call({ type: "Delegate", canDelegate: true, sessionId, delegationId, targetRuntimeId: runtime.id,
      task, notification: "none", ...options });
    if (result.type !== "Delegation") throw new Error("Expected delegation");
    return result.childSessionId!;
  };
  const list = async (includeArchived?: boolean) => {
    const result = await call({ type: "ListSessions", includeArchived });
    return result.type === "ListSessionsResult" ? result.sessions.map(s => s.id) : [];
  };
  const idle = (...ids: string[]) => vi.waitFor(() => {
    for (const id of ids) {
      const turns = store.snapshot(id).entities.filter(e => e.type === "Turn");
      expect(turns.every(turn => turn.status !== "running")).toBe(true);
    }
  });
  return { ...context, root, change, delegate, list, idle };
}

it("改名、置顶只在有变化时写事件，同一请求重发不重复", async () => {
  const { root, call, change, store } = await setup();
  const command = { type: "UpdateSession", sessionId: root, title: " 修登录 ", pinned: true } as const;
  const session = await call(command, "same");
  expect(session).toMatchObject({ title: "修登录", pinned: true });
  const seq = store.highWater(root);
  expect(await call(command, "same")).toEqual(session);
  await change(root, { title: "修登录" });
  expect(store.highWater(root)).toBe(seq);
  expect(store.events(root, seq - 1, seq)).toMatchObject([{ type: "SessionUpdated", session: { title: "修登录" } }]);
  expect(await change(root, { pinned: false })).not.toHaveProperty("pinned", true);
  await expect(change("missing", { pinned: true })).rejects.toMatchObject({ detail: { code: "NotFound" } });
});

it("归档顶层时三层一起隐藏，恢复后单独归档的下级仍隐藏，历史照常可读", async () => {
  const { root, call, change, delegate, list, idle, store } = await setup();
  const child = await delegate(root, "a");
  const leaf = await delegate(child, "b");
  const other = await delegate(root, "c");
  await idle(child, leaf, other);
  await change(other, { archived: true });
  expect(await list()).toEqual([leaf, child, root]);
  await change(root, { archived: true });
  expect(await list()).toEqual([]);
  expect(await list(true)).toEqual([other, leaf, child, root]);
  expect(store.session(child).archived).toBeUndefined();
  expect(await call({ type: "GetSnapshot", sessionId: child })).toMatchObject({ type: "Snapshot" });
  await change(root, { archived: false });
  expect(await list()).toEqual([leaf, child, root]);
});

it("下级原生后台工作也要在归档上级时确认", async () => {
  const { root, change, delegate, idle, core, store } = await setup();
  const child = await delegate(root, "a");
  await idle(child);
  const native = core.runs.live.get(child)!.native;
  Object.assign(native, { background: true });
  const close = vi.spyOn(native, "close");
  // 有些驱动只报告后台标记，没有运行中的工具条目。
  await expect(core.removeProject(store.session(child).projectId)).rejects.toMatchObject(busy);
  await expect(change(root, { archived: true })).rejects.toMatchObject({ detail: { code: "BackgroundRunning", sessionId: child } });
  expect(close).not.toHaveBeenCalled();
  expect(await change(root, { archived: true, stopBackground: true })).toMatchObject({ archived: true });
  expect(close).toHaveBeenCalledOnce();
});

it("隐藏的下级开始新一轮或被恢复时，自己和已归档的上级回到列表", async () => {
  const { root, call, change, delegate, list, idle } = await setup();
  const child = await delegate(root, "a");
  const other = await delegate(root, "b");
  await idle(child, other);
  for (const wake of [
    () => call({ type: "SendTurn", sessionId: child, text: "again" }),
    () => change(child, { archived: false }),
  ] as (() => Promise<unknown>)[]) {
    for (const id of [other, child, root]) await change(id, { archived: true });
    await wake();
    expect(await list()).toEqual([child, root]);
    await idle(child);
  }
});

it("任一下级在运行或等授权时拒绝归档且不改动，结果未知的委派不挡", async () => {
  const { root, change, delegate, list, idle, store, call } = await setup();
  const child = await delegate(root, "a");
  const leaf = await delegate(child, "b", "wait");
  for (const id of [leaf, child, root]) await expect(change(id, { archived: true })).rejects.toMatchObject(busy);
  await expect(change(root, { archived: true, stopBackground: true })).rejects.toMatchObject(busy);
  expect(await list()).toEqual([leaf, child, root]);
  await call({ type: "CancelSession", sessionId: leaf });
  await idle(leaf, child);
  const item = store.work.get(child, "b");
  const state = (value: "awaiting_input" | "unknown") => store.commit(child, [{ type: "ItemUpdated",
    item: { ...item, status: delegationItemStatus(value), receipt: undefined, delegation: { ...item.delegation, state: value } } }]);
  state("awaiting_input");
  await expect(change(root, { archived: true })).rejects.toMatchObject(busy);
  state("unknown");
  expect(await change(root, { archived: true })).toMatchObject({ archived: true });
});

it("原生子会话只读，随父会话隐藏，运行中挡住归档", async () => {
  const { root, change, list, store, runtime, call } = await setup();
  const run = { type: "Run" as const, id: "run", sessionId: "native", runtimeId: runtime.id, nativeSessionId: "n", status: "running" as const };
  const config = {};
  store.commit("native", [
    { type: "SessionCreated", session: { type: "Session", id: "native", projectId: "work", runtimeId: runtime.id, kind: "subagent",
      readOnly: true, canDelegate: false, parentSessionId: root, parentItemId: "card", config } },
    { type: "RunStarted", run },
    { type: "TurnStarted", turn: { type: "Turn", id: "turn", runId: "run", text: "x", config, status: "running" } },
  ]);
  await expect(call({ type: "SetSuperAgentSettings", sessionId: "native", agentApproval: true }))
    .rejects.toMatchObject({ detail: { code: "ReadOnlySession" } });
  await expect(call({ type: "OpenTopic", sessionId: "native" })).rejects.toMatchObject({ detail: { code: "ReadOnlySession" } });
  await expect(change("native", { archived: true })).rejects.toMatchObject({ detail: { code: "ReadOnlySession" } });
  await expect(change(root, { archived: true })).rejects.toMatchObject(busy);
  store.commit("native", [{ type: "TurnEnded", turnId: "turn", status: "completed" }]);
  await change(root, { archived: true });
  expect(await list()).toEqual([]);
});

it("换插件期间后台状态变化不会被旧值覆盖", async () => {
  const { root, call, store, core } = await setup();
  const { discover } = core.runs;
  vi.spyOn(core.runs, "discover").mockImplementationOnce(async (...args) => {
    Object.assign(core.runs.live.get(root)!.native, { background: true });
    store.commit(root, [{ type: "SessionUpdated", session: { ...store.session(root), background: true } }]);
    return discover.apply(core.runs, args);
  });
  await call({ type: "SetSessionPlugins", sessionId: root, plugins: [] });
  expect(store.session(root).background).toBe(true);
});

it("换插件期间改的名字、置顶和已读位置不会被旧值覆盖", async () => {
  const { root, call, change, store, core, registry, runtime } = await setup();
  const { driver } = registry.get(runtime.id);
  const start = driver.startSession.bind(driver);
  vi.spyOn(core.runs, "outdated").mockReturnValueOnce(true);
  vi.spyOn(driver, "startSession").mockImplementationOnce(async input => {
    await change(root, { title: "新名字", pinned: true, readSeq: 4 });
    return start(input);
  });
  await call({ type: "SetSessionPlugins", sessionId: root, plugins: [] });
  expect(store.session(root)).toMatchObject({ title: "新名字", pinned: true, readSeq: 4, plugins: [] });
});

it("任务和项目变化推给订阅者，轮次起止不推，重启后保留", async () => {
  const { client, connect, home, daemon, driver, create, runtime } = await launch();
  const cli = useCli(home);
  const other = await connect();
  const changes: ListChanged["list"][] = [];
  client.on("list", list => changes.push(list));
  const quiet = vi.fn();
  other.on("list", quiet);
  await client.request({ type: "ListSessions", subscribe: true });
  await client.request({ type: "ListProjects", subscribe: true });
  const pushed = async (...expected: string[]) => {
    await vi.waitFor(() => expect(changes).toEqual(expected));
    changes.length = 0;
  };
  const { id } = await create();
  await pushed("sessions");
  await other.request({ type: "CreateSession", runtimeId: runtime.id });
  await vi.waitFor(() => expect(new Set(changes)).toEqual(new Set(["sessions", "projects"])));
  changes.length = 0;
  await client.request({ type: "SendTurn", sessionId: id, text: "hi" });
  await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId: id })).entities)
    .toContainEqual(expect.objectContaining({ type: "Turn", status: "completed" })));
  await pushed("sessions");
  await client.request({ type: "SendTurn", sessionId: id, text: "next" });
  expect(changes).toEqual([]);

  const path = join(home, "added");
  mkdirSync(path);
  expect(await cli("project", "add", path)).toMatchObject({ type: "Project", path, name: "added" });
  await pushed("projects", "sessions");
  for (const wrong of ["relative", join(home, "missing"), join(home, "config.json")]) {
    await expect(client.request({ type: "AddProject", path: wrong })).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  }
  await cli("session", "rename", id, "新名字");
  await cli("session", "pin", id);
  await pushed("sessions", "sessions");
  expect(await cli("session", "archive", id)).toMatchObject({ title: "新名字", pinned: true, archived: true });
  await pushed("sessions");
  await client.request({ type: "ListSessions", subscribe: false });
  await cli("session", "unpin", id);
  expect((await cli("session", "list")).sessions).not.toContainEqual(expect.objectContaining({ id }));
  expect(changes).toEqual([]);
  expect(quiet).not.toHaveBeenCalled();

  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  expect((await cli("session", "list", "--archived")).sessions).toContainEqual(expect.objectContaining({ id, title: "新名字", archived: true }));
  await cli("session", "unarchive", id);
  expect((await cli("session", "list")).sessions).toContainEqual(expect.objectContaining({ id }));
});

it("移除项目只取消登记，重新添加后原任务可以续聊", async () => {
  const { client, home, files, driver, runtime, connect } = await launch();
  const path = join(home, "app");
  mkdirSync(path);
  writeFileSync(join(path, "keep"), "");
  writeFileSync(files.config, JSON.stringify({ projects: [{ id: "work", path: home }, { id: "app", name: "应用", path }] }));
  const create = (projectId: string) => client.request({ type: "CreateSession", projectId, runtimeId: runtime.id });
  const other = await create("work");
  const { id: sessionId } = await create("app");
  await client.request({ type: "UpdateSession", sessionId, title: "修登录" });
  const remove = () => client.request({ type: "RemoveProject", projectId: "app" });
  const listed = async () => (await client.request({ type: "ListSessions", includeArchived: true })).sessions.map(s => s.id);

  for (const text of ["wait", "ask"]) {
    const { id: turnId } = await client.request({ type: "SendTurn", sessionId, text });
    await expect(remove()).rejects.toMatchObject({ detail: { code: "SessionBusy", sessionId, message: expect.stringContaining("修登录") } });
    if (text === "wait") await driver.ready.promise;
    await client.request({ type: "CancelSession", sessionId });
    await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId })).entities)
      .toContainEqual(expect.objectContaining({ id: turnId, status: expect.stringMatching(/cancelled|completed|failed/) })));
  }
  const watcher = await connect();
  const changes: ListChanged["list"][] = [];
  watcher.on("list", list => changes.push(list));
  await watcher.request({ type: "ListProjects", subscribe: true });
  await watcher.request({ type: "ListSessions", subscribe: true });
  const pushed = async () => {
    await vi.waitFor(() => expect(new Set(changes)).toEqual(new Set(["projects", "sessions"])));
    changes.length = 0;
  };
  expect(await remove()).toEqual({ type: "ProjectRemoved", superAgentIds: [] });
  await pushed();
  expect(existsSync(join(path, "keep"))).toBe(true);
  expect(await listed()).toEqual([other.id]);
  expect((await client.request({ type: "ListProjects" })).projects.map(p => p.id)).toEqual(["work"]);
  await expect(client.request({ type: "SendTurn", sessionId, text: "hi" })).rejects.toMatchObject({ detail: { code: "ProjectNotFound" } });
  for (const projectId of ["app", "missing"]) {
    await expect(client.request({ type: "RemoveProject", projectId })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  }

  expect(await client.request({ type: "AddProject", path })).toMatchObject({ id: "app", name: "应用", path });
  await pushed();
  expect(await listed()).toEqual([sessionId, other.id]);
  const turn = await client.request({ type: "SendTurn", sessionId, text: "hi" });
  await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId })).entities)
    .toContainEqual(expect.objectContaining({ id: turn.id, status: "completed" })));
  expect(driver.resumed).toHaveLength(1);
});

it("agent 不能管理任务或添加项目，也看不到已归档的下级", async () => {
  const { client, files, create, runtime } = await launch();
  const { id: sessionId } = await create();
  const child = (await client.request({ type: "Delegate", sessionId, delegationId: "d", canDelegate: false,
    targetRuntimeId: runtime.id, task: "done", notification: "none" })).childSessionId!;
  await vi.waitFor(() => client.request({ type: "UpdateSession", sessionId: child, archived: true }));
  const agent = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => agent.close());
  for (const command of [{ type: "UpdateSession", sessionId: child, archived: false }, { type: "AddProject", path: tempHome() }] as Command[]) {
    await expect(agent.request(command)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  }
  expect(agent.features).toMatchObject({ projectDirectories: false, assistSettings: false, inputSuggestions: false, lanControl: false,
    instructionSettings: false, superAgentSettings: false, steerReferences: false, inputCommands: false, fileSearch: false, messageSearch: false,
    projectRemoval: false, daemonControl: false, logManagement: false, logExport: false });
  for (const command of [
    { type: "ListDirectory" }, { type: "SetLanEnabled", enabled: true },
    { type: "GetAssistSettings" }, { type: "SetAssistSettings", title: { mode: "off" } },
    { type: "SuggestInput", sessionId, turnId: "t" }, { type: "SetAssistSettings", suggestion: { mode: "auto" } },
    { type: "SetSuperAgentSettings", sessionId, agentApproval: true },
    { type: "GetInstructionSettings" }, { type: "SetInstructionSettings", base: false },
    { type: "GetProxySettings" }, { type: "SetProxySettings", system: false },
    { type: "SearchMessages", query: "hi", limit: 1 },
    { type: "ListCommands", sessionId }, { type: "SearchFiles", projectId: "work", query: "", limit: 1 }, { type: "RemoveProject", projectId: "work" },
    { type: "GetDaemonStatus" }, { type: "StopDaemon" }, { type: "StopDaemon", forcePid: process.pid },
    { type: "GetLogStatus" }, { type: "SetTestLogging", enabled: true }, { type: "ClearLogs" }, { type: "ReadLogs" },
  ] as const) await expect(agent.request(command)).rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  expect((await agent.request({ type: "ListSessions" })).sessions.map(s => s.id)).toEqual([sessionId]);
});

it("对端没有 sessionManagement 时提前拒绝新命令和新参数", () => {
  const old = { ...clientFeatures, sessionManagement: false };
  for (const command of [
    { type: "UpdateSession", sessionId: "s", pinned: true }, { type: "AddProject", path: "/a" },
    { type: "ListSessions", includeArchived: true }, { type: "ListProjects", subscribe: true },
  ] as Command[]) {
    expect(() => requireFeatures(command, old)).toThrow("session management");
    expect(() => requireFeatures(command, clientFeatures)).not.toThrow();
  }
  expect(() => requireFeatures({ type: "ListSessions" }, old)).not.toThrow();
});
