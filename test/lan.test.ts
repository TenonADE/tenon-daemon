import { EventEmitter, on, once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { PROTOCOL_VERSIONS, type Command, type Message } from "@tenonade/protocol";
import { generateKeyPair, parsePairingLink, SecureChannel } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { Client } from "../src/api/client.js";
import { decodeFrame } from "../src/api/frames.js";
import { startDaemon } from "../src/api/server.js";
import { addProject, device, paths, setLan } from "../src/paths.js";
import { FakeRuntime } from "./fake-runtime.js";
import { request, tempHome } from "./helpers.js";

async function launchLan() {
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const { port } = address;
  probe.close();
  await once(probe, "close");
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true, port);
  addProject(files.config, home);
  const driver = new FakeRuntime();
  async function start() {
    const daemon = await startDaemon({ home, drivers: [driver] });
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
    async function hello() {
      send({ type: "Hello", versions: PROTOCOL_VERSIONS });
      expect(await next()).toMatchObject({ type: "Welcome", device, version: 3 });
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

it("受信远端同样需要 Hello，四种管理请求均拒绝，业务连接仍可用", async () => {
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
