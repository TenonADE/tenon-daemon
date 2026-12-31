import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { notificationText } from "../src/core/delegation.js";
import { RequestError } from "../src/core/errors.js";
import { selectReplay } from "../src/core/history.js";
import { serveMcp } from "../src/mcp/server.js";
import { definitions } from "../src/mcp/tools.js";
import { FakeRuntime } from "./fake-runtime.js";
import { sessionProbe, tempHome } from "./helpers.js";
import { writePrivateJson } from "../src/paths.js";
import { remotePair } from "./remote-pair.js";
import { launch } from "./socket.js";

async function stdio(socket: string, sessionId: string, runId?: string) {
  const input = new PassThrough(), output = new PassThrough();
  const reader = createInterface({ input: output })[Symbol.asyncIterator]();
  const server = await serveMcp(socket, sessionId, runId, new StdioServerTransport(input, output));
  onTestFinished(async () => { input.end(); await server.close(); output.end(); });
  let id = 0;
  async function request(method: string, params: object) {
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const { value } = await reader.next();
    if (!value) throw new Error("No MCP response");
    const frame = JSON.parse(value);
    expect(frame.id).toBe(id);
    if (frame.error) throw new Error(frame.error.message);
    return frame.result;
  }
  await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  return {
    list: async () => (await request("tools/list", {})).tools as { name: string }[],
    call: async (name: string, args: object = {}, failed = false) => {
      const result = await request("tools/call", { name, arguments: args });
      expect(!!result.isError, result.content[0].text.slice(0, 180)).toBe(failed);
      return JSON.parse(result.content[0].text);
    },
  };
}

async function fixture(delegationTools = true) {
  const driver = new FakeRuntime();
  driver.capabilities.sessionMcp = true;
  const start = vi.spyOn(driver, "startSession");
  const daemon = await launch(driver);
  const session = await daemon.client.request({ type: "CreateSession", runtimeId: daemon.runtime.id, projectId: "work", delegationTools });
  return { ...daemon, sessionId: session.id, start };
}

it("MCP 定义、插件说明、回执和回放模板不含 CJK，正文原样保留", () => {
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uffef]/u;
  for (const tools of [definitions(true, true), definitions(true, true, true), definitions(true, true, true, true)]) {
    expect(JSON.stringify(tools)).not.toMatch(cjk);
  }
  for (const path of globSync("test/fixtures/plugins/*/tenon-plugin.json")) {
    const { session } = JSON.parse(readFileSync(path, "utf8")).contributes;
    if (session) expect(JSON.stringify(session)).not.toMatch(cjk);
  }
  const text = "保留原文。";
  const receipt = { turnId: "t", revision: 1, status: "completed", text } as const;
  const replay = selectReplay([{ index: 1, message: { itemId: "i", role: "user", text } }], 100);
  const notice = notificationText({ id: "d", notification: "steer", receipt });
  for (const prompt of [replay.prompt, notice]) {
    expect(prompt).toContain(text);
    expect(prompt.replace(text, "")).not.toMatch(cjk);
  }
  const long = { ...receipt, text: text.repeat(10_000) };
  expect(notificationText({ id: "d", notification: "after_turn", receipt: long })).not.toMatch(cjk);
});

it("只有协调会话的会话管理工具说明提到自己的话题和任务", () => {
  for (const tools of [definitions(true, false), definitions(true, false, false, false, true, false, false, false, true),
    definitions(true, false, false, false, true, false, false, true)]) {
    const main = tools.some(t => t.name === "propose_topics");
    for (const name of ["list_sessions", "read_session", "send_message", "cancel"]) {
      const description = tools.find(t => t.name === name)!.description;
      expect(description.includes("topics")).toBe(main);
      if (main) expect(description).toContain("tasks");
    }
  }
});

