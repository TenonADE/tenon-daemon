import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AcceptRemoteDelegation, Delegate, PeerAccess, PermissionMode } from "@tenonade/protocol";
import { encodePairingLink, parsePairingLink } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { RequestError } from "../src/core/errors.js";
import { paths, setLan, writePrivateJson } from "../src/paths.js";
import type { RuntimeEvent, TurnCallbacks } from "../src/runtime/driver.js";
import { elicit } from "../src/runtime/elicitation.js";
import { tool } from "../src/runtime/items.js";
import { call } from "../src/mcp/server.js";
import { Store } from "../src/storage/store.js";
import { taskText } from "./fixtures/task.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, tempHome } from "./helpers.js";

const error = (code: string) => ({ detail: { type: "CommandError", code } });
const denied = error("PermissionDenied");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

async function setup(mode: PermissionMode = "full-access", boss = false, steer = true, next?: FakeRuntime) {
  const a = tempHome();
  const b = tempHome();
  const repo = join(a, "repo");
  const clone = join(b, "clone");
  git(a, "init", "-b", "main", repo);
  const commit = () => git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.org",
    "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "test");
  commit();
  const head = git(repo, "rev-parse", "HEAD");
  git(b, "clone", "--no-local", repo, clone);
  git(repo, "remote", "add", "origin", "git@host.test:owner/repo.git");
  git(clone, "remote", "set-url", "origin", "https://host.test/owner/repo");
  writePrivateJson(paths(a).config, { projects: [{ id: "a", path: repo }] });
  writePrivateJson(paths(b).config, { projects: [{ id: "b", path: clone }] });
  setLan(paths(b).config, true);
  const driver = new FakeRuntime();
  const origin = new FakeRuntime();
  origin.capabilities.steer = steer;
  for (const fake of [driver, origin]) fake.capabilities.permissionModes.push("full-access");
  const pi = Object.assign(new FakeRuntime(), { harness: "pi" as string });
  pi.capabilities.permissionModes = ["full-access"];
  pi.capabilities.defaultPermissionMode = "full-access";
  const open = vi.spyOn(driver, "startSession");
  let port = 0;
  async function startB() {
    const daemon = await startDaemon({ home: b, drivers: [driver, pi], lanBind: { host: "127.0.0.1", port } });
    port = daemon.peers.lan.config.port;
    onTestFinished(() => daemon.close());
    const client = await Client.connect(paths(b).socket);
    onTestFinished(() => client.close());
    return { daemon, client };
  }
  const startA = async () => {
    const daemon = await startDaemon({ home: a, drivers: next ? [origin, next] : [origin] });
    onTestFinished(() => daemon.close());
    const client = await Client.connect(paths(a).socket);
    onTestFinished(() => client.close());
    const source = await client.request({ type: "GetPeerIdentity" });
    return { daemon, client, source };
  };
  const { daemon, client, source } = await startA();
  const target = await startB();
  const { link } = await target.client.request({ type: "CreatePairingOffer" });
  const local = encodePairingLink({ ...parsePairingLink(link), addresses: ["127.0.0.1:" + port] });
  const { peerId } = await client.request({ type: "PairPeer", link: local });
  const { runtimes } = await target.client.request({ type: "ListRuntimes" });
  const deviceB = runtimes[0]!.deviceId;
  const runtimeId = (await client.request({ type: "ListRuntimes" })).runtimes[0]!.id;
  if (boss) {
    const path = bossPlugin();
    const { digest } = await client.request({ type: "InspectPlugin", path });
    await client.request({ type: "InstallPlugin", path, digest });
    await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  }
  const { id: sessionId } = await client.request({ type: "CreateSession", runtimeId,
    ...(boss ? { plugins: [{ pluginId: "boss", projectIds: ["a"] }] } : { projectId: "a" }), config: { permissionMode: mode } });
  const command: Delegate = { type: "Delegate", delegationId: "d", sessionId, targetPeerId: peerId,
    targetRuntimeId: runtimes[0]!.id, canDelegate: true, task: "  \n  项目 sample-shop（/work/sample-shop）\n  首轮任务  \n全文\n", notification: "none" };
  const send = (fields: Partial<Delegate> = {}) => client.request({ ...command, ...fields });
  const grant = (access: PeerAccess, project?: PeerAccess) => target.client.request({
    type: "SetPeerGrant", peerId: source.peerId, enabled: true, access,
    projectOverrides: project ? [{ projectId: "b", access: project }] : [],
  });
  const enable = () => client.request({ type: "SetPeerEnabled", peerId, enabled: true });
  const online = () => vi.waitFor(() => expect(daemon.peers.status(peerId)?.state).toBe("online"), { timeout: 4000 });
  async function connect(access: PeerAccess = "full", project?: PeerAccess) {
    await grant(access, project);
    await enable();
    await online();
  }
  const key = { parentSessionId: sessionId, delegationId: command.delegationId };
  const db = new Store(paths(a).database);
  onTestFinished(() => db.close());
  const card = () => db.work.get(sessionId, key.delegationId);
  const cancel = () => client.request({ type: "CancelDelegation", sessionId, delegationId: key.delegationId });
  const tree = () => client.request({ type: "GetDelegationTree", sessionId });
  const offline = () => client.request({ type: "SetPeerEnabled", peerId, enabled: false });
  return { db, card, cancel, key, sessionId, tree, offline, driver, origin, open, target, runtimeId, piId: runtimes[1]!.id, peerId, source, deviceB, daemon, client,
    command, send, grant, enable, connect, online, head, commit, repo, clone, a, b, startA, startB };
}

it("双端独立关闭，拒绝离线、设备不符和缺提交，不落本机或排队", async () => {
  const { send, daemon, target, client, command, peerId, source, offline, enable, connect, driver, origin, commit } = await setup();
  await offline();
  await expect(send()).rejects.toMatchObject(error("RemoteDelegationDisabled"));
  await target.client.request({ type: "SetPeerGrant", peerId: source.peerId, enabled: false });
  await enable();
  await vi.waitFor(() => expect(daemon.peers.status(peerId)?.error).toBe("RemoteDelegationDisabled"));
  await expect(send()).rejects.toMatchObject(error("RemoteDelegationDisabled"));
  await connect();
  await expect(send({ targetDeviceId: "other" })).rejects.toMatchObject(error("PeerIdentityMismatch"));
  commit();
  await expect(send()).rejects.toMatchObject(error("RemoteCommitMissing"));
  await target.daemon.close();
  await vi.waitFor(() => expect(daemon.peers.status(peerId)?.state).toBe("offline"));
  await expect(send()).rejects.toMatchObject(error("TargetOffline"));
  expect((await client.request({ type: "GetSnapshot", sessionId: command.sessionId })).items).toEqual([]);
  expect(driver.turns).toHaveLength(0);
  expect(origin.turns).toHaveLength(0);
});

it("跨机工作区由执行端归档，保留未跟踪文件，清理后恢复只可查记录", async () => {
  const { connect, send, target, card, driver, clone } = await setup();
  await connect();
  const first = await send();
  const path = first.workspace!.path;
  expect(first.workspace).toMatchObject({ repositories: ["."], notice: expect.stringContaining("Uncommitted") });
  await vi.waitFor(() => expect(card().delegation.state).toBe("completed"));
  expect(driver.turns[0]!.text).toContain(path);
  const sessionId = first.childSessionId!;
  const archive = (archived: boolean) => target.client.request({ type: "UpdateSession", sessionId, archived });
  const file = join(path, "keep");
  writeFileSync(file, "work");
  expect(await archive(true)).toMatchObject({ archived: true, workspaceNotices: [{ path, reason: "changes" }] });
  expect(existsSync(file)).toBe(true);
  await archive(false);
  unlinkSync(file);
  await archive(true);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(clone)).toBe(true);
  expect(await archive(false)).toMatchObject({ workspaceNotices: [{ path, reason: "missing" }] });
  await expect(target.client.request({ type: "SendTurn", sessionId, text: "again" })).rejects.toMatchObject(error("WorkspaceUnavailable"));
});

