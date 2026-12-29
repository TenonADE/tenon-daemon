import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionPlugin } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { Runs } from "../src/core/runs.js";
import { call } from "../src/mcp/server.js";
import { peerFeatures } from "../src/peers/features.js";
import { bossPlugin, tempHome } from "./helpers.js";
import { useCli } from "./cli.js";
import { remotePair } from "./remote-pair.js";

const error = (code: string) => ({ detail: { code } });
const wait = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 4000 });
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

function repository() {
  const path = tempHome();
  git(path, "init", "-b", "main");
  git(path, "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "only on B");
  return path;
}

// B 有两个 A 没有的项目，总管只负责 solo。
async function setup() {
  const pair = await remotePair();
  const { a, b, invitation, peerId, online, runtimeId } = pair;
  const path = repository();
  const solo = await b.request({ type: "AddProject", path });
  const secret = await b.request({ type: "AddProject", path: repository() });
  await a.client.request({ type: "PairPeer", link: invitation });
  await online();
  const plugin = bossPlugin();
  const { digest } = await a.client.request({ type: "InspectPlugin", path: plugin });
  await a.client.request({ type: "InstallPlugin", path: plugin, digest });
  await a.client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const bind = (...projectIds: string[]): SessionPlugin[] => [{ pluginId: "boss", projectIds: ["work"], ...(projectIds.length && {
    remoteProjects: projectIds.map(projectId => ({ peerId, projectId })) as SessionPlugin["remoteProjects"] }) }];
  const boss = await a.client.request({ type: "CreateSession", runtimeId: a.runtime.id,
    config: { permissionMode: "auto" }, plugins: bind(solo.id) });
  const agent = await Client.connect(a.files.socket, { sessionId: boss.id });
  onTestFinished(() => agent.close());
  const tool = (name: string, args: Record<string, unknown> = {}): Promise<any> => call(agent, boss.id, name, args);
  const talk = async (projectId: string, text: string) => {
    const { id } = await b.request({ type: "CreateSession", projectId, runtimeId, title: text });
    await b.request({ type: "SendTurn", sessionId: id, text });
    await wait(async () => expect((await b.request({ type: "GetSnapshot", sessionId: id })).items).toHaveLength(2));
    return id;
  };
  const revoke = async () => b.request({ type: "SetPeerGrant", peerId: a.identity.peerId, enabled: false });
  const id = (projectId: string) => peerId + ":" + projectId;
  return { ...pair, solo, secret, path, bind, boss, tool, talk, revoke, id };
}

it("已知无项目会话的 ID 也不能跨机列出或读取", async () => {
  const { a, b, runtimeId, peerId } = await setup();
  const { id: sessionId, projectId } = await b.request({ type: "CreateSession", runtimeId });
  await b.request({ type: "SendTurn", sessionId, text: "private" });
  const { peers } = a.daemon;
  const { projects } = await peers.request(peerId, { type: "ListPeerProjects" });
  expect(projects.some(p => p.id === projectId)).toBe(false);
  await expect(peers.request(peerId, { type: "ListPeerSessions", projectId })).rejects.toMatchObject(error("NotFound"));
  await expect(peers.request(peerId, { type: "ReadPeerSession", sessionId })).rejects.toMatchObject(error("NotFound"));
  await expect(peers.request(peerId, { type: "ReadPeerSession", sessionId, projectIds: [projectId] })).rejects.toMatchObject(error("NotFound"));
});

it.each(["full-access", "approval-required"] as const)("预检期间收回负责项目，不登记授权也不发出委派 %s", async permissionMode => {
  const { a, bind, solo, boss, peerId, runtimeId, driver } = await setup();
  const { peers } = a.daemon;
  const request = peers.request.bind(peers);
  const gate = Promise.withResolvers<void>();
  const resolve = vi.spyOn(peers, "request").mockImplementationOnce(async (id, command) => {
    const result = await request(id, command);
    await gate.promise;
    return result;
  });
  const pending = a.client.request({ type: "Delegate", sessionId: boss.id, delegationId: "d", targetPeerId: peerId,
    projectId: solo.id, targetRuntimeId: runtimeId, task: "x", canDelegate: false,
    config: { permissionMode } });
  await wait(() => expect(resolve).toHaveBeenCalledWith(peerId, expect.objectContaining({ type: "ResolveDelegationTarget" })));
  await a.client.request({ type: "SetSessionPlugins", sessionId: boss.id, plugins: bind() });
  gate.resolve();
  await expect(pending).rejects.toMatchObject(error("PermissionDenied"));
  expect((await a.client.request({ type: "GetSnapshot", sessionId: boss.id })).items).toEqual([]);
  expect(driver.turns).toHaveLength(0);
});

it("CLI 只替换给出的那一类项目，保留另一类", async () => {
  const cli = useCli(tempHome());
  const peerId = "A".repeat(43);
  const current = { pluginId: "super-agent", projectIds: ["a", "b"], remoteProjects: [{ peerId, projectId: "x" }] };
  const request = vi.fn(async command => command.type === "ListSessions"
    ? { sessions: [{ id: "s", projectId: "a", plugins: [current] }] } : command);
  const connect = vi.spyOn(Client, "connect").mockResolvedValue({ request, close() {} } as unknown as Client);
  onTestFinished(() => connect.mockRestore());
  expect((await cli("session", "plugins", "s", "--remote-project", peerId + ":y")).plugins)
    .toEqual([{ ...current, remoteProjects: [{ peerId, projectId: "y" }] }]);
  expect((await cli("session", "plugins", "s", "--managed-project", "c")).plugins)
    .toEqual([{ ...current, projectIds: ["c"] }]);
});

it("总管向只在 B 上的项目派任务，用 B 的 HEAD 开独立工作区并收到回执", async () => {
  const { a, b, tool, id, solo, boss, runtimeId, peerId, path, driver } = await setup();
  expect(boss.plugins).toContainEqual({ pluginId: "boss", projectIds: ["work"],
    remoteProjects: [{ peerId, projectId: solo.id, name: solo.name, computer: expect.any(String) }] });
  expect(await tool("list_projects")).toEqual([{ id: "work", name: expect.any(String), path: expect.any(String) },
    { id: id(solo.id), name: solo.name, computer: boss.plugins![0]!.remoteProjects![0].computer }]);
  const { targets } = await tool("list_runtimes", { projectId: id(solo.id) });
  expect(targets).toMatchObject([{ peerId, projectId: solo.id, runtime: { id: runtimeId } }]);
  expect((await tool("list_runtimes", { includeRemote: true })).peers).toMatchObject([{ peerId, state: "online" }]);
  writeFileSync(join(path, "draft.txt"), "uncommitted");
  const edge = await tool("delegate", { delegationId: "d", projectId: id(solo.id), targetRuntimeId: runtimeId, task: "check", canDelegate: false });
  const value = git(path, "rev-parse", "HEAD");
  expect(edge).toMatchObject({ targetPeerId: peerId, projectId: solo.id, state: "running", base: { type: "Commit", value } });
  const child = (await b.request({ type: "GetSnapshot", sessionId: edge.childSessionId })).entities.find(e => e.type === "Session");
  expect(child).toMatchObject({ projectId: solo.id, workspaceId: expect.any(String), delegatedFrom: { sessionId: boss.id, submitResult: true } });
  expect(driver.turns[0]!.text).toContain("check");
  await wait(async () => expect((await a.client.request({ type: "GetSnapshot", sessionId: boss.id })).items.find(i => i.type === "delegation"))
    .toMatchObject({ delegation: { state: "completed" }, receipt: { revision: 1, summary: { text: expect.any(String) } } }));
  // 没指定基线时用 B 的 HEAD，要求拉取也不报错。
  await expect(a.client.request({ type: "Delegate", sessionId: boss.id, delegationId: "f", targetPeerId: peerId, projectId: solo.id,
    targetRuntimeId: runtimeId, task: "fetch", canDelegate: false, fetch: true })).resolves.toMatchObject({ base: { type: "Commit", value } });
  await git(path, "branch", "topic");
  await expect(tool("delegate", { delegationId: "b", projectId: id(solo.id), targetRuntimeId: runtimeId, task: "branch", canDelegate: false,
    baseRef: "branch:topic" })).resolves.toMatchObject({ base: { type: "Branch", value: "topic", resolvedCommit: value } });
});

it("对方移除一个单独授权过的项目后，同一台电脑上的其他任务仍算连得上", async () => {
  const { a, b, tool, id, solo, bind, boss, secret, runtimeId } = await setup();
  await a.client.request({ type: "SetSessionPlugins", sessionId: boss.id, plugins: bind(solo.id, secret.id) });
  const run = (delegationId: string, projectId: string) =>
    tool("delegate", { delegationId, projectId: id(projectId), targetRuntimeId: runtimeId, task: "x", canDelegate: false });
  await b.request({ type: "SetPeerGrant", peerId: a.identity.peerId, projectOverrides: [{ projectId: secret.id, access: "full" }] });
  await run("s", solo.id);
  await run("x", secret.id);
  const tree = () => a.client.request({ type: "GetDelegationTree", sessionId: boss.id });
  await wait(async () => expect((await tree()).delegations.map(d => d.state)).toEqual(["completed", "completed"]));
  await b.request({ type: "RemoveProject", projectId: secret.id });
  expect(await tree()).not.toHaveProperty("incompleteDevices");
});

it("总管只能派到和读取用户选过的远端项目", async () => {
  const { a, tool, talk, id, solo, secret, runtimeId, peerId, sessionId, boss } = await setup();
  const known = await talk(solo.id, "known"), hidden = await talk(secret.id, "hidden");
  const listed = await tool("list_sessions", { projectId: id(solo.id) });
  expect(listed).toMatchObject({ readOnly: true, sessions: [{ id: known, title: "known" }] });
  expect(await tool("read_session", { sessionId: known })).toMatchObject({ readOnly: true,
    messages: [{ role: "user", text: "known" }, { role: "assistant" }] });
  await expect(tool("read_session", { sessionId: known, query: "x" })).rejects.toMatchObject(error("InvalidArguments"));
  const denied = error("PermissionDenied");
  await expect(tool("read_session", { sessionId: hidden })).rejects.toMatchObject(denied);
  await expect(tool("list_sessions", { projectId: id(secret.id) })).rejects.toMatchObject(denied);
  await expect(tool("list_runtimes", { projectId: id(secret.id) })).rejects.toMatchObject(denied);
  await expect(tool("send_message", { sessionId: known, text: "go" })).rejects.toBeDefined();
  await expect(tool("delegate", { delegationId: "s", projectId: id(secret.id), targetRuntimeId: runtimeId, task: "x", canDelegate: false }))
    .rejects.toMatchObject(denied);

  // 普通会话没有这些入口，直接发协议命令也一样。
  const plain = await Client.connect(a.files.socket, { sessionId });
  onTestFinished(() => plain.close());
  for (const command of [{ type: "ListRemoteProjects" }, { type: "ListPeerSessions", peerId, projectId: solo.id },
    { type: "ReadReference", sessionId: known }, { type: "ReadPeerSession", sessionId: known }] as const) {
    await expect(plain.request(command)).rejects.toMatchObject(denied);
  }
  await expect(a.client.request({ type: "ListPeerSessions", peerId, projectId: solo.id })).rejects.toMatchObject(denied);
  await expect(a.client.request({ type: "SetSessionPlugins", sessionId: boss.id, plugins: [{ pluginId: "boss", projectIds: ["work"],
    remoteProjects: [{ peerId, projectId: "missing" }] }] })).rejects.toMatchObject(error("RemoteProjectMissing"));
  // 去掉远端项目后立即收回。
  await a.client.request({ type: "SetSessionPlugins", sessionId: boss.id, plugins: [{ pluginId: "boss", projectIds: ["work"] }] });
  const after = await Client.connect(a.files.socket, { sessionId: boss.id });
  onTestFinished(() => after.close());
  await expect(call(after, boss.id, "read_session", { sessionId: known })).rejects.toMatchObject(denied);
});

it("@ 其他电脑的会话只授权当轮，只读且不预先带正文", async () => {
  const { a, talk, solo, secret, peerId, sessionId } = await setup();
  const known = await talk(solo.id, "blue whale"), other = await talk(secret.id, "other");
  const remoteReferences = [{ peerId, sessionId: known, title: "Whales" }] as const;
  const turn = await a.client.request({ type: "SendTurn", sessionId, text: "wait", remoteReferences: [...remoteReferences] });
  expect(turn.remoteReferences).toEqual(remoteReferences);
  const { text } = a.driver.turns.at(-1)!;
  expect(text).toContain(known);
  expect(text).toContain('"readOnly":true');
  expect(text).not.toContain("blue whale");
  expect((await a.client.request({ type: "GetSnapshot", sessionId })).items[0]).toMatchObject({ type: "userMessage", remoteReferences });
  const agent = await Client.connect(a.files.socket, { sessionId });
  onTestFinished(() => agent.close());
  const reference = (args: object) => call(agent, sessionId, "session_reference", { ...args });
  expect(await reference({ sessionId: known })).toMatchObject({ messages: [{ text: "blue whale" }, { role: "assistant" }] });
  await expect(call(agent, sessionId, "send_message", { sessionId: known, text: "reply" })).rejects.toMatchObject(error("ReadOnlySession"));
  await expect(reference({ sessionId: other })).rejects.toMatchObject(error("PermissionDenied"));
  await a.client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "done" });
  await wait(() => expect(reference({ sessionId: known })).rejects.toMatchObject(error("PermissionDenied")));
});

