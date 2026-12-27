import { once } from "node:events";
import { networkInterfaces } from "node:os";
import type { HostRoutes, SetRelay } from "@tenonade/protocol";
import { generateKeyPair, parsePairingLink } from "@tenonade/protocol/connection";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { paths, setLan } from "../src/paths.js";
import { clientFeatures } from "../src/peers/features.js";
import { FakeRuntime } from "./fake-runtime.js";
import { logRecords, tempHome } from "./helpers.js";
import { secureClient } from "./secure-client.js";
import { launch as launchLocal, phone, sparePort } from "./socket.js";

vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), networkInterfaces: vi.fn() }));

const accessToken = "test-access-token-0123456789abcdef";
// 没有服务在监听，设置照样生效。
const relayUrl = "ws://127.0.0.1:1";
const features = { ...clientFeatures, heartbeat: true, hostRoutes: true };

function network(...addresses: string[]) {
  const item = { netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null };
  vi.mocked(networkInterfaces).mockReturnValue({
    lo0: [{ ...item, address: "127.0.0.1", family: "IPv4", internal: true }],
    en0: [{ ...item, address: "fe80::1", family: "IPv6", scopeid: 1, internal: false },
      ...addresses.map(address => ({ ...item, address, family: "IPv4" as const, internal: false }))],
  });
}

beforeEach(() => network("192.168.1.8", "100.101.102.103"));