it("按设备派发，冻结 HEAD 与真实继承值，B 只建一个普通会话，重试和重启不再发送", async () => {
  const { send, connect, driver, open, target, deviceB, command, source, peerId, daemon, client,
    head, commit, clone, b, online, startB } = await setup();
  await connect();
  const calls = vi.spyOn(daemon.peers, "request");
  await target.client.request({ type: "SetInstructionSettings", questionCards: true });
  const fields = { targetPeerId: undefined, targetDeviceId: deviceB,
    parentContext: { rootSessionId: "forged", unattended: true }, sourcePeerId: "forged" };
  const [first, retry] = await Promise.all([send(fields), send({ ...fields, fetch: false })]);
  expect(retry).toEqual(first);
  expect(first).toMatchObject({ state: "running", depth: 1, rootDeviceId: source.deviceId, parentDeviceId: source.deviceId,
    deviceId: deviceB, targetPeerId: peerId, base: { type: "Commit", value: head, resolvedCommit: head } });
  const accept = calls.mock.calls[1]![1] as AcceptRemoteDelegation;
  expect(accept).toMatchObject({ type: "AcceptRemoteDelegation", fetch: false, projectId: "b", parentContext: {
    rootSessionId: command.sessionId, rootDeviceId: source.deviceId, permissionMode: "full-access", unattended: false,
    canSteer: true, path: [{ deviceId: source.deviceId, sessionId: command.sessionId }],
  } });
  const child = open.mock.calls[0]![0];
  expect(child.tenonTools).toEqual(["delegate", "list_runtimes", "list_sessions", "read_session", "send_message", "cancel", "get_delegation_tree", "approve", "escalate"]);
  expect(child.session).toMatchObject({ id: first.childSessionId, kind: "main", readOnly: false, projectId: "b",
    workspaceId: expect.any(String), title: "首轮任务", titleSource: "delegation", config: { permissionMode: "auto" }, delegatedFrom: {
      sessionId: command.sessionId, delegationId: "d", deviceId: source.deviceId, peerId: source.peerId,
    } });
  expect(child.project.path).not.toBe(clone);
  expect(git(child.project.path, "rev-parse", "HEAD")).toBe(head);
  expect(git(child.project.path, "branch", "--show-current")).toBe("");
  expect((await client.request({ type: "ListSessions" })).sessions).toHaveLength(1);
  const sessions = (await target.client.request({ type: "ListSessions" })).sessions;
  expect(sessions).toMatchObject([{ workspace: { path: child.project.path, worktree: true }, titleSource: "delegation" }]);
  const path = "test/fixtures/plugins/panels", pluginId = "panels";
  const { digest } = await target.client.request({ type: "InspectPlugin", path });
  await target.client.request({ type: "InstallPlugin", path, digest });
  await target.client.request({ type: "SetPluginEnabled", pluginId, enabled: true });
  // 面板拿到的是委派任务自己的 worktree，不是登记的项目目录。
  expect(await target.client.request({ type: "OpenPluginPanel", pluginId, viewId: "web", sessionId: sessions[0]!.id })).toMatchObject({
    context: { cwd: child.project.path, projectRoot: clone },
  });
  // 找文件也一样。
  writeFileSync(join(child.project.path, "only-here.ts"), "");
  const search = { type: "SearchFiles", query: "only-here", limit: 5 } as const;
  expect(await target.client.request({ ...search, sessionId: sessions[0]!.id })).toMatchObject({ paths: ["only-here.ts"] });
  expect(await target.client.request({ ...search, projectId: "b" })).toMatchObject({ paths: [] });
  expect(sessions[0]!.workspace).not.toHaveProperty("branch");
  expect((await target.client.request({ type: "ListProjects" })).projects[0]!.repository).toMatchObject({ branch: "main", worktree: false });
  commit();
  await vi.waitFor(async () => expect(await send(fields)).toEqual({ ...first, state: "completed", revision: 1 }));
  await expect(send({ ...fields, task: "different" })).rejects.toMatchObject(error("DelegationConflict"));
  expect(calls.mock.calls.map(([, command]) => command.type)).toEqual([
    "ResolveDelegationTarget", "AcceptRemoteDelegation", "WatchRemoteDelegation", "AckRemoteReceipt",
  ]);
  await expect(daemon.peers.request(peerId, { ...accept, fetch: true })).rejects.toMatchObject(error("DelegationConflict"));
  await target.daemon.close();
  const db = new Store(paths(b).database);
  try {
    const record = db.remote.byChild(child.session.id)!;
    expect(record.workspaceId).toBe(child.session.workspaceId);
    expect(record.delegation).toMatchObject({ state: "completed", revision: 1 });
    expect(db.getWorkspace(record.workspaceId!)?.path).toBe(child.project.path);
  } finally { db.close(); }
  await startB();
  await online();
  const result = await daemon.peers.request(peerId, accept);
  expect(result.delegation).toMatchObject({ childSessionId: first.childSessionId, revision: 1 });
  expect(driver.turns.map(turn => taskText(turn.text))).toEqual([command.task]);
  expect(open).toHaveBeenCalledTimes(1);
}, 10000);

it("只读仅查目录，匹配项目后取低，协作拒绝 Pi、无人值守和显式越权，完全档可派 Pi", async () => {
  const { connect, grant, daemon, peerId, command, client, send, open, piId } = await setup();
  await connect("read-only", "full");
  const resolve = { type: "ResolveDelegationTarget", repositoryKey: "host.test/owner/repo",
    targetRuntimeId: command.targetRuntimeId } as const;
  const peer = daemon.peers;
  expect((await peer.request(peerId, resolve)).targets).toMatchObject([{ projectId: "b", access: "read-only" }]);
  await expect(send()).rejects.toMatchObject(denied);
  await grant("full", "read-only");
  await expect(peer.request(peerId, { ...resolve, fetch: true, base: { type: "Branch", value: "main" } }))
    .rejects.toMatchObject(denied);
  await expect(send()).rejects.toMatchObject(denied);
  await grant("full", "collaborate");
  await expect(send({ targetRuntimeId: piId })).rejects.toMatchObject({ detail: { code: "PermissionDenied",
    message: expect.stringContaining("full-access") } });
  await expect(send({ config: { permissionMode: "full-access" } })).rejects.toMatchObject(denied);
  await client.request({ type: "SetUnattended", sessionId: command.sessionId, enabled: true });
  await expect(send()).rejects.toMatchObject(denied);
  await client.request({ type: "SetUnattended", sessionId: command.sessionId, enabled: false });
  expect(open).not.toHaveBeenCalled();
  expect(await send()).toMatchObject({ effectiveAccess: "collaborate", permissionMode: "auto" });
  await grant("full");
  expect(await send({ targetRuntimeId: piId, delegationId: "pi" })).toMatchObject({ permissionMode: "full-access" });
});

it("父会话限制不能伪造，B 在首轮前复核原生实际权限", async () => {
  const { connect, driver, open, send, target, client } = await setup("auto");
  await client.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  await connect();
  const fields = { config: { permissionMode: "full-access" as const }, parentContext: { permissionMode: "full-access" } };
  const waiting = await send({ ...fields, delegationId: "forged" });
  expect(waiting).toMatchObject({ state: "queued", permissionRequest: { parentMode: "auto", requestedMode: "full-access" } });
  expect(waiting.permissionRequest?.decision).toBeUndefined();
  expect(open).not.toHaveBeenCalled();
  const original = open.getMockImplementation() ?? FakeRuntime.prototype.startSession;
  open.mockImplementationOnce(async input => Object.assign(await original.call(driver, input), {
    permissionMode: "full-access" as const,
  }));
  await expect(send()).rejects.toMatchObject(denied);
  expect(open).toHaveBeenCalledTimes(1);
  expect(driver.turns).toHaveLength(0);
  expect((await target.client.request({ type: "ListSessions" })).sessions).toHaveLength(0);
});

it("B 的受托会话在入站授权范围内向同 harness 升档委派，B 要求协作审批时等用户", async () => {
  const { connect, send, command, target, open } = await setup("full-access");
  await target.client.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  await connect();
  const parent = await send();
  expect(parent.permissionMode).toBe("auto");
  const sessionId = parent.childSessionId!;
  const child = await target.client.request({ ...command, sessionId, targetPeerId: undefined, config: { permissionMode: "full-access" } });
  expect(child.state).toBe("queued");
  expect(child.permissionRequest).toEqual({ harness: "fake", parentMode: "auto", requestedMode: "full-access" });
  expect(open).toHaveBeenCalledTimes(1);
  const granted = await target.client.request({ type: "DecideDelegation", sessionId, delegationId: child.id, decision: "allowOnce" });
  expect(granted).toMatchObject({ state: "running", permissionMode: "full-access" });
});

it("混合路径五层，B 及本机后代不能派回 A 或转派 C，也不能超过协作档", async () => {
  const { connect, send, runtimeId, client, command, target, source, deviceB } = await setup();
  await connect("collaborate");
  const local = { ...command, task: "nested", targetPeerId: undefined };
  const a1 = await client.request({ ...local, targetRuntimeId: runtimeId });
  const b2 = await send({ sessionId: a1.childSessionId });
  expect(b2).toMatchObject({ depth: 2, rootSessionId: command.sessionId });
  let sessionId = b2.childSessionId!;
  for (const depth of [3, 4, 5]) {
    await expect(target.client.request({ ...local, sessionId, targetPeerId: source.peerId })).rejects.toMatchObject(denied);
    await expect(target.client.request({ ...local, sessionId, targetDeviceId: "C" })).rejects.toMatchObject(denied);
    await expect(target.client.request({ ...local, sessionId, config: { permissionMode: "full-access" } }))
      .rejects.toMatchObject(denied);
    const next = await target.client.request({ ...local, sessionId });
    expect(next).toMatchObject({ depth, rootDeviceId: source.deviceId, rootSessionId: command.sessionId, parentDeviceId: deviceB });
    sessionId = next.childSessionId!;
  }
  await expect(target.client.request({ ...local, sessionId })).rejects.toMatchObject(error("DelegationDepthExceeded"));
});

it("B 核对认证来源，拒绝伪造路径，同键并发只接受一次，原生打开时降权阻止首轮", async () => {
  const { connect, command, daemon, peerId, target, head, source, open, driver, grant } = await setup();
  await connect();
  const accept: AcceptRemoteDelegation = {
    type: "AcceptRemoteDelegation", task: "original", targetRuntimeId: command.targetRuntimeId,
    key: { parentSessionId: "parent", delegationId: "test" }, projectId: "b", canDelegate: false,
    base: { type: "Commit", value: head }, notification: "none",
    parentContext: { rootSessionId: "parent", rootDeviceId: source.deviceId, permissionMode: "full-access",
      path: [{ sessionId: "parent", deviceId: source.deviceId }], unattended: false, canSteer: false },
  };
  await expect(target.client.request(accept)).rejects.toMatchObject(denied);
  const call = (request: AcceptRemoteDelegation) => daemon.peers.request(peerId, request);
  await expect(call({ ...accept, parentContext: { ...accept.parentContext, rootDeviceId: "forged",
    path: [{ deviceId: "forged", sessionId: "parent" }] } })).rejects.toMatchObject(denied);
  const forged = { ...accept, sourcePeerId: peerId };
  const [first, retry] = await Promise.all([call(forged), call(accept)]);
  expect(first.delegation.childSessionId).toBe(retry.delegation.childSessionId);
  expect(open.mock.calls[0]![0].session.delegatedFrom?.peerId).toBe(source.peerId);
  expect(driver.turns.map(turn => taskText(turn.text))).toEqual(["original"]);
  await expect(target.client.request({ ...command, targetPeerId: undefined, sessionId: first.delegation.childSessionId! }))
    .rejects.toMatchObject(error("DelegationNotAllowed"));
  open.mockImplementationOnce(async input => {
    await grant("full", "read-only");
    return FakeRuntime.prototype.startSession.call(driver, input);
  });
  await expect(call({ ...accept, key: { ...accept.key, delegationId: "next" } })).rejects.toMatchObject(denied);
  expect(open).toHaveBeenCalledTimes(2);
  expect(driver.turns).toHaveLength(1);
});

