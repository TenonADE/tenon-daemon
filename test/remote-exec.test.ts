import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PeerAccess, Turn } from "@tenonade/protocol";
import { encodePairingLink, parsePairingLink } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { paths, setLan } from "../src/paths.js";
import { createCodexDriver } from "../src/runtime/codex/index.js";
import type { HostProgram, OpenSession, RemoteHost, RuntimeEvent, RuntimeSession, TurnCallbacks } from "../src/runtime/driver.js";
import { tool } from "../src/runtime/items.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";
import { launch } from "./socket.js";

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

class Driver extends FakeRuntime {
  host!: RemoteHost;
  token?: string;
  cwd!: string;
  native!: RuntimeSession;
  async openRemote(input: OpenSession, host: RemoteHost, resumeId?: string) {
    this.host = host;
    this.token = input.mcpServers?.tenon?.args.at(-1);
    this.cwd = input.project.path;
    this.native = resumeId ? await this.resumeSession(input, resumeId) : await this.startSession(input);
    return this.native;
  }
}

async function collect<T>(stream: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const part of stream) result.push(part);
  return result;
}

const failed = (code: string) => ({ detail: { code } });
const denied = failed("PermissionDenied");
const disabled = failed("RemoteExecutionDisabled");
async function setup(sessionMcp = true, hostProgram?: HostProgram) {
  const { client, daemon, home, runtime } = await launch(Object.assign(new FakeRuntime(), { hostProgram }));
  const driver = new Driver();
  driver.capabilities.sessionMcp = sessionMcp;
  const targetHome = tempHome();
  const files = paths(targetHome);
  setLan(files.config, true);
  const target = await startDaemon({ home: targetHome, drivers: [driver], lanBind: { host: "127.0.0.1", port: 0 } });
  onTestFinished(() => target.close());
  const b = await Client.connect(files.socket);
  onTestFinished(() => b.close());
  const { link } = await b.request({ type: "CreatePairingOffer" });
  const invitation = encodePairingLink({ ...parsePairingLink(link), addresses: ["127.0.0.1:" + target.peers.lan.config.port] });
  const { peerId } = await client.request({ type: "PairPeer", link: invitation });
  const source = await client.request({ type: "GetPeerIdentity" });
  const grant = (access: PeerAccess) => b.request({ type: "SetPeerGrant", peerId: source.peerId, enabled: true, access });
  await grant("full");
  const connect = async (enabled: boolean) => {
    await client.request({ type: "SetPeerEnabled", peerId, enabled });
    if (enabled) await vi.waitFor(() => expect(daemon.peers.status(peerId)?.state).toBe("online"));
  };
  await connect(true);
  const peer = daemon.peers.online(peerId);
  const runtimeId = (await b.request({ type: "ListRuntimes" })).runtimes[0]!.id;
  const key = { peerId, runtimeId };
  const enable = (enabled = true) => client.request({ type: "SetRemoteExecution", ...key, enabled });
  const create = () => client.request({ type: "CreateSession", runtimeId, projectId: "work", remote: { peerId } });
  const snap = (sessionId: string) => client.request({ type: "GetSnapshot", sessionId });
  return { home, client, grant, connect, key, driver, peer, enable, create, snap, files, localId: runtime.id };
}