async function launch() {
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true);
  const daemon = await startDaemon({ home, drivers: [new FakeRuntime()], lanBind: { host: "127.0.0.1", port: 0 } });
  onTestFinished(() => daemon.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { lan } = daemon.peers;
  const { secretKey } = generateKeyPair();
  const pair = async () => parsePairingLink((await local.request({ type: "CreatePairingOffer" })).link);
  let paired = false;
  async function connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${lan.config.port}`);
    onTestFinished(() => ws.terminate());
    await once(ws, "open");
    const target = paired ? { trustedHost: { deviceId: lan.device.id, publicKey: (await pair()).publicKey } }
      : { pairingLink: (await local.request({ type: "CreatePairingOffer" })).link };
    paired = true;
    const client = await secureClient(ws, lan.device, target, secretKey);
    await client.hello(features);
    /** 推送排在回应前面，紧接着收到 Pong 说明没有推送。 */
    async function quiet() {
      client.send({ type: "Ping" });
      expect(await client.next()).toEqual({ type: "Pong" });
    }
    return { ...client, quiet };
  }
  const setRelay = (change: Omit<SetRelay, "type">) => local.request({ type: "SetRelay", ...change });
  return { home, local, lan, pair, connect, setRelay };
}

const at = (port: number, ...hosts: string[]): HostRoutes => ({ type: "HostRoutes", addresses: hosts.map(host => `${host}:${port}`) });

it("Welcome 之后立即收到与邀请相同的地址和 relay，routeId 不进日志", async () => {
  const { home, local, lan, pair, connect, setRelay } = await launch();
  await local.request({ type: "SetTestLogging", enabled: true });
  const first = await connect();
  expect(await first.next()).toEqual(at(lan.config.port, "192.168.1.8", "100.101.102.103"));

  await setRelay({ enabled: true, url: relayUrl, accessToken });
  const { addresses, relay } = await pair();
  const expected = { type: "HostRoutes", addresses, relay };
  expect(relay).toMatchObject({ url: relayUrl });
  expect(await first.next()).toEqual(expected);
  expect(await (await connect()).next()).toEqual(expected);
  await vi.waitUntil(() => logRecords(home, "test").some(row => row.type === "HostRoutes"));
  for (const kind of ["daily", "test"] as const) expect(JSON.stringify(logRecords(home, kind))).not.toContain(relay!.routeId);
});

it("只改变地址归属时仍会推送，关闭监听时清除 Tailscale 地址", async () => {
  const { local, lan, connect } = await launch();
  const client = await connect();
  const original = await client.next();
  const interfaces = networkInterfaces();
  interfaces.tailscale0 = interfaces.en0!.splice(-1);
  const tailscaleAddress = "100.101.102.103:" + lan.config.port;
  expect(await local.request({ type: "GetLanStatus" })).toMatchObject({ tailscaleAddress });
  expect(await client.next()).toEqual({ ...original, tailscaleAddress });
  network("192.168.1.8", "100.101.102.103");
  vi.advanceTimersByTime(30_000);
  expect(await client.next()).toEqual(original);
  vi.mocked(networkInterfaces).mockReturnValue(interfaces);
  vi.advanceTimersByTime(30_000);
  expect(await client.next()).toEqual({ ...original, tailscaleAddress });
  expect(await local.request({ type: "SetLanEnabled", enabled: false })).not.toHaveProperty("tailscaleAddress");
  expect(await client.next()).toEqual(at(lan.config.port));
});

it("relay 开关和换地址时发送，重复设置和停下重试时不发", async () => {
  const { lan, connect, setRelay } = await launch();
  const client = await connect();
  const direct = at(lan.config.port, "192.168.1.8", "100.101.102.103");
  expect(await client.next()).toEqual(direct);
  await setRelay({ enabled: true, url: relayUrl, accessToken });
  const { routeId } = lan.routes.relay!;
  expect(await client.next()).toEqual({ ...direct, relay: { url: relayUrl, routeId } });
  await setRelay({ enabled: true });
  await setRelay({ enabled: true, accessToken });
  await client.quiet();
  await setRelay({ enabled: true, url: "ws://127.0.0.1:2", accessToken });
  const nextRoute = lan.routes.relay!.routeId;
  expect(nextRoute).not.toBe(routeId);
  expect(await client.next()).toEqual({ ...direct, relay: { url: "ws://127.0.0.1:2", routeId: nextRoute } });
  await setRelay({ enabled: false });
  expect(await client.next()).toEqual(direct);
});

it("换端口和关闭局域网时，直连的客户端在断开前收到新内容", async () => {
  const { local, lan, connect } = await launch();
  const client = await connect();
  await client.next();
  const port = await sparePort();
  await local.request({ type: "SetLanEnabled", enabled: true, port });
  expect(await client.next()).toEqual(at(port, "192.168.1.8", "100.101.102.103"));
  await client.closed;

  const again = await connect();
  expect(await again.next()).toEqual(at(port, "192.168.1.8", "100.101.102.103"));
  await local.request({ type: "SetLanEnabled", enabled: true });
  await again.quiet();
  await local.request({ type: "SetLanEnabled", enabled: false });
  expect(await again.next()).toEqual(at(port));
  await again.closed;
  expect(lan.config.enabled).toBe(false);
});

it("网卡地址变化后在下次检查时发送，只换顺序或多出代理网卡时不发，没有客户端时不检查", async () => {
  const { lan, connect } = await launch();
  const { port } = lan.config;
  expect(vi.getTimerCount()).toBe(0);
  const client = await connect();
  await client.next();
  expect(vi.getTimerCount()).toBe(1);

  network("100.101.102.103", "192.168.1.8", "198.18.0.1", "198.19.255.1");
  vi.advanceTimersByTime(30_000);
  await client.quiet();
  network("10.0.0.5");
  await client.quiet();
  vi.advanceTimersByTime(30_000);
  expect(await client.next()).toEqual(at(port, "10.0.0.5"));
  vi.advanceTimersByTime(30_000);
  await client.quiet();
  network();
  vi.advanceTimersByTime(30_000);
  expect(await client.next()).toEqual(at(port));

  client.close();
  await client.closed;
  await vi.waitUntil(() => vi.getTimerCount() === 0);
});

it("本机 socket 和 MCP 连接不开放", async () => {
  const { files, client, create, daemon } = await launchLocal();
  const { id: sessionId } = await create();
  const connections = await Promise.all([undefined, { sessionId }].map(mcp => phone(files.socket, features, mcp)));
  await client.request({ type: "SetRelay", enabled: true, url: relayUrl, accessToken });
  for (const { features, call, frames } of connections) {
    expect(features.hostRoutes).toBe(false);
    await call({ type: "ListSessions" });
    expect(frames.map(frame => frame.type)).toEqual(["Welcome", "Response"]);
  }
  expect(daemon.peers.listenerCount("routes")).toBe(0);
});
