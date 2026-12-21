import { EventEmitter, on, once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { PROTOCOL_VERSIONS, type Command, type Message, type PeerFeatures, type PeerTarget } from "@tenonade/protocol";
import { encodePairingLink, generateKeyPair, parsePairingLink, SecureChannel } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { Client } from "../src/api/client.js";
import { decodeFrame } from "../src/api/frames.js";
import { startDaemon } from "../src/api/server.js";
import { addProject, device, paths, setLan, writePrivateJson } from "../src/paths.js";
import { peerFeatures } from "../src/peers/features.js";
import { FakeRuntime } from "./fake-runtime.js";
import { request, tempHome } from "./helpers.js";

async function launchLan() {
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true);
  addProject(files.config, home);
  const driver = new FakeRuntime();
  let port = 0;
  async function start(bindPort = port) {
    const daemon = await startDaemon({ home, drivers: [driver], lanBind: { host: "127.0.0.1", port: bindPort } });
    port = daemon.peers.lan.config.port;
    onTestFinished(() => daemon.close());
    const local = await Client.connect(files.socket);
    onTestFinished(() => local.close());
    return { daemon, local };
  }
  const { daemon, local } = await start();
  const pair = () => local.request({ type: "CreatePairingOffer" });
  const { secretKey } = generateKeyPair();
  const url = `ws://127.0.0.1:${port}`;

  async function dial(target: string | Uint8Array, key = secretKey) {
    const ws = new WebSocket(url);
    onTestFinished(() => ws.terminate());
    await once(ws, "open");
    const closed = once(ws, "close");
    const ready = Promise.withResolvers<void>();
    const frames = new EventEmitter<{ frame: [Message]; end: [] }>();
    const queue = on(frames, "frame", { close: ["end"] });
    const channel = new SecureChannel({
      send: bytes => ws.send(bytes),
      onMessage(receive) {
        ws.on("message", receive);
        return () => ws.off("message", receive);
      },
    }, {
      role: "client", clientId: "desktop", name: "Workstation", staticSecretKey: key,
      ...(typeof target === "string"
        ? { pairingLink: target }
        : { trustedHost: { deviceId: device.id, publicKey: target } }),
      onReady: () => ready.resolve(),
      onError: error => { ready.reject(error); ws.close(); },
      onFrame: bytes => frames.emit("frame", decodeFrame(bytes)!),
    });
    ws.once("close", () => {
      channel.close();
      ready.reject(new Error("Disconnected"));
      frames.emit("end");
    });
    channel.start();
    await ready.promise;
    const send = (message: Message) => channel.sendFrame(Buffer.from(JSON.stringify(message)));
    async function next(): Promise<Message> {
      const item = await queue.next();
      if (item.done) throw new Error("Unexpected disconnect");
      return item.value[0];
    }
    async function hello(features?: PeerFeatures) {
      send({ type: "Hello", versions: PROTOCOL_VERSIONS, features });
      expect(await next()).toMatchObject({ type: "Welcome", device, version: 4 });
    }
    async function call(command: Command) {
      send(request(command));
      return next();
    }
    return { hello, call, next, send, closed, close: () => ws.close() };
  }
  return { daemon, local, dial, pair, start, url, files, port, home };
}