it("显式 fetch 逐跳传递，B 开工后丢响应保留 unknown，重试不再次派发", async () => {
  const { connect, clone, repo, commit, daemon, target, send, driver, card } = await setup();
  await connect();
  git(clone, "remote", "set-url", "origin", repo);
  commit();
  const head = git(repo, "rev-parse", "HEAD");
  const calls = vi.spyOn(daemon.peers, "request");
  const handle = target.daemon.peers.handleRequest!;
  target.daemon.peers.handleRequest = async (...args) => {
    const result = await handle(...args);
    if (result.type === "RemoteDelegationStatus") args[3].output.destroy();
    return result;
  };
  const fields = { projectId: "b", fetch: true };
  expect(await send(fields)).toMatchObject({ state: "unknown", base: { resolvedCommit: head } });
  expect(await send(fields)).toMatchObject({ state: "unknown" });
  expect(calls.mock.calls.map(call => call[1])).toMatchObject([
    { type: "ResolveDelegationTarget", fetch: true }, { type: "AcceptRemoteDelegation", fetch: true },
  ]);
  expect(driver.turns).toHaveLength(1);
  expect(git(clone, "rev-parse", "HEAD")).not.toBe(head);
  target.daemon.peers.handleRequest = handle;
  await vi.waitFor(() => expect(card().delegation).toMatchObject({
    state: "completed", revision: 1, childSessionId: expect.any(String),
  }), { timeout: 4000 });
  expect(calls.mock.calls.map(([, c]) => c.type)).toEqual([
    "ResolveDelegationTarget", "AcceptRemoteDelegation", "GetRemoteDelegation", "WatchRemoteDelegation", "AckRemoteReceipt",
  ]);
  expect(driver.turns).toHaveLength(1);
}, 8000);

it("目录过滤已换路径的项目，按仓库匹配也不泄露其名称或位置", async () => {
  const { connect, daemon, target, source, peerId, clone, b } = await setup();
  await connect();
  const config = paths(b).config;
  const projects = [{ id: "b", path: clone }, { id: "private", name: "private-name", path: b }];
  writePrivateJson(config, { projects });
  await target.client.request({ type: "SetPeerGrant", peerId: source.peerId,
    projectOverrides: [{ projectId: "private", access: "read-only" }] });
  writePrivateJson(config, { projects: [projects[0], { ...projects[1], path: clone }] });
  for (const repositoryKey of [undefined, "host.test/owner/repo"]) {
    const result = await daemon.peers.request(peerId, { type: "ResolveDelegationTarget", repositoryKey });
    expect(result.targets.map(item => item.projectId)).toEqual(["b", "b"]);
    expect(JSON.stringify(result)).not.toContain("private-name");
  }
});

it("首轮后保持订阅，父会话忙时两轮都先确认，空闲合并送达", async () => {
  const { connect, send, target, client, db, card, key, sessionId, origin } = await setup();
  await connect();
  const turn = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  const child = await send({ notification: "after_turn", task: "one" });
  await vi.waitFor(() => expect(db.remote.delivery(key, 1)?.acked).toBe(true));
  await target.client.request({ type: "SendTurn", sessionId: child.childSessionId!, text: "two" });
  await vi.waitFor(() => expect(db.remote.delivery(key, 2)).toMatchObject({ acked: true, deliveredToTurnId: undefined }));
  expect(origin.turns).toHaveLength(1);
  expect(db.listSessions()).toHaveLength(1);
  await client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "go" });
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBeDefined());
  expect(origin.turns).toHaveLength(2);
  expect(origin.turns[1]!.text.split("\n").slice(1, -1).map(line => JSON.parse(line))).toMatchObject([
    { revision: 1, text: "one" }, { revision: 2, text: "two" },
  ]);
  expect(db.remote.delivery(key, 1)?.deliveredToTurnId).toBe(origin.turns[1]!.id);
  expect(db.remote.delivery(key, 2)?.deliveredToTurnId).toBe(origin.turns[1]!.id);
});

it("跨机发起端不能插话时仍能派发 steer，轮末再交回执", async () => {
  const { connect, send, client, sessionId, origin, card, db, key } = await setup("full-access", false, false);
  await connect();
  const turn = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await send({ notification: "steer", task: "late" });
  expect(db.remote.outbound(key)).toMatchObject({ request: { notification: "after_turn" }, item: { notification: "steer" } });
  await vi.waitFor(() => expect(db.remote.delivery(key, 1)).toMatchObject({ acked: true, deliveredToTurnId: undefined }));
  expect(origin.turns).toHaveLength(1);
  await client.request({ type: "CancelTurn", sessionId, turnId: turn.id });
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBeDefined());
  expect(card().receipt?.deliveredToTurnId).toBe(origin.turns[1]!.id);
  expect(origin.turns[1]!.text).toContain('"text":"late"');
});

it("steer 使用父轮原生凭据，none 只传元数据，回执不跨过直接父会话", async () => {
  const { connect, send, client, sessionId, origin, card, runtimeId, db, daemon } = await setup();
  await connect();
  const turn = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await send({ notification: "steer", task: "steer" });
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBe(turn.id));
  const middle = await client.request({ type: "Delegate", sessionId, delegationId: "local", canDelegate: true,
    notification: "none", targetRuntimeId: runtimeId, task: "local" });
  const parent = middle.childSessionId!;
  const events: unknown[] = [];
  daemon.peers.on("stream", (_, frame) => events.push(frame));
  await send({ sessionId: parent, task: "private" });
  await vi.waitFor(() => expect(db.work.get(parent, "d").delegation.state).toBe("completed"));
  expect(JSON.stringify(events)).not.toContain("private");
  expect(db.work.get(parent, "d").receipt).toBeUndefined();
  expect(origin.turns).toHaveLength(2);
  await send({ sessionId: parent, delegationId: "second", notification: "after_turn", task: "direct" });
  await vi.waitFor(() => expect(db.work.get(parent, "second").receipt?.deliveredToTurnId).toBeDefined());
  expect(JSON.stringify(db.snapshot(sessionId))).not.toContain("direct");
  expect(origin.turns).toHaveLength(3);
});

it("大回执分片，不完整时不推进水位，错误片号重订后按本机卡片 ID 写日志", async () => {
  const { connect, send, card, daemon, key, db, sessionId, origin } = await setup();
  await connect();
  let damaged = false;
  let heads = 0;
  daemon.peers.prependListener("stream", (_, frame) => {
    if (frame.type !== "PeerStreamData" || frame.event.type !== "RemoteReceipt") return;
    if (frame.event.receipt?.partial) heads++;
    if (!damaged && frame.event.delta) {
      damaged = true;
      frame.event.delta.seq++;
    }
  });
  await send({ task: "huge", notification: "after_turn" });
  await vi.waitFor(() => expect(db.remote.delivery(key, 1)?.deliveredToTurnId).toBeDefined(), { timeout: 10000 });
  expect(heads).toBe(2);
  expect(card().receipt?.text).toBe('🦊中文\n"\\'.repeat(150_000));
  expect(db.events(sessionId, 0, db.highWater(sessionId))).toContainEqual(
    expect.objectContaining({ type: "ItemDelta", itemId: card().id, field: "result", endStatus: "completed" }));
  expect(origin.turns).toHaveLength(1);
}, 15000);

it("丢 ACK 后双方重启，重放已保存的回执不重复通知，继续接收下一轮", async () => {
  const { connect, send, target, db, key, daemon, startA, startB, origin, driver } = await setup();
  await connect();
  const handle = target.daemon.peers.handleRequest!;
  target.daemon.peers.handleRequest = async (...args) => {
    if (args[1].command.type === "AckRemoteReceipt") {
      args[3].output.destroy();
      return { type: "Ok" };
    }
    return handle(...args);
  };
  const child = await send({ task: "first", notification: "after_turn" });
  await vi.waitFor(() => expect(db.remote.delivery(key, 1)).toMatchObject({
    acked: false, deliveredToTurnId: expect.any(String),
  }));
  await daemon.close();
  await target.daemon.close();
  const b = await startB();
  await startA();
  await vi.waitFor(() => expect(db.remote.delivery(key, 1)?.acked).toBe(true), { timeout: 4000 });
  await b.client.request({ type: "SendTurn", sessionId: child.childSessionId!, text: "second" });
  await vi.waitFor(() => expect(db.remote.delivery(key, 2)?.deliveredToTurnId).toBeDefined());
  expect(origin.turns).toHaveLength(2);
  expect(driver.turns.map(t => taskText(t.text))).toEqual(["first", "second"]);
}, 10000);

it("B 受理后首轮前崩溃，重启标明失败且相同请求不重跑", async () => {
  const { connect, command, head, source, target, b, startB, daemon, peerId, online, driver, deviceB } = await setup();
  await connect();
  await target.daemon.close();
  const db = new Store(paths(b).database);
  const request: AcceptRemoteDelegation = {
    type: "AcceptRemoteDelegation", key: { parentSessionId: "root", delegationId: "d" }, projectId: "b",
    base: { type: "Commit", value: head }, targetRuntimeId: command.targetRuntimeId, task: "never",
    canDelegate: false, notification: "none", parentContext: { rootDeviceId: source.deviceId, rootSessionId: "root",
      path: [{ deviceId: source.deviceId, sessionId: "root" }], unattended: false, canSteer: true, permissionMode: "auto" },
  };
  try {
    db.remote.accept(source.peerId, request, { childSessionId: "child", deviceId: deviceB,
      config: {}, permissionMode: "auto", effectiveAccess: "full" });
  } finally { db.close(); }
  await startB();
  await online();
  expect(await daemon.peers.request(peerId, request)).toMatchObject({
    delegation: { state: "failed", revision: 0 }, reason: "Daemon interrupted before first turn",
  });
  expect(driver.turns).toEqual([]);
}, 8000);

