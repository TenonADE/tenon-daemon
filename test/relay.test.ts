import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { SetRelay } from "@tenonade/protocol";
import { generateKeyPair, parsePairingLink } from "@tenonade/protocol/connection";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { Client } from "../src/api/client.js";
import { routeIdOf } from "../src/api/lan-access.js";
import { startDaemon } from "../src/api/server.js";
import { addProject, paths } from "../src/paths.js";
import { clientFeatures } from "../src/peers/features.js";
import { useCli } from "./cli.js";
import { fakeRelay, register } from "./fake-relay.js";
import { FakeRuntime } from "./fake-runtime.js";
import { request, tempHome } from "./helpers.js";
import { accessToken, openClient, relayBuilt, relayProtocol, startRealRelay } from "./real-relay.js";
import { secureClient } from "./secure-client.js";

async function launch(home = tempHome()) {
  const files = paths(home);
  addProject(files.config, home);
  const daemon = await startDaemon({ home, drivers: [new FakeRuntime()], lanBind: { host: "127.0.0.1", port: 0 } });
  onTestFinished(() => daemon.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  const set = (change: Omit<SetRelay, "type">) => local.request({ type: "SetRelay", ...change });
  const status = () => local.request({ type: "GetRelayStatus" });
  const state = (expected: string) => vi.waitFor(async () => {
    const current = await status();
    expect(current.state).toBe(expected);
    return current;
  }, 5000);
  const pair = async () => (await local.request({ type: "CreatePairingOffer" })).link;
  return { home, files, daemon, local, set, status, state, pair };
}

function contents(directory: string): string {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name), "latin1")).join("\n");
}

it("routeId 与 relay 的样本一致", () => {
  expect(routeIdOf(Uint8Array.from({ length: 32 }, (_, i) => i))).toBe("rt-botitheiydra4nmbie6j2ao3hutvqcanqyics3kivqxe6by7k4eq");
});

it("没开时不连接也不生成密钥，两个开关都没开时邀请说明两种办法", async () => {
  const relay = await fakeRelay();
  const home = tempHome();
  const { files, status, pair } = await launch(home);
  expect(await status()).toEqual({ type: "RelayStatus", enabled: false });
  await expect(pair()).rejects.toThrow(/tenon lan enable.*tenon relay enable/);
  expect(existsSync(files.keys)).toBe(false);

  const other = tempHome();
  writeFileSync(paths(other).config, JSON.stringify({ relay: { enabled: false, url: relay.url } }));
  expect(await (await launch(other)).status()).toEqual({ type: "RelayStatus", enabled: false, url: relay.url });
  expect(existsSync(paths(other).keys)).toBe(false);
  await delay(200);
  expect(relay.requests).toHaveLength(0);
});

it("登记时带令牌和路由密钥，两者只存在私有文件里，重启后路由不变", async () => {
  const relay = await fakeRelay();
  const { files, home, daemon, local, set, state, pair } = await launch();
  await local.request({ type: "SetTestLogging", enabled: true });
  const enabled = await set({ enabled: true, url: relay.url + "/", accessToken });
  expect(enabled).toEqual({ type: "RelayStatus", enabled: true, url: relay.url, state: "connecting" });
  expect(await state("online")).toEqual({ ...enabled, state: "online" });
  const [first] = relay.requests;
  const secret = readFileSync(files.relayRoute);
  const encoded = secret.toString("base64url");
  const routeId = routeIdOf(secret);
  expect(first!.url).toBe("/host");
  expect(first!.headers["sec-websocket-protocol"]!.split(",").map(item => item.trim())).toEqual([relayProtocol, routeId]);
  expect(first!.headers.authorization).toBe(`Tenon-Relay token="${accessToken}", secret="${encoded}"`);
  for (const file of [files.relayRoute, files.relayToken]) expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(files.keys).mode & 0o777).toBe(0o700);
  expect(parsePairingLink(await pair())).toMatchObject({ addresses: [], relay: { url: relay.url, routeId } });

  // 重复开启不断开现有连接。
  await set({ enabled: true });
  expect(relay.requests).toHaveLength(1);
  await daemon.close();
  for (const text of [readFileSync(files.config, "utf8"), contents(join(home, "logs")), contents(files.data)]) {
    for (const hidden of [accessToken, encoded, routeId]) expect(text).not.toContain(hidden);
  }
  const again = await launch(home);
  await again.state("online");
  expect(relay.requests[1]!.headers["sec-websocket-protocol"]).toContain(routeId);
  expect(await again.set({ enabled: false })).toEqual({ type: "RelayStatus", enabled: false, url: relay.url });
  await vi.waitFor(() => expect(relay.server.clients.size).toBe(0));
});