it("配对只用一次，信任与主机密钥重启保留，撤销断开所有连接并拒绝重连", async () => {
  const { daemon, local, pair, dial, files, port, start } = await launchLan();
  expect(await local.request({ type: "GetLanStatus" })).toEqual({ type: "LanStatus", enabled: true, port });
  const { link } = await pair();
  const { publicKey, addresses } = parsePairingLink(link);
  expect(addresses).toEqual(Object.values(networkInterfaces()).flatMap(items => items ?? [])
    .filter(item => item.family === "IPv4" && !item.internal).map(item => `${item.address}:${port}`));
  await expect(dial(publicKey)).rejects.toMatchObject({ reason: "unknown_client" });
  const remote = await dial(link);
  await remote.hello();
  expect(await remote.call({ type: "ListPlugins" })).toMatchObject({ error: { code: "PeerUnsupported" } });
  await expect(dial(link)).rejects.toMatchObject({ reason: "pairing_used" });
  await expect(dial(publicKey, generateKeyPair().secretKey)).rejects.toMatchObject({ reason: "unknown_client" });
  const { clients } = await local.request({ type: "ListTrustedClients" });
  expect(clients).toMatchObject([{ clientId: "desktop", name: "Workstation", pairedAt: expect.any(Number) }]);
  expect(statSync(files.keys).mode & 0o777).toBe(0o700);
  for (const path of [files.hostKey, files.trustedClients]) expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(files.trustedClients, "utf8"))).toEqual(clients);
  await daemon.close();
  const restarted = await start();
  const one = await dial(publicKey);
  const two = await dial(publicKey);
  await one.hello();
  await two.hello();
  await restarted.local.request({ type: "RevokeTrustedClient", clientId: "desktop" });
  await Promise.all([one.closed, two.closed]);
  expect((await restarted.local.request({ type: "ListTrustedClients" })).clients).toEqual([]);
  await expect(dial(publicKey)).rejects.toMatchObject({ reason: "unknown_client" });
});

it("新邀请替换旧邀请，过期时拒绝登记", async () => {
  const { pair, local, dial } = await launchLan();
  const old = await pair();
  const current = await pair();
  await expect(dial(old.link)).rejects.toThrow("Disconnected");
  const now = vi.spyOn(Date, "now").mockReturnValue(current.expiresAt);
  try {
    await expect(dial(current.link)).rejects.toMatchObject({ reason: "pairing_expired" });
  } finally {
    now.mockRestore();
  }
  expect((await local.request({ type: "ListTrustedClients" })).clients).toEqual([]);
});

it("受信远端同样需要 Hello，配对管理请求均拒绝，业务连接仍可用", async () => {
  const { dial, pair } = await launchLan();
  const { link } = await pair();
  const early = await dial(link);
  expect(await early.call({ type: "ListProjects" })).toMatchObject({ type: "Reject", reason: "expected-hello" });
  const remote = await dial(parsePairingLink(link).publicKey);
  await remote.hello();
  for (const command of [
    { type: "GetLanStatus" }, { type: "CreatePairingOffer" }, { type: "ListTrustedClients" },
    { type: "RevokeTrustedClient", clientId: "desktop" },
  ] as const) {
    expect(await remote.call(command)).toMatchObject({
      type: "Error", error: { type: "CommandError", code: "Forbidden" },
    });
  }
  expect(await remote.call({ type: "ListProjects" })).toMatchObject({ type: "Response" });
});

it("已配对用户能订阅插件列表和变更，不能远端预览、安装、启停或移除", async () => {
  const { local, dial, pair } = await launchLan();
  const remote = await dial((await pair()).link);
  await remote.hello({ plugins: true });
  expect(await remote.call({ type: "ListPlugins", subscribe: true })).toMatchObject({
    type: "Response", result: { type: "PluginList", plugins: [] },
  });
  const path = "test/fixtures/plugins/probe";
  const { digest } = await local.request({ type: "InspectPlugin", path });
  const install = { type: "InstallPlugin", path, digest } as const;
  const plugin = await local.request(install);
  const pluginId = plugin.manifest.id;
  expect(await remote.next()).toEqual({ type: "PluginUpdated", pluginId, plugin });
  for (const command of [
    { type: "InspectPlugin", path }, install, { type: "SetPluginEnabled", pluginId, enabled: true },
    { type: "RemovePlugin", pluginId },
  ] as const) {
    expect(await remote.call(command)).toMatchObject({ type: "Error", error: { code: "Forbidden" } });
  }
  expect(await remote.call({ type: "ListPlugins" })).toMatchObject({ type: "Response", result: { plugins: [plugin] } });
});

it("远端先收到 Runtime 列表，再收到探测结果，无需会话和 Credit", async () => {
  const { pair, dial } = await launchLan();
  const remote = await dial((await pair()).link);
  await remote.hello();
  expect(await remote.call({ type: "ListRuntimes", subscribe: true })).toMatchObject({
    type: "Response", result: { runtimes: [{ discoveryStatus: "discovering", models: [] }] },
  });
  expect(await remote.next()).toMatchObject({
    type: "RuntimeUpdated", runtime: { discoveryStatus: "ready", models: [{ id: "demo" }] },
  });
});

