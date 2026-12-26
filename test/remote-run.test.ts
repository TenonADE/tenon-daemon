import { randomUUID } from "node:crypto";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { OpenRemoteRun, PeerAccess, RemoteRunEvent, SessionPlugin, Turn } from "@tenonade/protocol";
import { encodePairingLink, parsePairingLink } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { call } from "../src/mcp/server.js";
import { status } from "../src/cli/daemon.js";
import { paths, setLan, writePrivateJson } from "../src/paths.js";
import type { RuntimeEvent, RuntimeSession } from "../src/runtime/driver.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, sessionProbe, tempHome } from "./helpers.js";
import { accessToken, relayBuilt, startRealRelay } from "./real-relay.js";
import { launch, subscribe } from "./socket.js";

const pluginId = "probe";
const denied = { detail: { code: "PermissionDenied" } };
const list = { type: "ListRemoteRuntimes" } as const;
const enable = (peer: boolean, enabled = true) => ({ type: "SetPluginEnabled", pluginId, enabled, peer } as const);
const wait = (test: () => Promise<void>, timeout = 3000) => vi.waitFor(test, { interval: 15, timeout });

async function setup(driver = new FakeRuntime()) {
  const a = await launch();
  const { client, daemon } = a;
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true);
  driver.capabilities.permissionModes.push("full-access");
  const start = vi.spyOn(driver, "startSession");
  const target = await startDaemon({ home, drivers: [driver], lanBind: { host: "127.0.0.1", port: 0 } });
  onTestFinished(() => target.close());
  const b = await Client.connect(files.socket);
  onTestFinished(() => b.close());
  const path = resolve("test/fixtures/plugins/probe");
  for (const c of [client, b]) {
    const { digest } = await c.request({ type: "InspectPlugin", path });
    await c.request({ type: "InstallPlugin", path, digest });
    await c.request(enable(true));
  }
  const { link } = await b.request({ type: "CreatePairingOffer" });
  const invitation = encodePairingLink({ ...parsePairingLink(link), addresses: ["127.0.0.1:" + target.peers.lan.config.port] });
  const { peerId } = await client.request({ type: "PairPeer", link: invitation });
  const source = await client.request({ type: "GetPeerIdentity" });
  const grant = (access: PeerAccess) => b.request({ type: "SetPeerGrant", peerId: source.peerId, enabled: true, access });
  await grant("full");
  const connect = async (enabled: boolean) => {
    await client.request({ type: "SetPeerEnabled", peerId, enabled });
    if (enabled) await wait(async () => expect(daemon.peers.status(peerId)?.state).toBe("online"));
  };
  await connect(true);
  const remote = { peerId, workspaceProvider: pluginId };
  const runtimeId = a.runtime.id;
  const targetRuntimeId = (await b.request({ type: "ListRuntimes" })).runtimes[0]!.id;
  const config = { permissionMode: "auto" as const };
  const create = (unattended = false) => client.request({ type: "CreateSession", projectId: "work", runtimeId: targetRuntimeId,
    remote, config, unattended });
  const snap = (sessionId: string) => client.request({ type: "GetSnapshot", sessionId });
  const send = (sessionId: string, text: string) => client.request({ type: "SendTurn", sessionId, text });
  const done = (id: string, count = 1, status = "completed") => wait(async () => {
    const turns = (await snap(id)).entities.filter(e => e.type === "Turn");
    expect(turns).toHaveLength(count);
    expect(turns.at(-1)?.status).toBe(status);
  });
  const data = (dir: string) => join(dir, "plugin-data", pluginId);
  const settings = (config: object, dir = home) => writePrivateJson(join(data(dir), "config.json"), config);
  const calls = (method: string, dir = a.home) => readFileSync(join(data(dir), "calls.ndjson"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line)).filter(c => c.method === method);
  const peer = daemon.peers.online(peerId);
  const open: OpenRemoteRun = { type: "OpenRemoteRun", sessionId: "s", runId: "r", runtimeId: targetRuntimeId, config,
    workspaceProvider: pluginId, workspaceKey: "key", tools: [], unattended: false };
  return { a, client, driver, home, files, b, start, target, remote, runtimeId, create, send, snap, done, settings,
    grant, connect, calls, data, peer, open, targetRuntimeId };
}

it("远端 Run 明确拒收唤醒输入，发起端恢复待送回执", async () => {
  const { create, client, runtimeId, start, snap, done, send } = await setup();
  const { id: sessionId } = await create();
  const native: RuntimeSession = await start.mock.results[0]!.value;
  native.sendTurn = async function* (_turn, callbacks) {
    callbacks.inputAccepted?.(false);
    yield { type: "TurnEnded", status: "failed", reason: "Rejected" };
  };
  await client.request({ type: "Delegate", sessionId, targetRuntimeId: runtimeId, task: "local",
    canDelegate: false, delegationId: "local" });
  await done(sessionId, 1, "failed");
  const receipt = async () => (await snap(sessionId)).items.find(i => i.type === "delegation")!.receipt;
  expect(await receipt()).toMatchObject({ text: "local" });
  expect((await receipt())?.deliveredToTurnId).toBeUndefined();
  await send(sessionId, "resume");
  await done(sessionId, 3);
  expect((await receipt())?.deliveredToTurnId).toBe((await snap(sessionId)).entities.findLast(e => e.type === "Turn")!.id);
});

