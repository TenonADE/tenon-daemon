import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import type { AcceptRemoteDelegation, Delegate, PeerAccess, PermissionMode } from "@tenonade/protocol";
import { encodePairingLink, parsePairingLink } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { device, paths, setLan, writePrivateJson } from "../src/paths.js";
import { Store } from "../src/storage/store.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";

const error = (code: string) => ({ detail: { type: "CommandError", code } });
const denied = error("PermissionDenied");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

async function setup(mode: PermissionMode = "full-access") {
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
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const { port } = address;
  probe.close();
  await once(probe, "close");
  setLan(paths(b).config, true, port);
  const driver = new FakeRuntime();
  const origin = new FakeRuntime();
  for (const fake of [driver, origin]) fake.capabilities.permissionModes.push("full-access");
  const pi = Object.assign(new FakeRuntime(), { harness: "pi" as string });
  pi.capabilities.permissionModes = ["full-access"];
  pi.capabilities.defaultPermissionMode = "full-access";
  const open = vi.spyOn(driver, "startSession");
  async function startB() {
    const daemon = await startDaemon({ home: b, drivers: [driver, pi] });
    onTestFinished(() => daemon.close());
    const client = await Client.connect(paths(b).socket);
    onTestFinished(() => client.close());
    return { daemon, client };
  }
  // 同一进程内启动两个 daemon，分别在初始化时固定各自的设备和密钥身份。
  const deviceB = device.id;
  const startA = async () => {
    device.id = "source";
    try {
      const daemon = await startDaemon({ home: a, drivers: [origin] });
      onTestFinished(() => daemon.close());
      const client = await Client.connect(paths(a).socket);
      onTestFinished(() => client.close());
      const source = await client.request({ type: "GetPeerIdentity" });
      return { daemon, client, source };
    } finally {
      device.id = deviceB;
    }
  };
  const { daemon, client, source } = await startA();
  const target = await startB();
  const { link } = await target.client.request({ type: "CreatePairingOffer" });
  const local = encodePairingLink({ ...parsePairingLink(link), addresses: ["127.0.0.1:" + port] });
  const { peerId } = await client.request({ type: "PairPeer", link: local });
  const { runtimes } = await target.client.request({ type: "ListRuntimes" });
  const runtimeId = (await client.request({ type: "ListRuntimes" })).runtimes[0]!.id;
  const { id: sessionId } = await client.request({ type: "CreateSession", runtimeId, projectId: "a",
    config: { permissionMode: mode } });
  const command: Delegate = { type: "Delegate", delegationId: "d", sessionId, targetPeerId: peerId,
    targetRuntimeId: runtimes[0]!.id, canDelegate: true, task: "  \n  首轮任务  \n全文\n", notification: "none" };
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
  return { driver, origin, open, target, runtimeId, piId: runtimes[1]!.id, peerId, source, deviceB, daemon, client,
    command, send, grant, enable, connect, online, head, commit, repo, clone, b, startB };
}

