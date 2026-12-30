import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AcceptRemoteDelegation, Command, Delegate, Delegation, Session } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { call } from "../src/mcp/server.js";
import { clientFeatures, peerFeatures, requireFeatures } from "../src/peers/features.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin } from "./helpers.js";
import { remotePair } from "./remote-pair.js";
import { launch } from "./socket.js";

const code = (code: string) => ({ detail: { code } });
const outside = "Not grouped: this group has sessions outside the task's project and project group";
const saved = (group: { id: string; name: string }) => ({ ...group, updatedAt: expect.any(Number) });

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
const commit = ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "test"];

async function boss(client: Client, runtimeId: string, fields = {}) {
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  return client.request({ type: "CreateSession", runtimeId, config: { permissionMode: "auto" }, plugins: [{ pluginId: "boss", ...fields }] });
}

/** work 之外再加两个项目，others 里的都由总管负责。 */
async function setup(driver = new FakeRuntime()) {
  const context = await launch(driver);
  const { client, runtime, home, create } = context;
  const others: string[] = [];
  for (const name of ["docs", "app"]) {
    mkdirSync(join(home, name));
    // 临时目录可能在别的仓库里，各自建仓库才是不同的项目。
    git(join(home, name), "init");
    others.push((await client.request({ type: "AddProject", path: join(home, name) })).id);
  }
  const main = await boss(client, runtime.id, { projectIds: ["work", ...others] });
  const { id: parent } = await create();
  const command = { type: "Delegate", sessionId: main.id, projectId: "work", targetRuntimeId: runtime.id, task: "done",
    canDelegate: false, notification: "none" } as const;
  const delegate = (delegationId: string, group?: string, fields: Partial<Delegate> = {}) =>
    client.request({ ...command, delegationId, ...(group !== undefined && { group }), ...fields });
  const session = async (id: string) =>
    (await client.request({ type: "ListSessions", includeArchived: true })).sessions.find(s => s.id === id)!;
  const childGroup = async (edge: Delegation) => (await session(edge.childSessionId!)).group;
  const update = (command: Command) => client.request(command) as Promise<Session>;
  return { ...context, docs: others[0]!, app: others[1]!, main, parent, delegate, session, childGroup, update };
}

it("没有同名分组就新建，同时派出的任务进同一个，再派时按名字加入，不指定时不进组", async () => {
  const { delegate, childGroup, session, parent, main } = await setup();
  const [a, b] = await Promise.all([delegate("a", " 登录 "), delegate("b", "登录")]);
  expect(a.group).toEqual({ id: expect.any(String), name: "登录" });
  expect(b.group).toEqual(a.group);
  expect(await childGroup(a)).toEqual(saved(a.group!));
  expect(await childGroup(b)).toEqual(await childGroup(a));
  // 普通会话派出的也按项目查找。
  expect((await delegate("c", "登录", { sessionId: parent })).group).toEqual(a.group);
  expect((await delegate("d", "支付")).group!.id).not.toBe(a.group!.id);
  const plain = await delegate("e");
  for (const key of ["group", "ungroupedReason"]) expect(plain).not.toHaveProperty(key);
  expect(await childGroup(plain)).toBeUndefined();
  for (const id of [main.id, parent]) expect((await session(id)).group).toBeUndefined();
});

it("改名后按新名字加入，已归档的成员不算", async () => {
  const { delegate, update } = await setup();
  const first = await delegate("a", "登录");
  await update({ type: "UpdateGroup", list: "sessions", groupId: first.group!.id, name: "登录改版" });
  expect((await delegate("b", "登录改版")).group).toEqual({ id: first.group!.id, name: "登录改版" });
  const another = await delegate("c", "登录");
  expect(another.group!.id).not.toBe(first.group!.id);
  await vi.waitFor(() => update({ type: "UpdateSession", sessionId: another.childSessionId!, archived: true }));
  expect((await delegate("d", "登录")).group!.id).not.toBe(another.group!.id);
});