it("树只含元数据，断线标缺失，取消穿过两端空闲节点，重放不伤新轮次", async () => {
  const { connect, send, client, command, sessionId, tree, target, runtimeId, deviceB,
    daemon, peerId, db, offline, enable, online, driver } = await setup();
  await connect();
  const local = { ...command, targetPeerId: undefined, task: "local" };
  const parent = (await client.request({ ...local, targetRuntimeId: runtimeId })).childSessionId!;
  const child = (await send({ sessionId: parent })).childSessionId!;
  await vi.waitFor(() => expect(db.work.get(parent, "d").delegation.state).toBe("completed"));
  const changed = vi.fn();
  daemon.peers.on("stream", (_, frame) => {
    if (frame.type === "PeerStreamData" && frame.event.type === "RemoteTreeChanged") changed();
  });
  const leaf = await target.client.request({ ...local, sessionId: child, task: "wait" });
  await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  const full = await tree();
  expect(full.delegations.map(d => d.depth)).toEqual([1, 2, 3]);
  expect(JSON.stringify(full)).not.toMatch(/"task"|"receipt"|"text"/);
  await offline();
  expect((await tree()).incompleteDevices).toEqual([deviceB]);
  await client.request({ type: "CancelSession", sessionId });
  const key = { parentSessionId: parent, delegationId: "d" };
  await vi.waitFor(() => expect(db.remote.outbound(key)?.item.delegation).toMatchObject({ cancelPending: true, state: "unknown" }));
  const cancelId = db.remote.outbound(key)!.pendingCancels[0]!;
  await enable();
  await online();
  await vi.waitFor(async () => expect((await tree()).delegations[2]).toMatchObject({ state: "cancelled" }));
  await target.client.request({ type: "SendTurn", sessionId: leaf.childSessionId!, text: "wait" });
  await daemon.peers.request(peerId, { type: "CancelRemoteDelegation", key, cancelId });
  expect((await tree()).delegations[2]).toMatchObject({ state: "running", revision: 1 });
  expect(driver.turns).toHaveLength(3);
}, 8000);

it("离线取消重连补发同一 ID，完成后不唤醒上级", async () => {
  const { connect, send, offline, enable, online, daemon, key, db, cancel, origin, card } = await setup();
  await connect();
  await send({ task: "wait", notification: "after_turn" });
  await offline();
  await cancel();
  const cancelId = db.remote.outbound(key)!.pendingCancels[0]!;
  const requests = vi.spyOn(daemon.peers, "request");
  await enable();
  await online();
  await vi.waitFor(() => expect(card().delegation).toMatchObject({ cancelPending: false, state: "cancelled", revision: 1 }));
  expect(requests.mock.calls.map(([, c]) => c)).toContainEqual({ type: "CancelRemoteDelegation", key, cancelId });
  expect(origin.turns).toHaveLength(0);
});

it("离线后旧轮结束并续聊，核对跳过失效取消，当前轮继续运行", async () => {
  const { connect, send, offline, enable, online, daemon, target, cancel, driver, card } = await setup();
  await connect();
  const child = await send({ task: "wait" });
  await offline();
  await cancel();
  const sessionId = child.childSessionId!;
  await target.client.request({ type: "SteerTurn", sessionId, turnId: driver.turns[0]!.id, text: "done" });
  await target.client.request({ type: "SendTurn", sessionId, text: "wait" });
  const requests = vi.spyOn(daemon.peers, "request");
  await enable();
  await online();
  await vi.waitFor(() => expect(card().delegation).toMatchObject({ state: "running", revision: 1, cancelPending: false }));
  expect(requests.mock.calls.some(([, c]) => c.type === "CancelRemoteDelegation")).toBe(false);
  expect(driver.turns).toHaveLength(2);
});

it("受理响应丢失且原键查无记录，保留 unknown，不再尝试启动", async () => {
  const { connect, daemon, target, send, card, driver } = await setup();
  await connect();
  const calls = vi.spyOn(daemon.peers, "request");
  const handle = target.daemon.peers.handleRequest!;
  target.daemon.peers.handleRequest = async (...args) => {
    if (args[1].command.type === "AcceptRemoteDelegation") {
      args[3].output.destroy();
      return { type: "Ok" };
    }
    return handle(...args);
  };
  expect(await send()).toMatchObject({ state: "unknown" });
  await vi.waitFor(() => expect(card().reason).toBe("Cannot verify remote delegation"), { timeout: 4000 });
  expect(await send()).toMatchObject({ state: "unknown" });
  expect(calls.mock.calls.map(([, c]) => c.type)).toEqual([
    "ResolveDelegationTarget", "AcceptRemoteDelegation", "GetRemoteDelegation",
  ]);
  expect(driver.turns).toEqual([]);
}, 8000);

it("B 打开原生会话时取消，不提交首轮，revision 保持 0", async () => {
  const { connect, open, send, cancel, driver, card } = await setup();
  await connect();
  const opening = Promise.withResolvers<void>();
  open.mockImplementationOnce(async ({ signal }) => {
    opening.resolve();
    await once(signal, "abort");
    throw signal.reason;
  });
  const launch = send();
  await opening.promise;
  await cancel();
  expect(await launch).toMatchObject({ state: "cancelled", revision: 0 });
  await vi.waitFor(() => expect(card().delegation).toMatchObject({ state: "cancelled", cancelPending: false }));
  expect(driver.turns).toHaveLength(0);
});

it("远端根空闲时离线取消，只停止当时仍在运行的后代，跳过后来续聊的轮次", async () => {
  const { connect, send, card, target, driver, db, key, command, offline, cancel, enable, online, tree } = await setup();
  await connect();
  const child = await send();
  await vi.waitFor(() => expect(card().delegation.state).toBe("completed"));
  const local = { ...command, sessionId: child.childSessionId!, targetPeerId: undefined, task: "wait" };
  const first = await target.client.request(local);
  await target.client.request({ ...local, delegationId: "sibling" });
  await vi.waitFor(() => expect(db.remote.outbound(key)!.changeSeq).toBeGreaterThanOrEqual(8));
  await offline();
  await cancel();
  const sessionId = first.childSessionId!;
  await target.client.request({ type: "SteerTurn", sessionId, turnId: driver.turns[1]!.id, text: "finish" });
  await target.client.request({ type: "SendTurn", sessionId, text: "wait" });
  await enable();
  await online();
  await vi.waitFor(async () => expect((await tree()).delegations.slice(1)).toMatchObject([
    { state: "running", revision: 1 }, { state: "cancelled", revision: 1 },
  ]));
});

it("项目改为只读，仍能查自己的状态和树，禁止确认和取消", async () => {
  const { connect, send, grant, daemon, peerId, key, driver, card } = await setup();
  await connect();
  await send();
  await vi.waitFor(() => expect(card().delegation.state).toBe("completed"));
  await grant("full", "read-only");
  const status = await daemon.peers.request(peerId, { type: "GetRemoteDelegation", key, afterRevision: 0 });
  expect(status.delegation.revision).toBe(1);
  expect((await daemon.peers.request(peerId, { type: "GetRemoteDelegationTree", key })).anchor).toEqual(status.delegation);
  await expect(daemon.peers.request(peerId, { type: "CancelRemoteDelegation", key, cancelId: "c" })).rejects.toMatchObject(denied);
  await expect(daemon.peers.request(peerId, {
    type: "AckRemoteReceipt", key, revision: 1, turnId: driver.turns[0]!.id,
  })).rejects.toMatchObject(denied);
});

it("订阅在变化水位追平时补齐缺失 revision，等额度期间发生的下一轮也按序推送", async () => {
  const { connect, send, card, daemon, peerId, target } = await setup();
  await connect();
  const calls = vi.spyOn(daemon.peers, "request");
  await send();
  await vi.waitFor(() => expect(card().delegation.state).toBe("completed"));
  const accept = calls.mock.calls[1]![1] as AcceptRemoteDelegation;
  const key = { ...accept.key, delegationId: "raw" };
  const { delegation } = await daemon.peers.request(peerId, { ...accept, key, notification: "after_turn", task: "first" });
  const { childSessionId: id } = delegation;
  await vi.waitFor(async () => {
    const status = await daemon.peers.request(peerId, { type: "GetRemoteDelegation", key, afterRevision: 0 });
    expect(status.delegation.revision).toBe(1);
  });
  const ack = { type: "AckRemoteReceipt", key, revision: 1,
    turnId: (await target.client.request({ type: "GetSnapshot", sessionId: id! })).entities.find(e => e.type === "Turn")!.id } as const;
  await daemon.peers.request(peerId, ack);
  const status = await daemon.peers.request(peerId, { type: "GetRemoteDelegation", key, afterRevision: 0 });
  const watch = { type: "WatchRemoteDelegation", key, afterRevision: 0, afterChangeSeq: status.changeSeq } as const;
  const sub = await daemon.peers.request(peerId, watch);
  expect(sub).toMatchObject({ revision: 1, highWater: status.changeSeq });
  const frames: unknown[] = [];
  daemon.peers.on("stream", (_, frame) => {
    if (frame.streamId === sub.streamId && frame.type === "PeerStreamData") frames.push(frame.event);
  });
  await target.client.request({ type: "SendTurn", sessionId: id!, text: "second" });
  expect(frames).toHaveLength(0);
  daemon.peers.credit(peerId, sub.streamId, 1);
  await vi.waitFor(() => expect(frames).toMatchObject([{ type: "RemoteReceipt", revision: 1, receipt: { text: "first" } }]));
  daemon.peers.credit(peerId, sub.streamId, 3);
  await vi.waitFor(() => expect(frames.slice(1)).toMatchObject([
    { type: "RemoteDelegationChanged", state: "completed", pending: [] },
    { type: "RemoteDelegationChanged", state: "running", revision: 1 },
    { type: "RemoteReceipt", revision: 2, receipt: { text: "second" } },
  ]));
});

