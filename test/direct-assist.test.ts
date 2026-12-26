import { once } from "node:events";
import { readFileSync } from "node:fs";
import { generateKeyPair } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { paths, setLan } from "../src/paths.js";
import { clientFeatures } from "../src/peers/features.js";
import { createOffer } from "./direct-client.js";
import { FakeRuntime } from "./fake-runtime.js";
import { logRecords, tempHome } from "./helpers.js";
import { relayBuilt, startRealRelay } from "./real-relay.js";
import { secureClient } from "./secure-client.js";

const mobile = { ...clientFeatures, hostRoutes: true, directChannel: true, directAssist: true };

async function launch() {
  const relay = await startRealRelay(0, "", true);
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true);
  const start = async () => {
    const daemon = await startDaemon({
      home, drivers: [new FakeRuntime()], lanBind: { host: "127.0.0.1", port: 0 }, assistUrl: relay.url,
    });
    onTestFinished(() => daemon.close());
    const local = await Client.connect(files.socket);
    onTestFinished(() => local.close());
    return { daemon, local };
  };
  const { daemon, local } = await start();
  const { lan } = daemon.peers;
  const trustedHost = { deviceId: lan.device.id, publicKey: Buffer.from(lan.identity.peerId, "base64url") };
  const { secretKey } = generateKeyPair();
  async function socket(url: string, protocols?: string[]) {
    const ws = new WebSocket(url, protocols);
    onTestFinished(() => ws.terminate());
    await once(ws, "open");
    return ws;
  }
  const offer = async () => (await local.request({ type: "CreatePairingOffer" })).link;
  async function pair(id = "desktop", key = secretKey, features = mobile) {
    const ws = await socket("ws://127.0.0.1:" + lan.config.port);
    const phone = await secureClient(ws, lan.device, { pairingLink: await offer() }, key, id);
    await phone.hello(features);
    const routes = await phone.next();
    if (routes.type !== "HostRoutes") throw new Error("Expected routes");
    return { phone, routes };
  }
  const signal = (routeId: string) => socket(relay.url + "/assist/client", ["tenon-assist.v1", routeId]);
  const set = (enabled: boolean) => local.request({ type: "SetDirectAssist", enabled });
  const ready = (control = local) => vi.waitFor(async () => {
    expect(await control.request({ type: "GetDirectAssist" })).toMatchObject({ state: "online" });
  }, 5000);
  return { home, files, relay, start, daemon, local, lan, trustedHost, secretKey, pair, offer, signal, set, ready };
}

it.runIf(relayBuilt)("本机主动开启，官方只协商，关闭后断开辅助直连并保留局域网", async () => {
  const { home, files, local, lan, trustedHost, secretKey, pair, signal, set, ready, offer, relay } = await launch();
  await local.request({ type: "SetTestLogging", enabled: true });
  expect(await local.request({ type: "GetDirectAssist" })).toEqual({ type: "DirectAssistStatus", enabled: false });
  const { phone, routes } = await pair();
  expect(routes.assist).toBeUndefined();
  expect(await phone.call({ type: "SetDirectAssist", enabled: true })).toMatchObject({ error: { code: "Forbidden" } });
  expect(await phone.call({ type: "CreatePairingOffer" })).toMatchObject({ error: { code: "Forbidden" } });
  await set(true);
  const pushed = await phone.next();
  if (pushed.type !== "HostRoutes" || !pushed.assist) throw new Error("Expected private route");
  expect(pushed.relay).toBeUndefined();
  const { routeId } = pushed.assist;
  const link = await offer();
  expect(link).not.toContain(routeId);
  expect(link).not.toContain("relay");
  expect(await local.request({ type: "GetRelayStatus" })).toMatchObject({ enabled: false });
  await ready();
  const connection = await secureClient(await signal(routeId), lan.device, { trustedHost }, secretKey);
  const rtc = await createOffer();
  const response = await connection.call({ type: "OpenDirectChannel", offer: rtc.offer });
  if (response.type !== "Response" || response.result.type !== "DirectChannelAnswer") throw new Error("Expected answer");
  await connection.closed;
  const direct = await secureClient(await rtc.accept(response.result.answer), lan.device, { trustedHost }, secretKey);
  await direct.hello();
  expect(await direct.call({ type: "ListProjects" })).toMatchObject({ type: "Response" });
  expect(await direct.call({ type: "CreatePairingOffer" })).toMatchObject({ error: { code: "Forbidden" } });
  const secret = JSON.parse(readFileSync(files.trustedClients, "utf8"))[0].assistSecret;
  expect(typeof secret).toBe("string");
  const visible = JSON.stringify([await local.request({ type: "ListTrustedClients" }), logRecords(home, "daily"),
    logRecords(home, "test"), relay.logs(), link]);
  for (const hidden of [secret, routeId, rtc.offer, response.result.answer]) expect(visible).not.toContain(hidden);
  await set(false);
  expect(await phone.next()).toEqual(routes);
  await direct.closed;
  expect(await phone.call({ type: "ListProjects" })).toMatchObject({ type: "Response" });
}, 20_000);

