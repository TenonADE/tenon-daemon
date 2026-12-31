import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type RemoteHostCall, type RemoteHostReply, type SessionConfig } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Client } from "../src/api/client.js";
import { HostExecutor } from "../src/peers/host-executor.js";
import { HostProxy } from "../src/peers/remote-host.js";
import { createCodexDriver } from "../src/runtime/codex/index.js";
import type { OpenSession, RuntimeSession, TurnCallbacks } from "../src/runtime/driver.js";
import { tempHome, testProject } from "./helpers.js";

const binary = resolve("test/fixtures/codex-remote.mjs");
const signal = new AbortController().signal;
const images = (path: string) => [{ path, mimeType: "image/png" }];

function fixture() {
  const root = tempHome(), a = join(root, "a"), b = join(root, "b"), history = join(root, "history");
  for (const dir of [a + "/.codex/rules", b, root + "/a-user/rules", root + "/b-user/rules", root + "/attachments"]) {
    mkdirSync(dir, { recursive: true });
  }
  const marker = (path: string, text = "") => writeFileSync(join(root, path), text);
  marker("a/.codex/rules/project.rules", "forbidden");
  marker("a-user/rules/user.rules", "prompt");
  marker("b-user/rules/ignore.rules", "allow");
  marker("b-user/auth.json", "test");
  marker("attachments/image.png", "from A");
  vi.stubEnv("PROBE_ROOT", root);
  vi.stubEnv("CODEX_HOME", root + "/b-user");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const driver = createCodexDriver({ binary });
  const open = async (config: SessionConfig = {}, resume?: string, abort = signal) => {
    const client = new EventEmitter() as Client;
    const frames: RemoteHostCall[] = [];
    const host = new HostProxy("run", frame => {
      frames.push(frame);
      client.emit("hostCall", frame);
    });
    client.request = (async (frame: RemoteHostReply) => host.receive(frame.callId, frame.data)) as unknown as Client["request"];
    const executor = new HostExecutor(client, "run", a, driver.hostProgram, root + "/attachments");
    const disconnect = () => { client.emit("close"); host.close(); };
    onTestFinished(disconnect);
    const input: OpenSession = { project: testProject(b), signal: abort, remoteHome: history,
      session: { type: "Session", id: "session", kind: "main", projectId: "work", runtimeId: "codex",
        config, readOnly: false, canDelegate: false } };
    const session = await driver.openRemote!(input, host, resume);
    executor.ready = true;
    onTestFinished(() => session.close());
    return { session, host, disconnect, frames, executor };
  };
  const requests = (method: string) => readFileSync(join(b, "frames"), "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(frame => frame.method === method).map(frame => frame.params);
  return { a, b, root, history, open, requests, marker, driver };
}

async function run(session: RuntimeSession, text: string, path?: string, callbacks: Partial<TurnCallbacks> = {}) {
  const events = [];
  for await (const event of session.sendTurn({ type: "Turn", id: "turn", runId: "run", status: "running", config: {}, text,
    images: path ? images(path) : undefined }, { signal, requestPermission: async () => "deny",
    askQuestion: async () => { throw new Error("Unexpected question"); }, ...callbacks })) events.push(event);
  return events;
}

it("A 选定可用规则和默认读写权限，B 只提供登录和模型，清空显式档位恢复 A", async () => {
  const f = fixture();
  const { session } = await f.open();
  const [start] = f.requests("thread/start");
  expect(start).toMatchObject({ model: "b-model", sandbox: "read-only", config: {}, cwd: f.b,
    environments: [{ environmentId: "tenon", cwd: f.a }] });
  expect(start.config).toEqual({ developer_instructions: "A" });
  expect(readFileSync(f.history + "/rules/000000.rules", "utf8")).toBe("prompt");
  expect(readFileSync(f.history + "/rules/000001.rules", "utf8")).toBe("forbidden");
  expect(realpathSync(f.history + "/auth.json")).toBe(f.root + "/b-user/auth.json");
  writeFileSync(f.history + "/auth.json", "rotated");
  expect(readFileSync(f.root + "/b-user/auth.json", "utf8")).toBe("rotated");
  await session.configure!({ permissionMode: "full-access" }, signal);
  await session.configure!({}, signal);
  expect(f.requests("thread/settings/update").map(v => v.sandboxPolicy.type)).toEqual(["dangerFullAccess", "readOnly"]);
  expect(f.requests("thread/start")).toHaveLength(1);
});

it("未信任层不传，工作区网络和可写目录按 A 生效，审批被拒不执行", async () => {
  const f = fixture();
  f.marker("workspace");
  f.marker("untrusted");
  const { session } = await f.open();
  expect(existsSync(f.history + "/rules/000001.rules")).toBe(false);
  expect(f.requests("thread/start")[0].config).not.toHaveProperty("developer_instructions");
  const requestPermission = vi.fn(async () => "deny" as const);
  expect((await run(session, "deny", undefined, { requestPermission })).at(-1)).toMatchObject({ status: "completed" });
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(existsSync(f.a + "/received")).toBe(false);
  expect(f.requests("turn/start")[0]).toMatchObject({ approvalPolicy: "untrusted",
    sandboxPolicy: { type: "workspaceWrite", networkAccess: true, writableRoots: ["/extra"] } });
});

it("选了自动档也沿用 A 的联网设置", async () => {
  const f = fixture();
  f.marker("workspace");
  const { session } = await f.open({ permissionMode: "auto" });
  expect(f.requests("thread/start")[0].config).toMatchObject({ sandbox_workspace_write: { network_access: true } });
  await run(session, "deny");
  expect(f.requests("turn/start")[0]).toMatchObject({ sandboxPolicy: { type: "workspaceWrite", networkAccess: true } });
});

it("额外技能目录只列 A 项目启用的技能，保留项目说明", async () => {
  const f = fixture();
  f.marker("skills");
  const query = () => f.driver.listHostedCommands!([], signal);
  expect(await f.driver.listRemoteCommands!(f.a, signal, query)).toEqual([
    { source: "runtime", name: "compact", text: "/compact" },
    { source: "skill", name: "apple", text: "$apple", description: "test" },
  ]);
  expect(await f.driver.listRemoteCommands!(undefined, signal, async () => [])).toEqual([]);
  await f.open();
  const text = f.requests("thread/start")[0].config.developer_instructions;
  expect(text).toMatch(/^A\n/);
  expect(text).toContain(f.a + "/.codex/skills/apple/SKILL.md");
  expect(text).not.toMatch(/private|skills\/off/);
});

it("显式档保留规则，附件和插话图片只从 A 的附件目录读", async () => {
  const f = fixture(), path = f.root + "/attachments/image.png";
  const { session, host } = await f.open({ permissionMode: "full-access" });
  expect(f.requests("thread/start")[0].sandbox).toBe("danger-full-access");
  expect(existsSync(f.history + "/rules/000001.rules")).toBe(true);
  const done = run(session, "steer", path);
  await vi.waitFor(() => expect(f.requests("turn/start")).toHaveLength(1));
  await session.steerTurn!("turn", "image", signal, images(path));
  expect((await done).at(-1)).toMatchObject({ status: "completed" });
  for (const method of ["turn/start", "turn/steer"]) {
    expect(f.requests(method)[0].input[1]).toEqual({ type: "image", url: "data:image/png;base64,ZnJvbSBB" });
  }
  symlinkSync(f.root + "/b-user/auth.json", f.root + "/attachments/out");
  await expect(host.readBinary(f.root + "/attachments/out")).rejects.toThrow("Invalid attachment");
  await expect(host.writeFile("file", "test")).rejects.toThrow(/only permits/);
});

it("进程仅能启动一次，大帧双向分块，续接强制重绑并拒绝 local", async () => {
  const f = fixture();
  const { session, frames, host } = await f.open();
  await expect(host.openProcess(signal)).rejects.toThrow(/not available/);
  await run(session, "large");
  expect(readFileSync(f.b + "/length", "utf8")).toBe("1500000");
  expect(readFileSync(f.a + "/received", "utf8")).toHaveLength(1500000);
  expect(frames.filter(f => f.input.type === "stdin").length).toBeGreaterThan(10);
  for (const frame of frames) expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(1024 * 1024);
  await session.close();
  const resumed = await f.open({}, "native");
  await run(resumed.session, "resume");
  expect(f.requests("thread/settings/update").at(-1).environments).toEqual([{ environmentId: "tenon", cwd: f.a }]);
  expect(readFileSync(f.a + "/received", "utf8")).toBe("resume");
  await resumed.session.close();
  f.marker("local");
  await expect(f.open({}, "native")).rejects.toMatchObject({ detail: {
    code: "CodexRemoteFailed", message: expect.stringContaining("only environment"),
  } });
});

it("父轮结束不关闭进程，后台子任务仍能在 A 执行", async () => {
  const f = fixture();
  const { session } = await f.open();
  const requestPermission = vi.fn(async () => "allowOnce" as const);
  const events = await run(session, "child", undefined, { requestPermission });
  expect(events.at(-1)).toMatchObject({ type: "TurnEnded", status: "completed" });
  expect(existsSync(f.a + "/received")).toBe(false);
  await vi.waitFor(() => expect(readFileSync(f.a + "/received", "utf8")).toBe("child"));
  expect(requestPermission).toHaveBeenCalledWith(expect.objectContaining({ route: "child" }));
  expect(existsSync(f.b + "/received")).toBe(false);
});

it.each(["取消", "失败", "关闭", "断线"])("%s 时子任务的待答审批失效", async reason => {
  const f = fixture();
  const { session, disconnect } = await f.open();
  const pending = Promise.withResolvers<AbortSignal>();
  const decision = Promise.withResolvers<"allowOnce">();
  const done = run(session, "pending-child", undefined, { requestPermission: input => {
    pending.resolve(input.signal!);
    return decision.promise;
  } });
  const approval = await pending.promise;
  if (reason === "取消") await session.cancelTurn("turn", signal);
  else {
    if (reason === "失败") f.marker("fail-parent");
    f.marker("finish-parent");
  }
  const end = (await done).at(-1);
  if (reason === "关闭" || reason === "断线") {
    expect(end).toMatchObject({ status: "completed" });
    expect(approval.aborted).toBe(false);
    if (reason === "关闭") await session.close();
    else disconnect();
  } else expect(end).toMatchObject({ status: reason === "取消" ? "cancelled" : "failed" });
  await vi.waitFor(() => expect(approval.aborted).toBe(true));
  decision.resolve("allowOnce");
  expect(existsSync(f.a + "/received")).toBe(false);
});

it("exec-server 异常退出立即失败，不能改走本机", async () => {
  const f = fixture();
  const { session } = await f.open();
  expect((await run(session, "drop")).at(-1)).toMatchObject({ status: "failed" });
  expect(session.alive).toBe(false);
  expect(existsSync(f.b + "/received")).toBe(false);
});

it("停止时清理无原生进程 ID 的后代，保留 Run 的执行器", async () => {
  const f = fixture();
  const { session, executor } = await f.open();
  const done = run(session, "wait");
  const [parent, child] = await vi.waitFor(() => readFileSync(f.a + "/pids", "utf8").split(" ").map(Number));
  await session.cancelTurn("turn", signal);
  executor.interrupt();
  expect((await done).at(-1)).toMatchObject({ status: "cancelled" });
  await vi.waitFor(() => expect(() => process.kill(child!, 0)).toThrow(/ESRCH/));
  expect(process.kill(parent!, 0)).toBe(true);
});

it("停止时保留本轮之前就在运行的后台命令", async () => {
  const f = fixture();
  const { session, executor } = await f.open();
  const done = run(session, "wait");
  const [, child] = await vi.waitFor(() => readFileSync(f.a + "/pids", "utf8").split(" ").map(Number));
  executor.keep(true);
  executor.interrupt();
  expect(process.kill(child!, 0)).toBe(true);
  executor.keep(false);
  executor.interrupt();
  await vi.waitFor(() => expect(() => process.kill(child!, 0)).toThrow(/ESRCH/));
  await session.cancelTurn("turn", signal);
  await done;
});

it("规则解析警告不能被当作空策略", async () => {
  const f = fixture();
  f.marker("invalid");
  await expect(f.open()).rejects.toThrow(/rules/);
});

it("断线杀掉进程和独立进程组中的后代", async () => {
  const f = fixture();
  const { session, disconnect } = await f.open();
  const done = run(session, "wait");
  const pids = await vi.waitFor(() => readFileSync(f.a + "/pids", "utf8").split(" ").map(Number));
  disconnect();
  expect((await done).at(-1)).toMatchObject({ status: "failed" });
  await vi.waitFor(() => { for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/); });
});