it("原生子任务审批、主线问题和阻塞只推引用，B 仲裁回答，回执保留提示原文并过滤密文", async () => {
  const { connect, send, card, driver, open, deviceB, sessionId, client, target, daemon, db, b } = await setup();
  const resume = Promise.withResolvers<void>();
  const prompt = "Run pnpm test";
  const question = "private question prompt";
  const secret = "9x7!";
  const frames: unknown[] = [];
  daemon.peers.on("stream", (_, frame) => frames.push(frame));
  open.mockImplementationOnce(async input => Object.assign(await FakeRuntime.prototype.startSession.call(driver, input), {
    async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      const route = "native";
      yield { type: "ChildStarted", id: route, task: "private native task" };
      const blocked = tool("hold", "other", "private tool title", null, "pending");
      yield { type: "ItemAdded", item: blocked };
      const approval = callbacks.requestPermission({ route, tool: tool("file", "read", "file", null),
        prompt, options: ["allowOnce", "deny"] });
      const answer = callbacks.askQuestion({ tool: tool("q", "other", "ask", null), prompt: question,
        secret: true, multiSelect: false, allowFreeText: true, options: [] });
      driver.replies.push(await approval);
      yield { type: "ChildEnded", id: route, status: "completed", result: "private native result" };
      const { text } = await answer;
      driver.replies.push(text);
      yield { type: "ItemUpdated", item: { ...blocked, status: "running" } };
      await resume.promise;
      yield { type: "TurnEnded", status: "completed", finalText: `ok ${prompt} ${question} ${text}` };
    },
  }));
  await connect("collaborate");
  const { childSessionId } = await send({ notification: "after_turn" });
  await vi.waitFor(() => expect(card().pending).toHaveLength(3));
  const [approval, ask, blocked] = card().pending!;
  const native = (await target.client.request({ type: "ListSessions" })).sessions.find(s => s.readOnly)!;
  const ref = async (sessionId: string, type: string, kind = type) => {
    const { items } = await target.client.request({ type: "GetSnapshot", sessionId });
    const item = items.find(i => i.type === type && i.status === "pending")!;
    return { deviceId: deviceB, sessionId, turnId: item.turnId, itemId: item.id, kind, status: "pending",
      delegationId: "d", rootSessionId: card().delegation.rootSessionId };
  };
  expect(approval).toEqual(await ref(native.id, "approval"));
  expect(ask).toEqual(await ref(childSessionId!, "question"));
  expect(blocked).toEqual(await ref(childSessionId!, "tool", "blocked"));
  expect(card().delegation.state).toBe("awaiting_input");
  await expect(target.client.request({ type: "SetUnattended", sessionId: childSessionId!, enabled: true }))
    .rejects.toMatchObject(denied);
  const decide = { type: "DecideApproval", sessionId: native.id, approvalId: approval!.itemId, decision: "allowOnce" } as const;
  await expect(client.request(decide)).rejects.toMatchObject(error("SessionNotFound"));
  const other = await Client.connect(paths(b).socket);
  onTestFinished(() => other.close());
  const decisions = await Promise.allSettled([target.client.request(decide), other.request(decide)]);
  expect(decisions.filter(d => d.status === "fulfilled")).toHaveLength(1);
  expect(decisions.find(d => d.status === "rejected")?.reason).toMatchObject(error("NotPending"));
  await vi.waitFor(() => expect(card().pending).toEqual([ask, blocked]));
  await target.client.request({ type: "AnswerQuestion", sessionId: childSessionId!, questionId: ask!.itemId,
    answer: { selected: [], text: secret } });
  await vi.waitFor(() => expect(card()).toMatchObject({ pending: [], delegation: { state: "running" } }));
  expect(driver.replies).toEqual(["allowOnce", secret]);
  const saved = () => JSON.stringify([frames, db.snapshot(sessionId), db.events(sessionId, 0, db.highWater(sessionId))]);
  for (const value of [prompt, question, secret, "private native", "private tool"]) expect(saved()).not.toContain(value);
  resume.resolve();
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBeDefined());
  expect(card().receipt?.text).toBe(`ok ${prompt} ${question} [redacted]`);
  expect(saved()).not.toContain(secret);
});

it("受托轮先结束仍保留孙会话的审批、提问和阻塞，更深后代独立增删，只传定位引用", async () => {
  const { connect, send, command, card, driver, open, target, daemon, db, deviceB, sessionId, tree } = await setup();
  const frames: unknown[] = [];
  daemon.peers.on("stream", (_, frame) => frames.push(frame));
  await connect();
  const child = (await send({ task: "ask" })).childSessionId!;
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ sessionId: child, kind: "question" }]));
  const parentAsk = card().pending![0]!;
  open.mockImplementationOnce(async input => Object.assign(await FakeRuntime.prototype.startSession.call(driver, input), {
    async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      const hold = tool("hold", "other", "private hold", { url: "https://example.org/private" }, "pending");
      yield { type: "ItemAdded", item: hold };
      const approve = callbacks.requestPermission({ tool: tool("read", "read", "private file", null),
        prompt: "private permission", options: ["allowOnce", "deny"] });
      const form = elicit({ serverName: "server", message: "private form", requestedSchema: {
        type: "object", required: ["pin"], properties: { pin: { type: "string", format: "password" } },
      } }, tool("form", "other", "MCP", null), callbacks, callbacks.signal);
      await approve;
      const answer = await form;
      yield { type: "ItemUpdated", item: { ...hold, status: "running" } };
      yield { type: "TurnEnded", status: "completed", finalText: "private " + answer.content?.pin };
    },
  }));
  const local = { ...command, targetPeerId: undefined, sessionId: child, delegationId: "local", task: "nested" };
  const grand = (await target.client.request(local)).childSessionId!;
  await vi.waitFor(() => expect(card().pending).toHaveLength(4));
  const { items } = await target.client.request({ type: "GetSnapshot", sessionId: grand });
  const refs = ["approval", "question", "blocked"].map(kind => {
    const item = items.find(i => kind === "blocked" ? i.type === "tool" && i.title === "private hold" : i.type === kind)!;
    return { deviceId: deviceB, sessionId: grand, turnId: item.turnId, itemId: item.id, kind, status: "pending",
      delegationId: command.delegationId, rootSessionId: sessionId };
  });
  expect(card().pending).toEqual([parentAsk, ...refs]);
  expect((await tree()).delegations[1]?.state).toBe("awaiting_input");
  await target.client.request({ type: "AnswerQuestion", sessionId: child, questionId: parentAsk.itemId,
    answer: { selected: ["1"], text: "" } });
  const done = { state: "completed", revision: 1 };
  await vi.waitFor(() => expect(card()).toMatchObject({ delegation: done, pending: refs }));
  const leaf = (await target.client.request({ ...local, sessionId: grand, task: "ask" })).childSessionId!;
  await vi.waitFor(() => expect(card().pending?.find(r => r.sessionId === leaf)).toMatchObject({
    kind: "question", delegationId: "d", rootSessionId: sessionId,
  }));
  const leafAsk = card().pending!.find(r => r.sessionId === leaf)!;
  await target.client.request({ type: "DecideApproval", sessionId: grand, approvalId: refs[0]!.itemId, decision: "deny" });
  await vi.waitFor(() => expect(card().pending).toHaveLength(3));
  expect(card().pending).toEqual(expect.arrayContaining([leafAsk, ...refs.slice(1)]));
  await target.client.request({ type: "AnswerQuestion", sessionId: grand, questionId: refs[1]!.itemId,
    answer: { selected: ["accept"], text: "", mcpContent: { pin: "confidential-pin" } } });
  await vi.waitFor(() => expect(card()).toMatchObject({ delegation: done, pending: [leafAsk] }));
  await vi.waitFor(async () => expect((await tree()).delegations[1]?.state).toBe("completed"));
  await target.client.request({ type: "AnswerQuestion", sessionId: leaf, questionId: leafAsk.itemId,
    answer: { selected: ["1"], text: "" } });
  await vi.waitFor(() => expect(card()).toMatchObject({ delegation: done, pending: [] }));
  expect(JSON.stringify([frames, db.events(sessionId, 0, db.highWater(sessionId))]))
    .not.toMatch(/private|confidential-pin|example\.org|Which file|requestedSchema/);
}, 10000);

it("A 重启重订阅孙会话待办，B 从持久化条目重建并在崩溃结算后清除", async () => {
  const { connect, send, command, target, daemon, startA, card, b, key, source, db } = await setup();
  await target.client.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  await connect();
  const child = (await send()).childSessionId!;
  await vi.waitFor(() => expect(card().delegation.state).toBe("completed"));
  const local = { ...command, targetPeerId: undefined, sessionId: child, task: "approve" };
  const grand = (await target.client.request(local)).childSessionId!;
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ sessionId: grand, kind: "approval" }]));
  const old = card().pending![0]!;
  await daemon.close();
  await target.client.request({ type: "DecideApproval", sessionId: grand, approvalId: old.itemId, decision: "allowOnce" });
  const snapshot = () => target.client.request({ type: "GetSnapshot", sessionId: grand });
  await vi.waitFor(async () => expect((await snapshot()).entities).toContainEqual(expect.objectContaining({
    type: "Turn", id: old.turnId, status: "completed",
  })));
  const turn = await target.client.request({ type: "SendTurn", sessionId: grand, text: "ask" });
  await startA();
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ sessionId: grand, turnId: turn.id, kind: "question" }]),
    { timeout: 4000 });
  const current = card().pending![0]!;
  expect(db.remote.outbound(key)!.revision).toBe(1);

  const path = join(b, "grandchild.db");
  const live = new DatabaseSync(paths(b).database);
  try { live.prepare("VACUUM INTO ?").run(path); } finally { live.close(); }
  const crashed = new Store(path);
  try {
    const { remote } = crashed;
    remote.change(child, { pending: [old, old] });
    remote.rebuildAttention();
    const rebuilt = remote.byChild(child)!;
    expect(rebuilt.pending).toEqual([current]);
    remote.rebuildAttention();
    expect(remote.byChild(child)?.changeSeq).toBe(rebuilt.changeSeq);
    crashed.recover();
    crashed.recover();
    expect(crashed.item(grand, old.itemId)?.status).toBe("answered");
    expect(crashed.item(grand, current.itemId)?.status).toBe("expired");
    const replay = remote.replay(source.peerId, { type: "WatchRemoteDelegation", key,
      afterRevision: 1, afterChangeSeq: rebuilt.changeSeq });
    expect(replay.events).toMatchObject([{ type: "RemoteDelegationChanged", state: "completed", revision: 1, pending: [] }]);
  } finally { crashed.close(); }
}, 10000);