it("轮次结束后才到的接收确认不会关掉远端 Run", async () => {
  const { create, start, done, send } = await setup();
  const { id: sessionId } = await create();
  const native: RuntimeSession = await start.mock.results[0]!.value;
  const sendTurn = native.sendTurn.bind(native);
  let accepted: ((value: boolean) => void) | undefined;
  native.sendTurn = (turn, callbacks) => {
    accepted ??= callbacks.inputAccepted;
    return sendTurn(turn, callbacks);
  };
  await send(sessionId, "first");
  await done(sessionId, 1);
  accepted!(true);
  await send(sessionId, "second");
  await done(sessionId, 2);
  expect(start).toHaveBeenCalledOnce();
});

it("镜像普通对话只按来源电脑的开关启用提问，执行端不放行交回", async () => {
  const { client, create, start, b, driver, send, done } = await setup();
  await b.request({ type: "SetInstructionSettings", questionCards: true });
  await create();
  expect(start.mock.lastCall![0].questionTools).toBeUndefined();
  await b.request({ type: "SetInstructionSettings", questionCards: false });
  await client.request({ type: "SetInstructionSettings", questionCards: true });
  const { id } = await create();
  expect(start.mock.lastCall![0].questionTools).toEqual(["ask_questions"]);
  await send(id, "hello");
  await done(id);
  expect(driver.turns.at(-1)?.text).toContain("Use ask_questions");
});

it("创建和修改会话均拒绝显式绑定工作区提供者", async () => {
  const { client, runtimeId, create } = await setup();
  const plugins = [{ pluginId }];
  const error = { detail: { code: "InvalidPlugin" } };
  await expect(client.request({ type: "CreateSession", projectId: "work", runtimeId, plugins })).rejects.toMatchObject(error);
  const { id: sessionId } = await create();
  await expect(client.request({ type: "SetSessionPlugins", sessionId, plugins })).rejects.toMatchObject(error);
});

it("仅汇总启用的出站目标，取工作区提供者交集。CLI 可远端创建、跨机交接同名 Runtime 和清除远端位置", async () => {
  const { a, client, driver, b, remote, runtimeId, targetRuntimeId, snap, connect, start } = await setup();
  const cli = useCli(a.home);
  const args = ["--runtime", targetRuntimeId, "--peer", remote.peerId, "--workspace-provider", pluginId];
  expect(targetRuntimeId).not.toBe(runtimeId);
  expect((await b.request(list)).runtimes).toEqual([]);
  expect((await client.request(list)).runtimes).toMatchObject([{ peerId: remote.peerId, workspaceProviders: [pluginId], access: "full" }]);
  await client.request(enable(false, false));
  expect((await client.request(list)).runtimes[0]!.workspaceProviders).toEqual([]);
  await client.request(enable(true));
  const { id: sessionId } = await cli("session", "create", "--project", "work", "--permission-mode", "auto", ...args);
  expect(start.mock.calls[0]![0].project.path).toContain("/plugin-data/probe/");
  const listCommands = vi.fn(async () => []);
  Object.assign(driver, { listCommands });
  const { commands } = await client.request({ type: "ListCommands", sessionId });
  expect(commands.every(c => c.source === "tenon" || c.source === "plugin")).toBe(true);
  expect(listCommands).not.toHaveBeenCalled();
  writeFileSync(join(a.home, "mirrored.ts"), "");
  expect(await client.request({ type: "SearchFiles", sessionId, query: "mirrored", limit: 1 })).toMatchObject({ paths: ["mirrored.ts"] });
  expect((await b.request({ type: "ListSessions" })).sessions).toEqual([]);
  const handoff = { type: "Handoff", sessionId, toRuntimeId: targetRuntimeId } as const;
  await expect(client.request({ ...handoff, remote })).rejects.toMatchObject({ detail: { code: "InvalidHandoffTarget" } });
  expect(await cli("handoff", sessionId, "--preview")).toMatchObject({ type: "HandoffPreview", fromSessionId: sessionId });
  const local = await cli("handoff", sessionId, "--runtime", runtimeId, "--model", "demo");
  expect(local).not.toHaveProperty("remote");
  expect(local.config).toEqual({ modelId: "demo" });
  const moved = await cli("handoff", local.id, ...args);
  expect(moved).toMatchObject({ remote });
  const snapshots = await Promise.all([sessionId, local.id, moved.id].map(snap));
  expect(snapshots.map(s => s.entities.filter(e => e.type === "Run").map(r => r.peerId)))
    .toEqual([[remote.peerId], [undefined], [remote.peerId]]);
  expect(snapshots[0]!.items.at(-1)).toMatchObject({ type: "handoffTo", toSessionId: local.id });
  expect(snapshots[1]!.items).toMatchObject([{ type: "handoff", fromSessionId: sessionId }, { type: "handoffTo", toSessionId: moved.id }]);
  expect(snapshots[2]!.items).toMatchObject([{ type: "handoff", fromSessionId: local.id }]);
  await connect(false);
  expect((await client.request(list)).runtimes).toEqual([]);
});

it("同一台电脑同一 Runtime 可在镜像和远程执行之间双向交接", async () => {
  const driver = new FakeRuntime();
  const openRemote = vi.fn(driver.startSession.bind(driver));
  const { client, remote, targetRuntimeId, create, snap } = await setup(Object.assign(driver, { openRemote }));
  const { peerId } = remote;
  const mirror = await create();
  await client.request({ type: "SetRemoteExecution", peerId, runtimeId: targetRuntimeId, enabled: true });
  const exec = await client.request({ type: "Handoff", sessionId: mirror.id, toRuntimeId: targetRuntimeId, remote: { peerId } });
  expect(exec.remote).toEqual({ peerId });
  const back = await client.request({ type: "Handoff", sessionId: exec.id, toRuntimeId: targetRuntimeId, remote });
  expect(back.remote).toEqual(remote);
  expect(openRemote).toHaveBeenCalledOnce();
  expect((await snap(exec.id)).items).toMatchObject([
    { type: "handoff", fromSessionId: mirror.id }, { type: "handoffTo", toSessionId: back.id },
  ]);
});