it("上下文条目仅在客户端展开时取，普通注入清单和 MCP 都拿不到名称", async () => {
  const { client, files, sessionId, start } = await fixture();
  const details = { definitions: [{ name: "skills", items: [{ name: "demo", tokens: 12 }] }] };
  const contextDetails = vi.fn(async () => details);
  Object.assign(await start.mock.results[0]!.value, { contextDetails });
  const command = { type: "GetSessionInjections", sessionId } as const;
  expect(await client.request(command)).not.toHaveProperty("contextDetails");
  expect(contextDetails).not.toHaveBeenCalled();
  expect(await client.request({ ...command, includeContext: true })).toMatchObject({ contextDetails: details });
  const runId = start.mock.calls[0]![0].mcpServers!.tenon!.args.at(-1)!;
  const scoped = await Client.connect(files.socket, { sessionId, runId });
  onTestFinished(() => scoped.close());
  expect(await scoped.request(command)).not.toHaveProperty("contextDetails");
  await expect(scoped.request({ ...command, includeContext: true })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  expect(contextDetails).toHaveBeenCalledTimes(1);
});

it("会话主动关闭工具，估算使用实际 tools/list JSON", async () => {
  const { client, files, sessionId, start, create } = await fixture(false);
  const get = () => client.request({ type: "GetSessionInjections", sessionId });
  expect(await get()).toMatchObject({ estimated: true, items: [], delegationToolsEnabled: false, totalEstimatedTokens: 0 });
  expect(start.mock.calls[0]![0].mcpServers).toBeUndefined();
  const disabled = await stdio(files.socket, sessionId);
  expect(await disabled.list()).toEqual([]);
  expect(await disabled.call("list_runtimes", {}, true)).toMatchObject({ code: "PermissionDenied" });
  const enabled = await client.request({ type: "SetDelegationTools", sessionId, enabled: true });
  const { mcpServers } = start.mock.calls.at(-1)![0];
  const server = mcpServers!.tenon!;
  expect(server.args.slice(1, 5)).toEqual(["mcp", "--session", sessionId, "--run"]);
  const mcp = await stdio(files.socket, sessionId, server.args.at(-1));
  const tools = await mcp.list();
  expect(tools.map(t => t.name)).toEqual([
    "delegate", "list_runtimes", "list_sessions", "read_session", "send_message", "cancel", "get_delegation_tree", "approve", "escalate",
  ]);
  expect(enabled.items.filter(i => i.kind === "mcpTool").map(i => i.estimatedTokens)).toEqual(tools.map(tool => Math.ceil([...JSON.stringify(tool)].length / 4)));
  expect(enabled.totalEstimatedTokens).toBeGreaterThan(0);
  expect(await get()).toEqual(enabled);
  expect(await mcp.call("read_history", {}, true)).toMatchObject({ code: "PermissionDenied" });
  const other = await create();
  expect((await client.request({ type: "GetSessionInjections", sessionId: other.id })).delegationToolsEnabled).toBe(true);
  await client.request({ type: "SetDelegationTools", sessionId, enabled: false });
  expect((await get()).totalEstimatedTokens).toBe(0);
  expect(await mcp.call("list_runtimes", {}, true)).toMatchObject({ code: "PermissionDenied" });
});

it("本机 MCP 委派默认沿用目录，显式独立工作区时双方收到说明，归档后清理", async () => {
  const path = tempHome();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
  git("init", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "initial");
  const { client, files, runtime, start, driver } = await fixture();
  const project = await client.request({ type: "AddProject", path });
  const { id } = await client.request({ type: "CreateSession", runtimeId: runtime.id, projectId: project.id });
  const mcp = await stdio(files.socket, id);
  const args = { targetRuntimeId: runtime.id, task: "test", canDelegate: false, notification: "none" };
  const normal = await mcp.call("delegate", { ...args, delegationId: "核对 1" });
  expect(normal).not.toHaveProperty("workspace");
  expect(normal.link).toBe("tenon://delegation/%E6%A0%B8%E5%AF%B9%201");
  expect(start.mock.calls.at(-1)![0].project.path).toBe(path);
  const job = { ...args, delegationId: "isolated", worktree: true, canDelegate: true };
  const { workspace, childSessionId } = await mcp.call("delegate", job);
  expect(workspace).toMatchObject({ repositories: ["."], notice: expect.stringContaining("Uncommitted") });
  expect(workspace.path).toMatch(new RegExp("^" + files.data + "/workspaces/"));
  expect(start.mock.calls.at(-1)![0].project.path).toBe(workspace.path);
  await vi.waitFor(async () => expect(await mcp.call("delegate", job)).toMatchObject({ state: "completed" }));
  expect(driver.turns.at(-1)!.text).toContain(workspace.notice);
  const sub = await stdio(files.socket, childSessionId);
  const shared = await sub.call("delegate", { ...args, delegationId: "shared" });
  expect(shared.workspace.path).toBe(workspace.path);
  await vi.waitFor(async () => expect(await client.request({
    type: "UpdateSession", sessionId: shared.childSessionId, archived: true,
  })).toMatchObject({ workspaceNotices: [{ reason: "shared" }] }));
  expect(existsSync(workspace.path)).toBe(true);
  await client.request({ type: "UpdateSession", sessionId: childSessionId, archived: true });
  expect(existsSync(workspace.path)).toBe(false);
  expect(existsSync(path)).toBe(true);
});

it("MCP 按会话限制读写，子会话不能发回上游或打开自己的开关", async () => {
  const { client, files, sessionId, runtime, create } = await fixture();
  const unrelated = await create();
  await client.request({ type: "SetDelegationTools", sessionId, enabled: true });
  const mcp = await stdio(files.socket, sessionId);
  expect((await mcp.call("list_runtimes")).runtimes).toMatchObject([
    { id: runtime.id, discoveryStatus: "ready", models: [{ id: "demo" }] },
  ]);
  const send = { canDelegate: true, targetRuntimeId: runtime.id, delegationId: "d", task: "wait", notification: "none" };
  expect(await mcp.call("delegate", { ...send, sessionId: unrelated.id }, true)).toMatchObject({ code: "InvalidArguments" });
  expect(await mcp.call("delegate", { ...send, projectId: "private" }, true)).toMatchObject({ code: "PermissionDenied" });
  await expect(mcp.call("delegate", { ...send, canDelegate: undefined }, true)).resolves.toMatchObject({ code: "InvalidArguments" });
  const result = await mcp.call("delegate", send);
  expect(await mcp.call("delegate", send)).toEqual(result);
  const child = result.childSessionId;
  const sub = await stdio(files.socket, child);
  expect(await sub.call("get_delegation_tree", {}, true)).toMatchObject({ code: "PermissionDenied" });
  expect(await sub.call("send_message", { sessionId, text: "back" }, true)).toMatchObject({ code: "DelegationCycle" });
  expect(await sub.call("read_session", { sessionId }, true)).toMatchObject({ code: "PermissionDenied" });
  expect(await mcp.call("read_session", { sessionId: unrelated.id }, true)).toMatchObject({ code: "PermissionDenied" });
  const scoped = await Client.connect(files.socket, { sessionId: child });
  onTestFinished(() => scoped.close());
  for (const command of [
    { type: "SetDelegationTools", sessionId: child, enabled: true },
    { type: "SetGlobalDelegationTools", enabled: false }, { type: "GetGlobalDelegationTools" },
    { type: "SetUnattended", sessionId: child, enabled: true },
    { type: "RefreshRuntime", runtimeId: runtime.id }, { type: "CheckRuntimeUpdate", runtimeId: runtime.id },
    { type: "UpdateRuntime", runtimeId: runtime.id }, { type: "RefreshQuota", runtimeId: runtime.id },
    { type: "ForkSession", sessionId: child, at: { kind: "turn", id: "any" } },
    { type: "CreatePairingOffer" }, { type: "Subscribe", sessionId, cursor: 0 },
    { type: "Delegate", sessionId, ...send, notification: "none" },
  ] as const) await expect(scoped.request(command)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  expect((await mcp.call("list_sessions")).sessions).toMatchObject([
    { id: child, delegatedFrom: { sessionId, delegationId: "d" } }, { id: sessionId },
  ]);
  expect((await mcp.call("get_delegation_tree")).delegations).toMatchObject([{ id: "d", childSessionId: child }]);
  const read = await mcp.call("read_session", { sessionId: child });
  // 空白的可选参数按没填处理，两个目标都有内容时不猜。
  expect(await mcp.call("read_session", { sessionId: child, delegationId: "", cursor: " ", query: "" })).toEqual(read);
  expect(await mcp.call("read_session", { sessionId: child, delegationId: "d" }, true)).toMatchObject({ code: "InvalidArguments" });
  expect(read.items.map((item: { type: string }) => item.type)).toEqual(["userMessage"]);
  expect(await mcp.call("send_message", { sessionId: child, text: "more" })).toEqual({ type: "Ok" });
  await vi.waitFor(async () => expect((await mcp.call("get_delegation_tree")).delegations[0].revision).toBe(1));
  expect(await mcp.call("send_message", { sessionId: child, text: "wait" })).toEqual({ type: "Ok" });
  await mcp.call("cancel", { delegationId: "d" });
  await vi.waitFor(async () => expect((await mcp.call("get_delegation_tree")).delegations[0].state).toBe("cancelled"));
  await mcp.call("send_message", { sessionId: child, text: "wait" });
  await mcp.call("cancel", { sessionId: child });
  expect(await mcp.call("cancel", {}, true)).toMatchObject({ code: "InvalidArguments" });
});

it("不通知的任务也能按任务 ID 读到每一版回复，不唤醒上级", async () => {
  const { client, driver, runtime, files, sessionId } = await fixture();
  const mcp = await stdio(files.socket, sessionId);
  await mcp.call("delegate", { targetRuntimeId: runtime.id, delegationId: "d", canDelegate: false, task: "wait", notification: "none" });
  await driver.ready.promise;
  const read = (args = {}) => mcp.call("read_session", { delegationId: "d", ...args });
  expect((await read()).items).toEqual([]);
  const settled = (revision: number, state: string) => vi.waitFor(async () =>
    expect((await mcp.call("get_delegation_tree")).delegations[0]).toMatchObject({ revision, state }));
  await mcp.call("send_message", { delegationId: "d", text: "first" });
  await settled(1, "completed");
  await mcp.call("send_message", { delegationId: "d", text: "second" });
  await settled(2, "completed");
  expect((await read()).items).toEqual([{ type: "reply", revision: 2, status: "completed", text: "second" }]);
  expect((await read({ revision: 1 })).items[0]).toMatchObject({ revision: 1, text: "first" });
  expect((await read({ query: "second" })).items[0].excerpt).toBe("second");
  expect(await mcp.call("read_session", { delegationId: "d", revision: 3 }, true)).toMatchObject({ code: "NotFound" });
  await mcp.call("send_message", { delegationId: "d", text: "wait" });
  await mcp.call("cancel", { delegationId: "d" });
  await settled(3, "cancelled");
  expect((await read()).items[0]).toMatchObject({ revision: 3, status: "cancelled", text: "" });
  expect((await client.request({ type: "GetSnapshot", sessionId })).items.filter(item => item.type !== "delegation")).toEqual([]);
});

it("给执行中的子会话发消息插进当前轮，刚好结束就新开一轮，送达不明不重发，不支持插话时排到下一轮", async () => {
  const { client, driver, runtime, files, sessionId, start } = await fixture();
  const mcp = await stdio(files.socket, sessionId);
  const { childSessionId: child } = await mcp.call("delegate", { targetRuntimeId: runtime.id, delegationId: "d",
    canDelegate: false, task: "wait", notification: "none" });
  await driver.ready.promise;
  const native = await start.mock.results.at(-1)!.value;
  const message = (text: string, failed = false) => mcp.call("send_message", { sessionId: child, text }, failed);
  const texts = async () => (await client.request({ type: "GetSnapshot", sessionId: child })).items
    .filter(item => item.type === "userMessage").map(item => item.text);
  const steer = vi.spyOn(native, "steerTurn").mockResolvedValueOnce(undefined);
  expect(await message("joined")).toEqual({ type: "Ok" });
  expect(steer.mock.lastCall![1]).toContain("joined");
  expect((await client.request({ type: "GetSnapshot", sessionId: child })).items.at(-1))
    .toMatchObject({ type: "userMessage", text: "joined", origin: { kind: "session", sessionId } });
  steer.mockRejectedValueOnce(new Error("lost"));
  expect(await message("unknown", true)).toMatchObject({ code: "SteerUnconfirmed" });
  expect(steer).toHaveBeenCalledTimes(2);
  steer.mockImplementationOnce(async () => {
    await native.cancelTurn();
    await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId: child })).entities)
      .not.toContainEqual(expect.objectContaining({ type: "Turn", status: "running" })));
    throw new RequestError({ type: "CommandError", code: "TurnNotActive", message: "Ended" });
  });
  expect(await message("wait")).toEqual({ type: "Ok" });
  expect(steer).toHaveBeenCalledTimes(3);
  expect(await texts()).toEqual(["wait", "joined", "wait"]);
  const snapshot = await client.request({ type: "GetSnapshot", sessionId: child });
  expect(snapshot.items.at(-1)).toMatchObject({ type: "userMessage", text: "wait", origin: { kind: "session", sessionId } });
  expect(snapshot.entities.filter(e => e.type === "Turn").at(-1)).not.toHaveProperty("origin");
  native.capabilities = { steer: false };
  expect(await message("later")).toEqual({ type: "Ok" });
  expect(await texts()).toHaveLength(3);
  await client.request({ type: "CancelTurn", sessionId: child, turnId: driver.turns.at(-1)!.id });
  await vi.waitFor(async () => expect(await texts()).toEqual(["wait", "joined", "wait", "later"]));
  expect(driver.turns.at(-1)!.text).toMatch(/^<tenon-event kind="message" from="parent" [^\n]+\nlater\n<\/tenon-event>$/);
});

