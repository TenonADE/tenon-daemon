import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { useCli } from "./cli.js";
import { decodeMessage, type Command, type SessionItem, type ToolItem } from "@tenonade/protocol";
import { generateKeyPair, parsePairingLink } from "@tenonade/protocol/connection";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { ordinaryChannel, ordinaryItem, ordinaryMessage } from "../src/api/ordinary.js";
import { connectPeer } from "../src/peers/dial.js";
import { clientFeatures } from "../src/peers/features.js";
import { Store } from "../src/storage/store.js";
import { fakeRelay } from "./fake-relay.js";
import { openClient, relayBuilt } from "./real-relay.js";
import { secureClient } from "./secure-client.js";
import { launch, sparePort } from "./socket.js";

const tool: ToolItem = {
  type: "tool", id: "tool", turnId: "t", kind: "execute", command: "echo hello",
  status: "completed", title: "command", rawInput: { text: "hello" }, locations: [], content: [], output: "",
};

function memory() {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  store.commit("s", [
    { type: "SessionCreated", session: { type: "Session", id: "s", projectId: "w", runtimeId: "r",
      kind: "main", readOnly: false, canDelegate: true, config: {} } },
    { type: "RunStarted", run: { type: "Run", id: "run", sessionId: "s", runtimeId: "r", nativeSessionId: "n", status: "running" } },
    { type: "TurnStarted", turn: { type: "Turn", id: "t", runId: "run", text: "text", config: {}, status: "running" } },
  ]);
  return store;
}