it("插件面板在远程执行会话中拿到 A 的工作目录，在镜像会话中打不开", async () => {
  const driver = new FakeRuntime();
  const { a, client, remote, targetRuntimeId, create } = await setup(Object.assign(driver, { openRemote: driver.startSession.bind(driver) }));
  const { peerId } = remote;
  const path = resolve("test/fixtures/plugins/panels");
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "panels", enabled: true });
  await client.request({ type: "SetRemoteExecution", peerId, runtimeId: targetRuntimeId, enabled: true });
  const exec = await client.request({ type: "CreateSession", projectId: "work", runtimeId: targetRuntimeId, remote: { peerId } });
  const openPanel = (sessionId: string) => client.request({ type: "OpenPluginPanel", pluginId: "panels", viewId: "web", sessionId });
  expect((await openPanel(exec.id)).context).toMatchObject({ projectId: "work", projectRoot: a.home, cwd: a.home });
  await expect(openPanel((await create()).id)).rejects.toThrow("This view requires a project on this computer");
});

it("远端准备失败不留下新会话和交接记录", async () => {
  const { a, client, runtimeId, targetRuntimeId, settings, remote, snap } = await setup();
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId: "work", runtimeId });
  const before = await snap(sessionId);
  settings({ prepare: "fail" }, a.home);
  await expect(client.request({ type: "Handoff", sessionId, toRuntimeId: targetRuntimeId, remote })).rejects.toThrow(/prepare failed/);
  expect(await snap(sessionId)).toEqual(before);
  expect((await client.request({ type: "ListSessions" })).sessions.map(s => s.id)).toEqual([sessionId]);
});

it("B 按已认证来源查 Run，拒绝绝对路径、越界软链、错配续接及越档配置，降权清退", async () => {
  const { peer, open, client, home, data, settings, grant, start } = await setup();
  await expect(client.request(open)).rejects.toMatchObject(denied);
  await expect(peer.request({ ...open, workspaceKey: home })).rejects.toMatchObject(denied);
  const escape = join(data(home), "escape");
  symlinkSync(home, escape);
  settings({ cwd: escape });
  await expect(peer.request(open)).rejects.toMatchObject(denied);
  settings({});
  await grant("read-only");
  await expect(peer.request(open)).rejects.toMatchObject(denied);
  expect(start).not.toHaveBeenCalled();
  await grant("collaborate");
  const config = { permissionMode: "full-access" as const };
  await peer.request(open);
  const watch = { type: "WatchRemoteRun", runId: open.runId } as const;
  await peer.request(watch);
  const configure = { type: "RemoteRunInput", runId: open.runId, input: { type: "configure", config, unattended: false } } as const;
  await expect(peer.request(configure)).rejects.toMatchObject(denied);
  await expect(peer.request({ ...open, runId: "next", resumeRunId: open.runId, workspaceKey: "other" })).rejects.toMatchObject(denied);
  await grant("full");
  await peer.request(configure);
  await grant("collaborate");
  await expect(peer.request(watch)).rejects.toMatchObject({ detail: { code: "NotFound" } });
});

it("镜像会话拒绝附件目录和图片，不把 A 的路径交给驱动", async () => {
  const { peer, open, start } = await setup();
  const unsupported = { detail: { code: "AttachmentUnsupported" } };
  await expect(peer.request({ ...open, attachments: "/a/files" })).rejects.toMatchObject(unsupported);
  expect(start).not.toHaveBeenCalled();
  const { runId } = await peer.request(open);
  await peer.request({ type: "WatchRemoteRun", runId });
  const native: RuntimeSession = await start.mock.results[0]!.value;
  const sendTurn = vi.spyOn(native, "sendTurn"), steer = native.steerTurn = vi.fn(async () => {});
  const images = [{ path: "/a/files/1.png", mimeType: "image/png" }];
  const turn: Turn = { type: "Turn", id: "t", runId, text: "hold", config: open.config, status: "running" };
  await expect(peer.request({ type: "RemoteRunInput", runId, input: { type: "send", turn, images } })).rejects.toMatchObject(unsupported);
  expect(sendTurn).not.toHaveBeenCalled();
  sendTurn.mockImplementation(async function* () { await new Promise(() => {}); yield* []; });
  await peer.request({ type: "RemoteRunInput", runId, input: { type: "send", turn } });
  await expect(peer.request({ type: "RemoteRunInput", runId, input: { type: "steer", turnId: "t", text: "x", images } })).rejects.toMatchObject(unsupported);
  expect(steer).not.toHaveBeenCalled();
});

it("协作档在启动和续接前拒绝越界的显式配置、无人值守及 Runtime 默认权限", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.defaultPermissionMode = "full-access";
  const { peer, open, grant, start } = await setup(driver);
  const resume = vi.spyOn(driver, "resumeSession");
  await grant("collaborate");
  const check = async (command: OpenRemoteRun) => {
    await expect(peer.request({ ...command, config: { permissionMode: "full-access" } })).rejects.toMatchObject(denied);
    await expect(peer.request({ ...command, unattended: true })).rejects.toMatchObject(denied);
    await expect(peer.request({ ...command, config: {} })).rejects.toMatchObject(denied);
  };
  await check(open);
  expect(start).not.toHaveBeenCalled();
  const { runId } = await peer.request(open);
  await peer.request({ type: "RemoteRunInput", runId, input: { type: "close" } });
  await check({ ...open, runId: "next", resumeRunId: runId });
  expect(start).toHaveBeenCalledOnce();
  expect(resume).not.toHaveBeenCalled();
});