it.runIf(relayBuilt)("不同配对单独登记，旧端不下发，不能跨设备协商，撤销后不可再连", async () => {
  const { lan, local, pair, signal, set, ready, trustedHost } = await launch();
  expect(await set(true)).toMatchObject({ state: "waiting" });
  const legacy = await pair("legacy", generateKeyPair().secretKey, { ...mobile, directAssist: false });
  expect(legacy.routes.assist).toBeUndefined();
  expect(await local.request({ type: "GetDirectAssist" })).toMatchObject({ state: "waiting" });
  const first = await pair();
  const other = generateKeyPair().secretKey;
  const second = await pair("second", other);
  const id = first.routes.assist!.routeId;
  expect(second.routes.assist!.routeId).not.toBe(id);
  await ready();
  await expect(secureClient(await signal(id), lan.device, { trustedHost }, other, "second")).rejects.toThrow();
  await local.request({ type: "RevokeTrustedClient", clientId: "desktop" });
  await first.phone.closed;
  const retry = await signal(id);
  expect((await once(retry, "close"))[0]).toBe(4404);
  expect(await second.phone.call({ type: "ListProjects" })).toMatchObject({ type: "Response" });
});

it.runIf(relayBuilt)("重启后仍可用原路由，信令连接上的业务请求不能执行", async () => {
  const { start, daemon, lan, pair, signal, set, ready, secretKey, trustedHost } = await launch();
  await set(true);
  const { routes } = await pair();
  await ready();
  await daemon.close();
  const { local } = await start();
  await ready(local);
  const connection = await secureClient(await signal(routes.assist!.routeId), lan.device, { trustedHost }, secretKey);
  await expect(connection.call({ type: "UpdateDevice", name: "Ignored" })).rejects.toThrow("disconnect");
  expect(local.device?.name).toBe(lan.device.name);
  expect(await local.request({ type: "GetDirectAssist" })).toMatchObject({ enabled: true });
});

it.runIf(relayBuilt)("辅助直连的数据通道不接受首次配对，邀请仍可在原有入口使用", async () => {
  const { lan, offer, pair, signal, set, ready, secretKey, trustedHost } = await launch();
  await set(true);
  const { routes } = await pair();
  await ready();
  const client = await secureClient(await signal(routes.assist!.routeId), lan.device, { trustedHost }, secretKey);
  const rtc = await createOffer();
  const response = await client.call({ type: "OpenDirectChannel", offer: rtc.offer });
  if (response.type !== "Response" || response.result.type !== "DirectChannelAnswer") throw new Error("Expected answer");
  const direct = await rtc.accept(response.result.answer);
  const key = generateKeyPair().secretKey;
  const pairingLink = await offer();
  await expect(secureClient(direct, lan.device, { pairingLink }, key, "new-device")).rejects.toThrow();
  const ws = new WebSocket("ws://127.0.0.1:" + lan.config.port);
  onTestFinished(() => ws.terminate());
  await once(ws, "open");
  const user = await secureClient(ws, lan.device, { pairingLink }, key, "new-device");
  await user.hello();
}, 20_000);

it.runIf(relayBuilt)("服务不可达时仍能使用原连接，关闭后停止重试", async () => {
  const { local, pair, set, ready, relay } = await launch();
  await set(true);
  const { phone } = await pair();
  await ready();
  await relay.stop();
  await vi.waitFor(async () => {
    expect(await local.request({ type: "GetDirectAssist" })).toMatchObject({ state: "unavailable" });
  });
  expect(await phone.call({ type: "ListProjects" })).toMatchObject({ type: "Response" });
  expect(await set(false)).toMatchObject({ enabled: false });
  expect(await phone.next()).not.toHaveProperty("assist");
});
