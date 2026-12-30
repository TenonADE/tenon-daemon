import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { applyItemDelta, type OpenRemoteRun, type RemoteRunEvent, type SessionItem, type Turn } from "@tenonade/protocol";
import { encodePairingLink, parsePairingLink } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { status } from "../src/cli/daemon.js";
import { paths, setLan, writePrivateJson } from "../src/paths.js";
import type { OpenSession, RemoteHost, RuntimeEvent, RuntimeSession, RuntimeTool, RuntimeTurn, TurnCallbacks } from "../src/runtime/driver.js";
import { Continuations } from "../src/runtime/continuations.js";
import { approvalPrompt } from "../src/mcp/tools.js";
import { Runs } from "../src/core/runs.js";
import { fail } from "../src/core/errors.js";
import { fileDiff } from "../src/runtime/diff.js";
import { tool } from "../src/runtime/items.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { sessionProbe, tempHome } from "./helpers.js";
import { accessToken, relayBuilt, startRealRelay } from "./real-relay.js";
import { launch, subscribe } from "./socket.js";

const pluginId = "probe";
const denied = { detail: { code: "PermissionDenied" } };
const list = { type: "ListRemoteRuntimes" } as const;
const wait = (test: () => Promise<void>, timeout = 3000) => vi.waitFor(test, { interval: 15, timeout });

async function setup(driver = new FakeRuntime()) {
  const a = await launch();
  const { client, daemon } = a;
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true);
  driver.capabilities.permissionModes.push("full-access");
  const start = vi.spyOn(driver, "startSession");
  Object.assign(driver, { openRemote: (input: OpenSession, _host: RemoteHost, id?: string) =>
    id ? driver.resumeSession(input, id) : driver.startSession(input) });
  const target = await startDaemon({ home, drivers: [driver], lanBind: { host: "127.0.0.1", port: 0 } });
  onTestFinished(() => target.close());
  const b = await Client.connect(files.socket);
  onTestFinished(() => b.close());
  const path = resolve("test/fixtures/plugins/probe");
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId, enabled: true });
  const { link } = await b.request({ type: "CreatePairingOffer" });
  const invitation = encodePairingLink({ ...parsePairingLink(link), addresses: ["127.0.0.1:" + target.peers.lan.config.port] });
  const { peerId } = await client.request({ type: "PairPeer", link: invitation });
  const source = await client.request({ type: "GetPeerIdentity" });
  const grant = async (enabled: boolean) => {
    await b.request({ type: "SetPeerGrant", peerId: source.peerId, enabled });
    if (enabled) await wait(async () => expect(daemon.peers.status(peerId)?.state).toBe("online"));
  };
  const connect = async (enabled: boolean) => {
    await client.request({ type: "SetPeerEnabled", peerId, enabled });
    if (enabled) await wait(async () => expect(daemon.peers.status(peerId)?.state).toBe("online"));
  };
  await connect(true);
  const remote = { peerId };
  const runtimeId = a.runtime.id;
  const targetRuntimeId = (await b.request({ type: "ListRuntimes" })).runtimes[0]!.id;
  await client.request({ type: "SetRemoteExecution", peerId, runtimeId: targetRuntimeId, enabled: true });
  const config = { permissionMode: "auto" as const };
  const create = (unattended = false) => client.request({ type: "CreateSession", projectId: "work", runtimeId: targetRuntimeId,
    remote, config, unattended, plugins: [{ pluginId }] });
  const snap = (sessionId: string) => client.request({ type: "GetSnapshot", sessionId });
  const send = (sessionId: string, text: string) => client.request({ type: "SendTurn", sessionId, text });
  const done = (id: string, count = 1, status = "completed") => wait(async () => {
    const turns = (await snap(id)).entities.filter(e => e.type === "Turn");
    expect(turns).toHaveLength(count);
    expect(turns.at(-1)?.status).toBe(status);
  });
  const data = join(a.home, "plugin-data", pluginId);
  const settings = (config: object) => writePrivateJson(join(data, "config.json"), config);
  const calls = (method: string) => readFileSync(join(data, "calls.ndjson"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line)).filter(c => c.method === method);
  const peer = daemon.peers.online(peerId);
  const current = () => daemon.peers.online(peerId);
  const open: OpenRemoteRun = { type: "OpenRemoteRun", sessionId: "s", runId: "r", runtimeId: targetRuntimeId, config, tools: [], unattended: false };
  return { a, client, driver, home, files, b, start, target, remote, runtimeId, create, send, snap, done, settings,
    grant, connect, calls, peer, current, open, targetRuntimeId };
}