it("插件通道核对两端开关和完全档，拒绝处理请求时反向发起", async () => {
  const { client, b, remote, settings, grant, calls, home } = await setup();
  const invoke = async () => (await client.request({ type: "InvokePluginAction", actionId: "echo",
    pluginId, values: { text: "peer:" + remote.peerId + ":ping" } })).text;
  await grant("collaborate");
  expect(await invoke()).toContain("outside peer grant");
  await grant("full");
  await client.request(enable(false));
  expect(await invoke()).toContain("unavailable");
  await client.request(enable(true));
  await b.request(enable(false));
  expect(await invoke()).toContain("unavailable");
  await b.request(enable(true));
  expect(await invoke()).toBe("ping");
  expect(calls("peer.request", home)).toHaveLength(1);
  settings({ reverse: true });
  expect(await invoke()).toContain("unavailable");
  expect(calls("peer.request")).toHaveLength(0);
});

it("断线中断 B 的在途轮次，A 下一轮重验工作区并续接，不重发输入", async () => {
  const { create, send, done, driver, calls, connect, snap, start } = await setup();
  const { id } = await create();
  const native = await start.mock.results[0]!.value;
  const cancel = vi.spyOn(native, "cancelTurn");
  await send(id, "first");
  await done(id);
  await send(id, "wait");
  await driver.ready.promise;
  await connect(false);
  await done(id, 2, "failed");
  expect(cancel).toHaveBeenCalledOnce();
  await connect(true);
  await send(id, "third");
  await done(id, 3);
  expect(driver.resumed).toEqual(driver.started);
  expect(driver.turns.map(t => t.text)).toEqual(['<tenon-event kind="instructions">\nUse probe_echo to echo text.\n</tenon-event>\nfirst', "wait", "third"]);
  expect(calls("workspace.prepare").map(c => c.params.resume)).toEqual([false, true]);
  expect(calls("turn.ending")).toHaveLength(2);
  expect((await snap(id)).entities.filter(e => e.type === "Run")).toHaveLength(2);
});

it.skipIf(!relayBuilt)("从 relay 切到直连时，进行中的 Run 留在原连接上跑完，会话关闭后原连接才关闭", async () => {
  const { a, b, target, create, send, done, driver, runtimeId, start, peer } = await setup();
  const relay = await startRealRelay();
  const { peerId, pairedClientId } = JSON.parse(readFileSync(a.files.peerTargets, "utf8"))[0];
  const { port } = target.peers.lan.config;
  await b.request({ type: "SetRelay", enabled: true, url: relay.url, accessToken });
  await wait(async () => expect((await b.request({ type: "GetRelayStatus" })).state).toBe("online"));
  await b.request({ type: "SetLanEnabled", enabled: false });
  const { peers } = a.daemon;
  await wait(async () => {
    expect(peers.status(peerId)?.state).toBe("online");
    expect(peers.client(peerId)).not.toBe(peer);
  });
  const relayed = peers.online(peerId);
  const closed = vi.fn();
  relayed.on("close", closed);
  const { id } = await create();
  await send(id, "wait");
  await driver.ready.promise;

  await b.request({ type: "SetLanEnabled", enabled: true, port });
  const { device } = target.peers.lan;
  await a.client.request({ type: "RegisterPeerTarget", peerId, deviceId: device.id, name: device.name, pairedClientId,
    addresses: ["127.0.0.1:" + port], relay: target.peers.lan.routes.relay });
  await wait(async () => expect(peers.client(peerId)).not.toBe(relayed), 8000);
  expect(closed).not.toHaveBeenCalled();
  const native = await start.mock.results[0]!.value;
  await native.steerTurn("", "done");
  await done(id);
  expect(driver.turns).toHaveLength(1);
  expect(driver.started).toHaveLength(1);
  expect(closed).not.toHaveBeenCalled();
  await a.client.request({ type: "Handoff", sessionId: id, toRuntimeId: runtimeId });
  expect(closed).not.toHaveBeenCalled();
  expect(peers.status(peerId)?.state).toBe("online");
  await a.daemon.close();
  await wait(async () => expect(closed).toHaveBeenCalledOnce());
}, 10_000);

it("A 处理远端审批、密文问答和无人值守，协作档不允许中途开启", async () => {
  const { create, send, snap, done, driver, client, grant } = await setup();
  const { id: sessionId } = await create();
  await send(sessionId, "first");
  await done(sessionId);
  await send(sessionId, "approve");
  await wait(async () => expect((await snap(sessionId)).items.find(i => i.type === "approval")?.status).toBe("pending"));
  const toggle = { type: "SetUnattended", sessionId, enabled: true } as const;
  await grant("collaborate");
  await expect(client.request(toggle)).rejects.toMatchObject(denied);
  await grant("full");
  await client.request(toggle);
  await done(sessionId, 2);
  expect((await snap(sessionId)).items.find(i => i.type === "approval")).toMatchObject({ decidedBy: "unattended" });
  await send(sessionId, "secret");
  const question = await vi.waitFor(async () => {
    const item = (await snap(sessionId)).items.find(i => i.type === "question");
    expect(item?.status).toBe("pending");
    return item!;
  });
  const text = "secret-answer";
  await client.request({ type: "AnswerQuestion", sessionId, questionId: question.id, answer: { text, selected: [] } });
  await done(sessionId, 3);
  expect(driver.replies).toEqual(["allowOnce", text]);
  expect(JSON.stringify(await snap(sessionId))).not.toContain(text);
});