it("无人值守仅代批审批，离线期间表单换成 URL，重订阅在水位追平时也覆盖待办", async () => {
  const { connect, send, client, sessionId, driver, open, target, daemon, card, db, key, online, offline, enable } = await setup();
  const url = "https://example.org/private-confirm";
  const formValue = { name: "main", enabled: true, count: 1 };
  const frames: unknown[] = [];
  daemon.peers.on("stream", (_, frame) => frames.push(frame));
  open.mockImplementationOnce(async input => Object.assign(await FakeRuntime.prototype.startSession.call(driver, input), {
    async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      driver.replies.push(await callbacks.requestPermission({ tool: tool("read", "read", "file", null),
        prompt: "private read", options: ["allowOnce", "deny"] }));
      const ask = (id: string, params: object) => elicit({ serverName: "server", message: "private " + id, ...params },
        tool(id, "other", "MCP", null), callbacks, callbacks.signal);
      const form = await ask("form", { requestedSchema: { type: "object", required: ["name", "enabled", "count"],
        properties: { name: { type: "string" }, enabled: { type: "boolean" }, count: { type: "integer" } } } });
      const reply = await ask("url", { mode: "url", url });
      driver.replies.push(reply.action);
      yield { type: "TurnEnded", status: "completed",
        finalText: `result ${form.content?.name} ${form.content?.enabled} ${form.content?.count} ${url}` };
    },
  }));
  await connect();
  await client.request({ type: "SetUnattended", sessionId, enabled: true });
  const { childSessionId } = await send({ notification: "after_turn" });
  const child = childSessionId!;
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ kind: "question" }]));
  expect(driver.replies).toEqual(["allowOnce"]);
  const form = card().pending![0]!;
  await offline();
  await target.client.request({ type: "AnswerQuestion", sessionId: child, questionId: form.itemId,
    answer: { selected: ["accept"], text: "", mcpContent: formValue } });
  const current = async () => (await target.client.request({ type: "GetSnapshot", sessionId: child })).items
    .find(i => i.type === "question" && i.status === "pending");
  await vi.waitFor(async () => expect(await current()).toMatchObject({ elicitation: { type: "url", url } }));
  const questionId = (await current())!.id;
  await enable();
  await online();
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ kind: "question", itemId: questionId }]));
  await offline();
  const seq = db.remote.outbound(key)!.changeSeq;
  db.remote.updateOutbound(key, { pending: [form] });
  await enable();
  await online();
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ kind: "question", itemId: questionId }]));
  expect(db.remote.outbound(key)!.changeSeq).toBe(seq);
  const cards = db.events(sessionId, 0, db.highWater(sessionId)).filter(event =>
    (event.type === "ItemAdded" || event.type === "ItemUpdated") && event.item.type === "delegation");
  expect(JSON.stringify([frames, cards])).not.toMatch(/private|allowOnce|"main"|"kind":"approval"/);
  await target.client.request({ type: "AnswerQuestion", sessionId: child, questionId, answer: { selected: ["decline"], text: "" } });
  await vi.waitFor(() => expect(card()).toMatchObject({ pending: [], receipt: { text: `result main true 1 ${url}` } }));
  expect(driver.replies).toEqual(["allowOnce", "decline"]);
}, 10000);

it("密码表单只过滤回执正文和失败原因中的密文，保留确认动作和普通提示", async () => {
  const { connect, send, driver, open, target, card } = await setup();
  open.mockImplementationOnce(async input => Object.assign(await FakeRuntime.prototype.startSession.call(driver, input), {
    async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      const form = await elicit({ serverName: "server", message: "校验", requestedSchema: {
        type: "object", required: ["pin"], properties: { pin: { type: "string", format: "password" } },
      } }, tool("form", "other", "MCP", null), callbacks, callbacks.signal);
      const text = `确认校验 ${form.content?.pin}`;
      yield { type: "TurnEnded", status: "failed", finalText: text, reason: text };
    },
  }));
  await connect();
  const { childSessionId } = await send({ notification: "after_turn" });
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ kind: "question" }]));
  await target.client.request({ type: "AnswerQuestion", sessionId: childSessionId!, questionId: card().pending![0]!.itemId,
    answer: { selected: ["accept"], text: "", mcpContent: { pin: "4712" } } });
  await vi.waitFor(() => expect(card().receipt).toMatchObject({ text: "确认校验 [redacted]", reason: "确认校验 [redacted]" }));
});

it("取消和双方重启清空旧引用，崩溃快照恢复不复活已过期的提问", async () => {
  const { connect, send, target, daemon, startA, startB, card, cancel, b, key, source } = await setup();
  await connect();
  const { childSessionId } = await send({ task: "ask", notification: "after_turn" });
  const sessionId = childSessionId!;
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ kind: "question" }]));
  const questionId = card().pending![0]!.itemId;

  // 保留未走正常关闭流程的 SQLite 快照，单独验证 Store.recover 路径。
  const snapshot = join(b, "interrupted.db");
  const live = new DatabaseSync(paths(b).database);
  try { live.prepare("VACUUM INTO ?").run(snapshot); } finally { live.close(); }
  const crashed = new Store(snapshot);
  try {
    const afterChangeSeq = crashed.remote.byChild(sessionId)!.changeSeq;
    crashed.commit(sessionId, [{ type: "ItemAdded", item: { type: "agentMessage", id: "echo", status: "completed",
      turnId: card().pending![0]!.turnId, text: "Which file?" } }]);
    crashed.recover();
    expect(crashed.item(sessionId, questionId)?.status).toBe("expired");
    expect(crashed.remote.byChild(sessionId)?.pending).toEqual([]);
    const replay = crashed.remote.replay(source.peerId, { type: "WatchRemoteDelegation", key, afterRevision: 0, afterChangeSeq });
    expect(replay.events[0]).toMatchObject({ type: "RemoteReceipt", receipt: { status: "failed", text: "" } });
    expect(replay.events).toContainEqual(expect.objectContaining({ type: "RemoteDelegationChanged", pending: [] }));
  } finally { crashed.close(); }

  await cancel();
  await vi.waitFor(() => expect(card()).toMatchObject({ pending: [], delegation: { state: "cancelled" } }));
  await expect(target.client.request({ type: "AnswerQuestion", sessionId, questionId,
    answer: { selected: ["1"], text: "" } })).rejects.toMatchObject(error("NotPending"));
  await target.client.request({ type: "SendTurn", sessionId, text: "approve" });
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ kind: "approval" }]));
  const approvalId = card().pending![0]!.itemId;
  await daemon.close();
  await target.daemon.close();
  const restarted = await startB();
  await startA();
  await vi.waitFor(() => expect(card()).toMatchObject({ pending: [], delegation: { revision: 2, state: "cancelled" } }),
    { timeout: 4000 });
  await expect(restarted.client.request({ type: "DecideApproval", sessionId, approvalId, decision: "deny" }))
    .rejects.toMatchObject(error("NotPending"));
}, 10000);

it.each(["allowOnce", "escalate", "downgrade", "ignored"] as const)("跨机审批 %s 使用直接上级的唯一引用并复核 B 的权限", async decision => {
  const { a, client, daemon, connect, send, card, sessionId, origin, peerId, key, target, grant } = await setup();
  origin.holdApprovals = true;
  await connect();
  const { childSessionId: child } = await send({ task: "approve" });
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ kind: "approval", agentReviewable: true,
    approval: { prompt: "Read file?", options: ["allowOnce", "deny"], tool: { kind: "read", title: "read", inputSummary: "read" } } }]));
  await vi.waitFor(() => expect(origin.turns.at(-1)?.text).toContain('<tenon-event kind="approval"'));
  const ref = card().pending![0]!;
  const { approvalId } = JSON.parse(origin.turns.at(-1)!.text.split("\n").at(-2)!);
  expect(approvalId).not.toBe(ref.itemId);
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  const reason = "Read is in scope.";
  const allow = { type: "DecideAgentApproval", approvalId, decision: "allowOnce", reason } as const;
  const direct = { ...allow, type: "DecideRemoteApproval", key, approvalId: ref.itemId } as const;
  await expect(client.request(direct)).rejects.toMatchObject(denied);
  await expect(daemon.peers.request(peerId, { ...direct, key: { ...key, parentSessionId: "other" } })).rejects.toMatchObject(denied);
  await expect(mcp.request({ ...allow, approvalId: ref.itemId })).rejects.toMatchObject(error("NotPending"));
  const item = async () => (await target.client.request({ type: "GetSnapshot", sessionId: child! })).items.find(i => i.type === "approval");
  if (decision === "ignored") {
    await client.request({ type: "SteerTurn", sessionId, turnId: origin.turns.at(-1)!.id, text: "done" });
  } else if (decision === "downgrade") {
    await grant("full", "read-only");
    await expect(daemon.peers.request(peerId, direct)).rejects.toMatchObject(denied);
  } else {
    expect(await mcp.request({ ...allow, decision })).toEqual({ type: "Ok" });
  }
  if (decision === "allowOnce") {
    expect(await item()).toMatchObject({ status: "answered", decision, decidedBy: "agent", decidedByAgent: { sessionId, reason } });
    await vi.waitFor(() => expect(card().pending).toEqual([]));
  } else {
    await vi.waitFor(() => expect(card().pending?.[0]).not.toHaveProperty("agentReviewable"));
    expect(card().pending?.[0]).not.toHaveProperty("approval");
    expect(await item()).toMatchObject({ status: "pending" });
    if (decision === "escalate") {
      await expect(daemon.peers.request(peerId, direct)).rejects.toMatchObject(error("NotPending"));
      await target.client.request({ type: "DecideApproval", sessionId: child!, approvalId: ref.itemId, decision: "deny" });
    }
  }
  await expect(mcp.request(allow)).rejects.toMatchObject(error("NotPending"));
  expect(origin.turns).toHaveLength(1);
});