it("子会话快照过大时也能插进当前轮", async () => {
  const { client, driver, runtime, files, sessionId } = await fixture();
  const mcp = await stdio(files.socket, sessionId);
  const { childSessionId: child } = await mcp.call("delegate", { targetRuntimeId: runtime.id, delegationId: "d",
    canDelegate: false, task: "huge", notification: "none" });
  await vi.waitFor(async () => expect((await mcp.call("get_delegation_tree")).delegations[0].state).toBe("completed"));
  await client.request({ type: "SendTurn", sessionId: child, text: "wait" });
  await driver.ready.promise;
  expect(await mcp.call("send_message", { sessionId: child, text: "joined" })).toEqual({ type: "Ok" });
}, 10_000);

it("超大快照走有界订阅，读到当前水位后释放流，分页拼回主线全文", async () => {
  const { client, files, sessionId } = await fixture();
  await client.request({ type: "SetDelegationTools", sessionId, enabled: true });
  await client.request({ type: "SendTurn", sessionId, text: "huge" });
  const mcp = await stdio(files.socket, sessionId);
  const read = await mcp.call("read_session", { sessionId });
  expect(read).toMatchObject({ items: [{ type: "agentMessage" }], nextCursor: expect.any(String), note: expect.stringContaining("nextCursor") });
  const { text } = read.items[0];
  expect(text.length).toBeLessThanOrEqual(24_000);
  const next = await mcp.call("read_session", { sessionId, cursor: read.nextCursor });
  const full = '🦊中文\n"\\'.repeat(150_000);
  expect(full.endsWith(next.items[0].text + text)).toBe(true);
}, 10_000);

it("缺少会话 MCP 时默认可发消息，显式开启才报错，保留偏好和真实注入量", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.sessionMcp = false;
  const start = vi.spyOn(driver, "startSession");
  const { client, create } = await launch(driver);
  const { id: sessionId } = await create();
  expect(start.mock.calls[0]![0].mcpServers).toBeUndefined();
  await client.request({ type: "SendTurn", sessionId, text: "first" });
  expect((await client.request({ type: "GetSnapshot", sessionId })).items.at(-1)).toMatchObject({
    type: "agentMessage", text: "first", status: "completed",
  });
  await expect(client.request({ type: "SetDelegationTools", sessionId, enabled: true })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "sessionMcp" },
  });
  expect(await client.request({ type: "GetSessionInjections", sessionId })).toMatchObject({
    globalDelegationTools: true, sessionDelegationTools: true, delegationToolsEnabled: false, items: [], totalEstimatedTokens: 0,
  });
  expect(start).toHaveBeenCalledOnce();
});

it("初始化明确拒绝默认 MCP 时只重新打开一次，不重发用户输入", async () => {
  const { driver, client, runtime, create } = await launch();
  const start = vi.spyOn(driver, "startSession").mockRejectedValueOnce(new RequestError({
    type: "UnsupportedCapability", runtimeId: runtime.id, capability: "sessionMcp",
  }));
  const { id: sessionId } = await create();
  expect(start.mock.calls.map(([input]) => !!input.mcpServers)).toEqual([true, false]);
  await client.request({ type: "SendTurn", sessionId, text: "once" });
  expect(driver.turns.map(t => t.text)).toEqual(["once"]);
  expect((await client.request({ type: "GetSessionInjections", sessionId })).items).toEqual([]);
});

it("默认注入未得到工具清单确认时沿用原会话，迟到的清单和调用不能重新启用工具", async () => {
  const driver = Object.assign(new FakeRuntime(), { waitForMcpTools: true });
  const { client, create, files } = await launch(driver);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
  onTestFinished(() => timeout.mockRestore());
  const { id: sessionId } = await create();
  expect(timeout).toHaveBeenCalledWith(10_000);
  const mcp = await stdio(files.socket, sessionId);
  expect(await mcp.list()).toEqual([]);
  expect(await mcp.call("list_runtimes", {}, true)).toMatchObject({ code: "PermissionDenied" });
  for (const text of ["first", "next"]) await client.request({ type: "SendTurn", sessionId, text });
  expect(driver.started).toHaveLength(1);
  expect(driver.resumed).toEqual([]);
  expect(driver.turns.map(t => t.text)).toEqual(["first", "next"]);
  await expect(client.request({ type: "SetDelegationTools", sessionId, enabled: true })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "sessionMcp" },
  });
  expect(await client.request({ type: "GetSessionInjections", sessionId })).toMatchObject({
    sessionDelegationTools: true, delegationToolsEnabled: false, items: [{ name: "agentApproval", kind: "prompt" }],
  });
  await client.request({ type: "SendTurn", sessionId, text: "after" });
  expect(driver.resumed).toHaveLength(1);
});

it("会话确认的 MCP 能力比目录窄时默认跳过，超预算回放仍必须确认工具", async () => {
  const driver = new FakeRuntime();
  const start = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input =>
    Object.assign(await start(input), { capabilities: { sessionMcp: false } }));
  const { client, create } = await launch(driver);
  const { id: sessionId } = await create();
  expect((await client.request({ type: "GetSessionInjections", sessionId })).items.filter(i => i.kind === "mcpTool")).toEqual([]);
  const turn = await client.request({ type: "SendTurn", sessionId, text: "fork me" });
  await expect(client.request({ type: "ForkSession", sessionId, at: { kind: "turn", id: turn.id }, replayBudgetTokens: 1 }))
    .rejects.toMatchObject({ detail: { type: "UnsupportedCapability", capability: "sessionMcp" } });
  const copy = await client.request({ type: "ForkSession", sessionId, at: { kind: "turn", id: turn.id } });
  expect(await client.request({ type: "GetSessionInjections", sessionId: copy.id })).toMatchObject({
    delegationToolsEnabled: false, items: [{ name: "handoff", kind: "prompt" }, { name: "agentApproval", kind: "prompt" }],
  });
});

it("预算内交接到无 MCP 的 Runtime，默认委派工具随目标实际能力停用", async () => {
  const target = Object.assign(new FakeRuntime(), { accountId: "other" });
  target.capabilities.sessionMcp = false;
  const { client, create } = await launch(new FakeRuntime(), target);
  const { id: source } = await create();
  await client.request({ type: "SendTurn", sessionId: source, text: "original" });
  const toRuntimeId = (await client.request({ type: "ListRuntimes" })).runtimes[1]!.id;
  const { id: sessionId } = await client.request({ type: "Handoff", sessionId: source, toRuntimeId });
  expect(await client.request({ type: "GetSessionInjections", sessionId })).toMatchObject({
    sessionDelegationTools: true, delegationToolsEnabled: false, items: [{ kind: "prompt" }],
  });
  await client.request({ type: "SendTurn", sessionId, text: "next" });
  expect(target.turns[0]!.text).toContain("original");
});

it("要求启动时列出工具的驱动忽略注入时保留旧 Run，只有新 Run 请求清单才生效", async () => {
  const { driver, client, start, files, sessionId } = await fixture(false);
  Object.assign(driver, { waitForMcpTools: true });
  const enable = () => client.request({ type: "SetDelegationTools", sessionId, enabled: true });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort());
  onTestFinished(() => timeout.mockRestore());
  await expect(enable()).rejects.toMatchObject({ detail: { type: "UnsupportedCapability", capability: "sessionMcp" } });
  expect((await client.request({ type: "GetSnapshot", sessionId })).entities.filter(e => e.type === "Run")).toHaveLength(1);
  expect((await client.request({ type: "GetSessionInjections", sessionId })).items).toEqual([]);
  const enabled = enable();
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3));
  const runId = start.mock.calls.at(-1)![0].mcpServers!.tenon!.args.at(-1);
  const mcp = await stdio(files.socket, sessionId, runId);
  expect((await mcp.list()).map(t => t.name)).toContain("delegate");
  expect((await enabled).delegationToolsEnabled).toBe(true);
});