it("同档镜像委派在 A 计一层并走本机回执", async () => {
  const { client, driver, remote, runtimeId, targetRuntimeId, a, snap, done, send } = await setup();
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId: "work", runtimeId,
    config: { permissionMode: "auto" } });
  const command = { type: "Delegate", sessionId, targetRuntimeId, targetPeerId: remote.peerId,
    workspaceProvider: pluginId, task: "first", notification: "none", canDelegate: true, delegationId: "mirror" } as const;
  const child = await client.request(command);
  expect(child.permissionRequest).toBeUndefined();
  expect(child).toMatchObject({ depth: 1, deviceId: a.runtime.deviceId, permissionMode: "auto" });
  expect(child.targetPeerId).toBeUndefined();
  const id = child.childSessionId!;
  await done(id);
  expect(driver.turns[0]!.text).toContain(`Task from session ${sessionId}. Carry it out.`);
  expect((await snap(id)).entities[0]).toMatchObject({ remote, delegatedFrom: { sessionId } });
  await send(id, "second");
  await done(id, 2);
  const tree = await client.request({ type: "GetDelegationTree", sessionId });
  expect(tree.delegations.find(d => d.id === "mirror")).toMatchObject({ state: "completed", revision: 2 });
  const grandchild = await client.request({ type: "Delegate", sessionId: id, targetRuntimeId: runtimeId, task: "local",
    canDelegate: false, delegationId: "local", notification: "none" });
  expect(grandchild.depth).toBe(2);
  expect((await snap(grandchild.childSessionId!)).entities[0]).not.toHaveProperty("remote");
});

it("Super Agent 可为负责的其他本机项目派镜像，归属随目标项目，普通会话只限自己的项目，离线时明确报错", async () => {
  const { a, client, remote, runtimeId, targetRuntimeId, target, snap, done, calls } = await setup();
  const path = sessionProbe(false, "lead");
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "lead", enabled: true });
  const other = await client.request({ type: "AddProject", path: tempHome() });
  const outside = await client.request({ type: "AddProject", path: tempHome() });
  const config = { permissionMode: "auto" as const };
  const open = async (plugins?: SessionPlugin[]) => {
    const { id } = await client.request({ type: "CreateSession", ...(!plugins && { projectId: "work" }), runtimeId, config, plugins });
    const mcp = await Client.connect(a.files.socket, { sessionId: id });
    onTestFinished(() => mcp.close());
    return { id, invoke: async (name: string, args: object) => await call(mcp, id, name, { ...args }) as any };
  };
  const lead = await open([{ pluginId: "lead", projectIds: ["work", other.id] }]);
  const plain = await open();
  const job = { delegationId: "m", targetRuntimeId, targetPeerId: remote.peerId, workspaceProvider: pluginId,
    projectId: other.id, task: "first", canDelegate: false, notification: "none" };

  const { peerId } = remote;
  const found = await lead.invoke("list_runtimes", { includeRemote: true });
  expect(found).toMatchObject({ targets: [], peers: [{ peerId, state: "online" }],
    mirrors: [{ peerId, runtime: { id: targetRuntimeId }, workspaceProviders: [pluginId] }] });
  expect(await plain.invoke("list_runtimes", { includeRemote: true })).not.toHaveProperty("peers");

  const edge = await lead.invoke("delegate", job);
  expect(edge).toMatchObject({ projectId: other.id, depth: 1 });
  const childId = edge.childSessionId;
  await done(childId);
  expect((await snap(childId)).entities[0]).toMatchObject({ projectId: other.id, remote, workspace: { path: other.path } });
  expect(calls("workspace.prepare").at(-1).params).toMatchObject({ sessionId: childId, projectRoot: other.path });
  const sessions = async (projectId: string) => (await client.request({ type: "ListSessions", projectId })).sessions.map(s => s.id);
  expect(await sessions(other.id)).toEqual([childId]);
  expect(await sessions("work")).not.toContain(childId);
  const { delegations } = await client.request({ type: "GetDelegationTree", sessionId: lead.id });
  expect(delegations).toMatchObject([{ id: "m", projectId: other.id, state: "completed", revision: 1 }]);

  await expect(lead.invoke("delegate", { ...job, delegationId: "x", projectId: outside.id })).rejects.toMatchObject(denied);
  await expect(plain.invoke("delegate", job)).rejects.toMatchObject(denied);
  const direct = { type: "Delegate", sessionId: plain.id, ...job, notification: "none" } as const;
  await expect(client.request(direct)).rejects.toMatchObject(denied);
  for (const misuse of [{ targetPeerId: undefined }, { baseRef: "branch:main" }, { sourceProjectId: other.id }]) {
    await expect(lead.invoke("delegate", { ...job, ...misuse })).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  }

  await target.close();
  await wait(async () => expect(a.daemon.peers.status(peerId)?.state).not.toBe("online"));
  const offline = { detail: { code: "TargetOffline" } };
  await expect(lead.invoke("delegate", { ...job, delegationId: "off" })).rejects.toMatchObject(offline);
  await expect(lead.invoke("delegate", { ...job, delegationId: "off", workspaceProvider: undefined }))
    .rejects.toMatchObject(offline);
  const { peers, mirrors } = await lead.invoke("list_runtimes", { includeRemote: true });
  expect(peers).toMatchObject([{ peerId, state: expect.stringMatching(/offline|connecting/) }]);
  expect(mirrors).toEqual([]);
  expect((await client.request({ type: "GetDelegationTree", sessionId: lead.id })).delegations).toHaveLength(1);
});