it("原始输入保留，附件和内嵌媒体不转发，输出合并按码点截取首尾，不改变原记录", () => {
  const source = { ...tool, output: "🦊".repeat(512) + "尾".repeat(512) };
  expect(ordinaryItem(source)).toEqual(source);
  const longer = { ...source, output: "🦊".repeat(512) + "中" + "尾".repeat(512) };
  expect(ordinaryItem(longer)).toEqual({ ...source, outputTruncated: true });
  expect(Array.from(longer.output)).toHaveLength(1025);
  const other = { ...tool, kind: "read", output: undefined, command: undefined, imageVersion: "secret",
    rawInput: { path: "/tmp/a", file: "data:image/png;base64,SECRET" }, content: [
      { type: "markdown", text: "头".repeat(600) }, { type: "ref", uri: "file:///tmp", title: "SECRET", mimeType: "image/png" },
      { type: "markdown", text: "尾".repeat(600) },
    ] } satisfies ToolItem;
  const shown = ordinaryItem(other);
  expect(shown).toMatchObject({ outputTruncated: true, rawInput: { path: "/tmp/a" },
    content: [{ type: "markdown", text: "头".repeat(512) + "尾".repeat(512) }] });
  expect(JSON.stringify(shown)).not.toMatch(/SECRET|imageVersion|file:\/\//);
  const item = ordinaryItem({ type: "userMessage", id: "i", turnId: "t", status: "completed", text: "",
    attachments: [{ name: "private.txt", mimeType: "text/plain", id: randomUUID(), size: 80 }] });
  expect(item).not.toHaveProperty("attachments");
  expect(decodeMessage({ type: "StreamData", streamId: "1", event: { type: "ItemAdded", sessionId: "s", seq: 1, item } })).toBeDefined();
});

it("长输出在分页前裁剪，实时增量逐条可解码，末帧按原序号恢复，不多读后续更新", () => {
  const store = memory();
  const a = "🦊".repeat(512), b = "尾".repeat(512);
  store.commit("s", [{ type: "ItemAdded", item: { ...tool, status: "running" } }]);
  for (const delta of [a, "x".repeat(700_000), "y".repeat(710_000)]) {
    store.commit("s", [{ type: "ItemDelta", field: "output", itemId: tool.id, delta }]);
  }
  store.commit("s", [{ type: "ItemDelta", field: "output", itemId: tool.id, delta: b, endStatus: "completed", exitCode: 0 }]);
  const snapshot = store.snapshotPage("s", 50, undefined, ordinaryItem);
  expect(snapshot.items[0]).toMatchObject({ outputTruncated: true, output: a + b, exitCode: 0 });
  expect(snapshot.truncatedItems).toBeUndefined();
  expect(store.item("s", "tool")).toMatchObject({ output: a + "x".repeat(700_000) + "y".repeat(710_000) + b });
  store.commit("s", [{ type: "ItemUpdated", item: { ...tool, output: "later" } }]);
  const events = store.events("s", 4, snapshot.cursor).map(event => {
    const message = ordinaryMessage({ type: "StreamData", streamId: "st", event }, store);
    const decoded = decodeMessage(JSON.parse(JSON.stringify(message)));
    if (decoded?.type !== "StreamData") throw new Error("bad frame");
    return decoded.event;
  });
  expect(events.map(e => e.seq)).toEqual([5,6,7,8]);
  for (const event of events.slice(0,-1)) expect(event).toMatchObject({ type: "ItemDelta", delta: "", outputOmitted: true });
  expect(events.at(-1)).toMatchObject({ type: "ItemUpdated", item: snapshot.items[0] });
});

it("缺少审批内容时展示标记，仍由用户决定，也能开自动批准", () => {
  const store = memory();
  const parent = { ...tool, status: "pending" } satisfies ToolItem;
  const item = { type: "approval", id: "a", parentItemId: "tool", turnId: "t", status: "pending",
    prompt: "Run?", options: ["allowOnce","deny"] } satisfies SessionItem;
  store.commit("s", [{ type: "ItemAdded", item: parent }, { type: "ItemAdded", item }]);
  const ordinary = ordinaryChannel(store);
  const allow = { type: "DecideApproval", sessionId: "s", approvalId: "a", decision: "allowOnce" } satisfies Command;
  const get = (truncatedItems?: string[]) => ordinary.message({ type: "Response", requestId: "x",
    result: { ...store.snapshot("s"), truncatedItems } });
  expect(get()).not.toHaveProperty("result.items.1.detailsOmitted");
  const diff = { type: "diff", path: "a", hunks: [], newText: "文".repeat(1024), additions: 1, deletions: 0, truncated: false } as const;
  expect(ordinaryItem({ ...item, diffs: [{ ...diff, hunks: [] }] })).toMatchObject({ detailsOmitted: true });
  expect(ordinaryItem({ ...item, diffs: [{ ...diff, hunks: [], newText: "文".repeat(1022) }] })).toHaveProperty("diffs");
  expect(get(["tool"])).toMatchObject({ result: { items: [{ id: "tool" }, { id: "a", detailsOmitted: true }] } });
  for (const command of [allow, { ...allow, decision: "deny" }, { type: "SetUnattended", sessionId: "s", enabled: true },
    { type: "DecideDelegation", sessionId: "s", delegationId: "d", decision: "allowOnce" }] satisfies Command[]) ordinary.restrict(command);
});

it("换域名后不复用密钥或路由，恢复原域名且重新输入后可沿用原有配对", async () => {
  const a = await fakeRelay(), b = await fakeRelay();
  const { client } = await launch();
  const accessToken = randomBytes(24).toString("base64url");
  const configure = (url: string, full: boolean, token?: string) =>
    client.request({ type: "SetRelay", enabled: true, full, url, accessToken: token });
  await expect(configure(a.url, true, accessToken + "x")).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  await configure(a.url, true, accessToken);
  await vi.waitFor(() => expect(a.requests).toHaveLength(1));
  await expect(configure(b.url, true)).rejects.toMatchObject({ detail: { code: "RelayTokenRequired" } });
  await configure(b.url, false);
  await vi.waitFor(() => expect(b.requests).toHaveLength(1));
  const header = (r: typeof a, index: number) => r.requests[index]!.headers;
  expect(header(b,0).authorization).toContain('token=""');
  expect(header(b,0)["sec-websocket-protocol"]).not.toBe(header(a,0)["sec-websocket-protocol"]);
  await configure(a.url, true, accessToken);
  await vi.waitFor(() => expect(a.requests).toHaveLength(2));
  expect(header(a,1)["sec-websocket-protocol"]).toBe(header(a,0)["sec-websocket-protocol"]);
});

it("普通中继允许已配对用户读取日志，仍不开放日志管理", async () => {
  const relay = await fakeRelay((ws, count) => {
    if (count === 1) ws.send(JSON.stringify({ type: "registered", tier: "ordinary" }));
  });
  const { client, daemon } = await launch();
  await client.request({ type: "SetRelay", enabled: true, full: false, url: relay.url });
  await vi.waitFor(async () => expect(await client.request({ type: "GetRelayStatus" })).toMatchObject({ state: "online" }));
  const { link } = await client.request({ type: "CreatePairingOffer" });
  const connected = once(relay.server, "connection");
  const [control] = relay.server.clients;
  control!.send(JSON.stringify({ type: "incoming", channel: "ordinary", connectionId: "a".repeat(43) }));
  const [socket] = await connected;
  const phone = await secureClient(socket, daemon.peers.lan.device, { pairingLink: link }, generateKeyPair().secretKey);
  expect(await phone.hello(clientFeatures)).toMatchObject({ relayTier: "ordinary", features: { logExport: true, logManagement: false } });
  expect(await phone.call({ type: "ReadLogs" })).toMatchObject({ result: { type: "LogData" } });
  expect(await phone.call({ type: "ClearLogs" })).toMatchObject({ error: { code: "PeerUnsupported" } });
});

async function environment() {
  const adminToken = randomBytes(32).toString("hex");
  const { startRelay } = await import(new URL("../../relay/dist/relay.js", import.meta.url).href);
  const relay = await startRelay({ accessToken: "", host: "127.0.0.1", port: 0, trustProxy: false,
    connectsPerMinute: 120, maxConnections: 100, connectionsPerRoute: 16, log() {},
    service: { database: ":memory:", adminToken, adminPort: 0, ordinaryMonthly: null, ordinaryRate: 262144 } });
  onTestFinished(() => relay.close());
  const url = "ws://127.0.0.1:" + relay.port;
  const api = async (path = "", body?: object) => {
    const r = await fetch("http://127.0.0.1:" + relay.adminPort + "/api/keys" + path, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { Authorization: "Bearer " + adminToken, "Content-Type": "application/json" },
    });
    expect(r.ok).toBe(true);
    return r.json() as Promise<{ id: number; token: string; code: string; keys: { used: number }[]; ordinary: { used: number } }>;
  };
  const host = await launch();
  const set = async (accessToken?: string) => {
    await host.client.request({ type: "SetRelay", enabled: true, full: !!accessToken, url, accessToken });
    await vi.waitFor(async () => expect(await status()).toMatchObject({ state: "online" }), 5000);
    return (await host.client.request({ type: "CreatePairingOffer" })).link;
  };
  const status = () => host.client.request({ type: "GetRelayStatus" });
  return { host, api, set, status, url, relay };
}