it("令牌错、密钥不符、版本不支持和被取代时停下并记明原因，再次开启时重试", async () => {
  const cases = [[4401, "unauthorized"], [4403, "routeDenied"], [4406, "unsupportedVersion"], [4409, "replaced"]] as const;
  await Promise.all(cases.map(async ([code, reason]) => {
    const relay = await fakeRelay(ws => ws.close(code));
    const { set, state } = await launch();
    await set({ enabled: true, url: relay.url, accessToken });
    expect(await state("stopped")).toMatchObject({ enabled: true, reason });
    await delay(1200);
    expect(relay.requests).toHaveLength(1);
    await set({ enabled: true });
    await vi.waitFor(() => expect(relay.requests).toHaveLength(2));
  }));
});

it("其他断线逐次拉长间隔重连，登记成功后恢复最短间隔", async () => {
  const times: number[] = [];
  const relay = await fakeRelay((ws, count) => {
    times.push(performance.now());
    if (count === 3) register(ws);
    if (count < 4) ws.close(1001);
    else register(ws);
  });
  const { set, state } = await launch();
  await set({ enabled: true, url: relay.url, accessToken });
  await vi.waitFor(() => expect(times).toHaveLength(4), 10_000);
  const gaps = times.slice(1).map((time, i) => Math.round((time - times[i]!) / 1000));
  expect(gaps).toEqual([1, 2, 1]);
  expect(await state("online")).not.toHaveProperty("reason");
}, 15_000);