it("agy 镜像可从目录选择、新建、委派和交接", async () => {
  const { client, create, remote, runtimeId, targetRuntimeId, snap } =
    await setup(Object.assign(new FakeRuntime(), { harness: "agy" as "fake" }));
  expect((await client.request(list)).runtimes).toMatchObject([{ runtime: { harness: "agy" }, workspaceProviders: [pluginId] }]);
  expect(await create()).toMatchObject({ remote });
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId: "work", runtimeId });
  const { childSessionId } = await client.request({ type: "Delegate", sessionId, targetRuntimeId, targetPeerId: remote.peerId,
    workspaceProvider: pluginId, task: "x", canDelegate: false, delegationId: "d" });
  expect((await snap(childSessionId!)).entities[0]).toMatchObject({ remote });
  const moved = await client.request({ type: "Handoff", sessionId, toRuntimeId: targetRuntimeId, remote });
  expect((await snap(moved.id)).entities[0]).toMatchObject({ remote });
  expect((await snap(sessionId)).entities[0]).not.toHaveProperty("remote");
});

it("总管派出的镜像子会话在 B 上提交，结果写回 A 的回执", async () => {
  const { client, remote, runtimeId, targetRuntimeId, snap, start, driver, files } = await setup();
  const path = bossPlugin();
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const { id: root } = await client.request({ type: "CreateSession", runtimeId, plugins: [{ pluginId: "boss", projectIds: ["work"] }],
    config: { permissionMode: "auto" } });
  const open = FakeRuntime.prototype.startSession.bind(driver);
  start.mockImplementation(async input => {
    const session = await open(input);
    const send = session.sendTurn.bind(session);
    session.sendTurn = (turn, callbacks) => send({ ...turn, text: "wait" }, callbacks);
    return session;
  });
  const { childSessionId } = await client.request({ type: "Delegate", sessionId: root, targetRuntimeId, targetPeerId: remote.peerId,
    workspaceProvider: pluginId, task: "work", canDelegate: false, delegationId: "mirror" });
  await driver.ready.promise;
  const mcp = await Client.connect(files.socket, { sessionId: "remote-run", runId: start.mock.calls[0]![0].mcpServers!.tenon!.args.at(-1) });
  onTestFinished(() => mcp.close());
  const call = (name: string, values = {}) => mcp.request({ type: "CallPluginTool", name, arguments: values });
  expect(JSON.parse((await call("tools/list")).text).map((t: { name: string }) => t.name)).toContain("submit_result");
  expect(JSON.parse((await call("call:submit_result", { outcome: "done", summary: "mirrored" })).text)).toEqual({ type: "toolCall", text: '{"type":"Ok"}' });
  const turn = (await snap(childSessionId!)).entities.find(e => e.type === "Turn")!;
  await client.request({ type: "SteerTurn", sessionId: childSessionId!, turnId: turn.id, text: "full text" });
  await wait(async () => expect((await snap(root)).items.find(i => i.type === "delegation")).toMatchObject({ receipt: {
    revision: 1, text: "full text", summary: { submitted: true, outcome: "done", text: "mirrored" }, deliveredToTurnId: expect.any(String) } }));
  expect(driver.turns).toHaveLength(1);
});

it("B 的门面只列 A 给的工具，A 对伪造回调、错误参数和取消后调用再检查", async () => {
  const { create, send, driver, start, files, client, calls, peer, done } = await setup();
  const watch = vi.spyOn(peer, "request");
  const { id: sessionId } = await create();
  const args = start.mock.calls[0]![0].mcpServers!.tenon!.args;
  expect(args.at(-2)).toBe("--remote-run");
  const mcp = await Client.connect(files.socket, { sessionId: "remote-run", runId: args.at(-1) });
  onTestFinished(() => mcp.close());
  const call = (name: string, values: Record<string, string> = {}) =>
    mcp.request({ type: "CallPluginTool", name, arguments: values });
  const open = watch.mock.calls.find(([cmd]) => cmd.type === "OpenRemoteRun")![0] as OpenRemoteRun;
  expect(JSON.parse((await call("tools/list")).text)).toEqual(open.tools);
  expect(open.tools.find(t => t.name === "delegate")?.inputSchema.properties).toHaveProperty("workspaceProvider");
  const injections = await client.request({ type: "GetSessionInjections", sessionId });
  expect(injections.items.filter(i => i.kind === "mcpTool").map(i => i.estimatedTokens))
    .toEqual(open.tools.map(tool => Math.ceil([...JSON.stringify(tool)].length / 4)));
  await send(sessionId, "first");
  await done(sessionId);
  const turn = await send(sessionId, "wait");
  await driver.ready.promise;
  await expect(call("call:other")).rejects.toMatchObject(denied);
  expect(JSON.parse((await call("call:probe_echo", { wrong: "bad" })).text)).toMatchObject({ isError: true });
  expect(JSON.parse((await call("call:probe_echo", { text: "ok" })).text).text).toContain("ok");
  expect(calls("tool.call")).toHaveLength(1);
  const index = watch.mock.calls.findIndex(([cmd]) => cmd.type === "WatchRemoteRun");
  const { streamId } = await watch.mock.results[index]!.value;
  const request = { type: "toolCall" as const, id: randomUUID(), name: "other", arguments: {} };
  const event: RemoteRunEvent = { type: "RemoteRunEvent", runId: open.runId, turnId: turn.id, data: { type: "Callback", request } };
  peer.receive({ type: "PeerStreamData", streamId, event });
  await wait(async () => expect(watch.mock.calls.some(([cmd]) => cmd.type === "ResolveRemoteCallback" &&
    cmd.callbackId === request.id && cmd.result.type === "toolCall" && cmd.result.isError)).toBe(true));
  await done(sessionId, 2, "failed");
  await expect(call("call:probe_echo", { text: "late" })).rejects.toMatchObject(denied);
  expect(calls("tool.call")).toHaveLength(1);
});

