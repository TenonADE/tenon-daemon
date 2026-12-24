import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { Command, Message } from "@tenonade/protocol";
import { generateKeyPair, parsePairingLink } from "@tenonade/protocol/connection";
import type { DataChannel } from "node-datachannel";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { Client } from "../src/api/client.js";
import { DirectSocket } from "../src/api/direct.js";
import { startDaemon } from "../src/api/server.js";
import { addProject, paths, setLan } from "../src/paths.js";
import { clientFeatures } from "../src/peers/features.js";
import { createOffer } from "./direct-client.js";
import { FakeRuntime } from "./fake-runtime.js";
import { logRecords, request, tempHome } from "./helpers.js";
import { accessToken, openClient, relayBuilt, startRealRelay } from "./real-relay.js";
import { secureClient } from "./secure-client.js";

const features = { ...clientFeatures, heartbeat: true, directChannel: true };
type Phone = Awaited<ReturnType<typeof secureClient>>;

async function launch() {
  const home = tempHome();
  const files = paths(home);
  addProject(files.config, home);
  setLan(files.config, true);
  const daemon = await startDaemon({ home, drivers: [new FakeRuntime()], lanBind: { host: "127.0.0.1", port: 0 } });
  onTestFinished(() => daemon.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  const { lan } = daemon.peers;
  const { secretKey } = generateKeyPair();
  const pair = async () => (await local.request({ type: "CreatePairingOffer" })).link;
  const trustedHost = { deviceId: lan.device.id, publicKey: Buffer.from(lan.identity.peerId, "base64url") };
  let paired = false;

  /** 握手并完成 Hello。第一次用邀请配对，之后用同一把密钥。 */
  async function serve(socket: Parameters<typeof secureClient>[0], offered = features) {
    const client = await secureClient(socket, lan.device, paired ? { trustedHost } : { pairingLink: await pair() }, secretKey);
    paired = true;
    await client.hello(offered);
    return client;
  }
  async function lanClient(offered = features) {
    const ws = new WebSocket(`ws://127.0.0.1:${lan.config.port}`);
    onTestFinished(() => ws.terminate());
    await once(ws, "open");
    return serve(ws, offered);
  }
  const closedLogs = () => logRecords(home, "daily").filter(row => row.msg === "Direct channel closed").map(row => row.opened);
  return { home, daemon, local, lan, pair, serve, lanClient, trustedHost, secretKey, closedLogs };
}

async function negotiate(client: Phone, offer: string) {
  const reply = await client.call({ type: "OpenDirectChannel", offer });
  if (reply.type !== "Response" || reply.result.type !== "DirectChannelAnswer") throw new Error(JSON.stringify(reply));
  return reply.result.answer;
}

async function connect(client: Phone) {
  const { offer, accept } = await createOffer();
  return accept(await negotiate(client, offer));
}

const errorOf = (message: Message) => message.type === "Error" && message.error.type === "CommandError" ? message.error.code : message.type;
const loaded = () => (process.report.getReport() as unknown as { sharedObjects: string[] }).sharedObjects.some(path => path.includes("node_datachannel"));

it("有客户端协商才加载原生库，未协商能力、本机连接和无效的 offer 都被拒绝", async () => {
  const { local, lanClient } = await launch();
  const command: Command = { type: "OpenDirectChannel", offer: "v=0" };
  const old = await lanClient({ ...features, directChannel: false });
  expect(errorOf(await old.call(command))).toBe("PeerUnsupported");
  await expect(local.request(command)).rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  expect(loaded()).toBe(false);

  const client = await lanClient();
  expect(errorOf(await client.call(command))).toBe("InvalidDirectOffer");
  expect(loaded()).toBe(true);
  expect(await client.call({ type: "ListProjects" })).toMatchObject({ type: "Response" });
});

it.skipIf(!relayBuilt)("经 relay 协商后在 DataChannel 上重新握手，relay 断开后仍可用，撤销后断开", async () => {
  const relay = await startRealRelay();
  const { home, local, pair, serve, closedLogs } = await launch();
  await local.request({ type: "SetTestLogging", enabled: true });
  await local.request({ type: "SetRelay", enabled: true, url: relay.url, accessToken });
  await vi.waitFor(async () => expect(await local.request({ type: "GetRelayStatus" })).toMatchObject({ state: "online" }), 5000);
  const { relay: route } = parsePairingLink(await pair());
  const signaling = await serve(await openClient(route!.url, route!.routeId));

  const { offer, accept } = await createOffer();
  const answer = await negotiate(signaling, offer);
  const socket = await accept(answer);
  const phone = await serve(socket);
  phone.send({ type: "Ping" });
  expect(await phone.next()).toEqual({ type: "Pong" });

  const { runtimes } = await local.request({ type: "ListRuntimes" });
  const created = await phone.call({ type: "CreateSession", projectId: home, runtimeId: runtimes[0]!.id });
  if (created.type !== "Response" || created.result.type !== "Session") throw new Error("Expected session");
  const { id: sessionId } = created.result;
  const subscribed = await phone.call({ type: "Subscribe", sessionId, cursor: 0 });
  if (subscribed.type !== "Response" || subscribed.result.type !== "Subscribed") throw new Error("Expected subscription");
  phone.send({ type: "Credit", streamId: subscribed.result.streamId, credit: 100 });

  await relay.stop();
  await signaling.closed;
  // 约 0.9 MiB，接近一帧的上限。手机发出去，再从事件里收回来。
  const text = "大".repeat(300_000);
  phone.send(request({ type: "SendTurn", sessionId, text }));
  const events = [];
  while (events.at(-1)?.type !== "TurnEnded") {
    const frame = await phone.next();
    if (frame.type === "StreamData") events.push(frame.event);
    else expect(frame.type).toBe("Response");
  }
  expect(events.some(event => event.type === "ItemAdded" && event.item.type === "userMessage" && event.item.text === text)).toBe(true);

  // 在直连上也能再协商一条，例如换了网络。
  const next = await serve(await connect(phone));
  await local.request({ type: "RevokeTrustedClient", clientId: "desktop" });
  await Promise.all([phone.closed, next.closed]);
  await vi.waitFor(() => expect(closedLogs()).toEqual([true, true]));

  const log = JSON.stringify([...logRecords(home, "daily"), ...logRecords(home, "test")]);
  for (const sdp of [offer, answer]) {
    for (const line of sdp.split("\r\n").filter(item => /^a=(candidate|ice|fingerprint)/.test(item))) expect(log).not.toContain(line);
  }
}, 30_000);

it("answer 晚到 5 秒仍能接通，身份不受信时说明原因后断开", async () => {
  const { lanClient, lan, trustedHost } = await launch();
  const client = await lanClient();
  const { offer, accept } = await createOffer();
  const answer = await negotiate(client, offer);
  await delay(5000);
  await expect(secureClient(await accept(answer), lan.device, { trustedHost }, generateKeyPair().secretKey))
    .rejects.toMatchObject({ reason: "unknown_client" });
}, 20_000);

it("每个客户端只保留最新的一条协商，发起的连接断开时一起释放，已接通的不受影响", async () => {
  const { daemon, lanClient, serve, closedLogs } = await launch();
  const client = await lanClient();
  const first = await createOffer();
  await negotiate(client, first.offer);
  const second = await createOffer();
  const answer = await negotiate(client, second.offer);
  await vi.waitFor(() => expect(closedLogs()).toEqual([false]));
  const phone = await serve(await second.accept(answer));

  await negotiate(client, (await createOffer()).offer);
  client.close();
  await client.closed;
  await vi.waitFor(() => expect(closedLogs()).toEqual([false, false]));
  expect(await phone.call({ type: "ListProjects" })).toMatchObject({ type: "Response" });

  await daemon.close();
  await phone.closed;
  expect(closedLogs()).toEqual([false, false, true]);
});

it("30 秒没打开就释放，打开后 10 秒没完成握手就断开", async () => {
  const { lanClient, closedLogs } = await launch();
  const client = await lanClient({ ...features, heartbeat: false });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  await negotiate(client, (await createOffer()).offer);
  vi.advanceTimersByTime(29_999);
  await client.call({ type: "ListProjects" });
  expect(closedLogs()).toEqual([]);
  vi.advanceTimersByTime(1);
  await vi.waitUntil(() => closedLogs().length === 1, { interval: 0 });

  const socket = await connect(client);
  const closed = once(socket, "close");
  await vi.waitUntil(() => vi.getTimerCount() === 1, { interval: 0 });
  vi.advanceTimersByTime(10_000);
  await closed;
  await vi.waitUntil(() => closedLogs().length === 2, { interval: 0 });
  expect(closedLogs()).toEqual([false, true]);
});

it("缓冲到上限时暂停发送，降下来再继续，收到无效分片时断开", async () => {
  let buffered = 0;
  let low = () => {};
  let receive: (data: Buffer | string) => void = () => {};
  const sent: number[] = [];
  const channel = {
    setBufferedAmountLowThreshold() {}, bufferedAmount: () => buffered,
    onBufferedAmountLow(callback: () => void) { low = callback; },
    onMessage(callback: typeof receive) { receive = callback; },
    sendMessageBinary(data: Uint8Array) { buffered += data.length; sent.push(data.length); return true; },
  } as unknown as DataChannel;
  const close = vi.fn();
  const socket = new DirectSocket(channel, close);
  const done = vi.fn();
  socket.send(new Uint8Array(1024 * 1024), done);
  expect(buffered).toBe(256 * 1024);
  expect(Math.max(...sent)).toBe(16 * 1024);
  expect(done).not.toHaveBeenCalled();
  while (!done.mock.calls.length) {
    buffered = 0;
    low();
    expect(buffered).toBeLessThanOrEqual(256 * 1024);
  }
  expect(sent.reduce((sum, size) => sum + size - 1, 0)).toBe(1024 * 1024);

  receive(Buffer.from([2, 0]));
  receive("text");
  expect(close).toHaveBeenCalledTimes(2);
});