it("只允许 A 本地逐个启用，B 独立检查完全档，降权关闭已有 Run", async () => {
  const { client, grant, key, driver, peer, enable, create, home, snap } = await setup();
  const list = async () => (await client.request({ type: "ListRemoteRuntimes" })).runtimes[0];
  expect(await list()).toMatchObject({ remoteExecution: true, remoteExecutionEnabled: false });
  await expect(create()).rejects.toMatchObject(disabled);
  await expect(peer.request({ type: "SetRemoteExecution", ...key, enabled: true })).rejects.toMatchObject(denied);
  await grant("read-only");
  await expect(enable()).rejects.toMatchObject(failed("RemoteReadOnly"));
  await grant("collaborate");
  await expect(enable()).rejects.toMatchObject(failed("RemoteFullAccessRequired"));
  await expect(peer.request({ type: "OpenRemoteRun", runId: "other", sessionId: "s", runtimeId: key.runtimeId,
    config: {}, unattended: false, tools: [] })).rejects.toMatchObject(denied);
  await grant("full");
  await enable();
  expect(await client.request({ type: "GetRemoteExecution", ...key })).toMatchObject({ enabled: true });
  expect(await list()).toMatchObject({ remoteExecutionEnabled: true });
  const { id } = await create();
  const runId = (await snap(id)).entities.find(e => e.type === "Run")!.id;
  await enable(false);
  await expect(create()).rejects.toMatchObject(disabled);
  await grant("collaborate");
  await vi.waitFor(() => expect(existsSync(driver.cwd)).toBe(false));
  await expect(driver.host.writeFile("closed", "bad")).rejects.toThrow(/disconnected/);
  await grant("full");
  const listener = vi.spyOn(peer, "request");
  peer.receive({ type: "RemoteHostCall", runId, callId: "late", input: { type: "write", path: "closed", text: "bad", offset: 0, last: true } });
  await list();
  expect(listener.mock.calls.some(([cmd]) => cmd.type === "RemoteHostReply")).toBe(false);
  expect(existsSync(join(home, "closed"))).toBe(false);
});

it("交接到未启用的远程执行目标被拒绝，启用后打开失败也不留新会话", async () => {
  const { client, driver, key, localId, enable, snap } = await setup();
  const { id: sessionId } = await client.request({ type: "CreateSession", runtimeId: localId, projectId: "work" });
  const handoff = { type: "Handoff", sessionId, toRuntimeId: key.runtimeId, remote: { peerId: key.peerId } } as const;
  const before = await snap(sessionId);
  const open = vi.spyOn(driver, "openRemote");
  await expect(client.request(handoff)).rejects.toMatchObject(disabled);
  expect(open).not.toHaveBeenCalled();
  expect(await snap(sessionId)).toEqual(before);
  await enable();
  open.mockRejectedValueOnce(new Error("open failed"));
  await expect(client.request(handoff)).rejects.toThrow();
  expect(open).toHaveBeenCalledOnce();
  expect(await snap(sessionId)).toEqual(before);
  expect((await client.request({ type: "ListSessions" })).sessions.map(s => s.id)).toEqual([sessionId]);
});

it("CLI 只传电脑即可交接到远程执行，无 MCP 的驱动也能接收交接并交回本机", async () => {
  const { client, driver, key, localId, enable, snap, home } = await setup(false);
  await enable();
  const cli = useCli(home);
  const { id } = await client.request({ type: "CreateSession", runtimeId: localId, projectId: "work" });
  const moved = await cli("handoff", id, "--runtime", key.runtimeId, "--peer", key.peerId);
  expect(moved.remote).toEqual({ peerId: key.peerId });
  expect(driver.token).toBeUndefined();
  expect((await snap(moved.id)).items).toMatchObject([{ type: "handoff", fromSessionId: id }]);
  await client.request({ type: "SendTurn", sessionId: moved.id, text: "continue" });
  await vi.waitFor(async () => expect((await snap(moved.id)).entities.at(-1)).toMatchObject({ type: "Turn", status: "completed" }));
  expect(driver.turns[0]?.text).toContain('<tenon-event kind="handoff">');
  const local = await cli("handoff", moved.id, "--runtime", localId);
  expect(local).not.toHaveProperty("remote");
  expect((await snap(local.id)).items).toMatchObject([{ type: "handoff", fromSessionId: moved.id }]);
  expect((await snap(moved.id)).items.at(-1)).toMatchObject({ type: "handoffTo", toSessionId: local.id });
});