it("交接后仅目标 Run 可回读。首次发送前重启仍须显式输入，重启和换 Run 使旧身份失效", async () => {
  const driver = new FakeRuntime();
  const target = new FakeRuntime();
  target.capabilities.sessionMcp = true;
  Object.assign(target, { accountId: "other" });
  const { client, create, files, daemon, home, connect } = await launch(driver, target);
  const { id: source } = await create();
  await client.request({ type: "SetDelegationTools", sessionId: source, enabled: false });
  const toRuntimeId = (await client.request({ type: "ListRuntimes" })).runtimes[1]!.id;
  const old = await stdio(files.socket, source);
  const original = "中文".repeat(10_000);
  await client.request({ type: "SendTurn", sessionId: source, text: original });
  const { id: sessionId } = await client.request({ type: "Handoff", sessionId: source, toRuntimeId });
  expect(await old.call("read_history", {}, true)).toMatchObject({ code: "PermissionDenied" });
  const runId = (await client.request({ type: "GetSnapshot", sessionId })).entities.findLast(e => e.type === "Run")!.id;
  const moved = await stdio(files.socket, sessionId, runId);
  expect((await moved.list()).map(t => t.name)).toEqual(["read_history"]);
  expect((await moved.call("read_history")).messages).toMatchObject([
    { role: "user", text: original },
  ]);
  expect(await moved.call("read_history", { sessionId: "other" }, true)).toMatchObject({ code: "InvalidArguments" });
  expect(await moved.call("delegate", {}, true)).toMatchObject({ code: "PermissionDenied" });
  const before = await client.request({ type: "GetSessionInjections", sessionId });
  expect(before.items.map(i => i.name)).toContain("read_history");
  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver, target] });
  onTestFinished(() => restarted.close());
  const next = await connect();
  expect(target.turns).toEqual([]);
  // 还没发出的回放也算进估算。
  expect(await next.request({ type: "GetSessionInjections", sessionId })).toEqual(before);
  await next.request({ type: "SendTurn", sessionId, text: "now" });
  const stale = await stdio(files.socket, sessionId, runId);
  expect(await stale.call("read_history", {}, true)).toMatchObject({ code: "PermissionDenied" });
  const fresh = await stdio(files.socket, sessionId);
  expect((await fresh.call("read_history")).messages).toHaveLength(1);
  await next.request({ type: "SetDelegationTools", sessionId, enabled: true });
  expect((await (await stdio(files.socket, sessionId)).list())).toHaveLength(10);
});

it("默认随授权注入，全局关闭立刻拒绝旧连接，只在轮间换 Run，重启后保留两级偏好", async () => {
  const { client, files, home, sessionId, start, driver, daemon, connect, create } = await fixture();
  const server = start.mock.calls[0]![0].mcpServers!.tenon!;
  const mcp = await stdio(files.socket, sessionId, server.args.at(-1));
  expect(await mcp.list()).toHaveLength(9);
  const local = (enabled: boolean) => client.request({ type: "SetDelegationTools", sessionId, enabled });
  const global = (enabled: boolean) => client.request({ type: "SetGlobalDelegationTools", enabled });
  const turn = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await expect(local(false)).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  expect(await global(false)).toEqual({ type: "GlobalDelegationTools", enabled: false, requireApproval: false });
  expect(await mcp.list()).toEqual([]);
  expect(await mcp.call("list_runtimes", {}, true)).toMatchObject({ code: "PermissionDenied" });
  expect(await client.request({ type: "GetSessionInjections", sessionId })).toMatchObject({
    sessionDelegationTools: true, globalDelegationTools: false, items: [{ name: "agentApproval" }],
  });
  expect(driver.resumed).toEqual([]);
  await client.request({ type: "CancelTurn", sessionId, turnId: turn.id });
  await client.request({ type: "SendTurn", sessionId, text: "next" });
  expect(driver.resumed).toHaveLength(1);
  const other = await create();
  await local(false);
  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  const next = await connect();
  expect(await next.request({ type: "GetGlobalDelegationTools" })).toMatchObject({ enabled: false });
  await next.request({ type: "SetGlobalDelegationTools", enabled: true });
  for (const [id, enabled] of [[sessionId, false], [other.id, true]] as const) {
    expect(await next.request({ type: "GetSessionInjections", sessionId: id })).toMatchObject({
      globalDelegationTools: true, sessionDelegationTools: enabled, delegationToolsEnabled: enabled,
    });
  }
  // 重启后还没有打开原生会话，估算的就是下一条消息会注入的。
  const injections = () => next.request({ type: "GetSessionInjections", sessionId: other.id });
  const idle = await injections();
  expect(idle.items.map(i => i.name)).toContain("delegate");
  await next.request({ type: "SendTurn", sessionId: other.id, text: "start" });
  expect(await injections()).toEqual(idle);
});

it("创建时显式拒绝委派，工具始终为空，不能用开关提权", async () => {
  const { client, runtime, files } = await launch();
  const session = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id, canDelegate: false });
  const sessionId = session.id;
  expect((await client.request({ type: "GetSnapshot", sessionId })).entities[0]).toEqual(session);
  expect(session.canDelegate).toBe(false);
  const mcp = await stdio(files.socket, sessionId);
  expect(await mcp.list()).toEqual([]);
  await expect(client.request({ type: "SetDelegationTools", sessionId, enabled: true }))
    .rejects.toMatchObject({ detail: { code: "DelegationNotAllowed" } });
  await expect(client.request({ type: "Delegate", sessionId, delegationId: "d", task: "wait",
    targetRuntimeId: runtime.id, canDelegate: true })).rejects.toMatchObject({ detail: { code: "DelegationNotAllowed" } });
});

it("跨机 tools/list 与实际注入量一致，配对即开启，关闭出站恢复原七个工具", async () => {
  const { a, b, invitation, peerId, sessionId } = await remotePair();
  await a.client.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval: true });
  const mcp = await stdio(a.files.socket, sessionId);
  const measure = async (expected: number) => {
    const tools = await mcp.list();
    const counts = tools.map(tool => Math.ceil([...JSON.stringify(tool)].length / 4));
    const catalog = await a.client.request({ type: "GetSessionInjections", sessionId });
    expect(catalog.items.filter(item => item.kind === "mcpTool").map(item => item.estimatedTokens)).toEqual(counts);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(expected);
    // 会话打开时还带着审批说明。
    expect(catalog.totalEstimatedTokens).toBe(expected + 46);
    return JSON.stringify(tools);
  };
  const original = await measure(892);
  // 本机七个工具的紧凑 JSON，包括属性顺序。
  expect(createHash("sha256").update(original).digest("hex")).toBe("721371352b660704bd481c395e762cd4ea970683d4b30181798fa8f9ba494aed");
  expect(await mcp.call("list_runtimes", { includeRemote: true }, true)).toMatchObject({ code: "InvalidArguments" });
  expect(await mcp.call("delegate", { prompt: "x", force: true }, true)).toMatchObject({
    code: "InvalidArguments", message: expect.stringMatching(/^Missing: .*task.*\. Unexpected: prompt, force\. Allowed: .+/) });
  await a.client.request({ type: "PairPeer", link: invitation });
  await measure(999);
  await b.request({ type: "SetPeerGrant", peerId: a.identity.peerId, enabled: false });
  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: true });
  await vi.waitFor(() => expect(a.daemon.peers.status(peerId)?.error).toBe("RemoteDelegationDisabled"), { timeout: 4000 });
  await measure(999);
  expect(await mcp.call("list_runtimes", { includeRemote: true })).toEqual({ type: "DelegationTargets", targets: [] });
  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: false });
  expect(await measure(892)).toBe(original);
});