it("建连被限流时至少等 1 分钟", async () => {
  let refused = 0;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, verifyClient: (_info, done) => {
    refused++;
    done(false, 429);
  } });
  await once(server, "listening");
  onTestFinished(() => { server.close(); });
  const { set, status } = await launch();
  await set({ enabled: true, url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`, accessToken });
  await delay(2500);
  expect(refused).toBe(1);
  expect(await status()).toMatchObject({ state: "connecting" });
});

it("75 秒没收到 ping 视为断线，收到后重新计时", async () => {
  const relay = await fakeRelay();
  const { set, state } = await launch();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  await set({ enabled: true, url: relay.url, accessToken });
  await vi.waitUntil(() => relay.server.clients.size === 1, { interval: 0 });
  const [ws] = relay.server.clients;
  const pong = () => new Promise(resolve => { ws!.once("pong", resolve); ws!.ping(); });
  await pong();
  vi.advanceTimersByTime(74_999);
  await pong();
  vi.advanceTimersByTime(74_999);
  expect(ws!.readyState).toBe(WebSocket.OPEN);
  const closed = once(ws!, "close");
  vi.advanceTimersByTime(1);
  await closed;
  vi.useRealTimers();
  await vi.waitFor(() => expect(relay.requests).toHaveLength(2), 5000);
  await state("online");
});

it("忽略看不懂的控制消息", async () => {
  const relay = await fakeRelay(ws => {
    for (const text of ["{", "null", "[]", '{"type":"future"}', '{"type":"incoming"}',
      '{"type":"incoming","connectionId":"a b"}', JSON.stringify({ type: "incoming", connectionId: ["a".repeat(43)] })]) ws.send(text);
    register(ws);
  });
  const { set, state } = await launch();
  await set({ enabled: true, url: relay.url, accessToken });
  await state("online");
  expect(relay.requests).toHaveLength(1);
});

it("路由密钥损坏时只停用 relay，本机和局域网照常，换新密钥后恢复", async () => {
  const relay = await fakeRelay();
  const first = await launch();
  const { home, files } = first;
  await first.set({ enabled: true, url: relay.url, accessToken });
  await first.state("online");
  await first.daemon.close();
  writeFileSync(files.relayRoute, "short");

  const { local, set, status, state, pair } = await launch(home);
  const stopped = { type: "RelayStatus", enabled: true, url: relay.url, state: "stopped", reason: "routeDenied" };
  expect(await status()).toEqual(stopped);
  expect(await set({ enabled: true })).toEqual(stopped);
  await expect(pair()).rejects.toMatchObject({ detail: { code: "LanDisabled" } });
  await local.request({ type: "SetLanEnabled", enabled: true });
  expect(await pair()).not.toContain("relay");
  expect(relay.requests).toHaveLength(1);
  await vi.waitFor(() => expect(contents(join(home, "logs"))).toContain("Relay disabled"));

  rmSync(files.relayRoute);
  await set({ enabled: true });
  await state("online");
  expect(await pair()).toContain("relay");
});

it("拒绝不安全的地址和无效令牌，换地址必须重新给令牌，报错不含令牌", async () => {
  const { set, status, files } = await launch();
  const code = (change: Omit<SetRelay, "type">) => set(change).then(() => "Ok", error => {
    expect(String(error)).not.toContain(change.accessToken ?? accessToken);
    return error.detail.code;
  });
  expect(await code({ enabled: true })).toBe("RelayNotConfigured");
  for (const url of ["ws://relay.example.com", "https://relay.example.com", "wss://relay.example.com/x", "wss://u:p@relay.example.com"]) {
    expect(await code({ enabled: true, url, accessToken })).toBe("InvalidArguments");
  }
  for (const bad of ["short", accessToken + "\"", accessToken + "\r\nX: 1"]) {
    expect(await code({ enabled: true, url: "ws://127.0.0.1:1", accessToken: bad })).toBe("InvalidArguments");
  }
  expect(await code({ enabled: true, url: "ws://127.0.0.1:1" })).toBe("RelayTokenRequired");
  expect(await status()).toEqual({ type: "RelayStatus", enabled: false });
  expect(existsSync(files.keys)).toBe(false);
  expect(await code({ enabled: true, url: "ws://127.0.0.1:1", accessToken })).toBe("Ok");
  for (const enabled of [true, false]) expect(await code({ enabled, url: "ws://127.0.0.1:2" })).toBe("RelayTokenRequired");
  expect(await status()).toMatchObject({ enabled: true, url: "ws://127.0.0.1:1" });
});

it("旧令牌实例改档不换路由，另一个域名不会复用，首次 --stdin 可用默认域名", async () => {
  const a = await fakeRelay(), b = await fakeRelay();
  const { set, files, state } = await launch();
  await set({ enabled: true, url: a.url, accessToken });
  await state("online");
  const route = a.requests[0]!.headers["sec-websocket-protocol"];
  // 模拟升级前只有原路由和令牌的目录。
  rmSync(files.relayOrigin);
  await set({ enabled: true, full: false, url: a.url });
  await vi.waitFor(() => expect(a.requests).toHaveLength(2));
  expect(a.requests[1]!.headers["sec-websocket-protocol"]).toBe(route);
  expect(a.requests[1]!.headers.authorization).toContain('token=""');
  await set({ enabled: true, url: b.url, accessToken: "b".repeat(32) });
  await state("online");
  expect(b.requests[0]!.headers["sec-websocket-protocol"]).not.toBe(route);
  expect(readFileSync(files.relayToken, "utf8").trim()).toBe(accessToken);
  const home = tempHome();
  const cli = useCli(home);
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from(["k".repeat(32)]) as typeof process.stdin);
  try {
    expect(await cli("relay", "enable", "--stdin")).toEqual({ enabled: true, full: true, url: "wss://relay.tenon.fans" });
  } finally {
    stdin.mockRestore();
  }
});

it("旧版目录第一次切到其他中继自动领取，不把已有密钥算作新域名的密钥", async () => {
  const home = tempHome();
  const cli = useCli(home);
  const files = paths(home);
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([accessToken]) as typeof process.stdin);
  try {
    await cli("relay", "enable", "--url", "old.example.com", "--stdin");
  } finally { stdin.mockRestore(); }
  rmSync(files.relayOrigin);
  expect(await cli("relay", "enable", "--url", "new.example.com", "--auto"))
    .toEqual({ enabled: true, url: "wss://new.example.com", full: false, autoIssue: true });
  expect(readFileSync(files.relayOrigin, "utf8").trim()).toBe("wss://old.example.com");
  expect(readFileSync(files.relayToken, "utf8").trim()).toBe(accessToken);
});

it("换机导入密钥备份可离线保存，一次性领取必须经过运行中的后台", async () => {
  const home = tempHome();
  const cli = useCli(home);
  const input = vi.spyOn(process, "stdin", "get");
  const load = (kind: string) => {
    const credential = "tenon-relay:" + kind + ":wss://relay.example.com#" + "z".repeat(32);
    input.mockReturnValue(Readable.from([credential]) as typeof process.stdin);
    return cli("relay", "enable", "--stdin");
  };
  try {
    await expect(load("claim")).rejects.toThrow();
    expect(existsSync(paths(home).config)).toBe(false);
    expect(await load("backup")).toEqual({ enabled: true, url: "wss://relay.example.com", full: true });
    expect(readFileSync(paths(home).relayToken, "utf8").trim()).toBe("z".repeat(32));
    expect(statSync(paths(home).relayToken).mode & 0o777).toBe(0o600);
  } finally { input.mockRestore(); }
});

it("CLI 只从 stdin 读令牌，daemon 没运行时改保存的配置", async () => {
  const relay = await fakeRelay();
  const home = tempHome();
  const cli = useCli(home);
  const enable = async (...args: string[]) => {
    const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([accessToken + "\n"]) as typeof process.stdin);
    try {
      return await cli("relay", "enable", ...args, "--stdin");
    } finally {
      stdin.mockRestore();
    }
  };
  expect(await cli("relay", "status")).toEqual({ enabled: false });
  expect(await enable("--url", relay.url)).toEqual({ enabled: true, url: relay.url });
  expect(readFileSync(paths(home).config, "utf8")).not.toContain(accessToken);
  const { state } = await launch(home);
  await state("online");
  expect(await cli("relay", "status")).toEqual({ enabled: true, url: relay.url, state: "online" });
  expect(await cli("relay", "disable")).toEqual({ enabled: false, url: relay.url });
  expect(await cli("relay", "enable")).toEqual({ enabled: true, url: relay.url, state: "connecting" });
});

it("邀请按开关带地址和 relay", async () => {
  const relay = await fakeRelay();
  const b = await launch();
  await b.local.request({ type: "SetLanEnabled", enabled: true });
  const plain = await b.pair();
  expect(plain).not.toContain("relay");
  const { port } = b.daemon.peers.lan.config;
  const addresses = Object.values(networkInterfaces()).flatMap(items => items ?? [])
    .filter(item => item.family === "IPv4" && !item.internal).map(item => `${item.address}:${port}`);
  expect(parsePairingLink(plain).addresses).toEqual(addresses);

  await b.set({ enabled: true, url: relay.url, accessToken });
  expect(parsePairingLink(await b.pair())).toMatchObject({ addresses, relay: { url: relay.url } });
});

describe.skipIf(!relayBuilt)("真实 relay", () => {
  it("配对、收发命令和事件、大消息、公网地址、重启恢复、撤销和关闭时断开", async () => {
    const stunAddress = "203.0.113.10";
    const relay = await startRealRelay(0, stunAddress);
    const { home, daemon, local, set, state, pair, files } = await launch();
    const { device } = daemon.peers.lan;
    await set({ enabled: true, url: relay.url, accessToken });
    await state("online");
    const link = await pair();
    const { publicKey, relay: route } = parsePairingLink(link);
    const { secretKey } = generateKeyPair();
    const trustedHost = { deviceId: device.id, publicKey };
    const features = { ...clientFeatures, heartbeat: true };
    const dial = async (target: Parameters<typeof secureClient>[2] = { trustedHost }, key = secretKey) =>
      secureClient(await openClient(route!.url, route!.routeId), device, target, key);

    await expect(dial()).rejects.toMatchObject({ reason: "unknown_client" });
    const phone = await dial({ pairingLink: link });
    await phone.hello(features);
    await expect(dial({ pairingLink: link }, generateKeyPair().secretKey)).rejects.toMatchObject({ reason: "pairing_used" });
    expect((await local.request({ type: "ListTrustedClients" })).clients).toHaveLength(1);
    phone.send({ type: "Ping" });
    expect(await phone.next()).toEqual({ type: "Pong" });
    for (const command of [{ type: "GetRelayStatus" }, { type: "SetRelay", enabled: false }, { type: "ExportRelayKey" },
      { type: "CreatePairingOffer", crossNetwork: true }] as const) {
      expect(await phone.call(command)).toMatchObject({ type: "Error", error: { code: "PeerUnsupported" } });
    }
    expect(await phone.call({ type: "CreatePairingOffer" })).toMatchObject({ type: "Error", error: { code: "Forbidden" } });

    const { runtimes } = await local.request({ type: "ListRuntimes" });
    const created = await phone.call({ type: "CreateSession", projectId: home, runtimeId: runtimes[0]!.id });
    if (created.type !== "Response" || created.result.type !== "Session") throw new Error("Expected session");
    const { id: sessionId } = created.result;
    const subscribed = await phone.call({ type: "Subscribe", sessionId, cursor: 0 });
    if (subscribed.type !== "Response" || subscribed.result.type !== "Subscribed") throw new Error("Expected subscription");
    phone.send({ type: "Credit", streamId: subscribed.result.streamId, credit: 100 });
    // 加密前约 0.9 MiB，接近一帧的上限。手机发出去，再从事件里收回来。
    const text = "大".repeat(300_000);
    phone.send(request({ type: "SendTurn", sessionId, text }));
    const events = [];
    while (events.at(-1)?.type !== "TurnEnded") {
      const frame = await phone.next();
      if (frame.type === "StreamData") events.push(frame.event);
      else expect(frame.type).toBe("Response");
    }
    expect(events.some(event => event.type === "ItemAdded" && event.item.type === "userMessage" && event.item.text === text)).toBe(true);
    const second = await dial();
    await second.hello(features);
    second.close();
    await second.closed;
    // 停得太早，relay 来不及把关闭码告诉 daemon。
    await vi.waitFor(() => expect(contents(join(home, "logs"))).toContain('"code":4411'), 5000);

    // relay 重启后自动登记，手机用原来的公钥和路由重连。
    await relay.stop();
    await phone.closed;
    await state("connecting");
    const restarted = await startRealRelay(relay.port);
    await state("online");
    const again = await dial();
    await again.hello(features);

    await local.request({ type: "RevokeTrustedClient", clientId: "desktop" });
    await again.closed;
    await expect(dial()).rejects.toMatchObject({ reason: "unknown_client" });

    const last = await dial({ pairingLink: await pair() });
    await last.hello({ ...features, hostRoutes: true });
    // 重启后的 relay 没有提供公网地址，沿用上次的。
    const routes = { type: "HostRoutes", addresses: [], relay: { ...route, stunAddress } };
    expect(await last.next()).toEqual(routes);
    // 开关局域网不影响经 relay 的连接，只推送新地址。
    const { tailscaleAddress } = await local.request({ type: "SetLanEnabled", enabled: true });
    expect(await last.next()).toEqual({ ...routes, tailscaleAddress, addresses: parsePairingLink(await pair()).addresses });
    await local.request({ type: "SetLanEnabled", enabled: false });
    expect(await last.next()).toEqual(routes);
    expect(await last.call({ type: "ListProjects" })).toMatchObject({ type: "Response" });
    await set({ enabled: false });
    expect(await last.next()).toEqual({ type: "HostRoutes", addresses: [] });
    await last.closed;
    await set({ enabled: true });
    await state("online");
    const final = await dial();
    await final.hello(features);
    await daemon.close();
    await final.closed;

    const log = contents(join(home, "logs"));
    expect(log).toContain("Relay client connected");
    for (const hidden of [accessToken, stunAddress, route!.routeId, readFileSync(files.relayRoute).toString("base64url")]) {
      expect(log + relay.logs() + restarted.logs()).not.toContain(hidden);
    }
  }, 30_000);

  it("令牌错误时停下，改对后恢复。两个 daemon 用同一路由时，先登记的停下", async () => {
    const relay = await startRealRelay();
    const one = await launch();
    await one.set({ enabled: true, url: relay.url, accessToken: accessToken + "x" });
    expect(await one.state("stopped")).toMatchObject({ reason: "unauthorized" });
    await one.set({ enabled: true, accessToken });
    await one.state("online");

    const home = tempHome();
    const copy = paths(home);
    const first = await launch(home);
    await first.set({ enabled: true, url: relay.url, accessToken });
    await first.set({ enabled: false });
    writeFileSync(copy.relayRoute, readFileSync(one.files.relayRoute));
    await first.set({ enabled: true });
    await first.state("online");
    expect(await one.state("stopped")).toMatchObject({ reason: "replaced" });
    await delay(1500);
    expect(await first.status()).toMatchObject({ state: "online" });
  });
});