it("加密订阅按 Credit 送达，断线后从 cursor 补推跨分片事件", async () => {
  const { pair, local, dial, home } = await launchLan();
  const { link } = await pair();
  const { runtimes } = await local.request({ type: "ListRuntimes" });
  const { id: sessionId } = await local.request({
    type: "CreateSession", projectId: home, runtimeId: runtimes[0]!.id,
  });
  async function subscribe(target: string | Uint8Array, cursor: number) {
    const remote = await dial(target);
    await remote.hello();
    const reply = await remote.call({ type: "Subscribe", sessionId, cursor });
    if (reply.type !== "Response" || reply.result.type !== "Subscribed") throw new Error("Expected Subscribed");
    const { streamId } = reply.result;
    return { ...remote, credit: (credit: number) => remote.send({ type: "Credit", streamId, credit }) };
  }
  const first = await subscribe(link, 0);
  first.credit(1);
  expect(await first.next()).toMatchObject({ type: "StreamData", event: { seq: 1 } });
  expect(await first.call({ type: "ListSessions" })).toMatchObject({ type: "Response" });
  first.close();
  await first.closed;
  const text = "远".repeat(30_000);
  await local.request({ type: "SendTurn", sessionId, text });
  const next = await subscribe(parsePairingLink(link).publicKey, 1);
  next.credit(8);
  for (let seq = 2; seq <= 9; seq++) {
    const frame = await next.next();
    expect(frame).toMatchObject({ type: "StreamData", event: { sessionId, seq } });
    if (seq === 7) expect(frame).toMatchObject({ event: { type: "ItemUpdated", item: { type: "agentMessage", text } } });
  }
});

it("不接受明文 WebSocket 消息，未完成握手的连接 10 秒后关闭", async () => {
  const { url } = await launchLan();
  const text = new WebSocket(url);
  await once(text, "open");
  text.send(JSON.stringify({ type: "Hello", versions: PROTOCOL_VERSIONS }));
  await once(text, "close");
  const idle = new WebSocket(url);
  await once(idle, "open");
  const start = Date.now();
  await once(idle, "close");
  expect(Date.now() - start).toBeGreaterThanOrEqual(9500);
}, 15_000);

function key() {
  const pair = generateKeyPair();
  return { ...pair, id: Buffer.from(pair.publicKey).toString("base64url") };
}

it("旧用户配对可补绑，用户和 daemon 公钥分离，换钥不继承授权", async () => {
  const { dial, pair, local, daemon } = await launchLan();
  const { link } = await pair();
  const user = await dial(link);
  await user.hello(peerFeatures);
  const { clients } = await local.request({ type: "ListTrustedClients" });
  const bind = (daemonPublicKey: string) => ({
    type: "BindDelegationPeer" as const, daemonPublicKey, deviceId: device.id, name: device.name,
  });
  const first = key();
  await expect(local.request(bind(first.id))).rejects.toMatchObject({ detail: { code: "Forbidden" } });
  expect(await user.call(bind(clients[0]!.publicKey))).toMatchObject({ error: { code: "PeerIdentityMismatch" } });
  expect(await user.call(bind(first.id))).toMatchObject({
    result: { type: "PeerBinding", pairedClientId: "desktop", peerId: first.id },
  });
  expect(await user.call({ type: "SetPeerGrant", peerId: first.id, enabled: true }))
    .toMatchObject({ error: { code: "Forbidden" } });
  expect(await user.call({ type: "ResolveDelegationTarget" })).toMatchObject({ error: { code: "PermissionDenied" } });
  await local.request({ type: "SetPeerGrant", peerId: first.id, enabled: true });
  const { publicKey } = parsePairingLink(link);
  const old = await dial(publicKey, first.secretKey);
  old.send({ type: "Hello", versions: PROTOCOL_VERSIONS });
  expect(await old.next()).toMatchObject({ type: "Reject", reason: "PeerUnsupported" });
  // 即使 ClientHello.clientId 和已配对用户相同，也只能取得 daemon 权限。
  const remote = await dial(publicKey, first.secretKey);
  await remote.hello({ ...peerFeatures, agentApproval: false });
  expect(await remote.call({ type: "DecideRemoteApproval", key: { parentSessionId: "p", delegationId: "d" },
    approvalId: "a", decision: "escalate" })).toMatchObject({ error: { code: "PeerUnsupported" } });
  expect(await remote.call({ type: "ListSessions" })).toMatchObject({ error: { code: "PermissionDenied" } });
  const resolve = request({ type: "ResolveDelegationTarget" });
  const identity = vi.fn();
  daemon.peers.handleRequest = async caller => {
    identity(caller);
    return { type: "ResolvedTarget", targets: [] };
  };
  const forged = { ...resolve, command: { ...resolve.command, sourcePeerId: key().id } };
  remote.send(forged);
  expect(await remote.next()).toMatchObject({ type: "Response" });
  expect(identity).toHaveBeenCalledWith({ sourcePeerId: first.id, access: "full", agentApproval: false });
  const second = key();
  expect(await user.call(bind(second.id))).toMatchObject({ result: { peerId: second.id } });
  await remote.closed;
  await expect(dial(publicKey, first.secretKey)).rejects.toMatchObject({ reason: "unknown_client" });
  expect(await local.request({ type: "GetPeerGrant", peerId: second.id })).toMatchObject({ enabled: false });
});