it("同一项目分组里的项目共用对话分组，其他项目照常派出但不进组并说明原因", async () => {
  const { delegate, childGroup, update, docs, app, parent } = await setup();
  for (const projectId of ["work", docs]) await update({ type: "UpdateProject", projectId, group: { id: "p", name: "Tenon" } });
  const first = await delegate("a", "登录");
  const second = await delegate("b", "登录", { projectId: docs });
  expect(second.group).toEqual(first.group);
  expect(await childGroup(second)).toEqual(await childGroup(first));
  const refused = await delegate("c", "登录", { projectId: app });
  expect(refused).toMatchObject({ childSessionId: expect.any(String), ungroupedReason: outside });
  expect(refused).not.toHaveProperty("group");
  expect(await childGroup(refused)).toBeUndefined();
  // 发起会话自己所在的分组也一样。没用过这个分组的会话在别的项目里可以新建同名的。
  await update({ type: "UpdateSession", sessionId: parent, group: first.group! });
  const { runtimeId } = refused;
  const { id: stranger } = await update({ type: "CreateSession", projectId: app, runtimeId });
  expect((await delegate("d", "登录", { sessionId: stranger, projectId: app })).group!.id).not.toBe(first.group!.id);
  await update({ type: "UpdateProject", projectId: docs, group: null });
  expect(await delegate("e", "登录", { projectId: docs })).toMatchObject({ ungroupedReason: outside });
});

it("同一仓库的两个工作树算一个项目，项目分组记在任一工作树上都算", async () => {
  const { client, home, parent, delegate, childGroup, update, docs, app } = await setup();
  const repo = join(home, "repo"), tree = join(home, "tree");
  mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, ...commit);
  git(repo, "worktree", "add", "-b", "feat", tree);
  const [main, feat] = [(await client.request({ type: "AddProject", path: repo })).id, (await client.request({ type: "AddProject", path: tree })).id];
  const run = (id: string, projectId: string, group = "登录") => delegate(id, group, { sessionId: parent, projectId });
  const addSub = async (path: string) => {
    mkdirSync(path);
    return (await client.request({ type: "AddProject", path })).id;
  };
  const web = await addSub(join(repo, "web")), admin = await addSub(join(repo, "admin")), webTree = await addSub(join(tree, "web"));
  const webGroup = (await run("web", web, "网页")).group;
  expect((await run("web-tree", webTree, "网页")).group).toEqual(webGroup);
  expect(await run("admin", admin, "网页")).toMatchObject({ ungroupedReason: outside });
  expect(await run("root", main, "网页")).toMatchObject({ ungroupedReason: outside });
  const first = await run("a", main);
  const second = await run("b", feat);
  expect(second.group).toEqual(first.group);
  expect(await childGroup(second)).toEqual(await childGroup(first));
  expect(await run("c", docs)).toMatchObject({ ungroupedReason: outside });
  for (const projectId of [feat, docs]) await update({ type: "UpdateProject", projectId, group: { id: "p", name: "Tenon" } });
  expect((await run("d", docs)).group).toEqual(first.group);
  expect((await run("e", main, "支付")).group).toEqual((await run("f", docs, "支付")).group);
  expect(await run("g", app)).toMatchObject({ ungroupedReason: outside });
});

it("无项目的对话算同一个项目，和其他项目不能同组", async () => {
  const { client, runtime, delegate, parent } = await setup();
  const scratch = async () => (await client.request({ type: "CreateSession", runtimeId: runtime.id })).id;
  const [one, two] = [await scratch(), await scratch()];
  const run = (id: string, sessionId: string, projectId?: string) => delegate(id, "登录", { sessionId, projectId });
  const first = await run("a", one);
  expect(first.projectId).toBe("scratch:" + one);
  expect((await run("b", two)).group).toEqual(first.group);
  expect(await run("c", one, "work")).toMatchObject({ ungroupedReason: outside });
  expect((await run("d", parent, "work")).group!.id).not.toBe(first.group!.id);
});

it("重试不改组也不另建，换了分组名报冲突", async () => {
  const { delegate, childGroup, update } = await setup();
  const first = await delegate("a", "登录");
  await update({ type: "UpdateSession", sessionId: first.childSessionId!, group: null });
  const again = await delegate("a", "登录");
  expect(again).toMatchObject({ childSessionId: first.childSessionId, group: first.group });
  expect(await childGroup(first)).toBeUndefined();
  for (const group of ["支付", undefined]) await expect(delegate("a", group)).rejects.toMatchObject(code("DelegationConflict"));
});

it("等待授权时已选定分组，之后的任务进同一个，批准后沿用", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.permissionModes.push("full-access");
  const { delegate, childGroup, client, parent } = await setup(driver);
  await client.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  const waiting = await delegate("a", "登录", { sessionId: parent, config: { permissionMode: "full-access" } });
  expect(waiting).toMatchObject({ state: "queued", group: { name: "登录" } });
  expect(waiting.childSessionId).toBeUndefined();
  expect((await delegate("b", "登录", { sessionId: parent })).group).toEqual(waiting.group);
  const allowed = await client.request({ type: "DecideDelegation", sessionId: parent, delegationId: "a", decision: "allowOnce" });
  expect(allowed.group).toEqual(waiting.group);
  expect(await childGroup(allowed)).toMatchObject(waiting.group!);
});