it("MCP 只匹配当前仓库，跨机幂等、回执、树和取消绑定发起 Run", async () => {
  const { a, b, driver, invitation, peerId, sessionId, deviceId, runtimeId, online } = await remotePair();
  await a.client.request({ type: "PairPeer", link: invitation });
  await b.request({ type: "SetPeerGrant", peerId: a.identity.peerId, enabled: true });
  const scoped = await Client.connect(a.files.socket, { sessionId });
  onTestFinished(() => scoped.close());
  const raw = { type: "Delegate", sessionId, delegationId: "d", canDelegate: false,
    targetPeerId: peerId, targetRuntimeId: runtimeId, task: "wait" } as const;
  const denied = { detail: { code: "PermissionDenied" } };
  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: false });
  await expect(scoped.request(raw)).rejects.toMatchObject({ detail: { code: "RemoteDelegationDisabled" } });
  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: true });
  await online();
  const mcp = await stdio(a.files.socket, sessionId);
  expect((await mcp.call("list_runtimes")).runtimes).toMatchObject([{ id: a.runtime.id }]);
  expect((await mcp.call("list_runtimes", { includeRemote: true })).targets)
    .toMatchObject([{ peerId, projectId: "match", runtime: { id: runtimeId }, match: "repository" }]);
  await expect(scoped.request({ type: "ListDelegationTargets", sessionId: "forged" })).rejects.toMatchObject(denied);
  await expect(scoped.request({ ...raw, projectId: "other" })).rejects.toMatchObject(denied);
  await expect(scoped.request({ ...raw, fetch: true })).rejects.toMatchObject(denied);
  const send = { delegationId: "d", targetDeviceId: deviceId, targetRuntimeId: runtimeId, projectId: "match",
    baseRef: "branch:main", task: "wait", canDelegate: false };
  expect(await mcp.call("delegate", { ...send, projectId: "other" }, true)).toMatchObject({ code: "PermissionDenied" });
  expect(driver.turns).toHaveLength(0);
  const first = await mcp.call("delegate", send);
  expect(first).toMatchObject({ targetPeerId: peerId, base: { type: "Branch", value: "main" } });
  expect(await mcp.call("delegate", send)).toEqual(first);
  expect(driver.turns).toHaveLength(1);
  expect(await mcp.call("delegate", { ...send, task: "changed" }, true)).toMatchObject({ code: "DelegationConflict" });
  const child = { sessionId: first.childSessionId };
  await mcp.call("read_session", child, true);
  await mcp.call("send_message", { ...child, text: "forged" }, true);
  await mcp.call("read_history", child, true);
  expect((await mcp.call("get_delegation_tree")).delegations).toMatchObject([{ id: "d", state: "running" }]);
  await mcp.call("cancel", { delegationId: "d" });
  await vi.waitFor(async () => expect((await mcp.call("get_delegation_tree")).delegations[0].state).toBe("cancelled"));
  await mcp.call("delegate", { ...send, delegationId: "reply", task: "remote reply" });
  await vi.waitFor(() => expect(a.driver.turns.some(t => t.text.includes("remote reply"))).toBe(true));
  for (const enabled of [false, true]) {
    await a.client.request({ type: "SetDelegationTools", sessionId, enabled });
  }
  expect(await mcp.call("list_runtimes", { includeRemote: true }, true)).toMatchObject({ code: "PermissionDenied" });
  await expect(scoped.request({ type: "CancelDelegation", sessionId, delegationId: "d" })).rejects.toMatchObject(denied);
  const next = await stdio(a.files.socket, sessionId);
  expect(await next.call("cancel", { delegationId: "d" }, true)).toMatchObject({ code: "PermissionDenied" });
  expect(await next.call("delegate", send, true)).toMatchObject({ code: "PermissionDenied" });
  expect((await next.call("get_delegation_tree")).delegations).toEqual([]);
}, 10000);

it("probe 只注入绑定 Run，关闭委派也能调用，按清单复核参数、来源与 token", async () => {
  const { client, files, start, sessionId, runtime, driver } = await fixture(false);
  const path = sessionProbe();
  const { digest, manifest, estimatedTokens } = await client.request({ type: "InspectPlugin", path });
  const pluginId = manifest.id;
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId, enabled: true });
  const plain = await stdio(files.socket, sessionId);
  expect(await plain.list()).toEqual([]);
  expect((await client.request({ type: "GetSessionInjections", sessionId })).totalEstimatedTokens).toBe(0);
  await client.request({ type: "SendTurn", sessionId, text: "plain" });
  expect(driver.turns[0]?.text).toBe("plain");
  const other = await client.request({ type: "CreateSession", runtimeId: runtime.id, projectId: "work", delegationTools: false });
  expect(start.mock.calls.at(-1)![0].mcpServers).toBeUndefined();
  const defaultSession = await client.request({ type: "CreateSession", runtimeId: runtime.id, projectId: "work" });
  const server = start.mock.calls.at(-1)![0].mcpServers!.tenon!;
  expect(server.args.slice(1)).toEqual(["mcp", "--session", defaultSession.id, "--run", expect.any(String)]);
  const unbound = await stdio(files.socket, defaultSession.id, server.args.at(-1));
  expect((await unbound.list()).map(t => t.name)).toEqual([
    "delegate", "list_runtimes", "list_sessions", "read_session", "send_message", "cancel", "get_delegation_tree", "approve", "escalate",
  ]);

  await client.request({ type: "SetSessionPlugins", sessionId, plugins: [{ pluginId }] });
  const runId = (await client.request({ type: "GetSnapshot", sessionId })).entities.filter(i => i.type === "Run").at(-1)!.id;
  const mcp = await stdio(files.socket, sessionId, runId);
  const list = await mcp.list();
  expect(list).toEqual(manifest.contributes.session!.tools);
  expect(estimatedTokens).toBe(56);
  expect((await client.request({ type: "GetSessionInjections", sessionId }))).toMatchObject({
    totalEstimatedTokens: estimatedTokens, delegationToolsEnabled: false, items: [
      { name: "probe_echo", source: "plugin:probe", kind: "mcpTool", estimatedTokens: 49 },
      { name: "instructions", source: "plugin:probe", kind: "prompt", estimatedTokens: 7 },
    ],
  });
  expect(await mcp.call("probe_echo", { text: "ok" })).toEqual({ type: "PluginToolResult", text: "ok" });
  expect(await mcp.call("probe_echo", { text: "" }, true)).toMatchObject({ code: "InvalidArguments", message: expect.stringContaining("/text") });
  expect(await mcp.call("probe_echo", { query: "x" }, true)).toMatchObject({
    code: "InvalidArguments", message: "Missing: text. Unexpected: query. Allowed: text" });
  const command = { type: "CallPluginTool", name: "probe_echo", arguments: { text: "test" } } as const;
  const denied = { detail: { code: "PermissionDenied" } };
  await expect(client.request(command)).rejects.toMatchObject(denied);
  for (const caller of [{ sessionId: other.id }, { sessionId: other.id, runId }, { sessionId, runId: "stale" }]) {
    const connection = await Client.connect(files.socket, caller);
    onTestFinished(() => connection.close());
    await expect(connection.request(command)).rejects.toMatchObject(denied);
  }
  const direct = await Client.connect(files.socket, { sessionId, runId });
  onTestFinished(() => direct.close());
  await expect(direct.request({ ...command, arguments: { text: "a", projectRoot: "/" } }))
    .rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  await expect(direct.request({ ...command, name: "delegate" })).rejects.toMatchObject(denied);
  await expect(direct.request({ type: "ListPlugins", subscribe: true })).rejects.toMatchObject(denied);
  expect(driver.resumed).toEqual([driver.started[0]]);
  const fresh = await stdio(files.socket, sessionId);
  expect(await fresh.list()).toEqual(list);
  await client.request({ type: "SetPluginEnabled", pluginId, enabled: false });
  expect(await fresh.list()).toEqual([]);
  expect(await fresh.call("probe_echo", command.arguments, true)).toMatchObject({ code: "PermissionDenied" });
  await client.request({ type: "SendTurn", sessionId, text: "next" });
  expect(driver.turns.at(-1)?.text).toBe("next");
  expect(driver.resumed).toHaveLength(2);
  const disabled = await stdio(files.socket, sessionId);
  await client.request({ type: "SetPluginEnabled", pluginId, enabled: true });
  expect(await disabled.list()).toEqual([]);
  await client.request({ type: "SendTurn", sessionId, text: "enabled" });
  const enabled = await stdio(files.socket, sessionId);
  expect(await enabled.list()).toEqual(list);
});

it("审批工具和说明默认随委派注入，要求协作审批时去掉，按 stdio 定义计量", async () => {
  const { client, files, sessionId, driver, start } = await fixture();
  const get = () => client.request({ type: "GetSessionInjections", sessionId });
  const set = (requireApproval: boolean, enabled = true) => client.request({ type: "SetGlobalDelegationTools", enabled, requireApproval });
  await set(true);
  const baseline = await get();
  // 原生会话已经带着说明打开过，这一条要换新的原生会话才会去掉。
  const kept = baseline.items.at(-1)!;
  expect(kept).toEqual({ source: "tenon", name: "agentApproval", kind: "prompt", estimatedTokens: 46 });
  await set(false);
  await client.request({ type: "SendTurn", sessionId, text: "hello" });
  const mcp = await stdio(files.socket, sessionId);
  const tools = (await mcp.list()).slice(-2);
  expect(tools.map(t => t.name)).toEqual(["approve", "escalate"]);
  const prompt = start.mock.calls.at(-1)![0].instructions!;
  expect(driver.turns[0]!.text).toBe("hello");
  expect(prompt).toContain("Approve what the user already asked for explicitly. Otherwise escalate data deletion");
  const tokens = tools.map(t => Math.ceil([...JSON.stringify(t)].length / 4));
  expect(tokens).toEqual([67, 62]);
  expect((await get()).items.slice(-3).map(i => i.estimatedTokens)).toEqual([...tokens, 46]);
  expect((await get()).totalEstimatedTokens - baseline.totalEstimatedTokens).toBe(129);
  await set(true);
  expect(await get()).toEqual(baseline);
  expect((await mcp.list()).map(t => t.name)).toEqual(baseline.items.slice(0, -1).map(i => i.name));
  await set(false, false);
  expect((await get()).items).toEqual([kept]);
  expect(await mcp.list()).toEqual([]);
});

