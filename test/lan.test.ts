import { once } from "node:events";
import { chmodSync, cpSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { basename, join } from "node:path";
import { PROTOCOL_VERSIONS, type Command, type PeerTarget } from "@tenonade/protocol";
import { encodePairingLink, generateKeyPair, parsePairingLink, SecureChannel } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { Client } from "../src/api/client.js";
import { decodeFrame } from "../src/api/frames.js";
import { startDaemon } from "../src/api/server.js";
import { addProject, paths, readLan, setLan, writePrivateJson } from "../src/paths.js";
import { clientFeatures, peerFeatures } from "../src/peers/features.js";
import { FakeRuntime } from "./fake-runtime.js";
import { request, sessionProbe, tempHome } from "./helpers.js";
import { secureClient } from "./secure-client.js";

async function launchLan(builtins?: string, home = tempHome(), run = startDaemon) {
  const files = paths(home);
  setLan(files.config, true);
  addProject(files.config, home);
  const driver = new FakeRuntime();
  let port = 0;
  async function start(bindPort = port) {
    const daemon = await run({ home, builtins, drivers: [driver], lanBind: { host: "127.0.0.1", port: bindPort } });
    port = daemon.peers.lan.config.port;
    onTestFinished(() => daemon.close());
    const local = await Client.connect(files.socket);
    onTestFinished(() => local.close());
    return { daemon, local };
  }
  const { daemon, local } = await start();
  const { device } = daemon.peers.lan;
  const pair = () => local.request({ type: "CreatePairingOffer" });
  const { secretKey } = generateKeyPair();
  const url = `ws://127.0.0.1:${port}`;

  async function dial(target: string | Uint8Array, key = secretKey) {
    const ws = new WebSocket(url);
    onTestFinished(() => ws.terminate());
    await once(ws, "open");
    return secureClient(ws, device, typeof target === "string"
      ? { pairingLink: target } : { trustedHost: { deviceId: device.id, publicKey: target } }, key);
  }
  return { daemon, local, dial, pair, start, url, files, port, home };
}

it.each([
  ["完整 App", "Contents/Resources/daemon", "app"],
  ["独立服务", "daemon", "standalone"],
  ["源码运行", undefined, undefined],
])("%s 的版本和安装方式经本机和局域网 Welcome 送达", async (_, layout, install) => {
  const home = tempHome();
  let run = startDaemon;
  let version = JSON.parse(readFileSync("package.json", "utf8")).version;
  if (layout) {
    version = "0.2.0-alpha.2+7ca6b8e217a6";
    const root = join(home, "runtime", version, layout);
    cpSync("src", join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ version, type: "module" }));
    symlinkSync(version, join(home, "runtime/current"));
    ({ startDaemon: run } = await import(join(home, "runtime/current", layout, "src/api/server.ts")));
  }
  const { files, pair, dial } = await launchLan(undefined, home, run);
  const daemon = { version, ...(install && { install }) };
  const socket = connect(files.socket);
  onTestFinished(() => { socket.destroy(); });
  socket.write(JSON.stringify({ type: "Hello", versions: PROTOCOL_VERSIONS }) + "\n");
  const [data] = await once(socket, "data");
  expect(JSON.parse(data.toString())).toMatchObject({ type: "Welcome" });
  expect(JSON.parse(data.toString()).daemon).toEqual(daemon);
  const remote = await dial((await pair()).link);
  expect(await remote.hello()).toHaveProperty("daemon", daemon);
});