it("驱动没有 openRemote 时不开放远程执行，也不改用本地启动", async () => {
  const { client, driver, enable, create } = await setup();
  Object.assign(driver, { openRemote: undefined });
  expect((await client.request({ type: "ListRemoteRuntimes" })).runtimes[0]?.remoteExecution).toBe(false);
  const unsupported = failed("RemoteRuntimeUnavailable");
  await expect(enable()).rejects.toMatchObject(unsupported);
  await expect(create()).rejects.toMatchObject(unsupported);
  expect(driver.started).toEqual([]);
});

it("启动时批量取规则和技能，在 A 读写、搜索，超过单帧时按块往返", async () => {
  const { driver, create, home, enable } = await setup();
  mkdirSync(join(home, ".agents/skills/example"), { recursive: true });
  writeFileSync(join(home, ".agents/skills/example/SKILL.md"), "skill");
  symlinkSync("example", join(home, ".agents/skills/linked"));
  writeFileSync(join(home, "RULES.md"), "rules");
  const open = driver.openRemote.bind(driver);
  let project;
  driver.openRemote = async (input, host) => {
    project = await host.project(["RULES.md", "absent"], [".agents/skills", ".missing"]);
    return open(input, host);
  };
  await enable();
  await create();
  const { host, cwd } = driver;
  expect(project).toMatchObject({ cwd: home, files: { "RULES.md": "rules", ".agents/skills/example/SKILL.md": "skill", ".agents/skills/linked/SKILL.md": "skill" } });
  await host.writeFile("src/example.ts", "one\ntwo\n");
  expect(readFileSync(join(home, "src/example.ts"), "utf8")).toBe("one\ntwo\n");
  expect(await host.glob("*.ts", "src")).toContain("example.ts");
  expect(await host.grep({ pattern: "TWO", ignoreCase: true, glob: "*.ts", path: "src" })).toContain("example.ts:2:two");
  for (const dir of ["node_modules", ".hidden"]) {
    mkdirSync(join(home, "src", dir));
    writeFileSync(join(home, "src", dir, "skip.ts"), "two");
  }
  vi.stubEnv("PATH", "");
  try {
    expect(await host.glob("*.ts", "src")).toBe("src/example.ts\n");
    expect(await host.grep({ pattern: "two", path: "src" })).toContain("example.ts:2:two");
  } finally { vi.unstubAllEnvs(); }
  const large = "x" + "🙂\n\0".repeat(300_000);
  await host.writeFile("large", large);
  expect(await host.readFile(join(home, "large"))).toBe(large);
  await expect(host.writeFile("large", "x".repeat(8 * 1024 * 1024 + 1))).rejects.toThrow(/8 MiB/);
  expect(readdirSync(cwd)).toEqual([]);
});

it("无 rg 时按 Git 忽略规则搜索，跳过大文件和失效链接", async () => {
  const { driver, create, home, enable } = await setup();
  await enable();
  await create();
  const root = join(home, "repo");
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, ".gitignore"), "node_modules/\nignored.ts\n");
  mkdirSync(join(root, "node_modules"));
  for (const name of ["ok.ts", "ignored.ts", "node_modules/dep.ts", "big.ts"]) writeFileSync(join(root, name), "needle");
  truncateSync(join(root, "big.ts"), 8 * 1024 * 1024 + 1);
  symlinkSync("missing", join(root, "broken.ts"));
  const bin = tempHome();
  symlinkSync("/usr/bin/git", join(bin, "git"));
  vi.stubEnv("PATH", bin);
  try {
    expect(await driver.host.grep({ pattern: "needle", path: "repo" })).toBe("repo/ok.ts:1:needle\n");
    expect(await driver.host.glob("*.ts", "repo")).toBe("repo/ok.ts\n");
  } finally { vi.unstubAllEnvs(); }
});