it("远程草稿和会话共用清单，未启用、授权关闭、读取失败或离线时仍有本机命令", async () => {
  const { client, remote, targetRuntimeId: runtimeId, runtimeId: sourceRuntimeId, grant, driver, create, start, connect } = await setup();
  const path = sessionProbe(true, "extra", { commands: [{ name: "docs", description: "Docs", prompt: "Write docs" }] });
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "extra", enabled: true });
  const skill = { source: "skill", name: "review", text: "/review" };
  const listHostedCommands = vi.fn(async () => [skill]).mockRejectedValueOnce(new Error("failed"));
  Object.assign(driver, { listHostedCommands });
  const list = () => client.request({ type: "ListCommands", remote, runtimeId, projectId: "work" });
  const fallback = { type: "CommandList", incomplete: true, commands: [
    ...["new", "handoff", "stop"].map(name => ({ source: "tenon", name })), { source: "plugin", name: "extra:docs" },
  ] };
  await expect(list()).resolves.toMatchObject(fallback);
  const draft = await list();
  expect(draft.commands.at(-1)).toEqual(skill);
  expect(start).not.toHaveBeenCalled();
  const { id: sessionId } = await create();
  const existing = () => client.request({ type: "ListCommands", sessionId });
  expect(await existing()).toEqual(draft);
  // 准备换 Agent 时用会话的实际工作目录，列所选 Agent 的命令。
  const { id: local } = await client.request({ type: "CreateSession", projectId: "work", runtimeId: sourceRuntimeId, config: {} });
  const root = vi.spyOn(Runs.prototype, "projectRoot").mockReturnValue(tempHome());
  expect(await client.request({ type: "ListCommands", sessionId: local, runtimeId, remote })).toEqual(draft);
  expect(listHostedCommands).toHaveBeenCalledTimes(3);
  root.mockRestore();
  await client.request({ type: "SetRemoteExecution", ...remote, runtimeId, enabled: false });
  await expect(existing()).resolves.toMatchObject(fallback);
  await client.request({ type: "SetRemoteExecution", ...remote, runtimeId, enabled: true });
  await grant(false);
  await expect(list()).resolves.toMatchObject(fallback);
  await connect(false);
  await expect(existing()).resolves.toMatchObject(fallback);
  expect(listHostedCommands).toHaveBeenCalledTimes(3);
});