describe.runIf(relayBuilt)("真实多密钥服务", () => {
  it("仅局域网邀请在中继入口不可使用，已有中继仍保持在线", async () => {
    const { host, set, status, url } = await environment();
    const { relay } = parsePairingLink(await set());
    const { port } = await host.client.request({ type: "SetLanEnabled", enabled: true, port: await sparePort() });
    const { link } = await host.client.request({ type: "CreatePairingOffer", crossNetwork: false });
    expect(parsePairingLink(link).relay).toBeUndefined();
    const socket = await openClient(url, relay!.routeId);
    await expect(secureClient(socket, host.daemon.peers.lan.device, { pairingLink: link }, generateKeyPair().secretKey))
      .rejects.toThrow("Disconnected");
    expect((await host.client.request({ type: "ListTrustedClients" })).clients).toHaveLength(0);
    expect((await status()).state).toBe("online");
    const direct = new WebSocket("ws://127.0.0.1:" + port);
    await once(direct, "open");
    const client = await secureClient(direct, host.daemon.peers.lan.device, { pairingLink: link }, generateKeyPair().secretKey);
    client.close();
    expect((await host.client.request({ type: "ListTrustedClients" })).clients).toHaveLength(1);
  });

  it("重新开放签发后，已在线的电脑可以主动再试，拿到密钥后不重复签发", async () => {
    const { api, host, status, url } = await environment();
    const retry = async () => {
      await host.client.request({ type: "SetRelay", url, enabled: true, autoIssue: true });
      await host.client.request({ type: "CreatePairingOffer", crossNetwork: true });
      return (await status()).tier;
    };
    expect(await retry()).toBe("ordinary");
    await api("/auto-issue", { enabled: true });
    expect(await retry()).toBe("full");
    expect(await retry()).toBe("full");
    expect((await api()).keys).toHaveLength(1);
  });

  it("首次跨网邀请等登记完成，自动领取、停发、仅本机备份和换机导入", async () => {
    const { api, host, status, url } = await environment();
    await api("/auto-issue", { enabled: true, monthly: null });
    await host.client.request({ type: "SetRelay", url, enabled: true, autoIssue: true });
    const cli = useCli(host.home);
    const offer = await cli("pair");
    expect(offer.link).toMatch(/^https:\/\/app\.tenon\.fans\/pair#/);
    expect(parsePairingLink(offer.link).relay?.url).toBe(url);
    expect(await status()).toMatchObject({ state: "online", tier: "full", keyStatus: "valid" });
    expect(Date.parse(offer.expiresAt) - Date.now()).toBeGreaterThan(295_000);
    const file = join(host.home, "backup");
    await cli("relay", "backup", file);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    await expect(cli("relay", "backup", file)).rejects.toMatchObject({ code: "EEXIST" });
    const saved = readFileSync(file, "utf8").trim();
    const { accessToken } = await host.client.request({ type: "ExportRelayKey" });
    expect(saved).toBe("tenon-relay:backup:" + url + "#" + accessToken);
    expect(JSON.stringify([offer, await status()]) + readFileSync(host.files.config, "utf8")).not.toContain(accessToken);
    await api("/auto-issue", { enabled: false });
    await host.client.request({ type: "SetRelay", enabled: false });
    await cli("pair");
    expect((await status()).tier).toBe("full");
    const other = await launch();
    vi.stubEnv("TENON_HOME", other.home);
    const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([saved]) as typeof process.stdin);
    try {
      await cli("relay", "enable", "--stdin");
    } finally { stdin.mockRestore(); }
    await other.client.request({ type: "CreatePairingOffer", crossNetwork: true });
    expect((await other.client.request({ type: "GetRelayStatus" })).tier).toBe("full");
    expect((await api()).keys).toMatchObject([{ computers: 2 }]);
    await other.client.request({ type: "SetLanEnabled", enabled: true, port: await sparePort() });
    expect(parsePairingLink((await cli("pair", "--lan-only")).link).relay).toBeUndefined();
    expect((await other.client.request({ type: "GetRelayStatus" })).tier).toBe("full");
  });

  it("未开自动签发时先用基础，粘贴一次领取完整，失败不破坏现有密钥", async () => {
    const { api, host, status, url } = await environment();
    const request = host.client.request.bind(host.client);
    await request({ type: "SetRelay", url, enabled: true, autoIssue: true });
    await request({ type: "CreatePairingOffer", crossNetwork: true });
    expect((await status()).tier).toBe("ordinary");
    await expect(request({ type: "ExportRelayKey" })).rejects.toMatchObject({ detail: { code: "RelayTokenRequired" } });
    const { code: claimCode } = await api("/invite", {});
    await request({ type: "SetRelay", enabled: true, url, claimCode });
    await request({ type: "CreatePairingOffer", crossNetwork: true });
    const key = await request({ type: "ExportRelayKey" });
    expect((await status()).tier).toBe("full");
    await expect(request({ type: "SetRelay", enabled: true, url, claimCode })).rejects.toThrow();
    expect(await request({ type: "ExportRelayKey" })).toEqual(key);
    expect((await status()).tier).toBe("full");
    await api("/auto-issue", { enabled: true });
    const other = await launch();
    await other.client.request({ type: "SetRelay", url, enabled: true, full: false });
    await other.client.request({ type: "CreatePairingOffer", crossNetwork: true });
    expect((await other.client.request({ type: "GetRelayStatus" })).tier).toBe("ordinary");
    expect((await api()).keys).toHaveLength(1);
  });
  it("无同网地址时，首次配对和电脑重连都可先打洞，密文中转用量为零", async () => {
    const { api, set, host } = await environment();
    const key = await api("", { name: "Team", monthly: 1 });
    const pairingLink = await set(key.token);
    const routes = parsePairingLink(pairingLink);
    expect(routes.addresses).toEqual([]);
    expect(pairingLink).not.toContain(key.token);
    const { secretKey } = generateKeyPair();
    const signal = AbortSignal.timeout(20_000);
    const first = await connectPeer(routes, secretKey, "phone", { pairingLink }, signal);
    onTestFinished(() => first.client.close());
    expect(first.webrtc).toBe(true);
    first.client.close();
    expect((await host.client.request({ type: "ListTrustedClients" })).clients).toHaveLength(1);
    const next = await connectPeer(routes, secretKey, "phone", { trustedHost: first.host }, signal);
    onTestFinished(() => next.client.close());
    expect(next.webrtc).toBe(true);
    expect(await api()).toMatchObject({ keys: [{ used: 0 }], ordinary: { used: 0 } });
  }, 30_000);

  it("完整中转用尽后断开，原配对重连普通档，仍可读侧栏、发文字，不能上传和操作终端", async () => {
    const { host, api, set, status, url } = await environment();
    const key = await api("", { name: "Team" });
    const pairingLink = await set(key.token);
    const { relay, publicKey, deviceId } = parsePairingLink(pairingLink);
    const { secretKey } = generateKeyPair();
    const dial = async (pair = false) => secureClient(await openClient(url, relay!.routeId),
      host.daemon.peers.lan.device, pair ? { pairingLink } : { trustedHost: { publicKey, deviceId } }, secretKey);
    const first = await dial(true);
    expect(await first.hello(clientFeatures)).toMatchObject({ relayTier: "full", features: { attachments: true, pluginPanels: true } });
    const used = (await api()).keys[0]!.used;
    expect(used).toBeGreaterThan(0);
    await api("/" + key.id + "/policy", { monthly: used, expires: null });
    await first.closed;
    await vi.waitFor(async () => expect(await status()).toMatchObject({ tier: "ordinary", keyStatus: "exhausted" }));
    const phone = await dial();
    expect(await phone.hello({ ...clientFeatures, snapshotPaging: true })).toMatchObject({ relayTier: "ordinary",
      features: { attachments: false, plugins: false, pluginPanels: false, sessionImages: false, projectDirectories: false, remoteRun: false } });
    const { id: sessionId } = await host.create();
    expect(await phone.call({ type: "ListSessions" })).toMatchObject({ type: "Response", result: { sessions: [{ id: sessionId }] } });
    expect(await phone.call({ type: "SendTurn", sessionId, text: "你好" })).toMatchObject({ type: "Response" });
    expect(await phone.call({ type: "GetSnapshot", sessionId, limit: 50 })).toMatchObject({ type: "Response", result: { type: "Snapshot" } });
    expect(await phone.call({ type: "SetUnattended", sessionId, enabled: true })).toMatchObject({ type: "Response", result: { unattended: true } });
    const attachmentId = randomUUID();
    const blocked: Command[] = [
      { type: "ReadAvatar", sessionId }, { type: "ListDirectory", path: host.home },
      { type: "OpenPluginPanel", pluginId: "terminal", viewId: "shell", locale: "zh" },
      { type: "UploadAttachment", name: "a.txt", attachmentId, data: "eA==", size: 1, offset: 0 },
      { type: "SendTurn", sessionId, text: "has file", attachments: [attachmentId] },
    ];
    for (const command of blocked) expect(await phone.call(command)).toMatchObject({ type: "Error" });
    expect((await api()).keys[0]!.used).toBe(used);
    expect((await api()).ordinary.used).toBeGreaterThan(0);
    await api("/" + key.id + "/policy", { monthly: null, expires: null });
    await phone.closed;
    const resumed = await dial();
    expect(await resumed.hello(clientFeatures)).toMatchObject({ relayTier: "full" });
    expect(readFileSync(host.files.config, "utf8")).not.toContain(key.token);
    resumed.close();
  }, 15_000);
});