it("双端默认关闭，拒绝离线、设备不符和缺提交，不落本机或排队", async () => {
  const { send, daemon, target, client, command, peerId, enable, connect, driver, origin, commit } = await setup();
  await expect(send()).rejects.toMatchObject(error("RemoteDelegationDisabled"));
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

it("按设备派发，冻结 HEAD 与真实继承值，B 只建一个普通会话，重试和重启不再发送", async () => {
  const { send, connect, driver, open, target, deviceB, command, source, peerId, daemon, client,
    head, commit, clone, b, online, startB } = await setup();
  await connect();
  const calls = vi.spyOn(daemon.peers, "request");
  const fields = { targetPeerId: undefined, targetDeviceId: deviceB,
    parentContext: { rootSessionId: "forged", unattended: true }, sourcePeerId: "forged" };
  const [first, retry] = await Promise.all([send(fields), send({ ...fields, fetch: false })]);
  expect(retry).toEqual(first);
  expect(first).toMatchObject({ state: "running", depth: 1, rootDeviceId: "source", parentDeviceId: "source",
    deviceId: deviceB, targetPeerId: peerId, base: { type: "Commit", value: head, resolvedCommit: head } });
  const accept = calls.mock.calls[1]![1] as AcceptRemoteDelegation;
  expect(accept).toMatchObject({ type: "AcceptRemoteDelegation", fetch: false, projectId: "b", parentContext: {
    rootSessionId: command.sessionId, rootDeviceId: "source", permissionMode: "full-access", unattended: false,
    canSteer: true, path: [{ deviceId: "source", sessionId: command.sessionId }],
  } });
  const child = open.mock.calls[0]![0];
  expect(child.session).toMatchObject({ id: first.childSessionId, kind: "main", readOnly: false, projectId: "b",
    workspaceId: expect.any(String), title: "首轮任务", config: { permissionMode: "auto" }, delegatedFrom: {
      sessionId: command.sessionId, delegationId: "d", deviceId: "source", peerId: source.peerId,
    } });
  expect(child.project.path).not.toBe(clone);
  expect(git(child.project.path, "rev-parse", "HEAD")).toBe(head);
  expect(git(child.project.path, "branch", "--show-current")).toBe("");
  expect((await client.request({ type: "ListSessions" })).sessions).toHaveLength(1);
  expect((await target.client.request({ type: "ListSessions" })).sessions).toHaveLength(1);
  commit();
  expect(await send(fields)).toEqual(first);
  await expect(send({ ...fields, task: "different" })).rejects.toMatchObject(error("DelegationConflict"));
  expect(calls).toHaveBeenCalledTimes(2);
  await expect(daemon.peers.request(peerId, { ...accept, fetch: true })).rejects.toMatchObject(error("DelegationConflict"));
  await target.daemon.close();
  const db = new Store(paths(b).database);
  try {
    const record = db.remote.byChild(child.session.id)!;
    expect(record.workspaceId).toBe(child.session.workspaceId);
    expect(record.delegation).toMatchObject({ state: "reported", revision: 1 });
    expect(db.getWorkspace(record.workspaceId!)?.path).toBe(child.project.path);
  } finally { db.close(); }
  await startB();
  await online();
  const result = await daemon.peers.request(peerId, accept);
  expect(result.delegation).toMatchObject({ childSessionId: first.childSessionId, revision: 1 });
  expect(driver.turns.map(turn => turn.text)).toEqual([command.task]);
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
    message: expect.stringContaining("完全档") } });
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
  const { connect, driver, open, send, target } = await setup("auto");
  await connect();
  const fields = { config: { permissionMode: "full-access" as const }, parentContext: { permissionMode: "full-access" } };
  await expect(send(fields)).rejects.toMatchObject(denied);
  const original = open.getMockImplementation() ?? FakeRuntime.prototype.startSession;
  open.mockImplementationOnce(async input => Object.assign(await original.call(driver, input), {
    permissionMode: "full-access" as const,
  }));
  await expect(send()).rejects.toMatchObject(denied);
  expect(open).toHaveBeenCalledTimes(1);
  expect(driver.turns).toHaveLength(0);
  expect((await target.client.request({ type: "ListSessions" })).sessions).toHaveLength(0);
});

it("混合路径五层，B 及本机后代不能派回 A 或转派 C，也不能提升权限", async () => {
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
    expect(next).toMatchObject({ depth, rootDeviceId: "source", rootSessionId: command.sessionId, parentDeviceId: deviceB });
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
    parentContext: { rootSessionId: "parent", rootDeviceId: "source", permissionMode: "full-access",
      path: [{ sessionId: "parent", deviceId: "source" }], unattended: false, canSteer: false },
  };
  await expect(target.client.request(accept)).rejects.toMatchObject(denied);
  const call = (request: AcceptRemoteDelegation) => daemon.peers.request(peerId, request);
  await expect(call({ ...accept, parentContext: { ...accept.parentContext, rootDeviceId: "forged",
    path: [{ deviceId: "forged", sessionId: "parent" }] } })).rejects.toMatchObject(denied);
  const forged = { ...accept, sourcePeerId: peerId };
  const [first, retry] = await Promise.all([call(forged), call(accept)]);
  expect(first.delegation.childSessionId).toBe(retry.delegation.childSessionId);
  expect(open.mock.calls[0]![0].session.delegatedFrom?.peerId).toBe(source.peerId);
  expect(driver.turns.map(turn => turn.text)).toEqual(["original"]);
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
  const { connect, clone, repo, commit, daemon, target, send, driver } = await setup();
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
});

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