it("引导时 @ 其他电脑的会话，用委派工具只读，不能回复", async () => {
  const { a, talk, solo, peerId } = await setup();
  const known = await talk(solo.id, "blue whale");
  const start = vi.spyOn(a.driver, "startSession");
  const { id: sessionId } = await a.client.request({ type: "CreateSession", projectId: "work", runtimeId: a.runtime.id });
  const turn = await a.client.request({ type: "SendTurn", sessionId, text: "wait" });
  const agent = await Client.connect(a.files.socket, { sessionId, runId: turn.runId });
  onTestFinished(() => agent.close());
  const tool = (name: string, args: object) => call(agent, sessionId, name, { sessionId: known, ...args });
  await expect(tool("read_session", {})).rejects.toBeDefined();
  const steer = vi.spyOn(await start.mock.results[0]!.value, "steerTurn").mockResolvedValue(undefined);
  await a.client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "look", remoteReferences: [{ peerId, sessionId: known }] });
  expect(steer.mock.lastCall![1]).toContain('"readOnly":true');
  expect(await tool("read_session", {})).toMatchObject({ readOnly: true, messages: [{ text: "blue whale" }, { role: "assistant" }] });
  await expect(tool("send_message", { text: "reply" })).rejects.toMatchObject(error("ReadOnlySession"));
});