it("B 托管的轮次进行时报告忙碌，结束或断线后恢复", async () => {
  const { create, send, done, driver, connect, home } = await setup();
  vi.stubEnv("TENON_HOME", home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { id } = await create();
  expect(await status()).toMatchObject({ running: true, busy: false });
  await send(id, "first");
  await done(id);
  await wait(async () => expect(await status()).toMatchObject({ busy: false }));
  await send(id, "wait");
  await driver.ready.promise;
  expect(await status()).toMatchObject({ busy: true });
  await connect(false);
  await wait(async () => expect(await status()).toMatchObject({ busy: false }));
});

it("父轮结束后观察原生子 agent，明细和终稿只写到 A", async () => {
  const { create, start, send, done, snap, b } = await setup();
  const { id } = await create();
  const native = await start.mock.results[0]!.value;
  const finish = Promise.withResolvers<void>();
  const route = "child";
  native.sendTurn = async function* (_turn: Turn): AsyncIterable<RuntimeEvent> {
    yield { type: "ChildStarted", id: route, task: "child task", watch: async function* () {
      yield { type: "ItemAdded", route, item: { type: "agentMessage", id: "m", text: "start", status: "running" } };
      await finish.promise;
      yield { type: "ItemUpdated", route, item: { type: "agentMessage", id: "m", text: "detail", status: "completed" } };
      yield { type: "ChildEnded", id: route, result: "result", status: "completed" };
    } };
    yield { type: "TurnEnded", status: "completed" };
  };
  await send(id, "child");
  await done(id);
  const child = (await snap(id)).items.find(i => i.type === "subagent")!;
  expect(child.status).toBe("running");
  // 父轮已结束，执行机仍要算忙碌。
  expect(await b.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: true });
  finish.resolve();
  await wait(async () => expect((await snap(id)).items.find(i => i.id === child.id)).toMatchObject({ result: "result" }));
  expect(await b.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: false });
  const detail = await snap(child.childSessionId);
  expect(detail.entities[0]).toMatchObject({ kind: "subagent", readOnly: true });
  expect(detail.items.at(-1)).toMatchObject({ text: "detail" });
  expect((await b.request({ type: "ListSessions" })).sessions).toEqual([]);
});

it("远端会话打开期间改的名字和置顶不被写回覆盖", async () => {
  const { client, create, snap, start, driver } = await setup();
  start.mockImplementationOnce(async input => {
    await client.request({ type: "UpdateSession", sessionId: input.session.id, title: "新名字", pinned: true });
    return FakeRuntime.prototype.startSession.call(driver, input);
  });
  const { id } = await create();
  expect((await snap(id)).entities[0]).toMatchObject({ title: "新名字", pinned: true });
});

it("工作区准备期间可撤销，镜像委派保持 accepted 并在准备失败时结算", async () => {
  const { client, a, settings, calls, remote, runtimeId, targetRuntimeId, snap, start } = await setup();
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId: "work", runtimeId,
    config: { permissionMode: "auto" } });
  settings({ prepare: "hang" }, a.home);
  const command = { type: "Delegate", sessionId, targetRuntimeId, targetPeerId: remote.peerId,
    workspaceProvider: pluginId, task: "first", canDelegate: false, delegationId: "pending" } as const;
  const pending = client.request(command);
  await wait(async () => expect(calls("workspace.prepare")).toHaveLength(1));
  expect((await snap(sessionId)).items[0]).toMatchObject({ delegation: { state: "accepted", depth: 1 } });
  const id = calls("workspace.prepare")[0].params.sessionId;
  await wait(async () => expect((await snap(id)).items).toMatchObject([{ type: "pluginActivity", phase: "prepare",
    pluginId, status: "running", message: "Preparing probe workspace" }]));
  await client.request({ type: "CancelDelegation", sessionId, delegationId: "pending" });
  expect((await pending).state).toBe("cancelled");
  expect((await snap(id)).items).toMatchObject([{ status: "cancelled", message: "Preparing probe workspace" }]);
  settings({ prepare: "fail" }, a.home);
  await expect(client.request({ ...command, delegationId: "failed" })).rejects.toThrow(/prepare failed/);
  expect((await snap(sessionId)).items.at(-1)).toMatchObject({ delegation: { state: "failed" } });
  expect((await snap(calls("workspace.prepare")[1].params.sessionId)).items).toMatchObject([{ status: "failed" }]);
  expect(start).not.toHaveBeenCalled();
});

it("普通轮和插件唤醒轮的用量都先于 TurnEnded，RunStarted 带真实 peerId", async () => {
  const { create, send, done, client, remote } = await setup();
  const { id } = await create();
  await send(id, "first");
  await done(id);
  await client.request({ type: "InvokePluginAction", pluginId, actionId: "echo", values: { text: "send:" + id + ":wake" } });
  await done(id, 2);
  const stream = await subscribe(client, id, 0);
  stream.credit(64);
  const order: string[] = [];
  let runId: string | undefined;
  while (order.filter(e => e === "TurnEnded").length < 2) {
    const event = await stream.event();
    if (event.type === "RunStarted") {
      expect(event.run.peerId).toBe(remote.peerId);
      runId = event.run.id;
    }
    if (event.type === "TurnStarted") order.push(event.turn.origin?.kind ?? "user");
    if (event.type === "UsageUpdated") expect(event.runId).toBe(runId);
    if (event.type === "UsageUpdated" || event.type === "TurnEnded") order.push(event.type);
  }
  expect(order).toEqual(["user", "UsageUpdated", "TurnEnded", "plugin", "UsageUpdated", "TurnEnded"]);
});