it("远端 Run 明确拒收唤醒输入，发起端恢复待送回执", async () => {
  const { create, client, runtimeId, start, snap, done, send } = await setup();
  const { id: sessionId } = await create();
  const native: RuntimeSession = await start.mock.results[0]!.value;
  native.sendTurn = async function* (_turn, callbacks) {
    callbacks.inputAccepted?.(false);
    yield { type: "TurnEnded", status: "failed", reason: "Rejected" };
  };
  const child = await client.request({ type: "Delegate", sessionId, targetRuntimeId: runtimeId, task: "local",
    canDelegate: false, delegationId: "local" });
  expect((await snap(child.childSessionId!)).entities[0]).not.toHaveProperty("remote");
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

it("远端普通对话只按来源电脑的开关启用提问，执行端不放行交回", async () => {
  const { client, create, start, b, driver, send, done } = await setup();
  await b.request({ type: "SetInstructionSettings", questionCards: true });
  await create();
  const queries = ["delegate", "list_runtimes", "list_sessions", "read_session", "send_message", "cancel", "get_delegation_tree", "approve", "escalate"];
  expect(start.mock.lastCall![0].tenonTools).toEqual(queries);
  await b.request({ type: "SetInstructionSettings", questionCards: false });
  await client.request({ type: "SetInstructionSettings", questionCards: true });
  const { id } = await create();
  expect(start.mock.lastCall![0].tenonTools).toEqual([...queries, "ask_questions"]);
  await send(id, "hello");
  await done(id);
  expect(driver.turns.at(-1)?.text).toContain("Use ask_questions");
});

it("仅汇总启用的出站目标。CLI 可远端创建、跨机交接同名 Runtime 和清除远端位置", async () => {
  const { a, client, driver, b, remote, runtimeId, targetRuntimeId, snap, connect, start } = await setup();
  const cli = useCli(a.home);
  const args = ["--runtime", targetRuntimeId, "--peer", remote.peerId];
  expect(targetRuntimeId).not.toBe(runtimeId);
  expect((await b.request(list)).runtimes).toEqual([]);
  expect((await client.request(list)).runtimes).toMatchObject([{ peerId: remote.peerId, remoteExecutionEnabled: true, access: "full" }]);
  await b.request({ type: "UpdateDevice", name: "书房电脑" });
  expect((await client.request(list)).runtimes[0]!.name).toBe("书房电脑");
  const { id: sessionId } = await cli("session", "create", "--project", "work", "--permission-mode", "auto", ...args);
  expect(start.mock.calls[0]![0].project.path).toContain("/remote-runs/");
  const listCommands = vi.fn(async () => []);
  Object.assign(driver, { listCommands });
  const { commands } = await client.request({ type: "ListCommands", sessionId });
  expect(commands.every(c => c.source === "tenon" || c.source === "plugin")).toBe(true);
  expect(listCommands).not.toHaveBeenCalled();
  writeFileSync(join(a.home, "remote-file.ts"), "");
  expect(await client.request({ type: "SearchFiles", sessionId, query: "remote-file", limit: 1 })).toMatchObject({ paths: ["remote-file.ts"] });
  expect((await b.request({ type: "ListSessions" })).sessions).toEqual([]);
  const handoff = { type: "Handoff", sessionId, toRuntimeId: targetRuntimeId } as const;
  await expect(client.request({ ...handoff, remote })).rejects.toMatchObject({ detail: { code: "InvalidHandoffTarget" } });
  expect(await cli("handoff", sessionId, "--preview")).toMatchObject({ type: "HandoffPreview", fromSessionId: sessionId });
  const local = await cli("handoff", sessionId, "--runtime", runtimeId, "--model", "demo");
  expect(local).not.toHaveProperty("remote");
  expect(local.config).toEqual({ modelId: "demo", permissionMode: "auto" });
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

it("插件面板在远程执行会话中拿到 A 的工作目录", async () => {
  const { a, client, create } = await setup();
  const path = resolve("test/fixtures/plugins/panels");
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "panels", enabled: true });
  const { id: sessionId } = await create();
  const { context } = await client.request({ type: "OpenPluginPanel", pluginId: "panels", viewId: "web", sessionId });
  expect(context).toMatchObject({ projectId: "work", projectRoot: a.home, cwd: a.home });
});

it("B 按已认证来源查 Run，收回授权就清退", async () => {
  const { current, open, client, grant, start } = await setup();
  await expect(client.request(open)).rejects.toMatchObject(denied);
  expect(start).not.toHaveBeenCalled();
  const peer = current();
  await peer.request(open);
  const watch = { type: "WatchRemoteRun", runId: open.runId } as const;
  await peer.request(watch);
  await peer.request({ type: "RemoteRunInput", runId: open.runId,
    input: { type: "configure", config: { permissionMode: "full-access" }, unattended: false } });
  await grant(false);
  await expect(peer.request({ ...open, runId: "next", resumeRunId: open.runId })).rejects.toThrow();
  await grant(true);
  await expect(current().request(watch)).rejects.toMatchObject({ detail: { code: "NotFound" } });
  expect(start).toHaveBeenCalledOnce();
});

it("断线中断 B 的在途轮次，A 下一轮续接，不重发输入", async () => {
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
  expect(driver.turns.map(t => t.text)).toEqual([`<tenon-event kind="instructions">\n${approvalPrompt}\n\nUse probe_echo to echo text.\n</tenon-event>\nfirst`, "wait", "third"]);
  expect(calls("turn.ending")).toHaveLength(2);
  expect((await snap(id)).entities.filter(e => e.type === "Run")).toHaveLength(2);
});

it.skipIf(!relayBuilt)("从 relay 切到直连时，进行中的 Run 留在原连接上跑完，会话关闭后原连接才关闭", async () => {
  const { a, b, target, create, send, done, driver, runtimeId, start, peer, remote: { peerId } } = await setup();
  const relay = await startRealRelay();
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

  // 测试只监听回环地址。让 B 直接推送它，避免 A 手工登记的地址被稍后到达的网卡地址覆盖。
  const { lan } = target.peers;
  const { relay: route } = lan.routes;
  vi.spyOn(lan, "routes", "get").mockImplementation(() => ({
    type: "HostRoutes", addresses: lan.config.enabled ? ["127.0.0.1:" + lan.config.port] : [], relay: route,
  }));
  await b.request({ type: "SetLanEnabled", enabled: true });
  await wait(async () => expect(peers.client(peerId)).not.toBe(relayed), 8000);
  expect(relayed.routes?.addresses).toEqual(["127.0.0.1:" + lan.config.port]);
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

it("远端原生端拒收入队时保留待答问题，确认入队后才释放阻塞回调", async () => {
  const { create, send, snap, start, done, driver, client } = await setup();
  const { id: sessionId } = await create();
  const turn = await send(sessionId, "ask");
  const question = await vi.waitFor(async () => {
    const item = (await snap(sessionId)).items.find(i => i.type === "question");
    if (!item?.canSkip) throw new Error("Missing question");
    return item;
  });
  const native: RuntimeSession = await start.mock.results[0]!.value;
  vi.spyOn(native, "steerTurn").mockImplementation(async (_turnId, text, _signal, _images, queued) => {
    if (text === "reject") fail("SessionBusy", "Not queued");
    queued?.();
    // 阻塞式驱动要收到提问回调之后才会回显插话。
    await vi.waitFor(() => expect(driver.replies).toEqual(["skipped"]));
  });
  const steer = (text: string) => client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text, skipQuestions: [question.id] });
  await expect(steer("reject")).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  expect((await snap(sessionId)).items.find(i => i.id === question.id)).toMatchObject({ status: "pending" });
  await steer("next");
  await done(sessionId);
  const { items } = await snap(sessionId);
  expect(items.find(i => i.id === question.id)).toMatchObject({ skipped: true });
  expect(items.filter(i => i.type === "userMessage").map(i => i.text)).toEqual(["ask", "next"]);
});

it("远端普通问题可以跳过，远端 Run 仍能继续", async () => {
  const { create, send, snap, done, driver, client } = await setup();
  const { id: sessionId } = await create();
  await send(sessionId, "ask");
  const question = await vi.waitFor(async () => {
    const item = (await snap(sessionId)).items.find(i => i.type === "question");
    if (!item?.canSkip) throw new Error("Missing question");
    return item;
  });
  await client.request({ type: "SkipQuestion", sessionId, questionId: question.id });
  await done(sessionId);
  await send(sessionId, "next");
  await done(sessionId, 2);
  expect(driver.replies).toEqual(["skipped"]);
  expect(driver.started).toHaveLength(1);
});

it("A 处理远端审批、密文问答和无人值守，授权关闭后不能开启", async () => {
  const { create, send, snap, done, driver, client, grant } = await setup();
  const { id: sessionId } = await create();
  await send(sessionId, "first");
  await done(sessionId);
  await send(sessionId, "approve");
  await wait(async () => expect((await snap(sessionId)).items.find(i => i.type === "approval")?.status).toBe("pending"));
  await client.request({ type: "SetUnattended", sessionId, enabled: true });
  await done(sessionId, 2);
  expect((await snap(sessionId)).items.find(i => i.type === "approval")).toMatchObject({ decidedBy: "unattended" });
  await send(sessionId, "secret");
  const question = await vi.waitFor(async () => {
    const item = (await snap(sessionId)).items.find(i => i.type === "question");
    expect(item?.status).toBe("pending");
    return item!;
  });
  await expect(client.request({ type: "SkipQuestion", sessionId, questionId: question.id })).rejects.toThrow();
  const text = "secret-answer";
  await client.request({ type: "AnswerQuestion", sessionId, questionId: question.id, answer: { text, selected: [] } });
  await done(sessionId, 3);
  expect(driver.replies).toEqual(["allowOnce", text]);
  expect(JSON.stringify(await snap(sessionId))).not.toContain(text);
  await client.request({ type: "SetUnattended", sessionId, enabled: false });
  await grant(false);
  await expect(client.request({ type: "SetUnattended", sessionId, enabled: true })).rejects.toThrow();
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
  expect(open.tools.map(t => t.name)).toEqual(expect.arrayContaining(["delegate", "probe_echo"]));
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

it("普通轮和插件唤醒轮的用量都先于 TurnEnded，RunStarted 带真实 peerId", async () => {
  const { create, send, done, client, remote, driver } = await setup();
  const request = { at: 1000, inputTokens: 3, outputTokens: 7, durationMs: 500, firstTokenMs: 200 };
  driver.usageRequest = request;
  const { id } = await create();
  await send(id, "first");
  await done(id);
  driver.usageRequest = undefined;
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
    if (event.type === "UsageUpdated") {
      expect(event.runId).toBe(runId);
      if (order.length === 1) expect(event.request).toEqual(request);
    }
    if (event.type === "UsageUpdated" || event.type === "TurnEnded") order.push(event.type);
  }
  const page = await client.request({ type: "ListUsageRequests", sessionId: id });
  expect(page.requests.map(row => row.request)).toEqual([request]);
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
  await wait(async () => expect((await again.request(list)).runtimes).toHaveLength(1));
  const resume = { ...open, runId: "next", resumeRunId: first.runId };
  await expect(again.request({ ...resume, sessionId: "different" })).rejects.toMatchObject(denied);
  expect((await again.request(resume)).nativeSessionId).toBe(first.nativeSessionId);
});

it("收尾钩子失败时本轮失败，原因只写出错的插件和阶段", async () => {
  const { settings, create, send, snap, done } = await setup();
  const { id } = await create();
  settings({ "turn.ending": { fail: true } });
  await send(id, "first");
  await done(id, 1, "failed");
  const { items, entities } = await snap(id);
  expect(entities.findLast(e => e.type === "Turn")).toMatchObject({ error: { kind: "plugin" } });
  expect(items.find(i => i.type === "error")).toMatchObject({ message: "probe · turn.ending: probe failure" });
});

// 首轮留下后台命令，结束后原生端自己续写。续写时按 reply 决定做什么。
async function withBackground(reply: (callbacks: TurnCallbacks) => AsyncIterable<RuntimeEvent> = async function* () {}) {
  const f = await setup();
  f.start.mockImplementationOnce(async input =>
    Object.assign(await FakeRuntime.prototype.startSession.call(f.driver, input), { stoppableBackground: true }));
  const { id } = await f.create();
  const native = await f.start.mock.results[0]!.value as RuntimeSession & { background?: boolean };
  const next = new Continuations<never>();
  let finish: ((item: RuntimeTool) => void) | undefined;
  const job = { ...tool("job", "execute", "sleep 5", null), command: "sleep 5", output: "started\n" };
  const sent: RuntimeTurn[] = [];
  const set = (value: boolean) => {
    native.background = value;
    native.onBackgroundChange?.();
  };
  native.continued = () => next.wait();
  const sendTurn = native.sendTurn.bind(native);
  native.sendTurn = async function* (turn, callbacks) {
    sent.push(turn);
    next.take(turn.continues);
    if (turn.continues) {
      yield* reply(callbacks);
      yield { type: "ItemAdded", item: { type: "agentMessage", id: "late", status: "completed", text: "tests passed" } };
      yield { type: "TurnEnded", status: callbacks.signal.aborted ? "cancelled" : "completed" };
    } else if (turn.text.endsWith("launch")) {
      yield { type: "ItemAdded", item: job };
      finish = callbacks.backgroundTool?.(job);
      set(true);
      yield { type: "TurnEnded", status: "completed" };
    } else yield* sendTurn(turn, callbacks);
  };
  await f.send(id, "launch");
  await f.done(id);
  const items = async (type: string) => (await f.snap(id)).items.filter(i => i.type === type);
  const session = async () => (await f.snap(id)).entities.find(e => e.type === "Session")!;
  const complete = (output = "started\nfinished\n") => {
    finish?.({ ...job, status: "completed", output, exitCode: 0 });
    set(false);
    next.start("job", "sleep finished");
  };
  return { ...f, id, native, sent, items, session, complete };
}

it("远端清单同步并停止单项，旧端只有后台标志", async () => {
  const { id, client, native, session, peer } = await withBackground();
  const task = { id: "job", kind: "command", startedAt: 55, name: "sleep 5", stoppable: true };
  Object.assign(native, { backgroundTasks: [task] });
  native.onBackgroundChange?.();
  await wait(async () => expect((await session()).backgroundTasks).toEqual([task]));
  // 内联数据很长的几条命令合起来也放得进一帧，连接不断开。
  const long = Array.from({ length: 6 }, (_, i) => ({ ...task, id: "long" + i, name: "node -e " + "x".repeat(300_000), command: "node -e " + "x".repeat(300_000) }));
  Object.assign(native, { backgroundTasks: [task, ...long] });
  native.onBackgroundChange?.();
  await wait(async () => expect((await session()).backgroundTasks).toHaveLength(7));
  expect((await session()).backgroundTasks![1]).toMatchObject({ name: "node -e…", command: "node -e…" });
  native.stopBackgroundTask = async () => { throw new Error("termination refused"); };
  await expect(client.request({ type: "StopBackgroundTask", sessionId: id, taskId: task.id }))
    .rejects.toMatchObject({ detail: { message: "termination refused" } });
  const stop = native.stopBackgroundTask = vi.fn(async () => {
    Object.assign(native, { background: false, backgroundTasks: undefined });
    native.onBackgroundChange?.();
  });
  await client.request({ type: "StopBackgroundTask", sessionId: id, taskId: task.id });
  expect(stop).toHaveBeenCalledWith("job", expect.any(AbortSignal));
  await wait(async () => expect((await session()).backgroundTasks).toBeUndefined());
  peer.features.backgroundTasks = false;
  await expect(peer.request({ type: "RemoteRunInput", runId: "old", input: { type: "stopBackgroundTask", taskId: task.id } }))
    .rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  Object.assign(native, { background: true, backgroundTasks: [task] });
  native.onBackgroundChange?.();
  await wait(async () => expect((await session()).background).toBe(true));
  expect((await session()).backgroundTasks).toBeUndefined();
});

it("后台命令跨轮显示为运行中，结束后更新结果，续写自动回到 A 且只记一次", async () => {
  const { id, items, session, complete, done, snap, sent, send, b, client } = await withBackground();
  expect(await items("tool")).toMatchObject([{ status: "running", output: "started\n" }]);
  await wait(async () => expect(await session()).toMatchObject({ background: true }));
  expect(await b.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: true });
  expect(await client.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: true });
  await expect(client.request({ type: "UpdateSession", sessionId: id, archived: true }))
    .rejects.toMatchObject({ detail: { code: "BackgroundRunning" } });
  complete();
  await done(id, 2);
  expect(await items("tool")).toMatchObject([{ status: "completed", output: "started\nfinished\n", exitCode: 0 }]);
  expect((await session()).background).toBeUndefined();
  const turns = (await snap(id)).entities.filter(e => e.type === "Turn");
  expect(turns[1]!.text).toContain("sleep finished");
  expect(await items("agentMessage")).toMatchObject([{ turnId: turns[1]!.id, text: "tests passed" }]);
  expect(await items("userMessage")).toHaveLength(1);
  await send(id, "next");
  await done(id, 3);
  expect(sent.map(turn => !!turn.continues)).toEqual([false, true, false]);
  expect(await b.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: false });
});