it("按二进制读取、解析符号链接，搜索支持文件、计数和上下文，规则支持通配符", async () => {
  const { driver, create, home, enable } = await setup();
  await enable();
  await create();
  const { host } = driver;
  const bytes = Buffer.alloc(300_000, 0xff), dir = join(home, "find");
  mkdirSync(join(dir, "real/rules"), { recursive: true });
  writeFileSync(join(dir, "a.bin"), bytes);
  writeFileSync(join(dir, "real/rules/a.md"), "one\ntwo\nthree\n");
  symlinkSync("real", join(dir, "link"));
  symlinkSync("nowhere", join(dir, "dangling"));
  expect(bytes.equals(await host.readBinary("find/a.bin"))).toBe(true);
  truncateSync(join(dir, "a.bin"), 8 * 1024 * 1024 + 1);
  await expect(host.readBinary("find/a.bin")).rejects.toThrow(/8 MiB/);
  const real = realpathSync(join(dir, "real"));
  expect(await host.resolve("find/link/new/file")).toBe(join(real, "new/file"));
  await expect(host.resolve("find/dangling")).rejects.toThrow();
  const path = "find/real/rules/a.md";
  expect(await host.grep({ pattern: "two", path: "find/real", output: "files" })).toBe(path + "\n");
  expect(await host.grep({ pattern: "t", path, output: "count" })).toBe(path + ":2\n");
  expect(await host.grep({ pattern: "two", path, before: 1 })).toContain(path + "-1-one");
  expect((await host.project(["find/real/rules/**/*.md"], [])).files).toEqual({ [path]: "one\ntwo\nthree\n" });
});

it("rg 返回 2 时保留已有结果，没有结果才报错", async () => {
  const { driver, create, enable } = await setup();
  await enable();
  await create();
  const bin = tempHome();
  writeFileSync(join(bin, "rg"), '#!/bin/sh\n[ "$1" = --files ] && echo ok.ts\necho denied >&2\nexit 2\n', { mode: 0o755 });
  vi.stubEnv("PATH", bin);
  try {
    expect(await driver.host.glob("*.ts")).toBe("ok.ts\n");
    await expect(driver.host.grep({ pattern: "needle" })).rejects.toThrow("denied");
  } finally { vi.unstubAllEnvs(); }
});

it("命令按 stdout/stderr 推送、退出、取消和超时，大输出分块且超限报错", async () => {
  const { driver, create, enable, home } = await setup();
  await enable();
  await create();
  const { host } = driver;
  const output = await collect(host.exec("1", "pwd; echo err >&2; exit 7"));
  expect(output).toContainEqual(expect.objectContaining({ stream: "stdout", text: home + "\n" }));
  expect(output).toContainEqual(expect.objectContaining({ stream: "stderr", text: "err\n" }));
  expect(output.at(-1)).toMatchObject({ type: "exit", code: 7 });
  for await (const part of host.exec("2", "echo ready; sleep 30")) {
    if (part.type === "chunk") host.cancel("2");
    else expect(part.cancelled).toBe(true);
  }
  expect((await collect(host.exec("3", "sleep 30", 50))).at(-1)).toMatchObject({ timedOut: true });
  const chunks = await collect(host.exec("4", "head -c 1500000 /dev/zero"));
  expect(chunks.map(c => c.type === "chunk" ? c.text : "").join("")).toHaveLength(1500000);
  await expect(collect(host.exec("5", "head -c 9000000 /dev/zero"))).rejects.toThrow(/8 MiB/);
});

async function remoteCodex(binary = resolve("test/fixtures/codex-remote.mjs")) {
  const codex = createCodexDriver({ binary });
  const env = await setup(false, codex.hostProgram);
  env.driver.openRemote = codex.openRemote!;
  vi.stubEnv("PROBE_ROOT", env.home);
  vi.stubEnv("PROBE_PROJECT", env.home);
  vi.stubEnv("CODEX_HOME", join(env.home, "b-user"));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  await env.enable();
  return env;
}