it("旧客户端的审批开关对应到协作审批，总管一项始终开着", async () => {
  const { client } = await launch();
  expect(await client.request({ type: "GetAgentApproval" })).toEqual({ type: "AgentApproval", sessions: true, superAgent: true });
  expect(await client.request({ type: "SetAgentApproval", sessions: false, superAgent: false })).toEqual({ type: "AgentApproval", sessions: false, superAgent: true });
  expect(await client.request({ type: "GetGlobalDelegationTools" })).toEqual({ type: "GlobalDelegationTools", enabled: true, requireApproval: true });
  // 旧客户端只带 enabled，不改动审批一项。
  expect(await client.request({ type: "SetGlobalDelegationTools", enabled: false })).toMatchObject({ requireApproval: true });
});

it.each(["approve", "escalate", "human", "cancel", "unattended", "disable", "tools", "completed", "cancelled", "failed"])("直接上级审批 %s，静默委派也唤醒，作废后不可抢答", async op => {
  const { client, files, runtime, driver, start } = await fixture();
  driver.holdApprovals = true;
  const config = { type: "SetGlobalDelegationTools", enabled: true, requireApproval: false } as const;
  const create = () => client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id });
  const { id: parent } = await create();
  const mcp = await stdio(files.socket, parent);
  if (op === "failed") {
    const native = await start.mock.results.at(-1)!.value;
    const send = native.sendTurn.bind(native);
    vi.spyOn(native, "sendTurn").mockImplementation(async function* (turn, callbacks) {
      for await (const event of send(turn, callbacks)) {
        if (event.type === "TurnEnded") throw new Error("disconnected");
        yield event;
      }
    });
  }
  const child = await mcp.call("delegate", { delegationId: "d", targetRuntimeId: runtime.id, task: "approve",
    notification: "none", canDelegate: false });
  const sessionId = child.childSessionId;
  const approval = async () => (await client.request({ type: "GetSnapshot", sessionId })).items.find(i => i.type === "approval");
  await vi.waitFor(async () => expect(await approval()).toMatchObject({ status: "pending", reviewingSession: parent }));
  const { id: approvalId, turnId } = (await approval())!;
  await vi.waitFor(() => expect(driver.turns.at(-1)?.text).toContain('<tenon-event kind="approval"'));
  expect(driver.turns.at(-1)?.text).toContain(approvalId);
  expect((await client.request({ type: "GetSnapshot", sessionId: parent })).items).toContainEqual(expect.objectContaining({
    type: "userMessage", origin: { kind: "delegation", delegationId: "d" },
  }));
  const reason = "Read is in scope.";
  const decision = { type: "DecideAgentApproval", approvalId, decision: "allowOnce", reason } as const;
  const denied = { detail: { code: "PermissionDenied" } };
  await expect(client.request(decision)).rejects.toMatchObject(denied);
  const other = await Client.connect(files.socket, { sessionId: (await create()).id });
  onTestFinished(() => other.close());
  await expect(other.request(decision)).rejects.toMatchObject(denied);
  await expect(other.request(config)).rejects.toMatchObject(denied);
  expect(await mcp.call("approve", { approvalId, reason: "  " }, true)).toMatchObject({ code: "InvalidArguments" });
  switch (op) {
    case "completed": case "failed": case "cancelled": {
      const turnId = driver.turns.at(-1)!.id;
      await client.request(op === "cancelled" ? { type: "CancelTurn", sessionId: parent, turnId }
        : { type: "SteerTurn", sessionId: parent, turnId, text: "done" });
      await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId: parent })).entities)
        .toContainEqual(expect.objectContaining({ id: turnId, status: op })));
      expect(await approval()).toMatchObject({ status: "pending" });
      break;
    }
    case "approve":
      expect(await mcp.call("approve", { approvalId, reason })).toEqual({ type: "Ok" });
      expect(await approval()).toMatchObject({ status: "answered", decision: "allowOnce", decidedBy: "agent",
        decidedByAgent: { sessionId: parent, reason } });
      break;
    case "escalate":
      expect(await mcp.call("escalate", { approvalId })).toEqual({ type: "Ok" });
      expect(await approval()).toMatchObject({ status: "pending" });
      break;
    case "human": await client.request({ type: "DecideApproval", sessionId, approvalId, decision: "deny" }); break;
    case "cancel": await client.request({ type: "CancelTurn", sessionId, turnId }); break;
    case "unattended": await client.request({ type: "SetUnattended", sessionId, enabled: true }); break;
    case "disable": await client.request({ ...config, requireApproval: true }); break;
    case "tools": await client.request({ type: "SetGlobalDelegationTools", enabled: false }); break;
  }
  expect(await approval()).not.toHaveProperty("reviewingSession");
  expect(await mcp.call("approve", { approvalId, reason }, true)).toMatchObject({
    code: ["disable", "tools", "failed"].includes(op) ? "PermissionDenied" : "NotPending",
  });
  if (op === "escalate") await client.request({ type: "DecideApproval", sessionId, approvalId, decision: "deny" });
});

it.each([true, false])("上级忙时审批直接插入，steer 可用 %s，不可用就等这一轮结束再交", async steer => {
  const driver = new FakeRuntime();
  driver.capabilities.steer = steer;
  const { client, create, runtime } = await launch(driver);
  const { id: sessionId } = await create();
  const snapshot = () => client.request({ type: "GetSnapshot", sessionId });
  await client.request({ type: "SendTurn", sessionId, text: "warmup" });
  await vi.waitFor(async () => expect((await snapshot()).entities.at(-1)?.type).toBe("Turn"));
  const { id: turnId } = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await driver.ready.promise;
  const child = await client.request({ type: "Delegate", sessionId, delegationId: "busy", canDelegate: false,
    targetRuntimeId: runtime.id, task: "approve", notification: "after_turn" });
  const approval = async () => (await client.request({ type: "GetSnapshot", sessionId: child.childSessionId! })).items.find(i => i.type === "approval");
  await vi.waitFor(async () => expect(await approval()).toMatchObject({ status: "pending" }));
  const review = { type: "userMessage", text: expect.stringContaining('<tenon-event kind="approval"'),
    origin: { kind: "delegation", delegationId: "busy" } };
  if (steer) {
    await vi.waitFor(async () => expect((await snapshot()).items).toContainEqual(expect.objectContaining({ ...review, turnId })));
    await vi.waitFor(async () => expect((await snapshot()).entities.at(-1)).toMatchObject({ status: "completed" }));
    expect((await snapshot()).entities.filter(e => e.type === "Turn")).toHaveLength(2);
  } else {
    // 等的时候用户也能先处理，还没有交给上级。
    expect(await approval()).toMatchObject({ reviewingSession: sessionId });
    expect((await snapshot()).items).not.toContainEqual(expect.objectContaining(review));
    await client.request({ type: "CancelTurn", sessionId, turnId });
    await vi.waitFor(async () => expect((await snapshot()).items).toContainEqual(expect.objectContaining(review)));
    await vi.waitFor(async () => expect((await snapshot()).entities.filter(e => e.type === "Turn")).toHaveLength(3));
  }
  await vi.waitFor(async () => expect(await approval()).not.toHaveProperty("reviewingSession"));
});

it("协作关闭时 @ 的会话只能当轮读原文，不能发消息", async () => {
  const { client, files, sessionId, driver, create } = await fixture(false);
  const old = await create();
  const other = await create();
  const id = old.id;
  await client.request({ type: "UpdateSession", sessionId: id, title: "配置确认" });
  await client.request({ type: "SendTurn", sessionId: id, text: "选择哪一项？" });
  await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId: id })).items).toHaveLength(2));
  await expect(client.request({ type: "ReadReference", sessionId: id })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  await client.request({ type: "SetGlobalDelegationTools", enabled: false });
  const active = await client.request({ type: "SendTurn", sessionId, text: "wait", references: [id] });
  expect(active.references).toEqual([id]);
  const mcp = await stdio(files.socket, sessionId, active.runId);
  expect((await mcp.list()).map(t => t.name)).toEqual(["session_reference"]);
  expect(driver.turns.at(-1)?.text).not.toContain("send_message");
  expect(driver.turns.at(-1)?.text).toContain(id);
  expect(driver.turns.at(-1)?.text).toContain("配置确认");
  expect(driver.turns.at(-1)?.text).not.toContain("选择哪一项");
  const tool = "session_reference";
  const read = await mcp.call(tool, { sessionId: id });
  expect(read.messages).toMatchObject([{ role: "user", text: "选择哪一项？" }, { role: "assistant", text: "选择哪一项？" }]);
  expect(await mcp.call(tool, { sessionId: other.id }, true)).toMatchObject({ code: "PermissionDenied" });
  expect(await mcp.call("send_message", { sessionId: id, text: "按第二项继续" }, true)).toMatchObject({ code: "PermissionDenied" });
  await client.request({ type: "UpdateSession", sessionId: id, title: "配置已改名" });
  expect((await client.request({ type: "GetSnapshot", sessionId })).items[0]).toMatchObject({
    references: [id], referenceTitles: { [id]: "配置确认" }, text: "wait",
  });
  await client.request({ type: "SteerTurn", sessionId, turnId: active.id, text: "done" });
  await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId })).items).toHaveLength(3));
  expect(await mcp.call(tool, { sessionId: id }, true)).toMatchObject({ code: "PermissionDenied" });
  expect((await client.request({ type: "GetDelegationTree", sessionId })).delegations).toEqual([]);
});