it("agent 用 delegate 工具指定分组，结果里能看到分组或原因", async () => {
  const { files, runtime, main, app } = await setup();
  const agent = await Client.connect(files.socket, { sessionId: main.id });
  onTestFinished(() => agent.close());
  const run = (delegationId: string, projectId: string): Promise<any> => call(agent, main.id, "delegate",
    { delegationId, projectId, targetRuntimeId: runtime.id, task: "done", canDelegate: false, notification: "none", group: "登录" });
  expect(await run("a", "work")).toMatchObject({ group: { id: expect.any(String), name: "登录" } });
  expect(await run("b", app)).toMatchObject({ childSessionId: expect.any(String), ungroupedReason: outside });
});

async function pair() {
  const context = await remotePair();
  const { a, b, invitation, peerId, online, runtimeId, sessionId } = context;
  await a.client.request({ type: "PairPeer", link: invitation });
  await online();
  const remote = (delegationId: string, fields: Partial<Delegate> = {}) => a.client.request({ type: "Delegate", sessionId, delegationId,
    targetPeerId: peerId, targetRuntimeId: runtimeId, task: "done", canDelegate: false, notification: "none", group: "登录", ...fields });
  const local = (delegationId: string, group = "登录") => a.client.request({ type: "Delegate", sessionId, delegationId,
    targetRuntimeId: a.runtime.id, task: "done", canDelegate: false, notification: "none", group });
  const groupOf = async (client: Client, id: string) =>
    (await client.request({ type: "ListSessions" })).sessions.find(s => s.id === id)!.group;
  /** 两台电脑的项目放进同一个项目分组。 */
  const join = async () => {
    await a.client.request({ type: "UpdateProject", projectId: "work", group: { id: "p", name: "Tenon" } });
    await b.request({ type: "UpdateProject", projectId: "match", group: { id: "p", name: "Tenon" } });
  };
  return { ...context, remote, local, groupOf, join };
}

it("两台电脑的项目在同一个项目分组里时，两边的任务用同一个分组 ID", async () => {
  const { a, b, remote, local, groupOf, join } = await pair();
  await join();
  const [first, second] = await Promise.all([remote("r"), local("l")]);
  expect(first.group).toEqual({ id: expect.any(String), name: "登录" });
  expect(second.group).toEqual(first.group);
  expect(await groupOf(b, first.childSessionId!)).toEqual(saved(first.group!));
  expect(await groupOf(a.client, second.childSessionId!)).toEqual(saved(first.group!));
  // 只在 B 上改了名，A 也按 B 的新名字找到它。
  await new Promise(resolve => setTimeout(resolve, 5));
  await b.request({ type: "UpdateGroup", list: "sessions", groupId: first.group!.id, name: "登录改版" });
  expect((await local("m", "登录改版")).group).toEqual({ id: first.group!.id, name: "登录改版" });
  const again = await remote("r");
  expect(again).toMatchObject({ childSessionId: first.childSessionId, group: first.group });
});

it("加入只在 B 上有成员的分组，同名分组跨出范围时不进组但照常派出", async () => {
  const { b, a, remote, local, groupOf, runtimeId } = await pair();
  const { id } = await b.request({ type: "CreateSession", projectId: "match", runtimeId });
  await b.request({ type: "UpdateSession", sessionId: id, group: { id: "g", name: "登录" } });
  const first = await remote("r");
  expect(first.group).toEqual({ id: "g", name: "登录" });
  expect(await groupOf(b, first.childSessionId!)).toEqual(await groupOf(b, id));
  const refused = await local("l");
  expect(refused).toMatchObject({ childSessionId: expect.any(String), ungroupedReason: outside });
  expect(await groupOf(a.client, refused.childSessionId!)).toBeUndefined();
});

