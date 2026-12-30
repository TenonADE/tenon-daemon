import { once } from "node:events";
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import type { SetRelay } from "@tenonade/protocol";
import { generateKeyPair } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { paths, setLan } from "../src/paths.js";
import { clientFeatures } from "../src/peers/features.js";
import { fakeRelay } from "./fake-relay.js";
import { FakeRuntime } from "./fake-runtime.js";
import { logRecords, tempHome } from "./helpers.js";
import { accessToken } from "./real-relay.js";
import { secureClient } from "./secure-client.js";

const { PeerConnection } = vi.hoisted(() => ({ PeerConnection: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
// 只看传给原生库的参数，不真的协商。
vi.mock("node-datachannel", () => ({ PeerConnection, cleanup() {} }));

const resolveTo = (address: string) =>
  vi.mocked(lookup).mockImplementation((async () => [{ address, family: 4 }]) as unknown as typeof lookup);

it("用 relay 提供的公网地址做 STUN 并推送给手机，断线时保留，换 relay 或关闭后清掉", async () => {
  PeerConnection.mockImplementation(function () {
    return {
      onStateChange() {}, onGatheringStateChange() {}, onDataChannel() {}, close() {},
      setRemoteDescription() { throw new Error("Invalid offer"); },
    };
  });
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true);
  const daemon = await startDaemon({ home, drivers: [new FakeRuntime()], lanBind: { host: "127.0.0.1", port: 0 } });
  onTestFinished(() => daemon.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  await local.request({ type: "SetTestLogging", enabled: true });
  const set = (change: Omit<SetRelay, "type">) => local.request({ type: "SetRelay", ...change });
  const pair = async () => (await local.request({ type: "CreatePairingOffer" })).link;
  const { lan } = daemon.peers;
  const ws = new WebSocket(`ws://127.0.0.1:${lan.config.port}`);
  onTestFinished(() => ws.terminate());
  await once(ws, "open");
  const phone = await secureClient(ws, lan.device, { pairingLink: await pair() }, generateKeyPair().secretKey);
  await phone.hello({ ...clientFeatures, heartbeat: true, hostRoutes: true, directChannel: true });
  const pushed = async () => {
    const message = await phone.next();
    if (message.type !== "HostRoutes") throw new Error(`Unexpected ${message.type}`);
    return message.relay;
  };
  /** 推送排在回应前面，紧接着收到回应说明没有推送。 */
  async function stunServers() {
    expect(await phone.call({ type: "OpenDirectChannel", offer: "v=0" })).toMatchObject({ error: { code: "InvalidDirectOffer" } });
    return PeerConnection.mock.lastCall![1].iceServers;
  }
  const controls: WebSocket[] = [];
  const relay = await fakeRelay(control => { controls.push(control); });
  const connected = (count: number) => vi.waitFor(() => expect(controls).toHaveLength(count), 5000);
  /** 等 daemon 回应 ping，说明前面的消息都已处理。 */
  async function announce(...addresses: unknown[]) {
    const control = controls.at(-1)!;
    for (const address of addresses) control.send(JSON.stringify({ type: "publicAddress", address }));
    control.ping();
    await once(control, "pong");
  }
  expect(await pushed()).toBeUndefined();

  await set({ enabled: true, url: relay.url, accessToken });
  const { routeId } = lan.routes.relay!;
  const plain = { url: relay.url, routeId };
  expect(await pushed()).toEqual(plain);
  await connected(1);
  await announce("relay.example.com", "2001:db8::1", "203.0.113", ["203.0.113.10"], 1, null, undefined);
  resolveTo("203.0.113.99");
  expect(await stunServers()).toEqual([{ hostname: "127.0.0.1", port: 3478 }]);
  resolveTo("198.18.0.7");
  expect(await stunServers()).toEqual([]);

  await announce("203.0.113.10", "203.0.113.10");
  expect(await pushed()).toEqual({ ...plain, stunAddress: "203.0.113.10" });
  expect(await stunServers()).toEqual([{ hostname: "203.0.113.10", port: 3478 }]);
  expect(await pair()).not.toContain("203.0.113.10");
  expect(readFileSync(files.config, "utf8")).not.toContain("203.0.113.10");

  controls[0]!.terminate();
  await connected(2);
  expect(await stunServers()).toEqual([{ hostname: "203.0.113.10", port: 3478 }]);
  await announce("203.0.113.20");
  expect(await pushed()).toEqual({ ...plain, stunAddress: "203.0.113.20" });
  expect(await stunServers()).toEqual([{ hostname: "203.0.113.20", port: 3478 }]);

  const other = await fakeRelay(control => { controls.push(control); });
  await set({ enabled: true, url: other.url, accessToken });
  const next = { url: other.url, routeId: lan.routes.relay!.routeId };
  expect(next.routeId).not.toBe(routeId);
  expect(await pushed()).toEqual(next);
  expect(await stunServers()).toEqual([]);
  await connected(3);
  await announce("203.0.113.30");
  expect(await pushed()).toEqual({ ...next, stunAddress: "203.0.113.30" });

  await set({ enabled: false });
  expect(await pushed()).toBeUndefined();
  await set({ enabled: true });
  expect(await pushed()).toEqual(next);
  expect(await stunServers()).toEqual([]);

  await vi.waitUntil(() => logRecords(home, "test").some(row => row.type === "HostRoutes"));
  for (const kind of ["daily", "test"] as const) expect(JSON.stringify(logRecords(home, kind))).not.toContain("203.0.113.");
});