async function paired() {
  const b = await launchLan();
  const home = tempHome();
  const files = paths(home);
  async function start() {
    const daemon = await startDaemon({ home });
    onTestFinished(() => daemon.close());
    const client = await Client.connect(files.socket);
    onTestFinished(() => client.close());
    return { client, daemon };
  }
  const { client, daemon } = await start();
  const { peerId: source } = await client.request({ type: "GetPeerIdentity" });
  const { link } = await b.pair();
  const invitation = parsePairingLink(link);
  const localLink = encodePairingLink({ ...invitation, addresses: ["127.0.0.1:" + b.port] });
  const target = await client.request({ type: "PairPeer", link: localLink });
  const { peerId } = target;
  const enable = () => client.request({ type: "SetPeerEnabled", peerId, enabled: true });
  const grant = () => b.local.request({ type: "SetPeerGrant", peerId: source, enabled: true });
  const wait = (expected: Partial<PeerTarget>) =>
    vi.waitFor(() => expect(daemon.peers.status(peerId)).toMatchObject(expected), { timeout: 4000 });
  return { b, client, daemon, files, source, target, peerId, localLink, start, enable, grant, wait };
}

it("一份邀请关联两把密钥，两端默认关闭，只开出站不能派发，授权后退避重连", async () => {
  const { b, client, daemon, files, source, target, peerId, localLink, enable, grant, wait } = await paired();
  expect(target).toMatchObject({ state: "disabled", outboundEnabled: false });
  expect(await client.request({ type: "GetLanStatus" })).toMatchObject({ enabled: false });
  expect(await b.local.request({ type: "GetPeerIdentity" })).toMatchObject({ peerId });
  expect((await b.local.request({ type: "ListPeers" })).peers).toMatchObject([{ peerId: source, outboundEnabled: false }]);
  expect(await b.local.request({ type: "GetPeerGrant", peerId: source }))
    .toMatchObject({ enabled: false, policyRevision: 0 });
  await expect(client.request({ type: "PairPeer", link: localLink })).rejects.toMatchObject({ detail: { code: "PairingUsed" } });
  expect(readFileSync(files.peerTargets, "utf8")).not.toContain("secret");
  for (const file of [files.hostKey, files.peerClientKey, files.peerTargets]) expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(files.peerClientKey)).not.toEqual(readFileSync(files.hostKey));
  const updates: PeerTarget[] = [];
  client.on("peer", peer => updates.push(peer));
  await client.request({ type: "ListPeers", subscribe: true });
  await enable();
  await wait({ state: "error", error: "RemoteDelegationDisabled" });
  await expect(daemon.peers.request(peerId, { type: "ResolveDelegationTarget" }))
    .rejects.toMatchObject({ detail: { code: "RemoteDelegationDisabled" } });
  expect(await grant()).toMatchObject({ enabled: true, access: "full", policyRevision: 1 });
  await wait({ state: "online", features: peerFeatures });
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ peerId, state: "online" }));
  const { clients } = await b.local.request({ type: "ListTrustedClients" });
  await b.local.request({ type: "RevokeTrustedClient", clientId: clients[0]!.clientId });
  await wait({ state: "offline" });
  await expect(b.local.request({ type: "GetPeerGrant", peerId: source })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  await wait({ error: "PeerIdentityMismatch" });
  await client.request({ type: "ForgetPeer", peerId });
  expect((await client.request({ type: "ListPeers" })).peers).toEqual([]);
});