it("对方电脑上的两个工作树算一个项目，和本机的同一仓库不算", async () => {
  const { a, b, targetHome, runtimeId, remote, local } = await pair();
  const tree = join(targetHome, "tree");
  git(join(targetHome, "repo"), "worktree", "add", "-b", "feat", tree);
  const { id: feat } = await b.request({ type: "AddProject", path: tree });
  const { id } = await b.request({ type: "CreateSession", projectId: feat, runtimeId });
  await b.request({ type: "UpdateSession", sessionId: id, group: { id: "g", name: "登录" } });
  expect((await remote("r", { projectId: "match" })).group).toEqual({ id: "g", name: "登录" });
  expect(await local("l")).toMatchObject({ ungroupedReason: outside });
  // 两台电脑的项目分组，B 的记在另一个工作树上。
  await a.client.request({ type: "UpdateProject", projectId: "work", group: { id: "p", name: "Tenon" } });
  await b.request({ type: "UpdateProject", projectId: feat, group: { id: "p", name: "Tenon" } });
  expect((await local("m")).group).toEqual({ id: "g", name: "登录" });
  const { group } = await local("n", "支付");
  expect((await remote("s", { projectId: "match", group: "支付" })).group).toEqual(group);
});

it("对方版本较旧或查不到分组时照常派出，不带分组，并说明原因", async () => {
  const { a, b, peerId, remote, groupOf } = await pair();
  const { peers } = a.daemon;
  const { features } = peers.online(peerId);
  expect(features.delegationGroups).toBe(peerFeatures.delegationGroups);
  const request = vi.spyOn(peers, "request");
  features.delegationGroups = false;
  const old = await remote("old");
  expect(old).toMatchObject({ childSessionId: expect.any(String), ungroupedReason: "Not grouped: update Tenon on the other computer" });
  const sent = request.mock.calls.map(([, command]) => command);
  expect(sent.map(command => command.type)).not.toContain("ListPeerGroups");
  expect(sent.find((command): command is AcceptRemoteDelegation => command.type === "AcceptRemoteDelegation")).not.toHaveProperty("group");
  expect(await groupOf(b, old.childSessionId!)).toBeUndefined();

  features.delegationGroups = true;
  const actual = request.getMockImplementation() ?? Object.getPrototypeOf(peers).request.bind(peers);
  request.mockImplementation((id, command, ...rest) =>
    command.type === "ListPeerGroups" ? Promise.reject(new Error("failed")) : actual(id, command, ...rest));
  expect(await remote("failed")).toMatchObject({ childSessionId: expect.any(String),
    ungroupedReason: "Not grouped: could not read the other computer's groups" });
  request.mockRestore();
});

it("分组只在连不上的电脑上时，本机的任务不另建同名分组", async () => {
  const { a, peerId, remote, local, join } = await pair();
  await join();
  await remote("r");
  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: false });
  expect(await local("l")).toMatchObject({ childSessionId: expect.any(String),
    ungroupedReason: "Not grouped: could not reach the computer that has this group" });
  expect((await local("other", "支付")).group).toMatchObject({ name: "支付" });
});

it("对端只列还在的项目和未归档的会话，未协商时拒绝分组", async () => {
  const { a, b, peerId, runtimeId, join } = await pair();
  await join();
  const group = { id: "g", name: "登录" };
  const create = async (projectId: string) => {
    const { id } = await b.request({ type: "CreateSession", projectId, runtimeId });
    await b.request({ type: "UpdateSession", sessionId: id, group });
    return id;
  };
  await create("match");
  await create("match");
  await create("other");
  const gone = await create("other");
  const list = () => a.daemon.peers.request(peerId, { type: "ListPeerGroups" });
  expect(await list()).toEqual({ type: "PeerGroups", projects: [{ projectId: "match", group: saved({ id: "p", name: "Tenon" }) }],
    sessions: expect.arrayContaining(["match", "other"].map(projectId => ({ projectId, group: saved(group) }))), repositories: [] });
  expect((await list()).sessions).toHaveLength(2);
  await b.request({ type: "UpdateSession", sessionId: gone, archived: true });
  expect((await list()).sessions).toHaveLength(2);
  await b.request({ type: "RemoveProject", projectId: "other" });
  expect((await list()).sessions.map(s => s.projectId)).toEqual(["match"]);

  const old = { ...clientFeatures, delegationGroups: false };
  const command = { type: "Delegate", sessionId: "s", delegationId: "d", targetRuntimeId: "r", task: "x", canDelegate: false } as const;
  expect(() => requireFeatures(command, old)).not.toThrow();
  for (const next of [{ ...command, group: "登录" }, { type: "ListPeerGroups" }] as const) {
    expect(() => requireFeatures(next, old)).toThrow("choose a group");
    expect(() => requireFeatures(next, clientFeatures)).not.toThrow();
  }
});