const largeOutput = "started\n" + '🦊中文\n"\\'.repeat(80_000) + "结束";

// 快照可能只留末尾，按客户端收到的日志还原全文。
async function replay(client: Client, id: string, turns = 1) {
  const stream = await subscribe(client, id, 0);
  stream.credit(64);
  const items = new Map<string, SessionItem>();
  while (turns) {
    const event = await stream.event();
    if (event.type === "ItemAdded" || event.type === "ItemUpdated") items.set(event.item.id, event.item);
    if (event.type === "ItemDelta") items.set(event.itemId, applyItemDelta(items.get(event.itemId)!, event));
    if (event.type === "TurnEnded") {
      expect(event.status).toBe("completed");
      turns--;
    }
  }
  return [...items.values()];
}

it("超帧的前台命令保留全文，大改动按本机规则只留路径和计数", async () => {
  const { create, start, send, client } = await setup();
  const { id } = await create();
  const native = await start.mock.results[0]!.value;
  native.sendTurn = async function* (): AsyncIterable<RuntimeEvent> {
    yield { type: "ItemAdded", item: { ...tool("cmd", "execute", "cat", null, "completed"),
      command: "cat", output: largeOutput, exitCode: 0 } };
    yield { type: "ItemAdded", item: { ...tool("edit", "edit", "write", null, "completed"),
      content: [fileDiff("大文件", "", largeOutput)] } };
    yield { type: "TurnEnded", status: "completed" };
  };
  await send(id, "large");
  const items = await replay(client, id);
  expect(items.filter(i => i.type === "tool")).toMatchObject([
    { status: "completed", output: largeOutput, exitCode: 0 },
    { content: [{ path: "大文件", truncated: true, additions: 80_002, hunks: [] }] },
  ]);
});