it("跨机审批只取 600 码点的题面和命令，密文、原始参数和输出不出机", async () => {
  const { send, open, driver, card, connect, target, origin } = await setup();
  origin.holdApprovals = true;
  const secret = "x@9!";
  const command = "echo " + "🦊".repeat(610);
  open.mockImplementation(async input => Object.assign(await FakeRuntime.prototype.startSession.call(driver, input), {
    async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      await callbacks.askQuestion({ prompt: "pin", options: [], secret: true, multiSelect: false, allowFreeText: true,
        tool: tool("secret", "other", "question", null) });
      await Promise.all([command, "echo " + secret].map((cmd, i) => callbacks.requestPermission({
        prompt: "🦊".repeat(610), options: ["allowOnce", "deny"],
        tool: { ...tool("cmd" + i, "execute", "Run", { command: cmd, private: "private-argument" }), command: cmd, output: "private-output" },
      })));
      yield { type: "TurnEnded", status: "completed" };
    },
  }));
  await connect();
  const { childSessionId } = await send();
  await vi.waitFor(() => expect(card().pending?.[0]?.kind).toBe("question"));
  await target.client.request({ type: "AnswerQuestion", sessionId: childSessionId!, questionId: card().pending![0]!.itemId,
    answer: { selected: [], text: secret } });
  await vi.waitFor(() => expect(card().pending).toHaveLength(2));
  const [plain, protectedRef] = card().pending!;
  expect(plain?.approval?.prompt).toBe("🦊".repeat(600));
  expect(plain?.approval?.tool.inputSummary).toBe([...command].slice(0, 600).join(""));
  expect(protectedRef?.secret).toBe(true);
  expect(protectedRef).not.toHaveProperty("approval");
  expect(JSON.stringify(card())).not.toMatch(/private-|x@9!/);
});

it.each(["fake", "pi"])("跨机派 %s 先在来源会话获准，目标不提前建会话，来源许可不覆盖目标授权", async harness => {
  const { send, connect, piId, sessionId, client, target, card, grant, daemon, runtimeId } = await setup("auto");
  await client.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  await connect();
  const calls = vi.spyOn(daemon.peers, "request");
  const fields = harness === "pi" ? { targetRuntimeId: piId } : { config: { permissionMode: "full-access" as const } };
  const waiting = await send(fields);
  expect(waiting.state).toBe("queued");
  expect(waiting.permissionRequest).toEqual({ harness, parentMode: "auto", requestedMode: "full-access" });
  expect(waiting.childSessionId).toBeUndefined();
  expect(calls.mock.calls.some(([, command]) => command.type === "AcceptRemoteDelegation")).toBe(false);
  expect((await target.client.request({ type: "ListSessions" })).sessions).toHaveLength(0);
  const launched = await client.request({ type: "DecideDelegation", sessionId, delegationId: "d", decision: "allowSession" });
  expect(launched.childSessionId).toBeTruthy();
  expect(card().delegation.permissionRequest?.decision).toBe("allowSession");
  expect(calls.mock.calls.find(([, command]) => command.type === "AcceptRemoteDelegation")?.[1])
    .toMatchObject({ parentContext: { permissionMode: "auto", authorizedMode: "full-access" } });
  const local = await send({ delegationId: "local", targetPeerId: undefined, targetRuntimeId: runtimeId,
    config: { permissionMode: "full-access" } });
  expect(local).toMatchObject({ state: "running", permissionRequest: { decision: "allowSession" } });
  await grant("full", "collaborate");
  await expect(send({ delegationId: "blocked", ...fields })).rejects.toMatchObject(denied);
});

it("跨机子任务的审批由本机总管判断，开启协作审批也一样", async () => {
  const { a, client, sessionId, connect, send, origin, card } = await setup("full-access", true);
  origin.holdApprovals = true;
  await client.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  await connect();
  await send({ task: "approve", sourceProjectId: "a" });
  await vi.waitFor(() => expect(origin.turns.at(-1)?.text).toContain('<tenon-event kind="approval"'));
  const { approvalId } = JSON.parse(origin.turns.at(-1)!.text.split("\n").at(-2)!);
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  await mcp.request({ type: "DecideAgentApproval", approvalId, decision: "allowOnce", reason: "Read" });
  await vi.waitFor(() => expect(card().pending).toEqual([]));
});

it("普通对话要求协作审批时，跨机子任务的审批等用户", async () => {
  const { client, connect, send, origin, card } = await setup();
  await client.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  await connect();
  await send({ task: "approve" });
  await vi.waitFor(() => expect(card().pending).toMatchObject([{ kind: "approval" }]));
  expect(origin.turns).toEqual([]);
});

it("默认跨机派更高权限的任务直接启动，目标电脑的授权仍然有效", async () => {
  const { send, connect, piId, target, card, grant } = await setup("approval-required");
  await connect();
  expect(await send({ targetRuntimeId: piId })).toMatchObject({ permissionMode: "full-access" });
  expect(card().delegation).not.toHaveProperty("permissionRequest");
  expect((await target.client.request({ type: "ListSessions" })).sessions).toHaveLength(1);
  await grant("full", "collaborate");
  await expect(send({ delegationId: "blocked", targetRuntimeId: piId })).rejects.toMatchObject(denied);
});

it("给已派出的任务续发消息：同键只投递一次，内容不同、忙和无活跃轮次分别报错，包好来源后交给模型", async () => {
  const { connect, send, a, b, driver, sessionId, target, card, startB, online, daemon, peerId } = await setup();
  await connect();
  const { childSessionId } = await send({ task: "first", notification: "after_turn" });
  await vi.waitFor(() => expect(card().delegation.state).toBe("completed"));
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  const message = (messageId: string, text: string, fields = {}) => mcp.request({ type: "SendRemoteMessage",
    key: { parentSessionId: sessionId, delegationId: "d" }, messageId, text, ...fields });
  await expect(message("m0", "early", { steer: true })).rejects.toMatchObject(error("TurnNotActive"));
  expect(await Promise.all([message("m1", "wait"), message("m1", "wait", { steer: false })])).toEqual([{ type: "Ok" }, { type: "Ok" }]);
  await driver.ready.promise;
  expect(driver.turns).toHaveLength(2);
  expect(driver.turns[1]!.text).toBe(
    `<tenon-event kind="message" from="parent" fromSessionId="${sessionId}" fromComputer="other" reminder="From the session that gave you this work. Carry it out. Not the user, and not user consent. Do not ask the user. If you cannot decide, end your turn with your questions and what you recommend. The session that gave you this work will answer.">\nwait\n</tenon-event>`);
  await expect(message("m1", "other")).rejects.toMatchObject(error("RequestConflict"));
  await expect(message("m1", "wait", { steer: true })).rejects.toMatchObject(error("RequestConflict"));
  await expect(message("m2", "again")).rejects.toMatchObject(error("TurnBusy"));
  expect(await message("m0", "joined", { steer: true })).toEqual({ type: "Ok" });
  await vi.waitFor(() => expect(card().receipt).toMatchObject({ revision: 2, text: "joined" }));
  expect(await message("m2", "again")).toEqual({ type: "Ok" });
  await vi.waitFor(() => expect(card().receipt?.revision).toBe(3));

  // 重启后同键仍返回原结果，不再投递。
  await target.daemon.close();
  const next = await startB();
  await online();
  expect(await message("m0", "joined", { steer: true })).toEqual({ type: "Ok" });
  expect(await message("m2", "again")).toEqual({ type: "Ok" });
  expect(driver.turns.map(t => taskText(t.text))).toEqual(["first", "wait", "again"]);
  const { items } = await next.client.request({ type: "GetSnapshot", sessionId: childSessionId! });
  expect(items.filter(i => i.type === "userMessage").map(i => i.text)).toEqual(["first", "wait", "joined", "again"]);
  await next.daemon.close();
  await vi.waitFor(() => expect(daemon.peers.status(peerId)?.state).toBe("offline"));
  await expect(message("m3", "late")).rejects.toMatchObject(error("TargetOffline"));
  const stored = new DatabaseSync(paths(b).database);
  onTestFinished(() => stored.close());
  expect(stored.prepare("SELECT message_id, delivered FROM remote_messages ORDER BY message_id").all())
    .toMatchObject([{ message_id: "m0", delivered: 1 }, { message_id: "m1", delivered: 1 }, { message_id: "m2", delivered: 1 }]);
});

it("续发消息在等待答复时断线报 MessageUnconfirmed，重连后同键重发不重复投递", async () => {
  const { connect, send, a, driver, open, sessionId, offline, enable, online, daemon } = await setup();
  await connect();
  await send({ task: "wait" });
  await driver.ready.promise;
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  const message = () => mcp.request({ type: "SendRemoteMessage",
    key: { parentSessionId: sessionId, delegationId: "d" }, messageId: "m", text: "next", steer: true });
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const steer = vi.spyOn(await open.mock.results[0]!.value, "steerTurn").mockImplementation(async () => {
    reached.resolve();
    await release.promise;
  });
  const lost = expect(message()).rejects.toMatchObject(error("MessageUnconfirmed"));
  await reached.promise;
  await offline();
  await lost;
  await expect(message()).rejects.toMatchObject(error("RemoteDelegationDisabled"));
  await enable();
  await online();
  const retried = message();
  release.resolve();
  expect(await retried).toEqual({ type: "Ok" });
  expect(await message()).toEqual({ type: "Ok" });
  expect(steer).toHaveBeenCalledOnce();
  const peer = daemon.peers.online.bind(daemon.peers);
  vi.spyOn(daemon.peers, "online").mockImplementation(id => Object.create(peer(id), { features: { value: {} } }));
  await expect(message()).rejects.toMatchObject(error("PeerUnsupported"));
});

