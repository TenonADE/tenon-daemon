import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { serveMcp } from "../src/mcp/server.js";
import { setDelegation } from "../src/paths.js";
import { FakeRuntime } from "./fake-runtime.js";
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

async function fixture() {
  const driver = new FakeRuntime();
  driver.capabilities.sessionMcp = true;
  const start = vi.spyOn(driver, "startSession");
  const daemon = await launch(driver);
  const session = await daemon.create();
  return { ...daemon, sessionId: session.id, start };
}

it("MCP 默认关闭，显式开关优先，估算使用实际 tools/list JSON", async () => {
  const { client, files, sessionId, start, create } = await fixture();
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
    "delegate", "list_runtimes", "list_sessions", "read_session", "send_message", "cancel", "get_delegation_tree",
  ]);
  expect(enabled.items.map(i => i.estimatedTokens)).toEqual(tools.map(tool => Math.ceil([...JSON.stringify(tool)].length / 4)));
  expect(enabled.totalEstimatedTokens).toBeGreaterThan(0);
  expect(await get()).toEqual(enabled);
  expect(await mcp.call("read_history", {}, true)).toMatchObject({ code: "PermissionDenied" });
  setDelegation(files.config, { tools: true });
  const other = await create();
  expect((await client.request({ type: "GetSessionInjections", sessionId: other.id })).delegationToolsEnabled).toBe(true);
  await client.request({ type: "SetDelegationTools", sessionId, enabled: false });
  expect((await get()).totalEstimatedTokens).toBe(0);
  expect(await mcp.call("list_runtimes", {}, true)).toMatchObject({ code: "PermissionDenied" });
});

it("MCP 按会话限制读写，子会话不能发回上游或打开自己的开关", async () => {
  const { client, files, sessionId, runtime, create } = await fixture();
  const unrelated = await create();
  setDelegation(files.config, { tools: true });
  await client.request({ type: "SetDelegationTools", sessionId, enabled: true });
  const mcp = await stdio(files.socket, sessionId);
  expect((await mcp.call("list_runtimes")).runtimes).toMatchObject([
    { id: runtime.id, discoveryStatus: "ready", models: [{ id: "demo" }] },
  ]);
  const send = { targetRuntimeId: runtime.id, delegationId: "d", task: "wait", notification: "none" };
  expect(await mcp.call("delegate", { ...send, sessionId: unrelated.id }, true)).toMatchObject({ code: "InvalidArguments" });
  expect(await mcp.call("delegate", { ...send, projectId: "private" }, true)).toMatchObject({ code: "PermissionDenied" });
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
    { type: "CreatePairingOffer" }, { type: "Subscribe", sessionId, cursor: 0 },
    { type: "Delegate", sessionId, ...send, notification: "none" },
  ] as const) await expect(scoped.request(command)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  expect((await mcp.call("list_sessions")).sessions).toMatchObject([
    { id: child, delegatedFrom: { sessionId, delegationId: "d" } }, { id: sessionId },
  ]);
  expect((await mcp.call("get_delegation_tree")).delegations).toMatchObject([{ id: "d", childSessionId: child }]);
  const read = await mcp.call("read_session", { sessionId: child });
  expect(read.items.map((item: { type: string }) => item.type)).toEqual(["userMessage"]);
  await mcp.call("send_message", { sessionId: child, text: "more", turnId: read.items[0].turnId });
  await vi.waitFor(async () => expect((await mcp.call("get_delegation_tree")).delegations[0].revision).toBe(1));
  await mcp.call("send_message", { sessionId: child, text: "wait" });
  await mcp.call("cancel", { delegationId: "d" });
  await vi.waitFor(async () => expect((await mcp.call("get_delegation_tree")).delegations[0].state).toBe("cancelled"));
  await mcp.call("send_message", { sessionId: child, text: "wait" });
  await mcp.call("cancel", { sessionId: child });
  expect(await mcp.call("cancel", {}, true)).toMatchObject({ code: "InvalidArguments" });
});

it("超大快照走有界订阅，读到当前水位后释放流，输出仅含主线", async () => {
  const { client, files, sessionId } = await fixture();
  await client.request({ type: "SetDelegationTools", sessionId, enabled: true });
  await client.request({ type: "SendTurn", sessionId, text: "huge" });
  const mcp = await stdio(files.socket, sessionId);
  const read = await mcp.call("read_session", { sessionId });
  expect(read.items).toHaveLength(2);
  expect(read.items[1].text).toBe('🦊中文\n"\\'.repeat(150_000));
  expect(read.cursor).toBeGreaterThan(5);
}, 10_000);

it("不支持会话 MCP 时拒绝打开，不报虚假注入量", async () => {
  const { client, create } = await launch();
  const { id: sessionId } = await create();
  await expect(client.request({ type: "SetDelegationTools", sessionId, enabled: true })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "sessionMcp" },
  });
  expect((await client.request({ type: "GetSessionInjections", sessionId })).items).toEqual([]);
});

it("要求启动时列出工具的驱动忽略注入时保留旧 Run，只有新 Run 请求清单才生效", async () => {
  const { driver, client, start, files, sessionId } = await fixture();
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
  const { id: sessionId } = await create();
  const toRuntimeId = (await client.request({ type: "ListRuntimes" })).runtimes[1]!.id;
  const old = await stdio(files.socket, sessionId);
  await client.request({ type: "SendTurn", sessionId, text: "original" });
  await client.request({ type: "Handoff", sessionId, toRuntimeId, replayBudgetTokens: 1 });
  expect(await old.call("read_history", {}, true)).toMatchObject({ code: "PermissionDenied" });
  const runId = (await client.request({ type: "GetSnapshot", sessionId })).entities.findLast(e => e.type === "Run")!.id;
  const moved = await stdio(files.socket, sessionId, runId);
  expect((await moved.list()).map(t => t.name)).toEqual(["read_history"]);
  expect((await moved.call("read_history")).messages).toMatchObject([
    { role: "user", text: "original" }, { role: "assistant", text: "original" },
  ]);
  expect(await moved.call("read_history", { sessionId: "other" }, true)).toMatchObject({ code: "InvalidArguments" });
  expect(await moved.call("delegate", {}, true)).toMatchObject({ code: "PermissionDenied" });
  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver, target] });
  onTestFinished(() => restarted.close());
  const next = await connect();
  expect(target.turns).toEqual([]);
  await next.request({ type: "SendTurn", sessionId, text: "now" });
  const stale = await stdio(files.socket, sessionId, runId);
  expect(await stale.call("read_history", {}, true)).toMatchObject({ code: "PermissionDenied" });
  const fresh = await stdio(files.socket, sessionId);
  expect((await fresh.call("read_history")).messages).toHaveLength(2);
  await next.request({ type: "SetDelegationTools", sessionId, enabled: true });
  expect((await (await stdio(files.socket, sessionId)).list())).toHaveLength(8);
});