it.each([
  ["missing", "CodexRemoteCliMissing", "project computer"],
  ["profile", "CodexRemotePermissionUnsupported", "default_permissions"],
  ["keyring", "CodexRemoteAuthStorageUnsupported", "file"],
])("Codex 远程启动失败时 A 客户端收到 %s 对应的错误码", async (cause, code, detail) => {
  const { home, create } = await remoteCodex(cause === "missing" ? "/missing/cli/codex" : undefined);
  writeFileSync(join(home, cause), "");
  await expect(create()).rejects.toMatchObject({ detail: { code, message: expect.stringContaining(detail) } });
});

it("Codex 子任务先弹审批，父轮正常结束后批准仍在 A 执行", async () => {
  const { client, create, snap, home } = await remoteCodex();
  const { id: sessionId } = await create();
  await client.request({ type: "SendTurn", sessionId, text: "pending-child" });
  const { childSessionId, approvalId } = await vi.waitFor(async () => {
    const child = (await snap(sessionId)).items.find(i => i.type === "subagent")!;
    const approval = (await snap(child.childSessionId)).items.find(i => i.type === "approval");
    expect(approval?.status).toBe("pending");
    return { childSessionId: child.childSessionId, approvalId: approval!.id };
  });
  writeFileSync(join(home, "finish-parent"), "");
  await vi.waitFor(async () => expect((await snap(sessionId)).entities.find(e => e.type === "Turn")?.status).toBe("completed"));
  expect((await snap(childSessionId)).items.find(i => i.id === approvalId)?.status).toBe("pending");
  expect(existsSync(join(home, "received"))).toBe(false);
  await client.request({ type: "DecideApproval", sessionId: childSessionId, approvalId, decision: "allowOnce" });
  await vi.waitFor(() => expect(readFileSync(join(home, "received"), "utf8")).toBe("child"));
});

it("父轮完成后原生子任务继续调用工具，审批按子会话回到原轮", async () => {
  const { driver, create, client, snap, enable, files } = await setup();
  await enable();
  const { id: sessionId } = await create();
  const start = Promise.withResolvers<void>();
  const next = driver.native.sendTurn.bind(driver.native);
  driver.native.sendTurn = async function* (_turn: Turn, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
    const route = "child";
    yield { type: "ChildStarted", id: route, task: "child", watch: async function* () {
      await start.promise;
      const decision = await callbacks.requestPermission({ route, signal: callbacks.signal, prompt: "Write?", options: ["allowOnce", "deny"],
        tool: tool("write", "edit", "Write", null, "pending") });
      if (decision === "allowOnce") await driver.host.writeFile("result", "ok");
      yield { type: "ChildEnded", id: route, status: "completed", result: await driver.host.readFile("result") };
    } };
    yield { type: "TurnEnded", status: "completed" };
  };
  await client.request({ type: "SendTurn", sessionId, text: "go" });
  await vi.waitFor(async () => expect((await snap(sessionId)).entities.find(e => e.type === "Turn")?.status).toBe("completed"));
  const child = (await snap(sessionId)).items.find(i => i.type === "subagent")!;
  const mcp = await Client.connect(files.socket, { sessionId: "remote-run", runId: driver.token });
  onTestFinished(() => mcp.close());
  const result = await mcp.request({ type: "CallPluginTool", name: "call:list_sessions", arguments: {} });
  expect(JSON.parse(result.text).isError).toBeUndefined();
  expect(result.text).toContain(sessionId);
  driver.native.sendTurn = next;
  const second = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await driver.ready.promise;
  start.resolve();
  const approvalId = await vi.waitFor(async () => {
    const approval = (await snap(child.childSessionId)).items.find(i => i.type === "approval");
    expect(approval?.status).toBe("pending");
    return approval!.id;
  });
  await client.request({ type: "DecideApproval", sessionId: child.childSessionId, approvalId, decision: "allowOnce" });
  await vi.waitFor(async () => expect((await snap(sessionId)).items.find(i => i.id === child.id)).toMatchObject({ result: "ok" }));
  await client.request({ type: "SteerTurn", sessionId, turnId: second.id, text: "done" });
});