it("配对只用一次，信任与主机密钥重启保留，撤销断开所有连接并拒绝重连", async () => {
  const { daemon, local, pair, dial, files, port, start } = await launchLan();
  const status = await local.request({ type: "GetLanStatus" });
  expect(status).toMatchObject({ type: "LanStatus", enabled: true, port });
  const { link } = await pair();
  const { publicKey, addresses } = parsePairingLink(link);
  if (status.tailscaleAddress) expect(addresses).toContain(status.tailscaleAddress);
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
  expect(clients[0]).not.toHaveProperty("initialGrant");
  expect(JSON.parse(readFileSync(files.trustedClients, "utf8"))).toEqual([{ ...clients[0], initialGrant: true }]);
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

it("同一设备再次扫码才更新配对时间，普通重连不会消耗邀请或改变授权", async () => {
  const { local, dial, pair, files } = await launchLan();
  const initial = (await pair()).link;
  const first = await dial(initial);
  await first.hello();
  const read = () => JSON.parse(readFileSync(files.trustedClients, "utf8")) as { clientId: string; pairedAt: number }[];
  const [before] = read();
  const { link } = await pair();
  const reconnect = await dial(parsePairingLink(initial).publicKey);
  await reconnect.hello();
  expect(read()).toEqual([before]);
  const repaired = await dial(link);
  await repaired.hello();
  const clients = (await local.request({ type: "ListTrustedClients" })).clients;
  expect(clients).toHaveLength(1);
  expect(clients[0]!.pairedAt).toBeGreaterThan(before!.pairedAt);
  expect(read()).toEqual([{ ...before, pairedAt: clients[0]!.pairedAt }]);
  await expect(dial(link)).rejects.toMatchObject({ reason: "pairing_used" });
});

it("本机和配对用户修改显示设置，分别通知电脑和项目，重启保留并可逐项恢复", async () => {
  const { daemon, home, files, local, pair, dial, start } = await launchLan();
  const { link } = await pair();
  const user = await dial(link);
  await user.hello(clientFeatures);
  const old = await dial(parsePairingLink(link).publicKey);
  await old.hello();
  const { id: deviceId, name: defaultName } = local.device!;
  const icon = { type: "emoji", emoji: "👩🏽‍💻" } as const;
  const name = "电脑".repeat(100);
  const changed = once(local, "device");
  const update = { type: "UpdateDevice", name, icon } as const;
  expect(await user.call(update)).toMatchObject({ result: { type: "Device", id: deviceId, name, icon } });
  expect(await changed).toEqual([{ type: "Device", id: deviceId, name, icon }]);
  expect(await old.call(update)).toMatchObject({ error: { code: "PeerUnsupported" } });
  expect(await local.request({ type: "GetPeerIdentity" })).toMatchObject({ deviceId, name });
  await local.request({ type: "UpdateDevice", name: "主机" });
  expect(await user.next()).toMatchObject({ type: "DeviceUpdated", device: { name: "主机", icon } });

  await local.request({ type: "ListProjects", subscribe: true });
  const list = once(local, "list");
  const project = { type: "UpdateProject", projectId: home, name: "工作", icon } as const;
  expect(await user.call(project)).toMatchObject({ result: { type: "Project", id: home, path: home, name: "工作", icon } });
  expect(await list).toEqual(["projects"]);
  await expect(local.request({ ...project, projectId: "missing" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  expect(await local.request({ type: "UpdateProject", projectId: home, icon: null })).not.toHaveProperty("icon");
  const avatar = { type: "text", text: "登录" } as const;
  expect(await user.call({ type: "UpdateProject", projectId: home, avatar, color: "teal" })).toMatchObject({ result: { avatar, color: "teal" } });
  expect(await user.call({ type: "ReadProjectAvatar", projectId: home })).toMatchObject({ error: { code: "NotFound" } });
  expect(statSync(files.config).mode & 0o777).toBe(0o600);
  await daemon.close();
  const { local: again } = await start();
  expect(again.device).toEqual({ type: "Device", id: deviceId, name: "主机", icon });
  expect((await again.request({ type: "ListProjects" })).projects).toMatchObject([{ id: home, path: home, name: "工作", avatar, color: "teal" }]);
  expect(await again.request({ type: "UpdateDevice", name: null, icon: null }))
    .toEqual({ type: "Device", id: deviceId, name: defaultName });
  expect(await again.request({ type: "UpdateProject", projectId: home, name: null }))
    .toMatchObject({ id: home, name: basename(home), path: home });
});

it("审批和提问记下作答设备：本机、已配对客户端，绑定过的电脑带设备 ID", async () => {
  const { local, pair, dial } = await launchLan();
  const project = await local.request({ type: "AddProject", path: tempHome() });
  const { runtimes } = await local.request({ type: "ListRuntimes" });
  const session = await local.request({ type: "CreateSession", projectId: project.id, runtimeId: runtimes[0]!.id });
  const { id: sessionId } = session;
  const user = await dial((await pair()).link);
  await user.hello({ ...peerFeatures, hostRoutes: false });
  const items = async () => (await local.request({ type: "GetSnapshot", sessionId })).items;
  async function answer(text: "approve" | "ask", send: (command: Command) => Promise<unknown>) {
    await local.request({ type: "SendTurn", sessionId, text });
    const pending = await vi.waitFor(async () => {
      const item = (await items()).find(i => (i.type === "approval" || i.type === "question") && i.status === "pending");
      if (!item) throw new Error("Not pending");
      return item;
    });
    await send(pending.type === "approval" ? { type: "DecideApproval", sessionId, approvalId: pending.id, decision: "allowOnce" }
      : { type: "AnswerQuestion", sessionId, questionId: pending.id, answer: { selected: ["1"], text: "" } });
    // 上一轮结束后才能发下一条。
    await vi.waitFor(async () => expect((await local.request({ type: "GetSnapshot", sessionId })).entities
      .filter(e => e.type === "Turn" && e.status === "running")).toEqual([]));
    return (await items()).find(i => i.id === pending.id);
  }
  await local.request({ type: "UpdateDevice", name: "本机" });
  const mine = await answer("approve", command => local.request(command));
  expect(mine).toMatchObject({ decidedBy: "user", answeredOn: { deviceId: project.deviceId, name: "本机" } });
  const remote = await answer("ask", command => user.call(command));
  expect(remote).toMatchObject({ status: "answered", answeredOn: { name: "Workstation" } });
  expect(remote).not.toHaveProperty("answeredOn.deviceId");
  await user.call({ type: "BindDelegationPeer", daemonPublicKey: key().id, deviceId: "source", name: "Source" });
  expect(await answer("approve", command => user.call(command))).toMatchObject({ answeredOn: { deviceId: "source", name: "Source" } });
});

it("跳过提问仅供协商了该能力的用户，旧连接和会话工具不能代跳", async () => {
  const { local, pair, dial, files } = await launchLan();
  const { runtimes: [runtime] } = await local.request({ type: "ListRuntimes" });
  const { id: sessionId } = await local.request({ type: "CreateSession", runtimeId: runtime!.id });
  const { id: turnId } = await local.request({ type: "SendTurn", sessionId, text: "ask" });
  const question = async () => (await local.request({ type: "GetSnapshot", sessionId })).items.find(i => i.type === "question");
  await vi.waitFor(async () => expect(await question()).toMatchObject({ status: "pending", canSkip: true }));
  const questionId = (await question())!.id;
  const skip = { type: "SkipQuestion", sessionId, questionId } as const;
  const steer: Command = { type: "SteerTurn", sessionId, turnId, text: "继续", skipQuestions: [questionId] };
  const { link } = await pair();
  const old = await dial(link);
  await old.hello({ questionBatches: true });
  const mcp = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => mcp.close());
  expect(mcp.features.questionSkipping).toBe(false);
  for (const command of [skip, steer]) {
    expect(await old.call(command)).toMatchObject({ error: { code: "PeerUnsupported" } });
    await expect(mcp.request(command)).rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  }
  expect(await question()).toMatchObject({ status: "pending" });
  const user = await dial(parsePairingLink(link).publicKey);
  await user.hello({ questionSkipping: true });
  expect(await user.call(skip)).toMatchObject({ result: { type: "Ok" } });
  expect(await question()).toMatchObject({ skipped: true, status: "expired" });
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

it("已配对用户协商日志管理后可开关和清理，未协商时拒绝", async () => {
  const { pair, dial, local } = await launchLan();
  const { link } = await pair();
  const old = await dial(link);
  await old.hello();
  expect(await old.call({ type: "GetLogStatus" })).toMatchObject({ error: { code: "PeerUnsupported" } });
  const remote = await dial(parsePairingLink(link).publicKey);
  await remote.hello({ logManagement: true });
  expect(await remote.call({ type: "ReadLogs" })).toMatchObject({ error: { code: "PeerUnsupported" } });
  const reader = await dial(parsePairingLink(link).publicKey);
  await reader.hello({ logExport: true });
  expect(await reader.call({ type: "ReadLogs" })).toMatchObject({ result: { type: "LogData", truncated: false } });
  expect(await reader.call({ type: "ClearLogs" })).toMatchObject({ error: { code: "PeerUnsupported" } });
  expect(await remote.call({ type: "SetTestLogging", enabled: true })).toMatchObject({ result: { testEnabled: true } });
  const { testExpiresAt } = await local.request({ type: "GetLogStatus" });
  expect(await remote.call({ type: "ClearLogs" })).toMatchObject({ result: { sizeBytes: 0, testExpiresAt } });
  expect(await remote.call({ type: "GetLogStatus" })).toMatchObject({ result: { testEnabled: true, testExpiresAt } });
  expect(await remote.call({ type: "SetTestLogging", enabled: false })).toMatchObject({ result: { testEnabled: false } });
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

it("已配对用户协商目录能力后能浏览和登记项目，管理操作仍只限本机", async () => {
  const { home, local, dial, pair } = await launchLan();
  const root = join(home, "projects");
  const repo = join(root, "repo");
  const alias = join(root, "alias");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  mkdirSync(join(root, ".hidden"));
  mkdirSync(join(root, "other"));
  const denied = join(root, "private");
  mkdirSync(denied);
  chmodSync(denied, 0);
  onTestFinished(() => chmodSync(denied, 0o700));
  writeFileSync(join(root, "file"), "");
  symlinkSync(repo, alias);
  symlinkSync("missing", join(root, "broken"));
  symlinkSync("loop", join(root, "loop"));
  symlinkSync("file", join(root, "file-link"));
  const { link } = await pair();
  const old = await dial(link);
  await old.hello({ sessionManagement: true, assistSettings: true });
  const legacy = await old.call({ type: "GetAssistSettings" });
  expect(legacy).toMatchObject({ type: "Response", result: { title: { mode: "auto" } } });
  expect(legacy).not.toHaveProperty("result.suggestion");
  expect(await old.call({ type: "SetAssistSettings", suggestion: { mode: "off" } })).toMatchObject({ error: { code: "PeerUnsupported" } });
  expect(await old.call({ type: "SuggestInput", sessionId: "s", turnId: "t" })).toMatchObject({ error: { code: "PeerUnsupported" } });
  const add = { type: "AddProject" as const, path: alias };
  const read = { type: "ListDirectory" as const, path: root };
  const createDir = { type: "CreateDirectory", parent: root, name: "sample" } as const;
  const preview = { type: "PreviewProject", path: repo } as const;
  for (const command of [add, read, createDir, preview]) expect(await old.call(command)).toMatchObject({ error: { code: "PeerUnsupported" } });
  const remote = await dial(parsePairingLink(link).publicKey);
  await remote.hello(clientFeatures);
  const result = await local.request(read);
  vi.stubEnv("HOME", root);
  try {
    expect(await local.request({ type: "ListDirectory" })).toEqual({ ...result, home: root });
  } finally {
    vi.unstubAllEnvs();
  }
  expect(result).toMatchObject({ path: root, parent: home, directories: [
    { name: "alias", path: alias, isGitRepository: true },
    { name: "other", path: join(root, "other"), isGitRepository: false },
    { name: "repo", path: repo, isGitRepository: true },
  ] });
  expect(await remote.call(read)).toMatchObject({ type: "Response", result });
  const top = await remote.call({ ...read, path: "/" });
  expect(top).toMatchObject({ type: "Response", result: { path: "/" } });
  expect(top).not.toHaveProperty("result.parent");
  expect(await remote.call({ ...read, path: alias })).toMatchObject({ result: { path: repo, directories: [] } });
  for (const path of ["relative", join(root, "missing"), join(root, "file"), denied, join(root, "loop")]) {
    expect(await remote.call({ ...read, path })).toMatchObject({ type: "Error", error: {
      code: path === denied ? "PermissionDenied" : "InvalidArguments",
    } });
    expect(await remote.call({ ...add, path })).toMatchObject({ type: "Error" });
  }
  expect(await remote.call(createDir)).toMatchObject({ result: { path: join(root, "sample"), directories: [] } });
  expect(await remote.call(preview)).toMatchObject({ result: { type: "ProjectPreview", existing: false } });
  expect(await remote.call({ ...add, settings: { avatarSource: "initials" } })).toMatchObject({
    result: { path: repo, avatarSource: "initials", repository: { branch: "main" } },
  });
  await local.request({ ...add, path: repo });
  expect((await local.request({ type: "ListProjects" })).projects.map(p => p.path)).toEqual([home, repo]);
  const removal = { type: "RemoveProject" as const, projectId: repo };
  const search = { type: "SearchFiles" as const, projectId: repo, query: "", limit: 1 };
  for (const command of [removal, search, { type: "ListCommands" as const }]) {
    expect(await old.call(command)).toMatchObject({ error: { code: "PeerUnsupported" } });
  }
  expect(await remote.call({ type: "ListCommands" })).toMatchObject({ result: { type: "CommandList" } });
  expect(await remote.call(search)).toMatchObject({ result: { type: "FileMatches" } });
  expect(await remote.call(removal)).toMatchObject({ result: { type: "ProjectRemoved", superAgentIds: [] } });
  expect((await local.request({ type: "ListProjects" })).projects.map(p => p.path)).toEqual([home]);
  expect(await remote.call({ type: "GetPeerIdentity" })).toMatchObject({ error: { code: "Forbidden" } });
  expect(await remote.call({ type: "GetAssistSettings" })).toMatchObject({ result: { title: { mode: "auto" } } });
  expect(await remote.call({ type: "GetInstructionSettings" })).toMatchObject({ result: { type: "InstructionSettings" } });
  expect(await remote.call({ type: "SetInstructionSettings", base: false })).toMatchObject({ result: { base: false } });
  expect(await local.request({ type: "GetInstructionSettings" })).toMatchObject({ base: false });
  expect(await remote.call({ type: "GetProxySettings" })).toMatchObject({ result: { type: "ProxySettings", system: true } });
  expect(await remote.call({ type: "SetProxySettings", system: false })).toMatchObject({ result: { system: false } });
  expect(await local.request({ type: "GetProxySettings" })).toEqual({ type: "ProxySettings", system: false });
  expect(await remote.call({ type: "SetAssistSettings", title: { mode: "off" } })).toMatchObject({ result: { title: { mode: "off" } } });
  expect(await remote.call({ type: "SetAssistSettings", suggestion: { mode: "off" } })).toMatchObject({
    result: { title: { mode: "off" }, suggestion: { mode: "off" } },
  });
  expect(await local.request({ type: "GetAssistSettings" })).toMatchObject({ title: { mode: "off" }, suggestion: { mode: "off" } });
});

it("已配对用户能订阅插件列表和变更，不能远端预览、安装、启停或移除", async () => {
  const { local, dial, pair } = await launchLan();
  const remote = await dial((await pair()).link);
  await remote.hello({ plugins: true });
  const builtin = { manifest: { id: "workbench" }, builtin: true };
  expect(await remote.call({ type: "ListPlugins", subscribe: true })).toMatchObject({
    type: "Response", result: { type: "PluginList", plugins: [builtin] },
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
  expect(await remote.call({ type: "ListPlugins" })).toMatchObject({ type: "Response", result: { plugins: [builtin, plugin] } });
});

it("已配对用户协商后可远程启停内置插件及其开关，不能关闭内置 Domo，其他插件和 MCP 仍被拒绝", async () => {
  const builtins = tempHome();
  cpSync(sessionProbe(true, "memory"), join(builtins, "memory"), { recursive: true });
  cpSync(sessionProbe(false, "super-agent"), join(builtins, "super-agent"), { recursive: true });
  const { local, dial, pair, files } = await launchLan(builtins);
  const { link } = await pair();
  const remote = await dial(link);
  await remote.hello({ plugins: true, builtinPlugins: true });
  const set = (pluginId: string, enabled: boolean, rest = {}) =>
    remote.call({ type: "SetPluginEnabled", pluginId, enabled, ...rest });
  const lead = "super-agent";
  expect((await local.request({ type: "ListPlugins" })).plugins).toMatchObject([
    { enabled: false, autoBind: false }, { enabled: true }, { enabled: false, autoBind: false },
  ]);
  expect(await set("memory", true)).toMatchObject({ result: { enabled: true, autoBind: true } });
  expect(await set("memory", true, { autoBind: false })).toMatchObject({ result: { autoBind: true } });
  expect(await set("memory", false)).toMatchObject({ result: { enabled: false, autoBind: false } });

  const forbidden = { type: "Error", error: { code: "Forbidden" } };
  expect(await set(lead, false)).toMatchObject(forbidden);
  expect(await set(lead, true)).toMatchObject({ result: { enabled: true, status: "running" } });
  expect(await set(lead, true, { autoBind: true })).toMatchObject(forbidden);
  const path = "test/fixtures/plugins/probe";
  const { digest } = await local.request({ type: "InspectPlugin", path });
  const install = { type: "InstallPlugin", path, digest } as const;
  await local.request(install);
  expect(await set("probe", true)).toMatchObject(forbidden);
  for (const command of [{ type: "InspectPlugin", path }, install, { type: "RemovePlugin", pluginId: lead },
    { type: "RemovePlugin", pluginId: "probe" }] as const) expect(await remote.call(command)).toMatchObject(forbidden);

  const old = await dial(parsePairingLink(link).publicKey);
  await old.hello({ plugins: true });
  expect(await old.call({ type: "SetPluginEnabled", pluginId: "memory", enabled: true })).toMatchObject(forbidden);
  const { runtimes: [runtime] } = await local.request({ type: "ListRuntimes" });
  const { projects: [project] } = await local.request({ type: "ListProjects" });
  const { id: sessionId } = await local.request({ type: "CreateSession", runtimeId: runtime!.id, projectId: project!.id });
  const mcp = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => mcp.close());
  expect(mcp.features).toMatchObject({ displaySettings: false, projectAvatars: false });
  await expect(mcp.request({ type: "UpdateDevice", name: "禁止" })).rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  await expect(mcp.request({ type: "SetPluginEnabled", pluginId: lead, enabled: false }))
    .rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  expect((await local.request({ type: "ListPlugins" })).plugins.find(p => p.manifest.id === lead)?.enabled).toBe(true);
});

it("已配对用户可以打开面板、读取界面文件并收到输出，旧客户端被拒绝", async () => {
  const { local, dial, pair, home } = await launchLan();
  const path = "test/fixtures/plugins/panels", pluginId = "panels";
  const { digest } = await local.request({ type: "InspectPlugin", path });
  await local.request({ type: "InstallPlugin", path, digest });
  await local.request({ type: "SetPluginEnabled", pluginId, enabled: true });
  const project = (await local.request({ type: "ListProjects" })).projects[0]!;
  const open = { type: "OpenPluginPanel", pluginId, viewId: "web", projectId: project.id } as const;
  const { link } = await pair();
  const remote = await dial(link);
  await remote.hello({ plugins: true });
  expect(await remote.call(open)).toMatchObject({ error: { code: "PeerUnsupported" } });
  const current = await dial(parsePairingLink(link).publicKey);
  await current.hello({ plugins: true, pluginPanels: true });
  expect(await current.call({ type: "GetPluginAsset", pluginId, path: "ui/index.html" })).toMatchObject({ result: { type: "PluginAsset" } });
  expect(await current.call({ type: "GetPluginAsset", pluginId, path: "main.mjs" })).toMatchObject({ error: { code: "Forbidden" } });
  const opened = await current.call(open);
  expect(opened).toMatchObject({ result: { type: "PluginPanelOpened", context: { projectId: project.id, cwd: home, computer: { name: local.device!.name, local: false } } } });
  if (opened.type !== "Response" || opened.result.type !== "PluginPanelOpened") throw new Error("Expected panel");
  const { streamId } = opened.result;
  current.send({ type: "Credit", streamId, credit: 1 });
  expect(await current.call({ type: "PluginPanelMessage", streamId, payload: { hi: 1 } })).toMatchObject({ result: { type: "Ok" } });
  expect(await current.next()).toEqual({ type: "PluginPanelData", streamId, payload: { hi: 1 } });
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
  next.credit(9);
  for (let seq = 2; seq <= 10; seq++) {
    const frame = await next.next();
    expect(frame).toMatchObject({ type: "StreamData", event: { sessionId, seq } });
    if (seq === 8) expect(frame).toMatchObject({ event: { type: "ItemUpdated", item: { type: "agentMessage", text } } });
  }
});

it("已配对用户协商心跳后得到回应，断网 60 秒后连接和推送一起释放", async () => {
  const { daemon, dial, pair } = await launchLan();
  const { link } = await pair();
  const remote = await dial(link);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  await remote.hello({ heartbeat: true, displaySettings: true });
  const pushes = daemon.peers.listenerCount("device");
  vi.advanceTimersByTime(59_999);
  remote.send({ type: "Ping" });
  expect(await remote.next()).toEqual({ type: "Pong" });
  vi.advanceTimersByTime(59_999);
  expect(daemon.peers.listenerCount("device")).toBe(pushes);
  vi.advanceTimersByTime(1);
  await remote.closed;
  expect(daemon.peers.listenerCount("device")).toBe(pushes - 1);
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

it("忘记来源后保留用户配对，重启、原钥或换钥补绑都不能重新取得授权", async () => {
  const { dial, pair, local, daemon, start } = await launchLan();
  const { link } = await pair();
  const { publicKey } = parsePairingLink(link);
  const user = await dial(link);
  await user.hello({ ...peerFeatures, hostRoutes: false });
  const bind = (daemonPublicKey: string) => ({
    type: "BindDelegationPeer" as const, daemonPublicKey, deviceId: "source", name: "Source",
  });
  const first = key().id;
  expect(await user.call(bind(first))).toMatchObject({ result: { peerId: first } });
  expect(await local.request({ type: "GetPeerGrant", peerId: first })).toMatchObject({ enabled: true, access: "full" });
  await local.request({ type: "SetPeerGrant", peerId: first, enabled: false });
  await local.request({ type: "ForgetPeer", peerId: first });
  await daemon.close();
  const next = await start();
  const again = await dial(publicKey);
  await again.hello({ ...peerFeatures, hostRoutes: false });
  for (const peerId of [first, key().id]) {
    expect(await again.call(bind(peerId))).toMatchObject({ result: { peerId } });
    expect(await next.local.request({ type: "GetPeerGrant", peerId })).toMatchObject({ enabled: false });
    await next.local.request({ type: "ForgetPeer", peerId });
  }
});

it("旧用户配对可补绑，用户和 daemon 公钥分离，换钥不继承授权", async () => {
  const { dial, pair, local, daemon } = await launchLan();
  const { link } = await pair();
  const user = await dial(link);
  await user.hello({ ...peerFeatures, hostRoutes: false });
  const { clients } = await local.request({ type: "ListTrustedClients" });
  const bind = (daemonPublicKey: string) => ({
    type: "BindDelegationPeer" as const, daemonPublicKey, deviceId: "source", name: "Source",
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
  remote.send({ type: "Hello", versions: PROTOCOL_VERSIONS,
    features: { ...peerFeatures, agentApproval: false, logManagement: true, logExport: true, superAgentSettings: true, sessionActivity: true, snapshotPaging: true, peerRelay: true } });
  expect(await remote.next()).toMatchObject({ type: "Welcome",
    features: { remoteRun: true, logExport: false, sessionActivity: false, snapshotPaging: false, peerRelay: false, heartbeat: true, hostRoutes: true } });
  expect(await remote.next()).toMatchObject({ type: "HostRoutes" });
  expect(await remote.call({ type: "SetSuperAgentSettings", sessionId: "p", agentApproval: true }))
    .toMatchObject({ error: { code: "PeerUnsupported" } });
  expect(await remote.call({ type: "DecideRemoteApproval", key: { parentSessionId: "p", delegationId: "d" },
    approvalId: "a", decision: "escalate" })).toMatchObject({ error: { code: "PeerUnsupported" } });
  expect(await remote.call({ type: "ListSessions" })).toMatchObject({ error: { code: "PermissionDenied" } });
  for (const command of [
    { type: "AddProject", path: "/" }, { type: "ListDirectory" }, { type: "SetLanEnabled", enabled: false },
    { type: "GetAssistSettings" }, { type: "SetAssistSettings", title: { mode: "off" } },
    { type: "SuggestInput", sessionId: "s", turnId: "t" }, { type: "SetAssistSettings", suggestion: { mode: "auto" } },
    { type: "GetInstructionSettings" }, { type: "SetInstructionSettings", base: false },
    { type: "GetProxySettings" }, { type: "SetProxySettings", system: false },
    { type: "ListCommands" }, { type: "SearchFiles", projectId: "work", query: "", limit: 1 }, { type: "RemoveProject", projectId: "work" },
    { type: "ReadProjectAvatar", projectId: "work" }, { type: "UpdateProject", projectId: "work", color: "teal" },
    { type: "GetDaemonStatus" }, { type: "StopDaemon" }, { type: "StopDaemon", forcePid: process.pid },
    { type: "GetLogStatus" }, { type: "SetTestLogging", enabled: true }, { type: "ClearLogs" }, { type: "ReadLogs" }, { type: "GetUpdateStatus" },
  ] as const) expect(await remote.call(command)).toMatchObject({ type: "Error", error: { code: "PeerUnsupported" } });
  const resolve = request({ type: "ResolveDelegationTarget" });
  const identity = vi.fn();
  daemon.peers.handleRequest = async caller => {
    identity(caller);
    return { type: "ResolvedTarget", targets: [] };
  };
  const forged = { ...resolve, command: { ...resolve.command, sourcePeerId: key().id } };
  remote.send(forged);
  expect(await remote.next()).toMatchObject({ type: "Response" });
  expect(identity).toHaveBeenCalledWith({ sourcePeerId: first.id, agentApproval: false, backgroundTasks: true });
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
    const daemon = await startDaemon({ home, lanBind: { host: "127.0.0.1", port: 0 } });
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

it("重新连接后委派目录用双方的新名称，委派通道无权修改显示设置", async () => {
  const { b, client, daemon, source, peerId, enable, wait } = await paired();
  await wait({ state: "online" });
  await expect(daemon.peers.request(peerId, { type: "UpdateProject", projectId: b.home, name: "禁止" }))
    .rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  await client.request({ type: "UpdateDevice", name: "来源" });
  await b.local.request({ type: "UpdateDevice", name: "目标" });
  await client.request({ type: "SetPeerEnabled", peerId, enabled: false });
  await client.request({ type: "ListPeers", subscribe: true });
  await b.local.request({ type: "ListPeers", subscribe: true });
  const incoming = once(b.local, "peer");
  const updates: PeerTarget[] = [];
  client.on("peer", item => updates.push(item));
  await enable();
  await wait({ state: "online", name: "目标" });
  expect(await incoming).toMatchObject([{ peerId: source, name: "来源" }]);
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ peerId, name: "目标", state: "online" }));
});

it("一份邀请关联两把密钥，默认单向完全档，关闭授权后退避重连", async () => {
  const { b, client, daemon, files, source, target, peerId, localLink, grant, wait } = await paired();
  expect(target).toMatchObject({ state: "connecting", outboundRegistered: true, outboundEnabled: true });
  await wait({ state: "online" });
  expect(await client.request({ type: "GetLanStatus" })).toMatchObject({ enabled: false });
  expect(await b.local.request({ type: "GetPeerIdentity" })).toMatchObject({ peerId });
  expect((await b.local.request({ type: "ListPeers" })).peers).toMatchObject([{ peerId: source, outboundRegistered: false, outboundEnabled: false }]);
  expect(await b.local.request({ type: "GetPeerGrant", peerId: source }))
    .toMatchObject({ enabled: true, access: "full", policyRevision: 0 });
  await expect(client.request({ type: "GetPeerGrant", peerId })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  await expect(client.request({ type: "PairPeer", link: localLink })).rejects.toMatchObject({ detail: { code: "PairingUsed" } });
  expect(readFileSync(files.peerTargets, "utf8")).not.toContain("secret");
  for (const file of [files.hostKey, files.peerClientKey, files.peerTargets]) expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(files.peerClientKey)).not.toEqual(readFileSync(files.hostKey));
  const updates: PeerTarget[] = [];
  client.on("peer", peer => updates.push(peer));
  await client.request({ type: "ListPeers", subscribe: true });
  await b.local.request({ type: "SetPeerGrant", peerId: source, enabled: false });
  await wait({ state: "error", error: "RemoteDelegationDisabled" });
  await expect(daemon.peers.request(peerId, { type: "ResolveDelegationTarget" }))
    .rejects.toMatchObject({ detail: { code: "RemoteDelegationDisabled" } });
  expect(await grant()).toMatchObject({ enabled: true, access: "full", policyRevision: 2 });
  await wait({ state: "online", features: peerFeatures });
  await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ peerId, state: "online" }));
  const { clients } = await b.local.request({ type: "ListTrustedClients" });
  await b.local.request({ type: "RevokeTrustedClient", clientId: clients[0]!.clientId });
  await wait({ state: "offline" });
  await expect(b.local.request({ type: "GetPeerGrant", peerId: source })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  await wait({ error: "PeerIdentityMismatch" });
  await client.request({ type: "ForgetPeer", peerId });
  expect((await client.request({ type: "ListPeers" })).peers).toEqual([]);
  expect(updates.at(-1)).toMatchObject({ peerId, outboundRegistered: false, outboundEnabled: false });
});

it("重启和重复关联保留两端禁用，撤销后新邀请才恢复默认授权", async () => {
  const { b, client, daemon, source, peerId, start, wait } = await paired();
  await wait({ state: "online" });
  await client.request({ type: "SetPeerEnabled", peerId, enabled: false });
  const grant = await b.local.request({ type: "SetPeerGrant", peerId: source, enabled: false });
  await daemon.close();
  await b.daemon.close();
  const a2 = await start();
  const b2 = await b.start();
  expect((await a2.client.request({ type: "ListPeers" })).peers)
    .toMatchObject([{ peerId, outboundRegistered: true, outboundEnabled: false }]);
  expect((await b2.local.request({ type: "ListPeers" })).peers)
    .toMatchObject([{ peerId: source, outboundRegistered: false, outboundEnabled: false }]);
  const pair = async () => {
    const { link } = await b2.local.request({ type: "CreatePairingOffer" });
    return a2.client.request({ type: "PairPeer", link: encodePairingLink({
      ...parsePairingLink(link), addresses: ["127.0.0.1:" + b.port],
    }) });
  };
  expect(await pair()).toMatchObject({ outboundEnabled: false });
  expect(await b2.local.request({ type: "GetPeerGrant", peerId: source })).toEqual(grant);
  const { clients } = await b2.local.request({ type: "ListTrustedClients" });
  await b2.local.request({ type: "RevokeTrustedClient", clientId: clients[0]!.clientId });
  await a2.client.request({ type: "ForgetPeer", peerId });
  expect(await pair()).toMatchObject({ outboundEnabled: true });
  expect(await b2.local.request({ type: "GetPeerGrant", peerId: source })).toMatchObject({
    enabled: true, access: "full", projectOverrides: [], policyRevision: 0,
  });
});

it("旧版调低过授权的电脑升级后关闭，没调低的不变", async () => {
  const { b, source, wait } = await paired();
  await wait({ state: "online" });
  const file = b.files.trustedClients;
  let { daemon, local } = b;
  for (const [grant, enabled] of [
    [{ access: "full", projectOverrides: [{ projectId: b.home, access: "full" }] }, true],
    [{ access: "full", projectOverrides: [{ projectId: b.home, access: "read-only" }] }, false],
    [{ access: "collaborate", projectOverrides: [] }, false],
  ] as const) {
    await daemon.close();
    const [client] = JSON.parse(readFileSync(file, "utf8"));
    writePrivateJson(file, [{ ...client, binding: { ...client.binding, grant: { ...client.binding.grant, enabled: true, ...grant } } }]);
    ({ daemon, local } = await b.start());
    expect(await local.request({ type: "GetPeerGrant", peerId: source })).toMatchObject({ enabled, access: "full", projectOverrides: [] });
  }
});

it("热关闭断开入站用户和 peer，保留本机 socket、信任和出站，旧邀请失效", async () => {
  const { b, daemon, client, wait, peerId, files } = await paired();
  await wait({ state: "online" });
  const outbound = daemon.peers.online(peerId);
  const set = (enabled: boolean) => ({ type: "SetLanEnabled" as const, enabled });
  const remote = await b.dial((await b.pair()).link);
  await remote.hello(clientFeatures);
  const old = await b.pair();
  expect(await remote.call(set(false))).toMatchObject({ error: { code: "PeerUnsupported" } });
  await b.local.request(set(false));
  await remote.closed;
  await wait({ state: "offline" });
  expect(readLan(b.files.config)).toEqual({ enabled: false, port: b.port });
  await expect(b.pair()).rejects.toMatchObject({ detail: { code: "LanDisabled" } });
  expect((await b.local.request({ type: "ListTrustedClients" })).clients).toHaveLength(2);
  await b.local.request(set(true));
  await expect(b.dial(old.link)).rejects.toThrow("Disconnected");
  await wait({ state: "online" });
  expect(daemon.peers.online(peerId)).not.toBe(outbound);
  const current = daemon.peers.online(peerId);
  const enabled = await client.request(set(true));
  expect(enabled.port).toBeGreaterThan(0);
  expect(readLan(files.config)).toEqual({ enabled: true, port: enabled.port });
  await client.request(set(false));
  expect(daemon.peers.online(peerId)).toBe(current);
});

it("离线启用的端口在启动时被占用，关闭监听并保留本机管理入口", async () => {
  const { port } = await launchLan();
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true, port);
  const daemon = await startDaemon({ home, lanBind: { host: "127.0.0.1", port } });
  onTestFinished(() => daemon.close());
  const client = await Client.connect(files.socket);
  onTestFinished(() => client.close());
  expect(readLan(files.config)).toEqual({ enabled: false, port });
  expect(await client.request({ type: "GetLanStatus" })).toMatchObject({ enabled: false, port });
});

it("端口占用或配置写失败不替换监听，连续开关按请求顺序提交", async () => {
  const { local, files, port, dial, pair } = await launchLan();
  const other = await launchLan();
  const set = (enabled: boolean, port?: number) => local.request({ type: "SetLanEnabled", enabled, port });
  const initial = readLan(files.config);
  await expect(set(true, other.port)).rejects.toMatchObject({ detail: { code: "LanListenFailed",
    message: expect.stringContaining("EADDRINUSE") } });
  expect(readLan(files.config)).toEqual(initial);
  expect(await local.request({ type: "GetLanStatus" })).toMatchObject({ enabled: true, port });
  const remote = await dial((await pair()).link);
  await remote.hello();
  await Promise.all([set(false), set(true), set(false)]);
  expect(readLan(files.config)).toEqual({ enabled: false, port });
  await expect(set(true, other.port)).rejects.toMatchObject({ detail: { code: "LanListenFailed" } });
  expect(readLan(files.config)).toEqual({ enabled: false, port });
  expect(await local.request({ type: "GetLanStatus" })).toMatchObject({ enabled: false, port });
  writeFileSync(`${files.config}.${process.pid}.tmp`, "");
  await expect(set(true)).rejects.toMatchObject({ detail: { code: "LanConfigFailed" } });
  expect(readLan(files.config)).toEqual({ enabled: false, port });
  expect(await local.request({ type: "GetLanStatus" })).toMatchObject({ enabled: false, port });
});

it("并发请求和推送共用一条认证连接，按请求复核授权，禁用即断开", async () => {
  const { b, daemon, source, peerId, enable, grant, wait } = await paired();
  await grant();
  await wait({ state: "online" });
  const original = daemon.peers.online(peerId);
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
  expect(daemon.peers.online(peerId)).toBe(original);
  expect(seen).toHaveBeenCalledTimes(3);
  for (const command of [
    { type: "ListTrustedClients" }, { type: "SetPeerGrant", peerId: source, enabled: true },
    { type: "GetPeerIdentity" }, { type: "CreatePairingOffer" }, { type: "UpdateRuntime", runtimeId: "x" },
    { type: "ListSessions" }, { type: "ListPeers" }, { type: "ForgetPeer", peerId: source },
  ] as const) await expect(call(command)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  expect(seen).toHaveBeenCalledTimes(3);
  const set = { type: "SetPeerGrant", peerId: source } as const;
  // 旧版客户端还会按电脑或项目调低授权，拒绝它，授权不变。
  for (const lowered of [{ access: "collaborate" as const }, { projectOverrides: [{ projectId: b.home, access: "read-only" as const }] }]) {
    await expect(b.local.request({ ...set, ...lowered })).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  }
  expect(await b.local.request({ type: "GetPeerGrant", peerId: source })).toMatchObject({ enabled: true, access: "full", policyRevision: 1 });
  await call(fetching);
  expect(seen).toHaveBeenLastCalledWith({ sourcePeerId: source, agentApproval: true, backgroundTasks: true });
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
  const { device } = restarted.daemon.peers.lan;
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
  await vi.waitFor(() => expect(daemon.peers.status(old.id)?.error).toBe("PeerUnsupported"));
  await expect(daemon.peers.request(old.id, { type: "ResolveDelegationTarget" }))
    .rejects.toMatchObject({ detail: { code: "PeerUnsupported" } });
  expect(frames).toHaveBeenCalledTimes(1);
  expect(frames).toHaveBeenCalledWith(expect.objectContaining({ type: "Hello", features: peerFeatures }));
});

it("按需启动的内置插件默认启用，停用后重启仍停用；远程停用会结束面板并通知其他客户端", async () => {
  const builtins = tempHome();
  cpSync("test/fixtures/plugins/panels", join(builtins, "panels"), { recursive: true });
  cpSync("test/fixtures/plugins/probe", join(builtins, "probe"), { recursive: true });
  const { daemon, start, local, dial, pair } = await launchLan(builtins);
  const pluginId = "panels";
  expect((await local.request({ type: "ListPlugins", subscribe: true })).plugins).toMatchObject([
    { builtin: true, enabled: true, status: "idle" }, { builtin: true, enabled: false, status: "disabled" }, { manifest: { id: "workbench" } },
  ]);
  const seen: unknown[] = [];
  local.on("plugin", ({ plugin }) => seen.push(plugin?.enabled));
  local.on("panel", ({ type }) => seen.push(type));
  const project = (await local.request({ type: "ListProjects" })).projects[0]!;
  await local.request({ type: "OpenPluginPanel", pluginId, viewId: "web", projectId: project.id });
  seen.length = 0;
  const remote = await dial((await pair()).link);
  await remote.hello({ plugins: true, builtinPlugins: true });
  expect(await remote.call({ type: "SetPluginEnabled", pluginId, enabled: false })).toMatchObject({ result: { enabled: false } });
  await vi.waitFor(() => expect(seen.toSorted()).toEqual(["StreamEnd", false]));
  await daemon.close();
  const { local: after } = await start();
  expect((await after.request({ type: "ListPlugins" })).plugins[0]).toMatchObject({ enabled: false, status: "disabled" });
});

it("配对用户独立协商总管设置，旧连接只能读取", async () => {
  const { local, dial, pair } = await launchLan();
  const path = sessionProbe(false);
  const { digest } = await local.request({ type: "InspectPlugin", path });
  await local.request({ type: "InstallPlugin", path, digest });
  const { runtimes } = await local.request({ type: "ListRuntimes" });
  const { id: sessionId } = await local.request({ type: "CreateSession",
    runtimeId: runtimes[0]!.id, plugins: [{ pluginId: "probe" }] });
  const { link } = await pair();
  const old = await dial(link);
  await old.hello({ plugins: true, sessionManagement: true, agentApproval: true });
  const command = { type: "SetSuperAgentSettings", sessionId, agentApproval: false } as const;
  expect(await old.call(command)).toMatchObject({ error: { code: "PeerUnsupported" } });
  const user = await dial(parsePairingLink(link).publicKey);
  await user.hello({ superAgentSettings: true });
  const session = { type: "Session", id: sessionId, superAgentSettings: { agentApproval: false } };
  expect(await user.call(command)).toMatchObject({ result: session });
  expect(await old.call({ type: "ListSessions" })).toMatchObject({ result: { sessions: [session] } });
});

it("有控制权的配对 App 只需协商 unifiedWorkbench 即可导入", async () => {
  const { local, dial, pair } = await launchLan();
  await local.request({ type: "SetPluginEnabled", pluginId: "workbench", enabled: true });
  const user = await dial((await pair()).link);
  expect(await user.hello({ unifiedWorkbench: true })).toMatchObject({ features: { unifiedWorkbench: true, resourceAccess: false } });
  const ids = { artifactId: "new", uploadId: "u" };
  expect(await user.call({ type: "UploadArtifactFile", ...ids, path: "note.md", offset: 0, size: 1, data: "YQ==" }))
    .toMatchObject({ result: { type: "Ok" } });
  user.send(request({ type: "ImportArtifact", ...ids, title: "A", entry: "note.md" }));
  expect([await user.next(), await user.next()]).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "ArtifactUpdated", artifactId: "new" }),
    expect.objectContaining({ type: "Response", result: expect.objectContaining({ type: "ArtifactPublished" }) }),
  ]));
});

it("命令权限清单覆盖整个协议，已配对用户不能执行仅本机命令", async () => {
  const { dial, pair } = await launchLan();
  const { link } = await pair();
  const user = await dial(link);
  expect(await user.hello(clientFeatures)).toMatchObject({ features: { unifiedWorkbench: true } });
  const peerId = Buffer.from(parsePairingLink(link).publicKey).toString("base64url");
  const local: Command[] = [
    { type: "GetDaemonStatus" }, { type: "StopDaemon" }, { type: "GetLanStatus" }, { type: "SetLanEnabled", enabled: false },
    { type: "GetDirectAssist" }, { type: "SetDirectAssist", enabled: true },
    { type: "GetRelayStatus" }, { type: "SetRelay", enabled: false }, { type: "ExportRelayKey" }, { type: "CreatePairingOffer" },
    { type: "ListTrustedClients" }, { type: "RevokeTrustedClient", clientId: "desktop" },
    { type: "GetPeerIdentity" }, { type: "PairPeer", link }, { type: "ListPeers" },
    { type: "RegisterPeerTarget", peerId, deviceId: "lab", name: "Lab", addresses: ["127.0.0.1:1"], pairedClientId: "desktop" },
    { type: "SetPeerEnabled", peerId, enabled: false }, { type: "GetPeerGrant", peerId },
    { type: "SetPeerGrant", peerId, enabled: true }, { type: "ForgetPeer", peerId },
    { type: "GetRemoteExecution", peerId, runtimeId: "remote" },
    { type: "SetRemoteExecution", peerId, runtimeId: "remote", enabled: false },
    { type: "InspectPlugin", path: "probe" }, { type: "InstallPlugin", path: "probe", digest: "test" },
    { type: "RemovePlugin", pluginId: "probe" },
  ];
  // 按允许的来源组合分组。会话范围、项目授权等限制仍适用。
  const access = {
    local: local.map(c => c.type),
    paired: ["OpenDirectChannel", "BindDelegationPeer"],
    agent: ["ProposeTopics", "SubmitTopic", "AskQuestions", "ReadReference", "ReadDelegation", "SendSessionMessage", "DecideAgentApproval",
      "SubmitResult", "CallPluginTool"],
    peer: ["PeerReply", "ReadPeerWorkbench", "StartTodo", "UseArtifact", "PublishArtifactVersion", "ResolveDelegationTarget", "AcceptRemoteDelegation", "WatchRemoteDelegation", "GetRemoteDelegation",
      "AckRemoteReceipt", "DecideRemoteApproval", "CancelRemoteDelegation", "GetRemoteDelegationTree", "ListRemoteCommands", "OpenRemoteRun",
      "WatchRemoteRun", "RemoteHostReply", "RemoteRunInput", "ResolveRemoteCallback", "ListPeerProjects", "ReadPeerSession", "ListPeerGroups"],
    peerAgent: ["ListPeerSessions", "SendRemoteMessage"],
    all: ["ListRemoteRuntimes", "Unsubscribe"],
    localPairedAgent: ["ListProjects", "ListRuntimes", "ListSessions", "SendTurn", "SteerTurn", "CancelSession", "ReadHistory",
      "Subscribe", "GetSnapshot", "Delegate", "CancelDelegation", "GetDelegationTree", "GetSessionInjections",
      "ListDelegationTargets", "ListRemoteProjects", "ListPlugins", "ListPartners"],
    localPairedPeer: ["UpdateTodo", "UploadArtifactFile"],
    localPaired: ["ImportArtifact", "GetTodo", "ImportTodo", "GetLogStatus", "SetTestLogging", "ClearLogs", "ReadLogs", "UpdateDevice", "GetUpdateStatus", "StartUpdate",
      "ListDirectory", "CreateDirectory", "PreviewProject", "AddProject", "UpdateProject", "RemoveProject", "UpdateGroup", "SearchFiles", "SearchMessages",
      "RefreshRuntime", "SetFavoriteModels", "RefreshQuota", "CheckRuntimeUpdate", "UpdateRuntime", "CreateSession", "ListWorktreeBranches", "ListImportableSessions", "ImportSession", "ForkSession", "OpenTopic",
      "SetUnattended", "UpdateSession", "DeleteSession", "UploadAttachment", "ReadAttachment", "ReadSessionImage", "ReadArtifactFile", "ListArtifacts", "GetArtifact", "DeleteArtifact",
      "ListTodos", "CreateTodo", "DeleteTodo", "FetchNote", "SaveNote", "UpdateArtifact",
      "CancelTurn", "StopBackgroundTask", "DecideApproval", "AnswerQuestion", "SkipQuestion",
      "Handoff", "PreviewHandoff", "DecideDelegation", "SetDelegationTools", "GetGlobalDelegationTools", "SetGlobalDelegationTools",
      "GetAgentApproval", "SetAgentApproval", "SetSuperAgentSettings", "ReadAvatar", "ReadProjectAvatar", "GetAssistSettings",
      "SetAssistSettings", "ListUsageRequests", "SummarizeUsage", "RefreshContext", "GetContextStatus", "GetContextSettings",
      "SetContextSettings", "GetInstructionSettings", "SetInstructionSettings", "GetProxySettings", "SetProxySettings", "SuggestInput", "ListCommands",
      "SetPluginEnabled", "GetPluginView", "GetPluginAsset", "OpenPluginPanel", "PluginPanelMessage", "ClosePluginPanel",
      "InvokePluginAction", "SetSessionPlugins", "SavePartner", "RemovePartner"],
  } satisfies Record<string, Command["type"][]>;
  const schema = JSON.parse(readFileSync("../protocol/schema/v1/commands.schema.json", "utf8"));
  expect(Object.values(access).flat().sort()).toEqual(schema.oneOf.map(({ $ref }: { $ref: string }) => basename($ref)).sort());
  expect(await user.call({ type: "ListWorktreeBranches", projectId: "unregistered" }))
    .toMatchObject({ type: "Error", error: { code: "ProjectNotFound" } });
  const negotiated = ["GetDirectAssist", "SetDirectAssist", "GetDaemonStatus", "StopDaemon", "SetLanEnabled", "GetRelayStatus", "SetRelay", "ExportRelayKey"];
  // 配对用户只能切换内置插件。
  for (const command of [...local, { type: "SetPluginEnabled", pluginId: "probe", enabled: true } as const]) {
    const code = negotiated.includes(command.type) ? "PeerUnsupported" : "Forbidden";
    expect(await user.call(command), command.type).toMatchObject({ type: "Error", error: { code } });
  }
});

it("搭档由本机和配对用户管理，互相收到更新，旧客户端不受影响", async () => {
  const { local, pair, dial } = await launchLan();
  const { link } = await pair();
  const user = await dial(link);
  await user.hello(clientFeatures);
  const old = await dial(parsePairingLink(link).publicKey);
  await old.hello();
  const { runtimes } = await local.request({ type: "ListRuntimes" });
  const partner = { id: "p", name: "审查", runtimeId: runtimes[0]!.id, config: { modelId: "demo", options: { effort: "high" } }, instructions: "只看不改" };
  const changed = once(local, "partners");
  // 推送先于响应，发起方也会收到。
  expect(await user.call({ type: "SavePartner", partner })).toMatchObject({ type: "PartnersUpdated", partners: [partner] });
  expect(await user.next()).toMatchObject({ result: { type: "PartnerList", partners: [partner] } });
  expect(await changed).toEqual([[partner]]);
  expect(await old.call({ type: "ListPartners" })).toMatchObject({ error: { code: "PeerUnsupported" } });
  const added = { ...partner, id: "q", name: "测试" };
  await local.request({ type: "SavePartner", partner: added });
  expect(await user.next()).toMatchObject({ type: "PartnersUpdated", partners: [partner, added] });
});