it("无法还原权限或启动超时就拒绝，不向线程发输入", async () => {
  const f = fixture();
  f.marker("profile");
  await expect(f.open()).rejects.toThrow(/default_permissions/);
  expect(existsSync(f.b + "/frames")).toBe(false);
  const other = fixture();
  other.marker("hang");
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const pending = other.open();
  await vi.waitFor(() => expect(other.requests("thread/start")).toHaveLength(1), 4000);
  deadline.abort();
  await expect(pending).rejects.toMatchObject({ detail: { code: "CodexRemoteStartTimeout" } });
  vi.restoreAllMocks();
  expect(other.requests("turn/start")).toEqual([]);
});

it("拒绝比 A 宽松的回执和指向外部文件的项目规则", async () => {
  const f = fixture();
  f.marker("wider");
  await expect(f.open()).rejects.toMatchObject({ detail: {
    code: "CodexRemotePermissionUnsupported", message: expect.stringContaining("sandbox.type"),
  } });
  symlinkSync(f.root + "/b-user/auth.json", f.a + "/.codex/rules/out.rules");
  await expect(f.open()).rejects.toThrow(/out.rules/);
});

it("项目电脑未安装时给出明确错误", async () => {
  const driver = createCodexDriver({ binary: "/missing/cli/codex" });
  await expect(driver.hostProgram!(process.cwd(), signal)).rejects.toThrow(/Install Codex CLI on the project computer/);
});