it("断线杀掉 A 命令的整个进程组，旧 host 失效，续接重建空目录", async () => {
  const { driver, enable, create, connect, client, snap } = await setup();
  await enable();
  const { id: sessionId } = await create();
  await client.request({ type: "SendTurn", sessionId, text: "first" });
  await vi.waitFor(async () => expect((await snap(sessionId)).entities.find(e => e.type === "Turn")?.status).toBe("completed"));
  const { host, cwd } = driver;
  const started = Promise.withResolvers<number[]>();
  const command = async () => {
    for await (const part of host.exec("1", "sleep 30 & echo $$ $!; wait")) {
      if (part.type === "chunk") started.resolve(part.text.trim().split(" ").map(Number));
    }
  };
  const stopped = expect(command()).rejects.toThrow(/outcome is unknown.*may have.*check.*before retrying/i);
  const pids = await started.promise;
  expect(pids).toHaveLength(2);
  await connect(false);
  await stopped;
  await vi.waitFor(() => {
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(existsSync(cwd)).toBe(false);
  });
  await expect(host.readFile("RULES.md")).rejects.toThrow(/disconnected/);
  await connect(true);
  await client.request({ type: "SendTurn", sessionId, text: "resume" });
  expect(driver.resumed).toEqual(driver.started);
  expect(driver.cwd).toBe(cwd);
  expect(readdirSync(driver.cwd)).toEqual([]);
});

it("写入前在 A 核对原内容，经不同路径并发写同一文件也只成功一次", async () => {
  const { home, driver, create, enable } = await setup();
  await enable();
  await create();
  const { host } = driver, file = join(home, "checked");
  writeFileSync(file, "old");
  symlinkSync("checked", join(home, "alias"));
  const old = hash("sha256", "old"), changed = /changed since it was read/;
  await expect(host.writeFile("checked", "new")).rejects.toThrow(changed);
  await expect(host.writeFile("absent", "new", old)).rejects.toThrow(changed);
  expect(existsSync(join(home, "absent"))).toBe(false);
  const results = await Promise.allSettled(["checked", "alias", "checked"].map((path, i) => host.writeFile(path, "new" + i, old)));
  expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected", "rejected"]);
  expect(readFileSync(file, "utf8")).toBe("new" + results.findIndex(result => result.status === "fulfilled"));
});

it("分块写入中途断线报告结果不明，未收齐的内容不落盘", async () => {
  const { home, driver, create, enable, peer } = await setup();
  await enable();
  await create();
  peer.prependOnceListener("hostCall", () => peer.close());
  await expect(driver.host.writeFile("partial", "x".repeat(2_000_000))).rejects.toThrow(/outcome is unknown.*may have.*check.*before retrying/i);
  expect(existsSync(join(home, "partial"))).toBe(false);
});

it("开始落盘后断线仍写完原文件，保留符号链接和权限", async () => {
  const { home, driver, create, enable, peer } = await setup();
  await enable();
  await create();
  const file = join(home, "original");
  writeFileSync(file, "old", { mode: 0o700 });
  symlinkSync(file, join(home, "link"));
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const text = "x".repeat(2_000_000);
  vi.mocked(writeFile).mockImplementationOnce((...args) => {
    const writing = real.writeFile(...args);
    peer.disconnected();
    peer.close();
    return writing;
  });
  await expect(driver.host.writeFile("link", text, hash("sha256", "old"))).rejects.toThrow(/disconnected/);
  await vi.waitFor(() => expect(statSync(file).size).toBe(text.length));
  expect(readFileSync(file, "utf8")).toBe(text);
  expect(statSync(file).mode & 0o777).toBe(0o700);
});