it("并发请求和推送共用一条认证连接，按请求复核机器和项目权限，禁用即断开", async () => {
  const { b, daemon, source, peerId, enable, grant, wait } = await paired();
  await grant();
  const track = vi.spyOn(b.daemon.peers.lan, "track");
  const seen = vi.fn();
  b.daemon.peers.handleRequest = async (caller, { command }, _, sink) => {
    seen(caller);
    if (command.type === "WatchRemoteDelegation") {
      sink.send({ type: "PeerStreamData", streamId: "stream", event: {
        type: "RemoteTreeChanged", key: command.key, changeSeq: 1,
      } });
      return { type: "Subscribed", streamId: "stream" };
    }
    return { type: "ResolvedTarget", targets: [] };
  };
  await enable();
  await wait({ state: "online" });
  const call = (command: Command) => daemon.peers.request(peerId, command);
  const resolve = { type: "ResolveDelegationTarget", projectId: b.home } as const;
  const fetching = { ...resolve, base: { type: "Branch", value: "main" }, fetch: true } as const;
  const frame = once(daemon.peers, "stream");
  await Promise.all([call(resolve), call(fetching), call({
    type: "WatchRemoteDelegation", key: { parentSessionId: "parent", delegationId: "one" }, afterRevision: 0,
  })]);
  expect(await frame).toMatchObject([peerId, { type: "PeerStreamData", streamId: "stream" }]);
  expect(track).toHaveBeenCalledTimes(1);
  expect(seen).toHaveBeenCalledTimes(3);
  for (const command of [
    { type: "ListTrustedClients" }, { type: "SetPeerGrant", peerId: source, enabled: true },
    { type: "GetPeerIdentity" }, { type: "CreatePairingOffer" }, { type: "UpdateRuntime", runtimeId: "x" },
    { type: "ListSessions" }, { type: "ListPeers" }, { type: "ForgetPeer", peerId: source },
  ] as const) await expect(call(command)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  expect(seen).toHaveBeenCalledTimes(3);
  const set = { type: "SetPeerGrant", peerId: source } as const;
  expect(await b.local.request({ ...set, access: "collaborate",
    projectOverrides: [{ projectId: b.home, access: "read-only" }] })).toMatchObject({ policyRevision: 2, enabled: true });
  await call(resolve);
  expect(seen).toHaveBeenLastCalledWith({ sourcePeerId: source, access: "read-only", agentApproval: true });
  await expect(call(fetching)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  writePrivateJson(b.files.config, { projects: [{ id: b.home, path: tempHome() }] });
  await expect(call(resolve)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  await expect(b.local.request({ ...set, projectOverrides: [{ projectId: "unknown", access: "full" }] }))
    .rejects.toMatchObject({ detail: { code: "NotFound" } });
  expect(await b.local.request({ ...set, projectOverrides: [] }))
    .toMatchObject({ policyRevision: 3, access: "collaborate", projectOverrides: [] });
  await call(fetching);
  expect(seen).toHaveBeenLastCalledWith({ sourcePeerId: source, access: "collaborate", agentApproval: true });
  await b.local.request({ ...set, enabled: false });
  await wait({ state: "offline" });
  await expect(call(resolve)).rejects.toMatchObject({ detail: { code: "TargetOffline" } });
});

it("关闭出站或删除入站绑定会断开通道，保留用户配对", async () => {
  const { b, client, daemon, source, peerId, enable, grant, wait } = await paired();
  await grant();
  await enable();
  await wait({ state: "online" });
  const stopped = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  b.daemon.peers.handleRequest = async (_caller, _request, signal) => {
    started.resolve();
    await once(signal, "abort");
    stopped.resolve();
    return { type: "ResolvedTarget", targets: [] };
  };
  const pending = expect(daemon.peers.request(peerId, { type: "ResolveDelegationTarget" })).rejects
    .toMatchObject({ detail: { code: "TargetOffline" } });
  await started.promise;
  await client.request({ type: "SetPeerEnabled", peerId, enabled: false });
  await Promise.all([pending, stopped.promise]);
  await wait({ state: "disabled", outboundEnabled: false });
  await enable();
  await wait({ state: "online" });
  await b.local.request({ type: "ForgetPeer", peerId: source });
  await wait({ state: "offline" });
  expect((await b.local.request({ type: "ListPeers" })).peers).toEqual([]);
  expect((await b.local.request({ type: "ListTrustedClients" })).clients).toHaveLength(1);
});

it("端口变化后按固定公钥重新登记，重启恢复出站，忘记目标断开连接", async () => {
  const { b, client, daemon, source, peerId, enable, grant, wait, start } = await paired();
  await grant();
  await enable();
  await wait({ state: "online" });
  await b.daemon.close();
  await wait({ state: "offline" });
  const restarted = await b.start(0);
  const { port } = restarted.daemon.peers.lan.config;
  expect(port).not.toBe(b.port);
  const { clients } = await restarted.local.request({ type: "ListTrustedClients" });
  const register = { type: "RegisterPeerTarget" as const, deviceId: device.id, name: device.name,
    addresses: ["127.0.0.1:" + port] as [string], pairedClientId: clients[0]!.clientId };
  const wrong = key().id;
  await client.request({ ...register, peerId: wrong });
  await client.request({ type: "SetPeerEnabled", peerId: wrong, enabled: true });
  await vi.waitFor(() => expect(daemon.peers.status(wrong)?.error).toBe("PeerIdentityMismatch"));
  await client.request({ type: "ForgetPeer", peerId: wrong });
  await client.request({ ...register, peerId });
  await wait({ state: "online" });
  await daemon.close();
  const a = await start();
  await vi.waitFor(() => expect(a.daemon.peers.status(peerId)?.state).toBe("online"));
  expect((await a.client.request({ type: "GetPeerIdentity" })).peerId).toBe(source);
  await a.client.request({ type: "ForgetPeer", peerId });
  expect(a.daemon.peers.status(peerId)).toBeUndefined();
  await expect(a.daemon.peers.request(peerId, { type: "ResolveDelegationTarget" }))
    .rejects.toMatchObject({ detail: { code: "RemoteDelegationDisabled" } });
});

it("旧 v4 daemon 没有协商能力，连接池报告 PeerUnsupported 且不试发业务", async () => {
  const { local, daemon } = await launchLan();
  const old = key();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  onTestFinished(() => { server.close(); });
  const frames = vi.fn();
  server.on("connection", ws => {
    const channel = new SecureChannel({
      send: bytes => ws.send(bytes),
      onMessage(receive) {
        ws.on("message", receive);
        return () => ws.off("message", receive);
      },
    }, {
      role: "host", staticSecretKey: old.secretKey, name: "old", deviceId: "old",
      isTrusted: () => true, onReady() {}, onError: () => ws.terminate(),
      onFrame(bytes) {
        frames(decodeFrame(bytes));
        channel.sendFrame(Buffer.from(JSON.stringify({ type: "Welcome", version: 4, versions: PROTOCOL_VERSIONS })));
      },
    });
    channel.start();
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  await local.request({ type: "RegisterPeerTarget", peerId: old.id, deviceId: "old", name: "old",
    pairedClientId: "old", addresses: ["127.0.0.1:" + address.port] });
  await local.request({ type: "SetPeerEnabled", peerId: old.id, enabled: true });
  await vi.waitFor(() => expect(daemon.peers.status(old.id)?.error).toBe("PeerUnsupported"));
  await expect(daemon.peers.request(old.id, { type: "ResolveDelegationTarget" }))
    .rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  expect(frames).toHaveBeenCalledTimes(1);
  expect(frames).toHaveBeenCalledWith(expect.objectContaining({ type: "Hello", features: peerFeatures }));
});