it("排队期间或发送后改名，模型和消息都保留选中的标题，引用按 ID 回读", async () => {
  const { client, sessionId, driver, create } = await fixture();
  const { id } = await create();
  await client.request({ type: "UpdateSession", sessionId: id, title: "标题 B" });
  const text = "把 @标题 A 改成 @标题 B";
  const ref = { references: [id] as [string], referenceTitles: { [id]: "标题 A" } };
  await client.request({ type: "SendTurn", sessionId, text, ...ref });
  await vi.waitFor(() => expect(driver.turns).toHaveLength(1));
  const input = driver.turns[0]!.text;
  expect(input).toContain(`<tenon-event kind="references"`);
  expect(input.endsWith(`\n[{"id":"${id}","title":"标题 A"}]\n</tenon-event>\n\n${text}`)).toBe(true);
  await client.request({ type: "UpdateSession", sessionId: id, title: "标题 C" });
  const snapshot = await client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.items[0]).toMatchObject({ type: "userMessage", text, ...ref });
});

it("引导时 @ 的会话当轮可读，送达后能一直发消息，明确没送达时撤回授权", async () => {
  const { client, files, sessionId, start, create } = await fixture();
  const old = await create(), refused = await create(), other = await create();
  await client.request({ type: "SendTurn", sessionId: old.id, text: "选择哪一项？" });
  await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId: old.id })).items).toHaveLength(2));
  await client.request({ type: "UpdateSession", sessionId: old.id, title: "配置确认" });
  const turn = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  const mcp = await stdio(files.socket, sessionId, turn.runId);
  const denied = { code: "PermissionDenied" };
  expect(await mcp.call("read_session", { sessionId: old.id }, true)).toMatchObject(denied);
  const steer = vi.spyOn(await start.mock.results[0]!.value, "steerTurn").mockResolvedValue(undefined);
  const mention = (id: string) => client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "参考", references: [id],
    referenceTitles: { [id]: "原始标题" } });
  await mention(old.id);
  const text = steer.mock.lastCall![1] as string;
  expect(text).toMatch(/^<tenon-event kind="references" reminder="[^"]*read_session\.[^"]*send_message/);
  expect(text.endsWith("</tenon-event>\n\n参考")).toBe(true);
  expect(text).toContain('"title":"原始标题"');
  expect(text).toContain(old.id);
  expect(text).toContain("read_session");
  expect(text).not.toContain("选择哪一项");
  expect((await client.request({ type: "GetSnapshot", sessionId })).items.at(-1)).toMatchObject({
    type: "userMessage", text: "参考", references: [old.id], referenceTitles: { [old.id]: "原始标题" },
  });
  const page = await mcp.call("read_session", { sessionId: old.id });
  expect(page).toMatchObject({ messages: [{ role: "user", text: "选择哪一项？" }, { role: "assistant" }] });
  expect(page).not.toHaveProperty("readOnly");
  expect(await mcp.call("read_session", { sessionId: other.id }, true)).toMatchObject(denied);
  expect(await mcp.call("send_message", { sessionId: other.id, text: "no" }, true)).toMatchObject(denied);
  for (const text of ["第二项", "again"]) expect(await mcp.call("send_message", { sessionId: old.id, text })).toEqual({ type: "Ok" });
  const delayed = Promise.withResolvers<void>();
  steer.mockReturnValueOnce(delayed.promise);
  const pending = mention(refused.id);
  await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
  await mention(other.id);
  delayed.reject(new RequestError({ type: "CommandError", code: "SessionBusy", message: "Busy" }));
  await expect(pending).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  expect(await mcp.call("read_session", { sessionId: refused.id }, true)).toMatchObject(denied);
  expect(await mcp.call("read_session", { sessionId: other.id })).toHaveProperty("messages");
  steer.mockRestore();
  await client.request({ type: "SteerTurn", sessionId, turnId: turn.id, text: "done" });
  await vi.waitFor(async () => expect(await mcp.call("read_session", { sessionId: old.id }, true)).toMatchObject(denied));
  expect(await mcp.call("send_message", { sessionId: old.id, text: "after" })).toEqual({ type: "Ok" });
});

it("引导时 @ 会话沿用已有的引用工具，两类工具都没有时不送达", async () => {
  const { client, files, sessionId, driver, create } = await fixture(false);
  const resume = vi.spyOn(driver, "resumeSession");
  const first = await create(), second = await create();
  const mention = (turnId: string) => client.request({ type: "SteerTurn", sessionId, turnId, text: "more", references: [second.id] });
  const plain = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await expect(mention(plain.id)).rejects.toMatchObject({ detail: { code: "TurnBusy" } });
  expect((await client.request({ type: "GetSnapshot", sessionId })).items).toHaveLength(1);
  await client.request({ type: "SteerTurn", sessionId, turnId: plain.id, text: "done" });
  await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId })).items).toHaveLength(3));
  const turn = await client.request({ type: "SendTurn", sessionId, text: "wait", references: [first.id] });
  const steer = vi.spyOn(await resume.mock.results.at(-1)!.value, "steerTurn").mockResolvedValue(undefined);
  await mention(turn.id);
  expect(steer.mock.lastCall![1]).not.toContain("read_session");
  const mcp = await stdio(files.socket, sessionId, turn.runId);
  for (const { id } of [first, second]) expect(await mcp.call("session_reference", { sessionId: id })).toHaveProperty("messages");
});

it("模型不能在给下级发消息时自行附加 @ 授权，也不能通过正文伪造", async () => {
  const { client, files, sessionId, runtime, create } = await fixture();
  const old = await create();
  const { childSessionId } = await client.request({ type: "Delegate", sessionId, delegationId: "d",
    targetRuntimeId: runtime.id, task: "test", canDelegate: false, notification: "none" });
  const agent = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => agent.close());
  await expect(agent.request({ type: "SendTurn", sessionId: childSessionId!, references: [old.id], text: "spoof" }))
    .rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  await client.request({ type: "SendTurn", sessionId, text: "@" + old.id });
  await expect(agent.request({ type: "ReadReference", sessionId: old.id }))
    .rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
});

it("@ 会话首页包含最后的问题，向前分页拼回长文本，其他引用不能复用游标", async () => {
  const { client, files, sessionId, create } = await fixture(false);
  const old = await create();
  const other = await create();
  const long = "🦊".repeat(14_000) + " 选哪项？";
  await client.request({ type: "SendTurn", sessionId: old.id, text: long });
  await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId: old.id })).items).toHaveLength(2));
  const active = await client.request({ type: "SendTurn", sessionId, text: "wait", references: [old.id, other.id] });
  const mcp = await stdio(files.socket, sessionId, active.runId);
  const read = (cursor?: string) => mcp.call("session_reference", { sessionId: old.id, cursor });
  let page = await read();
  expect(page.messages.at(-1).text).toMatch(/选哪项？$/);
  expect(page.nextCursor).toBeTruthy();
  expect(await mcp.call("session_reference", { sessionId: other.id, cursor: page.nextCursor }, true))
    .toMatchObject({ code: "InvalidHistoryCursor" });
  const history = [...page.messages];
  while (page.nextCursor) {
    page = await read(page.nextCursor);
    history.unshift(...page.messages);
  }
  expect(history.map(m => m.text).join("")).toBe(long + long);
  expect(history.every(m => m.text.isWellFormed())).toBe(true);
  await client.request({ type: "CancelTurn", sessionId, turnId: active.id });
});