it("子 agent 的超帧增量、终稿和父会话结果都能完整回放", async () => {
  const { create, start, send, client } = await setup();
  const { id } = await create();
  const native = await start.mock.results[0]!.value;
  const route = "child";
  native.sendTurn = async function* (): AsyncIterable<RuntimeEvent> {
    // 任务、增量和终稿合计超过初始的 32 帧额度。
    yield { type: "ChildStarted", id: route, task: largeOutput };
    yield { type: "ItemAdded", route, item: { type: "agentMessage", id: "m", text: "", status: "running" } };
    yield { type: "ItemDelta", route, itemId: "m", field: "text", delta: largeOutput };
    yield { type: "ItemUpdated", route, item: { type: "agentMessage", id: "m", text: largeOutput + "。", status: "completed" } };
    yield { type: "ChildEnded", id: route, result: largeOutput, status: "completed" };
    yield { type: "TurnEnded", status: "completed", finalText: largeOutput };
  };
  await send(id, "child");
  const child = (await replay(client, id)).find(i => i.type === "subagent")!;
  expect(child).toMatchObject({ status: "completed", task: largeOutput, result: largeOutput });
  expect((await replay(client, child.childSessionId)).at(-1)).toMatchObject({ text: largeOutput + "。", status: "completed" });
});