it("B 关闭授权后立即不能读，总管仍能用于本机项目，也看得出原因", async () => {
  const { a, tool, talk, revoke, id, solo, bind, boss, peerId, runtimeId, sessionId } = await setup();
  const known = await talk(solo.id, "known");
  const active = await a.client.request({ type: "SendTurn", sessionId, text: "wait", remoteReferences: [{ peerId, sessionId: known }] });
  const agent = await Client.connect(a.files.socket, { sessionId, runId: active.runId });
  onTestFinished(() => agent.close());
  const read = () => call(agent, sessionId, "session_reference", { sessionId: known });
  await read();
  await revoke();
  await expect(read()).rejects.toBeDefined();
  await wait(() => expect(a.daemon.peers.status(peerId)?.error).toBe("RemoteDelegationDisabled"));
  const disabled = error("RemoteDelegationDisabled");
  await expect(read()).rejects.toMatchObject(disabled);
  await expect(tool("read_session", { sessionId: known })).rejects.toMatchObject(disabled);
  await expect(tool("delegate", { delegationId: "r", projectId: id(solo.id), targetRuntimeId: runtimeId, task: "x", canDelegate: false }))
    .rejects.toMatchObject(disabled);
  expect((await tool("list_projects"))[1]).toMatchObject({ id: id(solo.id), unavailable: "revoked" });
  await expect(tool("delegate", { delegationId: "l", projectId: "work", targetRuntimeId: a.runtime.id, task: "local", canDelegate: false }))
    .resolves.toMatchObject({ state: "running" });
  await wait(async () => expect((await a.client.request({ type: "GetSnapshot", sessionId: boss.id })).items
    .find(i => i.type === "delegation")).toMatchObject({ receipt: { deliveredToTurnId: expect.any(String) } }));
  await wait(async () => expect((await a.client.request({ type: "SetSessionPlugins", sessionId: boss.id, plugins: bind(solo.id) })).plugins)
    .toContainEqual(expect.objectContaining({ remoteProjects: [expect.objectContaining({ name: solo.name })] })));
  await a.client.request({ type: "ForgetPeer", peerId });
  const { computers } = await a.client.request({ type: "ListRemoteProjects", sessionId: boss.id });
  expect(computers).toMatchObject([{ peerId, state: "disabled", projects: [{ id: solo.id, name: solo.name, unavailable: "revoked" }] }]);
});