it("远端引导等原生确认，取消等待中的审批后不接受迟到回答", async () => {
  const { create, send, done, client, driver, snap } = await setup();
  const { id: sessionId } = await create();
  await send(sessionId, "first");
  await done(sessionId);
  const turn = await send(sessionId, "wait");
  await driver.ready.promise;
  await client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "steered" });
  await done(sessionId, 2);
  expect((await snap(sessionId)).items.some(i => i.type === "userMessage" && i.text === "steered")).toBe(true);
  const { id: turnId } = await send(sessionId, "approve");
  const approval = async () => (await snap(sessionId)).items.find(i => i.type === "approval");
  await wait(async () => expect((await approval())?.status).toBe("pending"));
  await client.request({ type: "CancelTurn", sessionId, turnId });
  await done(sessionId, 3, "cancelled");
  expect((await approval())?.status).toBe("expired");
  expect(driver.replies).toEqual([]);
});

it("每插件每 peer 最多八个在途请求，降权中止等待", async () => {
  const { settings, grant, peer, home, calls } = await setup();
  settings({ holdPeer: true });
  const command = { type: "PluginRequest", pluginId, payload: "hold" } as const;
  const waiting = Promise.allSettled(Array.from({ length: 8 }, () => peer.request(command)));
  await wait(async () => expect(calls("peer.request", home)).toHaveLength(8));
  await expect(peer.request(command)).rejects.toMatchObject({ detail: { code: "Busy" } });
  await grant("collaborate");
  expect((await waiting).every(r => r.status === "rejected")).toBe(true);
  expect(calls("peer.request", home)).toHaveLength(8);
});

it("B 重启后按同一来源的持久记录续接，不接受换会话的 resumeRunId", async () => {
  const { open, peer, target, home, driver, connect, a, remote } = await setup();
  const first = await peer.request(open);
  await connect(false);
  const port = target.peers.lan.config.port;
  await target.close();
  const next = await startDaemon({ home, drivers: [driver], lanBind: { host: "127.0.0.1", port } });
  onTestFinished(() => next.close());
  await connect(true);
  const again = a.daemon.peers.online(remote.peerId);
  await wait(async () => expect((await again.request(list)).runtimes[0]?.workspaceProviders).toContain(pluginId));
  const resume = { ...open, runId: "next", resumeRunId: first.runId };
  await expect(again.request({ ...resume, sessionId: "different" })).rejects.toMatchObject(denied);
  expect((await again.request(resume)).nativeSessionId).toBe(first.nativeSessionId);
});

it("镜像写回失败后才交本机回执，保留模型完成提示和实际权限", async () => {
  const { a, settings, client, snap, done, remote, runtimeId, targetRuntimeId } = await setup();
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId: "work", runtimeId,
    config: { permissionMode: "auto" } });
  settings({ "turn.ending": { fail: true } }, a.home);
  const child = await client.request({ type: "Delegate", sessionId, targetRuntimeId,
    targetPeerId: remote.peerId, workspaceProvider: pluginId, task: "work", canDelegate: false, delegationId: "report" });
  await done(child.childSessionId!, 1, "failed");
  const card = (await snap(sessionId)).items.find(i => i.type === "delegation");
  expect(card?.receipt).toMatchObject({ status: "failed", permissionMode: "auto", reason: expect.stringContaining("writeback is incomplete") });
});

it.each(["fake", "pi"])("镜像派给更高权限的 %s，授权前不准备工作区也不打开远端 Run", async harness => {
  const driver = Object.assign(new FakeRuntime(), { harness });
  if (harness === "pi") {
    driver.capabilities.permissionModes = [];
    driver.capabilities.defaultPermissionMode = "full-access";
  }
  const { client, remote, runtimeId, done, calls, start, snap } = await setup(driver);
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId: "work", runtimeId, config: { permissionMode: "auto" } });
  const targetRuntimeId = (await client.request(list)).runtimes[0]!.runtime.id;
  const edge = await client.request({ type: "Delegate", sessionId, targetRuntimeId, targetPeerId: remote.peerId,
    config: harness === "pi" ? undefined : { permissionMode: "full-access" },
    workspaceProvider: pluginId, task: "review", notification: "none", canDelegate: false, delegationId: "mirror" });
  expect(edge.state).toBe("queued");
  expect(edge.permissionRequest).toEqual({ harness, parentMode: "auto", requestedMode: "full-access" });
  expect(edge.childSessionId).toBeUndefined();
  expect(calls("workspace.prepare")).toHaveLength(0);
  expect(start).not.toHaveBeenCalled();
  const accepted = await client.request({ type: "DecideDelegation", sessionId, delegationId: edge.id, decision: "allowOnce" });
  await done(accepted.childSessionId!);
  expect(calls("workspace.prepare")).toHaveLength(1);
  expect(start).toHaveBeenCalledTimes(1);
  expect((await snap(accepted.childSessionId!)).entities[0]).toMatchObject({ remote, delegatedFrom: { sessionId, authorizedMode: "full-access" } });
});