it("超帧的后台命令保留开头和完整结果，随后正常续写", async () => {
  const { id, client, items, complete } = await withBackground();
  expect(await items("tool")).toMatchObject([{ status: "running", output: "started\n" }]);
  complete(largeOutput);
  const result = (await replay(client, id, 2)).find(i => i.type === "tool")!;
  expect(result.output?.startsWith("started\n")).toBe(true);
  expect(result).toMatchObject({ status: "completed", output: largeOutput, exitCode: 0 });
});

it("续写期间的审批在 A 上回答，取消后停下，不影响下一条消息", async () => {
  const { id, items, complete, done, send, client, snap } = await withBackground(async function* (callbacks) {
    const call = tool("read", "read", "read", null, "pending");
    yield { type: "ItemAdded", item: call };
    await callbacks.requestPermission({ prompt: "Read?", tool: call, options: ["allowOnce", "deny"] });
    yield { type: "ItemUpdated", item: { ...call, status: "completed" } };
    const question = tool("ask", "other", "ask", null);
    yield { type: "ItemAdded", item: question };
    await callbacks.askQuestion({ prompt: "Which?", tool: question, options: [{ id: "1", label: "a" }],
      multiSelect: false, secret: false, allowFreeText: false }).catch(() => {});
  });
  complete();
  const pending = (type: string) => vi.waitFor(async () => {
    const item = (await items(type)).at(-1)!;
    expect(item?.status).toBe("pending");
    return item;
  });
  const approval = await pending("approval");
  await client.request({ type: "DecideApproval", sessionId: id, approvalId: approval.id, decision: "allowOnce" });
  await pending("question");
  expect((await items("tool")).find(i => i.id.endsWith(":read"))).toMatchObject({ status: "completed" });
  const turn = (await snap(id)).entities.findLast(e => e.type === "Turn")!;
  await client.request({ type: "CancelTurn", sessionId: id, turnId: turn.id });
  await done(id, 2, "cancelled");
  expect(await items("question")).toMatchObject([{ status: "expired" }]);
  await send(id, "next");
  await done(id, 3);
});