it("升级前总管留下的待授权远端委派，不再负责该项目时撤回，其他的保留", async () => {
  const { a, driver, solo, secret, bind, runtimeId, peerId } = await setup();
  vi.spyOn(Runs.prototype, "asks").mockReturnValue(true);
  onTestFinished(() => { vi.restoreAllMocks(); });
  const boss = await a.client.request({ type: "CreateSession", runtimeId: a.runtime.id,
    config: { permissionMode: "approval-required" }, plugins: bind(solo.id) });
  const plugins = (...ids: string[]) => a.client.request({ type: "SetSessionPlugins", sessionId: boss.id, plugins: bind(...ids) });
  await plugins(solo.id, secret.id);
  for (const { id } of [solo, secret]) {
    expect(await a.client.request({ type: "Delegate", sessionId: boss.id, delegationId: id, targetPeerId: peerId, projectId: id,
      targetRuntimeId: runtimeId, task: "x", canDelegate: false, config: { permissionMode: "auto" } }))
      .toMatchObject({ state: "queued", permissionRequest: { requestedMode: "auto" } });
  }
  await plugins(secret.id);
  const cards = (await a.client.request({ type: "GetSnapshot", sessionId: boss.id })).items.filter(i => i.type === "delegation");
  expect(cards.map(card => [card.delegation.id, card.delegation.state])).toEqual([[solo.id, "cancelled"], [secret.id, "queued"]]);
  expect(driver.turns).toHaveLength(0);
});

