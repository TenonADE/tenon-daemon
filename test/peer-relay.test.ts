import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Delegation, HostRoutes, Message, PeerTarget, RegisterPeerTarget } from "@tenonade/protocol";
import { PROTOCOL_VERSIONS } from "@tenonade/protocol";
import { generateKeyPair, parsePairingLink, SecureChannel } from "@tenonade/protocol/connection";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { Client } from "../src/api/client.js";
import { decodeFrame } from "../src/api/frames.js";
import { paths, writePrivateJson } from "../src/paths.js";
import { clientFeatures, peerFeatures } from "../src/peers/features.js";
import { taskText } from "./fixtures/task.js";
import { logRecords, tempHome } from "./helpers.js";
import { accessToken, relayBuilt, startRealRelay } from "./real-relay.js";
import { launch, phone, sparePort, subscribe } from "./socket.js";

const until = <T>(check: () => T | Promise<T>, timeout = 10_000) => vi.waitFor(check, { timeout, interval: 20 });
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const relay = { url: "ws://127.0.0.1:1", routeId: "rt-botitheiydra4nmbie6j2ao3hutvqcanqyics3kivqxe6by7k4eq" };

/** speed 把 15 秒及以上的计时加快这么多倍，只用于心跳。 */
async function startProcess(home: string, { old = false, speed = 1 } = {}) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--experimental-transform-types", "--input-type=module", "-e", `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL?.endsWith(".ts") && specifier.startsWith(".")) specifier = specifier.replace(/\\.js$/, ".ts");
      return next(specifier, context);
    } });
    for (const name of ["setTimeout", "setInterval"]) {
      const original = globalThis[name];
      globalThis[name] = (run, ms, ...args) => original(run, ms >= 15000 ? ms / ${speed} : ms, ...args);
    }
    await import("./test/peer-daemon.ts");
  `], { env: { ...process.env, TENON_HOME: home, TEST_OLD: old ? "1" : "" }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  onTestFinished(async () => {
    child.kill("SIGCONT");
    child.kill();
    await exited;
  });
  await once(child, "message");
  const client = await Client.connect(paths(home).socket);
  onTestFinished(() => client.close());
  /** hold 让之后的受理停在打开原生会话这一步，release 放行。返回停住的数量和收到的各轮输入。 */
  async function control(message: "hold" | "release" | "status") {
    child.send(message);
    const [{ opening, turns }] = await once(child, "message") as [{ opening: number; turns: string[] }];
    return { opening, turns: turns.map(taskText) };
  }
  const accepting = () => until(async () => expect((await control("status")).opening).toBe(1));
  /** 每次连上走的途径。 */
  const routes = () => logRecords(home, "daily").filter(row => row.msg === "Peer connected")
    .map(row => (row.switched ? "switch:" : "connect:") + (row.relay ? "relay" : "direct"));
  return { home, client, child, control, accepting, routes };
}

async function setup({ oldA = false, oldB = false, speed = 1, viaRelay = true, lan = false } = {}) {
  const [homeA, homeB] = [tempHome(), tempHome()];
  const [repo, clone] = [join(homeA, "repo"), join(homeB, "clone")];
  git(homeA, "init", "-b", "main", repo);
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "test");
  git(homeB, "clone", "--no-local", repo, clone);
  writePrivateJson(paths(homeA).config, { projects: [{ id: "a", path: repo }], instructions: { base: false } });
  writePrivateJson(paths(homeB).config, { projects: [{ id: "b", path: clone }], instructions: { base: false } });
  const [server, a, b] = await Promise.all([startRealRelay(), startProcess(homeA, { old: oldA, speed }), startProcess(homeB, { old: oldB })]);
  const listen = async (enabled: boolean) => {
    const port = enabled ? await sparePort() : undefined;
    await b.client.request({ type: "SetLanEnabled", enabled, port });
    return port;
  };
  if (viaRelay) {
    await b.client.request({ type: "SetRelay", enabled: true, url: server.url, accessToken });
    await until(async () => expect((await b.client.request({ type: "GetRelayStatus" })).state).toBe("online"));
  }
  if (lan) await listen(true);

  const states: PeerTarget["state"][] = [];
  a.client.on("peer", peer => states.push(peer.state));
  await a.client.request({ type: "ListPeers", subscribe: true });
  const { link } = await b.client.request({ type: "CreatePairingOffer" });
  const { peerId } = await a.client.request({ type: "PairPeer", link });
  const online = () => until(async () => expect((await a.client.request({ type: "ListPeers" })).peers[0]?.state).toBe("online"));
  await online();
  const saved = () => JSON.parse(readFileSync(paths(homeA).peerTargets, "utf8"))[0] as RegisterPeerTarget;

  const { runtimes: [local] } = await a.client.request({ type: "ListRuntimes" });
  const { runtimes: [remote] } = await b.client.request({ type: "ListRuntimes" });
  const { id: sessionId } = await a.client.request({ type: "CreateSession", runtimeId: local!.id, projectId: "a", config: { permissionMode: "auto" } });
  // 记下 A 的卡片经过的每个状态，中途误报也能看到。
  const cards = new Map<string, Delegation[]>();
  const events = await subscribe(a.client, sessionId, 0);
  events.credit(10_000);
  void (async () => {
    for (;;) {
      const event = await events.event();
      if ("item" in event && event.item.type === "delegation") {
        const { delegation } = event.item;
        cards.set(delegation.id, [...cards.get(delegation.id) ?? [], delegation]);
      }
    }
  })().catch(() => {});
  const delegate = (delegationId: string, task: string) => a.client.request({ type: "Delegate", sessionId, delegationId, task,
    targetPeerId: peerId, targetRuntimeId: remote!.id, projectId: "b", canDelegate: false, notification: "after_turn" });
  const seen = (id: string) => (cards.get(id) ?? []).map(card => card.state);
  const reach = (id: string, state: Delegation["state"]) => until(() => {
    const card = cards.get(id)?.at(-1);
    expect(card?.state).toBe(state);
    return card!;
  });
  /** 让 B 上停在 wait 的任务结束，A 收齐这一轮的回执。 */
  async function finish(id: string, text: string) {
    const { childSessionId } = await reach(id, "running");
    const turnId = await until(async () => {
      const turn = (await b.client.request({ type: "GetSnapshot", sessionId: childSessionId! })).entities.find(item => item.type === "Turn");
      return turn!.id;
    });
    await b.client.request({ type: "SteerTurn", sessionId: childSessionId!, turnId, text });
    expect((await reach(id, "completed")).revision).toBe(1);
  }
  return { server, a, b, peerId, link, states, saved, online, listen, delegate, seen, reach, finish };
}

describe.skipIf(!relayBuilt)("两个 daemon 进程和真实 relay", () => {
  it("只有 relay 时配对并交办，切到直连再回到 relay，在途的交办不丢、不重复、不误报", async () => {
    const { a, b, link, server, states, saved, online, listen, delegate, seen, reach, finish } = await setup();
    const { relay: route } = parsePairingLink(link);
    expect(saved()).toMatchObject({ addresses: [], relay: route });
    expect(a.routes()).toEqual(["connect:relay"]);
    await delegate("relay", "hello");
    await reach("relay", "completed");

    // 切换时一个在运行，一个的受理请求还没得到答复。
    await delegate("running", "wait");
    await reach("running", "running");
    await b.control("hold");
    const accepting = delegate("accepting", "wait");
    await b.accepting();
    expect(seen("accepting")).toEqual(["queued"]);
    states.length = 0;
    const port = await listen(true);
    await until(() => expect(a.routes()).toEqual(["connect:relay", "switch:direct"]));
    expect(saved().addresses.every(address => address.endsWith(":" + port))).toBe(true);
    const closed = () => logRecords(b.home, "daily").filter(row => row.msg === "Relay client disconnected").length;
    const before = closed();
    await b.control("release");
    expect((await accepting).childSessionId).toBeTruthy();
    // 受理得到答复后，换下的 relay 连接才关闭。
    await until(() => expect(closed()).toBe(before + 1));
    await finish("running", "one");
    await finish("accepting", "two");
    expect(states).not.toContain("offline");
    for (const id of ["running", "accepting"]) expect(seen(id)).not.toContain("unknown");

    // 直连真的断开：在途的先显示 unknown，经 relay 连上后核对回来。
    await delegate("running-2", "wait");
    await reach("running-2", "running");
    await b.control("hold");
    const interrupted = delegate("accepting-2", "wait");
    await b.accepting();
    await listen(false);
    expect((await interrupted).state).toBe("unknown");
    await until(() => expect(a.routes().at(-1)).toBe("connect:relay"));
    await online();
    await b.control("release");
    await finish("running-2", "three");
    await finish("accepting-2", "four");
    for (const id of ["running-2", "accepting-2"]) expect(seen(id)).not.toContain("failed");

    expect((await b.control("status")).turns.toSorted()).toEqual(["hello", "wait", "wait", "wait", "wait"]);
    // 每份回执只唤醒上级一次。
    const receipts = async () => (await a.control("status")).turns.join("\n");
    await until(async () => expect(await receipts()).toContain("four"));
    for (const text of ["one", "two", "three", "four"]) expect((await receipts()).split(text)).toHaveLength(2);
    for (const { home } of [a, b]) {
      expect(JSON.stringify([...logRecords(home, "daily"), ...logRecords(home, "test")])).not.toContain(route!.routeId);
    }
    expect(server.logs()).not.toContain(route!.routeId);
  }, 40_000);

  it.each(["原连接", "新连接"])("切到直连后%s断开，还在等受理答复的交办照常完成，不误报也不重发", async lost => {
    const { a, b, listen, delegate, seen, finish } = await setup();
    await b.control("hold");
    const accepting = delegate("d", "wait");
    await b.accepting();
    await listen(true);
    await until(() => expect(a.routes()).toEqual(["connect:relay", "switch:direct"]));
    if (lost === "原连接") {
      await b.client.request({ type: "SetRelay", enabled: false });
      await accepting;
    } else {
      await listen(true);
      await until(() => expect(a.routes().length).toBeGreaterThan(2));
    }
    await b.control("release");
    await accepting;
    await finish("d", "done");
    expect(seen("d")).not.toContain("failed");
    expect((await b.control("status")).turns).toEqual(["wait"]);
  }, 30_000);

  it("B 的端口和 relay 变化后，A 自动保存并连上", async () => {
    const { a, b, saved, online, listen, delegate, reach } = await setup({ lan: true });
    await until(() => expect(a.routes().at(-1)).toMatch(/direct$/));
    const port = await listen(true);
    await until(() => expect(saved().addresses.some(address => address.endsWith(":" + port))).toBe(true));
    await b.client.request({ type: "SetRelay", enabled: false });
    await until(() => expect(a.routes().at(-1)).toBe("connect:direct"));
    await online();
    await until(() => expect(saved()).not.toHaveProperty("relay"));
    // 连上新端口后，不再保留旧端口。
    expect(saved().addresses.every(address => address.endsWith(":" + port))).toBe(true);
    await delegate("direct", "hello");
    await reach("direct", "completed");
  }, 30_000);

  it("经 relay 时对方失联，心跳到期后发现，对方正常时不误断", async () => {
    // 45 秒缩成 2.25 秒。
    const { a, b, states, online } = await setup({ speed: 20 });
    states.length = 0;
    await new Promise(resolve => setTimeout(resolve, 3500));
    expect(states).toEqual([]);
    b.child.kill("SIGSTOP");
    const start = performance.now();
    await until(() => expect(states[0]).toBe("offline"));
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThan(1000);
    expect(elapsed).toBeLessThan(3500);
    b.child.kill("SIGCONT");
    await online();
    await until(() => expect(a.routes()).toEqual(["connect:relay", "connect:relay"]));
  }, 40_000);

  it("A 新 B 旧：经 relay 照常交办，地址变化不推送，重新登记后切到直连，静默时不误断", async () => {
    const { a, saved, states, listen, delegate, reach } = await setup({ oldB: true, speed: 20 });
    const { peers: [peer] } = await a.client.request({ type: "ListPeers" });
    expect(peer!.features).toMatchObject({ hostRoutes: false, heartbeat: false, remoteDelegation: true });
    const before = saved();
    const port = await listen(true);
    states.length = 0;
    await new Promise(resolve => setTimeout(resolve, 3000));
    expect(saved()).toEqual(before);
    expect(states).toEqual([]);
    await delegate("relay", "hello");
    await reach("relay", "completed");
    const { type, peerId, deviceId, name, relay, pairedClientId } = before;
    await a.client.request({ type, peerId, deviceId, name, relay, pairedClientId, addresses: ["127.0.0.1:" + port] });
    await until(() => expect(a.routes()).toEqual(["connect:relay", "switch:direct"]));
    await delegate("direct", "hello");
    await reach("direct", "completed");
  }, 30_000);

  it("A 旧 B 新：直连照常交办，B 不推送地址", async () => {
    const { a, b, saved, states, delegate, reach } = await setup({ oldA: true, viaRelay: false, lan: true });
    const { peers: [peer] } = await a.client.request({ type: "ListPeers" });
    expect(peer!.features).toMatchObject({ hostRoutes: false, heartbeat: false, remoteDelegation: true });
    const before = saved();
    states.length = 0;
    await b.client.request({ type: "SetRelay", enabled: true, url: relay.url, accessToken });
    await delegate("direct", "hello");
    await reach("direct", "completed");
    expect(saved()).toEqual(before);
    expect(states).toEqual([]);
  }, 30_000);
});

/** 只会握手的主机，由用例决定协商结果和推送内容。 */
async function fakeHost(features = peerFeatures) {
  const { secretKey, publicKey } = generateKeyPair();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  onTestFinished(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  const received: Message["type"][] = [];
  let send!: (message: object) => void;
  let connections = 0;
  server.on("connection", ws => {
    connections++;
    const channel = new SecureChannel({
      send: bytes => ws.send(bytes),
      onMessage(receive) {
        ws.on("message", receive);
        return () => ws.off("message", receive);
      },
    }, {
      role: "host", staticSecretKey: secretKey, name: "Lab", deviceId: "lab", isTrusted: () => true, onReady() {},
      onError: () => ws.terminate(),
      onFrame(bytes) {
        const message = decodeFrame(bytes)!;
        received.push(message.type);
        if (message.type === "Hello") send({ type: "Welcome", version: 4, versions: PROTOCOL_VERSIONS, features });
      },
    });
    send = message => channel.sendFrame(Buffer.from(JSON.stringify(message)));
    ws.once("close", () => channel.close());
    channel.start();
  });
  const address = `127.0.0.1:${(server.address() as { port: number }).port}`;
  const command: RegisterPeerTarget = { type: "RegisterPeerTarget", peerId: Buffer.from(publicKey).toString("base64url"),
    deviceId: "lab", name: "Lab", addresses: [address], pairedClientId: "desktop" };
  return { address, command, received, send: (message: object) => send(message), connections: () => connections };
}

async function registered(features = peerFeatures) {
  const host = await fakeHost(features);
  const a = await launch();
  const saved = () => JSON.parse(readFileSync(a.files.peerTargets, "utf8"))[0];
  const state = (expected: string) => until(() => expect(a.daemon.peers.status(host.command.peerId)?.state).toBe(expected));
  await a.client.request(host.command);
  await state("online");
  return { ...a, host, saved, state };
}

it("推送的地址去重后整体替换，保留正在用的地址，不合格或全空时不动，连接和其他设置不变", async () => {
  const { host, saved, daemon } = await registered();
  const { address, command } = host;
  const push = (routes: Omit<HostRoutes, "type">) => host.send({ type: "HostRoutes", ...routes });
  push({ addresses: ["192.0.2.1:1", "192.0.2.1:1"], relay });
  const expected = { ...command, addresses: [address, "192.0.2.1:1"], relay, outboundEnabled: true };
  await until(() => expect(saved()).toEqual(expected));
  push({ addresses: [] });
  push({ addresses: ["not an address"], relay });
  push({ addresses: ["192.0.2.3:1"], relay: { ...relay, url: "ws://relay.example.com" } });
  push({ addresses: ["192.0.2.2:1"] });
  await until(() => expect(saved()).toEqual({ ...command, addresses: [address, "192.0.2.2:1"], outboundEnabled: true }));
  expect(host.connections()).toBe(1);
  expect(daemon.peers.status(command.peerId)?.state).toBe("online");
});

it("重新登记时内容没变不重连，没协商 peerRelay 的只换地址，协商了就整体替换", async () => {
  const { host, saved, client, files } = await registered();
  const { address, command } = host;
  await client.request(command);
  await client.request({ ...command, relay });
  expect(saved()).toMatchObject({ addresses: [address], relay });

  const old = await phone(files.socket, { ...clientFeatures, peerRelay: false });
  expect(old.features.peerRelay).toBe(false);
  await old.call({ ...command, addresses: [address, "192.0.2.1:1"] });
  expect(saved()).toMatchObject({ addresses: [address, "192.0.2.1:1"], relay });
  for (const change of [{ relay }, { addresses: [], relay }]) {
    await expect(old.call({ ...command, ...change })).rejects.toThrow("PeerUnsupported");
  }
  await client.request(command);
  expect(saved()).not.toHaveProperty("relay");
  expect(host.connections()).toBe(1);
});

it("本机 daemon 不支持 peerRelay 时，CLI 不发送带 relay 或没有地址的登记", async () => {
  const { client } = await launch();
  client.features = { ...client.features, peerRelay: false };
  const { command } = await fakeHost();
  for (const change of [{ relay }, { addresses: [], relay }]) {
    await expect(client.request({ ...command, ...change })).rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  }
  expect((await client.request(command)).type).toBe("PeerTarget");
});

it.each([{ type: "Pong" }, { type: "HostRoutes", addresses: ["192.0.2.1:1"] }])("没有协商时收到 $type 按错误断开", async message => {
  const { host, state, saved } = await registered({ ...peerFeatures, heartbeat: false, hostRoutes: false });
  host.send(message);
  await state("offline");
  expect(saved().addresses).toEqual([host.address]);
});

it.each([
  ["限流", (ws: { close(code: number): void }) => ws.close(1001), 429],
  ["版本不支持", (ws: { close(code: number): void }) => ws.close(4406), undefined],
])("relay 因%s拒绝后不按普通间隔重试，状态是离线而不是身份不符", async (_, answer, status) => {
  let attempts = 0;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, verifyClient: (_info, done) => {
    attempts++;
    done(!status, status);
  } });
  await once(server, "listening");
  onTestFinished(() => { server.close(); });
  server.on("connection", answer);
  const { client, daemon } = await launch();
  const { command } = await fakeHost();
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  await client.request({ ...command, addresses: [], relay: { ...relay, url } });
  await until(() => expect(daemon.peers.status(command.peerId)).toMatchObject({ state: "offline", error: "TargetOffline" }));
  await new Promise(resolve => setTimeout(resolve, 2500));
  // 429 时连业务入口都不拨。信令协议不支持时允许旧版 /client 接手一次。
  expect(attempts).toBe(status === 429 ? 1 : 2);
});

it("运行中强杀 daemon，同目录重启后重发 requestId 不会再次调用模型", async () => {
  const home = tempHome();
  writePrivateJson(paths(home).config, { projects: [{ id: "work", path: home }], instructions: { base: false } });
  const first = await startProcess(home);
  const { runtimes: [runtime] } = await first.client.request({ type: "ListRuntimes" });
  const { id: sessionId } = await first.client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime!.id });
  const command = { type: "SendTurn", sessionId, text: "wait" } as const;
  const turns = async (client: Client) => (await client.request({ type: "GetSnapshot", sessionId })).entities.filter(e => e.type === "Turn");
  const original = await first.client.request(command, "send-once");
  await until(async () => expect((await first.control("status")).turns).toEqual(["wait"]));
  expect(await turns(first.client)).toMatchObject([{ id: original.id, status: "running" }]);
  const exit = once(first.child, "exit");
  first.child.kill("SIGKILL");
  expect(await exit).toEqual([null, "SIGKILL"]);

  const second = await startProcess(home);
  expect(readFileSync(paths(home).pid, "utf8").split("\n")[0]).toBe(String(second.child.pid));
  const failed = [{ id: original.id, status: "failed", reason: "Daemon interrupted" }];
  expect(await turns(second.client)).toMatchObject(failed);
  expect(await second.client.request(command, "send-once")).toEqual(original);
  expect(await turns(second.client)).toMatchObject(failed);
  expect(await second.control("status")).toEqual({ opening: 0, turns: [] });
}, 15_000);