it.each(["断线", "收回权限"])("后台命令运行中%s，A 收起后台标记和命令，下一条消息续接原会话", async reason => {
  const { id, items, session, connect, grant, send, done, driver, b } = await withBackground();
  await wait(async () => expect(await session()).toMatchObject({ background: true }));
  if (reason === "断线") await connect(false);
  else await grant(false);
  await wait(async () => expect((await session()).background).toBeUndefined());
  expect(await items("tool")).toMatchObject([{ status: "cancelled", output: "started\n" }]);
  await wait(async () => expect(await b.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: false }));
  if (reason === "断线") await connect(true);
  else await grant(true);
  await send(id, "next");
  await done(id, 2);
  expect(driver.resumed).toEqual(driver.started);
});

it.each(["断线", "收回权限"])("续写期间%s，这一轮失败，不重发也不卡住", async reason => {
  const { id, complete, connect, grant, send, done, sent, snap } = await withBackground(async function* (callbacks) {
    yield { type: "ItemAdded", item: { type: "agentMessage", id: "partial", status: "running", text: "partial" } };
    await new Promise(resolve => callbacks.signal.addEventListener("abort", resolve));
  });
  complete();
  await wait(async () => expect(sent).toHaveLength(2));
  if (reason === "断线") await connect(false);
  else await grant(false);
  await done(id, 2, "failed");
  if (reason === "断线") await connect(true);
  else await grant(true);
  await send(id, "next");
  await done(id, 3);
  expect(sent).toHaveLength(2);
  expect((await snap(id)).items.filter(i => i.type === "userMessage")).toHaveLength(2);
});

it("归档时停止后台工作，B 关闭 Run", async () => {
  const { id, native, items, session, client, b } = await withBackground();
  const close = vi.spyOn(native, "close");
  await wait(async () => expect(await session()).toMatchObject({ background: true }));
  expect(await client.request({ type: "UpdateSession", sessionId: id, archived: true, stopBackground: true })).toMatchObject({ archived: true });
  expect(close).toHaveBeenCalledOnce();
  expect(await items("tool")).toMatchObject([{ status: "cancelled" }]);
  expect((await session()).background).toBeUndefined();
  expect(await b.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: false });
});