it("B 移除项目或离线时分别说明，不影响其他远端项目", async () => {
  const { a, b, tool, talk, id, solo, secret, bind, boss, runtimeId, peerId, path } = await setup();
  await a.client.request({ type: "SetSessionPlugins", sessionId: boss.id, plugins: bind(solo.id, secret.id) });
  const known = await talk(solo.id, "known");
  await b.request({ type: "RemoveProject", projectId: solo.id });
  const delegate = (delegationId: string, projectId: string) =>
    tool("delegate", { delegationId, projectId: id(projectId), targetRuntimeId: runtimeId, task: "x", canDelegate: false, notification: "none" });
  await expect(delegate("gone", solo.id)).rejects.toMatchObject(error("RemoteProjectMissing"));
  await expect(tool("read_session", { sessionId: known })).rejects.toMatchObject(error("PermissionDenied"));
  await expect(tool("list_sessions", { projectId: id(solo.id) })).rejects.toMatchObject(error("NotFound"));
  const states = async () => Object.fromEntries((await tool("list_projects")).slice(1).map((p: any) => [p.id, p.unavailable]));
  expect(await states()).toEqual({ [id(solo.id)]: "removed", [id(secret.id)]: undefined });
  await expect(delegate("ok", secret.id)).resolves.toMatchObject({ state: "running" });
  await b.request({ type: "AddProject", path });
  expect((await states())[id(solo.id)]).toBeUndefined();

  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: false });
  expect((await states())[id(solo.id)]).toBe("offline");
  await expect(delegate("off", secret.id)).rejects.toMatchObject(error("RemoteDelegationDisabled"));
});

it("对方版本较旧时指明要升级的电脑", async () => {
  const { a, tool, id, solo, peerId, runtimeId, sessionId } = await setup();
  const { features } = a.daemon.peers.online(peerId);
  expect(features.remoteProjects).toBe(peerFeatures.remoteProjects);
  features.remoteProjects = false;
  const old = { detail: { code: "PeerUnsupported", message: expect.stringMatching(/^Update Tenon on /) } };
  await expect(tool("delegate", { delegationId: "o", projectId: id(solo.id), targetRuntimeId: runtimeId, task: "x", canDelegate: false }))
    .rejects.toMatchObject(old);
  await expect(a.client.request({ type: "SendTurn", sessionId, text: "x", remoteReferences: [{ peerId, sessionId: "s" }] }))
    .rejects.toMatchObject(old);
  expect((await tool("list_projects"))[1]).toMatchObject({ unavailable: "unsupported" });
});