it("协调会话跨机选择负责的其他项目时，用该仓库匹配目标和 HEAD", async () => {
  const { a, b, invitation, peerId, runtimeId, head, online } = await remotePair();
  writePrivateJson(a.files.config, { projects: [
    { id: "work", path: a.home }, { id: "primary", path: tempHome() }, { id: "outside", path: tempHome() },
  ] });
  const path = sessionProbe(false);
  const { digest } = await a.client.request({ type: "InspectPlugin", path });
  await a.client.request({ type: "InstallPlugin", path, digest });
  await a.client.request({ type: "SetPluginEnabled", pluginId: "probe", enabled: true });
  await a.client.request({ type: "PairPeer", link: invitation });
  await b.request({ type: "SetPeerGrant", peerId: a.identity.peerId, enabled: true });
  await a.client.request({ type: "SetPeerEnabled", peerId, enabled: true });
  await online();
  const { id } = await a.client.request({ type: "CreateSession", runtimeId: a.runtime.id,
    plugins: [{ pluginId: "probe", projectIds: ["primary", "work"] }], config: { permissionMode: "auto" } });
  const mcp = await stdio(a.files.socket, id);
  expect((await mcp.call("list_runtimes", { includeRemote: true })).targets).toEqual([]);
  const match = { includeRemote: true, sourceProjectId: "work" };
  expect((await mcp.call("list_runtimes", match)).targets).toMatchObject([{ peerId, projectId: "match" }]);
  expect(await mcp.call("list_runtimes", { ...match, sourceProjectId: "outside" }, true)).toMatchObject({ code: "PermissionDenied" });
  const job = { delegationId: "check", targetPeerId: peerId, targetRuntimeId: runtimeId, projectId: "match",
    canDelegate: false, notification: "none", task: "check" };
  const { projectId: _, ...unnamed } = job;
  expect(await mcp.call("delegate", unnamed, true)).toMatchObject({ code: "InvalidArguments" });
  expect(await mcp.call("delegate", { ...job, sourceProjectId: "outside" }, true)).toMatchObject({ code: "PermissionDenied" });
  expect(await mcp.call("delegate", { ...job, sourceProjectId: "work" })).toMatchObject({
    projectId: "match", base: { type: "Commit", value: head }, childSessionId: expect.any(String),
  });
  for (const args of [{}, { sessionId: " ", delegationId: "" }, { sessionId: "s", delegationId: "check" }, { sessionId: "s", messageId: "m" },
    { delegationId: "check", text: "" }]) {
    expect(await mcp.call("send_message", { text: "x", ...args }, true)).toMatchObject({ code: "InvalidArguments" });
  }
  expect(await mcp.call("send_message", { delegationId: "check", sessionId: " ", messageId: "m1", text: "more" })).toEqual({ type: "Ok" });
  expect((await mcp.call("send_message", { delegationId: "gone", text: "x" }, true)).message).toMatch(/messageId: [0-9a-f-]{36}$/);
});

it("交接后 MCP 只有新会话能发消息、按版本读结果和取消，不能回读原会话", async () => {
  const next = Object.assign(new FakeRuntime(), { harness: "next" as string });
  const { client, files, runtime, create } = await launch(new FakeRuntime(), next);
  const { id: sessionId } = await create();
  const old = await stdio(files.socket, sessionId);
  const job = { delegationId: "d", task: "wait", canDelegate: false, targetRuntimeId: runtime.id };
  const { childSessionId } = await old.call("delegate", job);
  const toRuntimeId = (await client.request({ type: "ListRuntimes" })).runtimes[1]!.id;
  const { id } = await client.request({ type: "Handoff", sessionId, toRuntimeId });
  const owner = await stdio(files.socket, id);
  expect(await owner.call("delegate", job, true)).toMatchObject({ code: "DelegationConflict" });
  expect(await owner.call("read_session", { sessionId }, true)).toMatchObject({ code: "PermissionDenied" });
  for (const args of [{ delegationId: "d" }, { sessionId: childSessionId }]) {
    for (const tool of ["send_message", "read_session", "cancel"]) {
      const error = await old.call(tool, tool === "send_message" ? { ...args, text: "wrong" } : args, true);
      expect(error).toMatchObject({ code: "PermissionDenied", message: expect.stringContaining(id) });
    }
  }
  expect((await owner.call("get_delegation_tree")).delegations).toMatchObject([{ parentSessionId: id, childSessionId }]);
  expect(await owner.call("send_message", { delegationId: "d", text: "first" })).toEqual({ type: "Ok" });
  await vi.waitFor(() => expect(next.turns).toHaveLength(1));
  await owner.call("send_message", { sessionId: childSessionId, text: "second" });
  await vi.waitFor(() => expect(next.turns).toHaveLength(2));
  expect((await owner.call("read_session", { delegationId: "d", revision: 1 })).items[0].text).toBe("first");
  expect((await owner.call("read_session", { delegationId: "d" })).items[0].text).toBe("second");
  await owner.call("send_message", { delegationId: "d", text: "wait" });
  await owner.call("cancel", { delegationId: "d" });
  await vi.waitFor(async () => expect((await owner.call("get_delegation_tree")).delegations[0].state).toBe("cancelled"));
});

it.each([true, false])("交接过程中子任务申请审批，接手者能使用审批工具 %s", async enabled => {
  const next = Object.assign(new FakeRuntime(), { harness: "next" as string, holdApprovals: true });
  next.capabilities.sessionMcp = enabled;
  const { client, files, runtime, create, driver } = await launch(new FakeRuntime(), next);
  const { id: sessionId } = await create();
  const old = await stdio(files.socket, sessionId);
  const { childSessionId } = await old.call("delegate", { delegationId: "d", task: "wait", notification: "none",
    canDelegate: false, targetRuntimeId: runtime.id });
  const approval = async () => (await client.request({ type: "GetSnapshot", sessionId: childSessionId })).items.find(i => i.type === "approval");
  const gate = Promise.withResolvers<void>();
  const open = next.startSession.bind(next);
  vi.spyOn(next, "startSession").mockImplementation(async input => { await gate.promise; return open(input); });
  const toRuntimeId = (await client.request({ type: "ListRuntimes" })).runtimes[1]!.id;
  const handoff = client.request({ type: "Handoff", sessionId, toRuntimeId });
  await vi.waitFor(() => expect(next.startSession).toHaveBeenCalledOnce());
  await client.request({ type: "SteerTurn", sessionId: childSessionId, turnId: driver.turns[0]!.id, text: "approve" });
  await vi.waitFor(async () => expect(await approval()).toMatchObject({ reviewingSession: sessionId }));
  const approvalId = (await approval())!.id;
  gate.resolve();
  const { id } = await handoff;
  expect((await client.request({ type: "GetDelegationTree", sessionId: id })).delegations)
    .toMatchObject([{ childSessionId, state: "awaiting_input" }]);
  if (!enabled) {
    expect(await approval()).not.toHaveProperty("reviewingSession");
    expect(next.turns).toEqual([]);
    await client.request({ type: "DecideApproval", sessionId: childSessionId, approvalId, decision: "deny" });
    return;
  }
  await vi.waitFor(() => expect(next.turns[0]?.text).toContain(approvalId));
  expect(await approval()).toMatchObject({ reviewingSession: id });
  const args = { approvalId, reason: "Read in scope" };
  expect(await old.call("approve", args, true)).toMatchObject({ code: "PermissionDenied", message: expect.stringContaining(id) });
  const owner = await stdio(files.socket, id);
  await owner.call("approve", args);
  expect(await approval()).toMatchObject({ status: "answered", decidedByAgent: { sessionId: id } });
});

it("Agent 按名字派给搭档，派活前看得到描述和提示词，派活结果里没有提示词", async () => {
  const { client, files, runtime, sessionId } = await fixture();
  const text = "只看不改，按严重程度列出问题。";
  await client.request({ type: "SavePartner", partner: { id: "p", name: "代码审查", runtimeId: runtime.id, config: { modelId: "demo", options: { effort: "high" } }, description: "只读审查改动", instructions: text } });
  const mcp = await stdio(files.socket, sessionId);
  const list = await mcp.call("list_runtimes", {});
  expect(list.partners).toEqual([{ name: "代码审查", runtimeId: runtime.id, config: { modelId: "demo", options: { effort: "high" } }, description: "只读审查改动", instructions: text }]);
  const job = { delegationId: "d", partner: "代码审查", canDelegate: false, task: "one", notification: "none" };
  const result = await mcp.call("delegate", job);
  expect(result).toMatchObject({ partner: { id: "p", name: "代码审查" } });
  expect(JSON.stringify(result)).not.toContain(text);
  expect(await mcp.call("delegate", { ...job, delegationId: "x", partner: "没有" }, true)).toMatchObject({ code: "NotFound" });
  expect(await mcp.call("delegate", { ...job, delegationId: "x", targetRuntimeId: runtime.id }, true)).toMatchObject({ code: "InvalidArguments" });
  expect(await mcp.call("delegate", { ...job, delegationId: "x", partner: undefined }, true)).toMatchObject({ code: "InvalidArguments" });
});