it("归档时停止后台子任务，子任务记为已取消", async () => {
  const { create, start, send, done, snap, client, driver } = await setup();
  start.mockImplementationOnce(async input =>
    Object.assign(await FakeRuntime.prototype.startSession.call(driver, input), { stoppableBackground: true }));
  const { id } = await create();
  const native: RuntimeSession = await start.mock.results[0]!.value;
  const close = vi.spyOn(native, "close");
  native.sendTurn = async function* () {
    yield { type: "ChildStarted", id: "child", task: "child task", watch: async function* (signal) {
      yield { type: "ItemAdded", route: "child", item: { type: "agentMessage", id: "m", text: "start", status: "running" } };
      await new Promise(resolve => signal.addEventListener("abort", resolve));
    } };
    Object.assign(native, { background: true });
    native.onBackgroundChange?.();
    yield { type: "TurnEnded", status: "completed" };
  };
  await send(id, "child");
  await done(id);
  const child = async () => (await snap(id)).items.find(i => i.type === "subagent")!;
  const { childSessionId, status } = await child();
  expect(status).toBe("running");
  await wait(async () => expect((await snap(childSessionId)).items.some(i => i.type === "agentMessage")).toBe(true));
  await client.request({ type: "UpdateSession", sessionId: id, archived: true, stopBackground: true });
  expect(close).toHaveBeenCalledOnce();
  expect(await child()).toMatchObject({ status: "cancelled" });
  expect((await snap(childSessionId)).entities.at(-1)).toMatchObject({ status: "cancelled" });
});

it("续写通知到达前 A 已开始用户的一轮，续写留到那一轮之后，不丢也不重复", async () => {
  const { id, complete, send, done, sent, items, peer } = await withBackground();
  const request = peer.request.bind(peer);
  vi.spyOn(peer, "request").mockImplementation(async (command, ...rest) => {
    if (command.type === "RemoteRunInput" && command.input.type === "send" && !command.input.continues) {
      const reported = new Promise<void>(resolve => peer.on("peerStream", frame => {
        if (frame.type === "PeerStreamData" && frame.event.type === "RemoteRunEvent" && frame.event.data.type === "Continued") resolve();
      }));
      complete();
      await reported;
    }
    return request(command, ...rest);
  });
  await send(id, "next");
  await done(id, 3);
  expect(sent.map(turn => !!turn.continues)).toEqual([false, false, true]);
  expect((await items("agentMessage")).map(i => i.type === "agentMessage" && i.text)).toEqual(["next", "tests passed"]);
  expect(await items("tool")).toMatchObject([{ status: "completed" }]);
});

it("HostedRuns 按驱动 remoteCapabilities 裁剪远端能力与版本门禁，不改动本机 Runtime", async () => {
  const driver = new FakeRuntime();
  let allowRemote = true;
  Object.assign(driver, {
    remoteCapabilities: (runtime: { capabilities: { permissionModes: string[] } }) => allowRemote
      ? { permissionModes: runtime.capabilities.permissionModes.filter(m => m !== "auto") }
      : false,
  });
  const { client, b, peer, open, targetRuntimeId } = await setup(driver);

  // 版本不满足时：ListRemoteRuntimes 标记 remoteExecution: false，OpenRemoteRun 报 RemoteRuntimeUnavailable，本机仍保留完整能力
  allowRemote = false;
  expect((await client.request(list)).runtimes[0]).toMatchObject({ remoteExecution: false });
  expect((await b.request({ type: "ListRuntimes" })).runtimes[0]!.capabilities.permissionModes).toContain("auto");
  await expect(peer.request({ ...open, config: { permissionMode: "approval-required" } })).rejects.toMatchObject({
    detail: { code: "RemoteRuntimeUnavailable" },
  });

  // 版本满足后：远端裁剪掉 auto，本机仍保留 auto；远端 open 与 configure 传 auto 均被拒绝
  allowRemote = true;
  const remoteEntry = (await client.request(list)).runtimes[0]!;
  expect(remoteEntry.remoteExecution).toBe(true);
  expect(remoteEntry.runtime.capabilities.permissionModes).not.toContain("auto");
  expect((await b.request({ type: "ListRuntimes" })).runtimes[0]!.capabilities.permissionModes).toContain("auto");

  await expect(peer.request({ ...open, config: { permissionMode: "auto" } })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", runtimeId: targetRuntimeId, capability: "permissionModes", permissionMode: "auto" },
  });
  await peer.request({ ...open, config: { permissionMode: "approval-required" } });
  await peer.request({ type: "WatchRemoteRun", runId: open.runId });
  await expect(peer.request({
    type: "RemoteRunInput", runId: open.runId,
    input: { type: "configure", config: { permissionMode: "auto" }, unattended: false },
  })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", runtimeId: targetRuntimeId, capability: "permissionModes", permissionMode: "auto" },
  });
});