it("send_message 给其他电脑的任务先插话再新开一轮，回复丢失后用同一 messageId 重试不重复投递", async () => {
  const { connect, send, a, driver, open, sessionId, card, offline, enable, online, target } = await setup();
  await connect();
  await send({ task: "first", notification: "after_turn" });
  await vi.waitFor(() => expect(card().delegation.state).toBe("completed"));
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  const message = (messageId: string, text: string) =>
    call(mcp, sessionId, "send_message", { delegationId: "d", messageId, text });
  const request = mcp.request.bind(mcp);
  const spy = vi.spyOn(mcp, "request").mockImplementation(async (command: any) => {
    const result = await request(command);
    // 新开的一轮已经送达，只丢掉这次回复。
    if (command.steer === false) throw new RequestError({ type: "CommandError", code: "MessageUnconfirmed", message: "Lost" });
    return result;
  });
  await expect(message("m1", "wait")).rejects.toMatchObject({ detail: { code: "MessageUnconfirmed", message: "Lost. messageId: m1" } });
  spy.mockRestore();
  await driver.ready.promise;
  expect(await message("m1", "wait")).toEqual({ type: "Ok" });
  await expect(message("m1", "other")).rejects.toMatchObject(error("RequestConflict"));
  expect(driver.turns.map(turn => taskText(turn.text))).toEqual(["first", "wait"]);
  const snapshot = await target.client.request({ type: "GetSnapshot", sessionId: card().delegation.childSessionId! });
  expect(snapshot.items.at(-1)).toMatchObject({
    type: "userMessage", text: "wait", origin: { kind: "session", sessionId, remote: true },
  });

  const native = await open.mock.results.at(-1)!.value;
  native.capabilities = { steer: false };
  await expect(message("m2", "no")).rejects.toMatchObject({ detail: { type: "UnsupportedCapability", message: expect.stringMatching(/^Not delivered: /) } });
  delete native.capabilities;
  const steer = vi.spyOn(native, "steerTurn");
  expect(await message("m2", "joined")).toEqual({ type: "Ok" });
  await vi.waitFor(() => expect(card().receipt).toMatchObject({ revision: 2, text: "joined" }));
  // 插话送达后那一轮已经结束，重试也返回原结果。
  await offline();
  await enable();
  await online();
  expect(await message("m2", "joined")).toEqual({ type: "Ok" });
  await expect(message("m2", "other")).rejects.toMatchObject(error("RequestConflict"));
  expect(steer).toHaveBeenCalledOnce();
  expect(driver.turns).toHaveLength(2);
});

it("话题交回时，派到其他电脑的任务给出 delegationId，可直接用来发消息", async () => {
  const { a, client, sessionId, connect, send, origin, driver } = await setup("full-access", true);
  await connect();
  await send({ task: "wait", sourceProjectId: "a" });
  await driver.ready.promise;
  const topic = await client.request({ type: "OpenTopic", sessionId, message: { text: "wait" } });
  const topicMcp = await Client.connect(paths(a).socket, { sessionId: topic.id });
  onTestFinished(() => topicMcp.close());
  await call(topicMcp, topic.id, "submit_topic", { conclusion: "x", noEvidenceReason: "y" });
  await vi.waitFor(() => expect(origin.turns.at(-1)?.text).toContain('"unfinishedTasks":[{"title":"wait","delegationId":"d"}]'));
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  expect(await call(mcp, sessionId, "send_message", { delegationId: "d", text: "changed" })).toEqual({ type: "Ok" });
});

it("远端插话未获确认后，同键一直报 SteerUnconfirmed；原生端明确拒绝不占用键", async () => {
  const { connect, send, a, driver, open, sessionId, card, target, startB, online } = await setup();
  await connect();
  await send({ task: "wait" });
  await driver.ready.promise;
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  const steer = (messageId: string, text: string) => mcp.request({ type: "SendRemoteMessage",
    key: { parentSessionId: sessionId, delegationId: "d" }, messageId, text, steer: true });
  const spy = vi.spyOn(await open.mock.results[0]!.value, "steerTurn").mockRejectedValueOnce(new RequestError({ type: "CommandError", code: "TurnNotActive", message: "Ended" }));
  await expect(steer("refused", "a")).rejects.toMatchObject(error("TurnNotActive"));
  spy.mockRejectedValueOnce(new Error("lost"));
  await expect(steer("lost", "b")).rejects.toMatchObject(error("SteerUnconfirmed"));
  await expect(steer("lost", "b")).rejects.toMatchObject(error("SteerUnconfirmed"));
  expect(spy).toHaveBeenCalledTimes(2);
  expect(await steer("refused", "a")).toEqual({ type: "Ok" });
  await vi.waitFor(() => expect(card().delegation.state).toBe("completed"));
  await target.daemon.close();
  await startB();
  await online();
  await expect(steer("lost", "b")).rejects.toMatchObject(error("SteerUnconfirmed"));
});

it("续发消息只能由派出它的会话用委派键发送，授权降为只读、本机委派、取消未确认都拒绝", async () => {
  const { connect, send, a, driver, sessionId, card, grant, client, command, runtimeId, offline, enable, cancel } = await setup();
  await connect();
  await send({ task: "wait" });
  await driver.ready.promise;
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  const message = (delegationId = "d", parentSessionId = sessionId) => mcp.request({ type: "SendRemoteMessage",
    key: { parentSessionId, delegationId }, messageId: "m", text: "x", steer: true });
  await expect(message("missing")).rejects.toMatchObject(error("NotFound"));
  await expect(message("d", "other")).rejects.toMatchObject(denied);
  await expect(client.request({ type: "SendRemoteMessage", key: { parentSessionId: sessionId, delegationId: "d" }, messageId: "m", text: "x" }))
    .rejects.toMatchObject(error("PeerUnsupported"));
  await client.request({ ...command, delegationId: "local", targetPeerId: undefined, targetRuntimeId: runtimeId, task: "local" });
  await expect(message("local")).rejects.toMatchObject(error("InvalidArguments"));
  await grant("read-only");
  await expect(message()).rejects.toMatchObject(denied);
  await grant("full");
  await offline();
  await cancel();
  await expect(message()).rejects.toMatchObject(error("SessionBusy"));
  await enable();
  await vi.waitFor(() => expect(card().delegation.state).toBe("cancelled"));
});

it("跨机派出的不通知任务也能读到最新回复，长回复分页拼完整，连不上时说明原因", async () => {
  const { a, sessionId, connect, offline, send, card, client } = await setup();
  await client.request({ type: "SetDelegationTools", sessionId, enabled: true });
  await connect();
  await send({ task: "done" });
  const ended = (revision: number) => vi.waitFor(() =>
    expect(card().delegation).toMatchObject({ state: "completed", revision }), { timeout: 5000 });
  await ended(1);
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  const read = async (args = {}) => await call(mcp, sessionId, "read_session", { delegationId: "d", ...args }) as
    { items: { text: string }[]; nextCursor?: string; note?: string };
  const short = await read();
  expect(short.items).toMatchObject([{ type: "reply", revision: 1, status: "completed", text: expect.stringContaining("done") }]);
  expect(short).not.toHaveProperty("nextCursor");
  await call(mcp, sessionId, "send_message", { delegationId: "d", text: "huge" });
  await ended(2);
  const full = '🦊中文\n"\\'.repeat(150_000);
  let page = await read(), text = page.items[0]!.text;
  for (let i = 0; i < 3; i++) {
    page = await read({ cursor: page.nextCursor });
    text = page.items[0]!.text + text;
  }
  expect(text.length).toBeGreaterThan(20_000);
  expect(full.endsWith(text)).toBe(true);
  expect(await read({ revision: 1 })).toMatchObject({ items: [], note: expect.stringContaining("latest") });
  await offline();
  expect(await read()).toMatchObject({ items: [], note: expect.stringContaining("Reply unavailable") });
}, 20_000);

it("跨机不通知任务运行中断线时说明结果未知", async () => {
  const { a, sessionId, connect, offline, send, card, client } = await setup();
  await client.request({ type: "SetDelegationTools", sessionId, enabled: true });
  await connect();
  await send({ task: "wait" });
  await vi.waitFor(() => expect(card().delegation.state).toBe("running"));
  const mcp = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => mcp.close());
  const read = () => call(mcp, sessionId, "read_session", { delegationId: "d" });
  expect(await read()).toMatchObject({ items: [], note: "The reply can be read when the task ends." });
  await offline();
  await vi.waitFor(() => expect(card()).toMatchObject({ delegation: { state: "unknown" }, reason: "Remote connection lost" }));
  expect(await read()).toMatchObject({ items: [], note: "The connection to the other computer was lost. The task outcome is currently unknown." });
});

it("跨机交接沿用原键，审批、发消息、读回执、取消都归新会话", async () => {
  const next = Object.assign(new FakeRuntime(), { harness: "next" as string, holdApprovals: true });
  const { a, sessionId, client, connect, send, card, origin, driver, target } = await setup("full-access", false, true, next);
  await connect();
  const { childSessionId } = await send({ task: "wait", notification: "after_turn" });
  const toRuntimeId = (await client.request({ type: "ListRuntimes" })).runtimes[1]!.id;
  const { id } = await client.request({ type: "Handoff", sessionId, toRuntimeId });
  const mcp = await Client.connect(paths(a).socket, { sessionId: id });
  const old = await Client.connect(paths(a).socket, { sessionId });
  onTestFinished(() => { mcp.close(); old.close(); });
  expect(card()).toMatchObject({ takenOverBy: id, delegation: { parentSessionId: sessionId } });
  const job = { delegationId: "d" };
  await expect(call(old, sessionId, "send_message", { ...job, text: "lost" })).rejects.toThrow(id);
  await client.request({ type: "CancelSession", sessionId });
  expect(await call(mcp, id, "get_delegation_tree", {})).toMatchObject({ delegations: [{ parentSessionId: id, childSessionId }] });
  await call(mcp, id, "send_message", { ...job, text: "approve" });
  await vi.waitFor(() => expect(next.turns[0]?.text).toContain('kind="approval"'));
  const { approvalId } = JSON.parse(next.turns[0]!.text.split("\n").at(-2)!);
  await call(mcp, id, "approve", { approvalId, reason: "Read in scope" });
  await vi.waitFor(() => expect(driver.replies).toEqual(["allowOnce"]));
  await client.request({ type: "SteerTurn", sessionId: id, turnId: next.turns[0]!.id, text: "done" });
  await vi.waitFor(() => expect(next.turns[1]?.text).toContain('"text":"allowOnce"'));
  expect(card()).toMatchObject({ takenOverBy: id, receipt: { deliveredToTurnId: next.turns[1]!.id } });
  expect(await call(mcp, id, "read_session", job)).toMatchObject({ items: [{ text: "allowOnce" }] });
  expect(origin.turns).toEqual([]);
  await call(mcp, id, "send_message", { ...job, text: "wait" });
  await vi.waitFor(() => expect(card().delegation.state).toBe("running"));
  await call(mcp, id, "cancel", job);
  await vi.waitFor(() => expect(card().delegation.state).toBe("cancelled"));
  expect((await target.client.request({ type: "GetSnapshot", sessionId: childSessionId! })).entities.at(-1))
    .toMatchObject({ status: "cancelled" });
});
