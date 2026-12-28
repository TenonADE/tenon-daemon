import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionPlugin } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { readSession } from "../src/core/plugin-sessions.js";
import { inspect } from "../src/plugins/install.js";
import { writePrivateJson } from "../src/paths.js";
import { startDaemon } from "../src/api/server.js";
import type { RuntimeEvent, TurnCallbacks } from "../src/runtime/driver.js";
import { elicit } from "../src/runtime/elicitation.js";
import { tool } from "../src/runtime/items.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, sessionProbe, testCore, testProject } from "./helpers.js";
import { useCli } from "./cli.js";
import { launch, subscribe } from "./socket.js";

const pluginId = "probe";
const plugins = [{ pluginId }];
const note = "<tenon-event kind=\"instructions\">\nUse probe_echo to echo text.\n</tenon-event>\n";
// 未声明系统提示入口的驱动，说明随消息发送。
const viaMessage = () => Object.assign(new FakeRuntime(), { systemInstructions: false });
const outside = { text: "Session outside plugin scope" };

async function setup(driver = new FakeRuntime(), messages = true, ...others: FakeRuntime[]) {
  driver.holdApprovals = true;
  const instance = await launch(driver, ...others);
  const { client, runtime, home } = instance;
  const path = sessionProbe(messages);
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  const enable = (enabled: boolean) => client.request({ type: "SetPluginEnabled", pluginId, enabled });
  await enable(true);
  const data = join(home, "plugin-data", pluginId);
  const config = (value: object) => writePrivateJson(join(data, "config.json"), value);
  const calls = (method?: string) => readFileSync(join(data, "calls.ndjson"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(c => !method || c.method === method);
  const { id: root } = await client.request({ type: "CreateSession", runtimeId: runtime.id,
    ...(messages ? { projectId: "work", plugins } : { plugins: [{ pluginId, projectIds: ["work"] }] }) });
  const bind = (plugins: SessionPlugin[], sessionId = root) => client.request({ type: "SetSessionPlugins", sessionId, plugins });
  const snap = (sessionId = root) => client.request({ type: "GetSnapshot", sessionId });
  const turns = async (id = root) => (await snap(id)).entities.filter(e => e.type === "Turn");
  const done = async (count = 1, id = root) => vi.waitFor(async () => {
    const all = await turns(id);
    expect(all).toHaveLength(count);
    expect(all.at(-1)?.status).not.toBe("running");
    return all.at(-1)!;
  });
  const action = async (text: string) => client.request({ type: "InvokePluginAction", pluginId, actionId: "echo", values: { text } });
  const send = (text: string) => client.request({ type: "SendTurn", sessionId: root, text });
  const delegate = async (task = "approve", sessionId = root) => (await client.request({ type: "Delegate",
    sessionId, targetRuntimeId: runtime.id, canDelegate: true, delegationId: randomUUID(), notification: "none", task })).childSessionId!;
  const approval = async (sessionId: string) => (await snap(sessionId)).items.find(i => i.type === "approval");
  return { ...instance, root, action, config, calls, bind, snap, turns, send, done, enable, delegate, approval };
}

it("绑定持久化，首轮说明与每轮钩子按原生上下文生效，换 Run 续接不重复", async () => {
  const { driver, home, files, root, send, done, calls, bind, daemon } = await setup(viaMessage());
  await send("one");
  await done();
  await bind(plugins);
  await send("two");
  await done(2);
  expect(driver.turns.map(turn => turn.text)).toEqual([note + "one", "two"]);
  expect(calls().map(c => c.method)).toEqual(["initialize", "session.bound", "turn.starting", "turn.ending",
    "session.bound", "turn.starting", "turn.ending"]);
  expect(calls("session.bound")[0].params).toEqual({ sessionId: root, projectRoot: home });
  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  await vi.waitFor(() => expect(calls("session.bound")).toHaveLength(3));
  expect((await local.request({ type: "GetSnapshot", sessionId: root })).entities[0]).toMatchObject({ plugins });
  expect(await local.request({ type: "SetSessionPlugins", sessionId: root, plugins: [] })).toMatchObject({ plugins: [] });
  expect((await local.request({ type: "GetSnapshot", sessionId: root })).entities[0]).toMatchObject({ plugins: [] });
});

it.each(["starting", "ending"])("等待 %s 时可见、拒绝改绑定和引导，取消会撤销 RPC", async phase => {
  const { root, config, calls, send, done, snap, driver, client, bind } = await setup();
  const method = "turn." + phase;
  config({ [method]: { delay: 60_000, progress: ["first", "latest"] } });
  const { id: turnId } = await send("first");
  await vi.waitFor(() => expect(calls(method)).toHaveLength(1));
  await vi.waitFor(async () => expect((await snap()).items.at(-1)).toMatchObject({ message: "latest" }));
  const { items, entities } = await snap();
  expect(entities.at(-1)).toMatchObject({ status: "running" });
  expect(items.at(-1)).toMatchObject({ type: "pluginActivity", pluginId, turnId,
    phase: phase === "starting" ? "turnStarting" : "turnEnding", status: "running" });
  expect(driver.turns).toHaveLength(phase === "starting" ? 0 : 1);
  await expect(bind([])).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await expect(client.request({ type: "SteerTurn", sessionId: root, turnId, text: "no" }))
    .rejects.toMatchObject({ detail: { code: "TurnBusy" } });
  await client.request({ type: "CancelTurn", sessionId: root, turnId });
  expect(await done()).toMatchObject({ status: "cancelled" });
  expect((await snap()).items.filter(i => i.id === items.at(-1)!.id))
    .toMatchObject([{ status: "cancelled", message: "latest" }]);
  await vi.waitFor(() => expect(calls("$/cancelRequest")[0].params.id).toBe(calls(method)[0].id));
  expect(calls("turn.ending")).toHaveLength(1);
  if (phase === "starting") expect(calls("turn.ending")[0].params.status).toBe("cancelled");
});

it.each(["starting", "ending"])("%s 钩子失败结算 plugin 错误，未发送的首轮不消耗说明", async phase => {
  const { config, calls, send, done, driver } = await setup(viaMessage());
  config({ ["turn." + phase]: { fail: true } });
  await send("first");
  expect(await done()).toMatchObject({ status: "failed", error: { kind: "plugin" }, reason: expect.stringContaining("probe failure") });
  expect(calls("turn.ending")[0].params.status).toBe(phase === "starting" ? "failed" : "completed");
  expect(driver.turns).toHaveLength(phase === "starting" ? 0 : 1);
  config({});
  await send("retry");
  await done(2);
  expect(driver.turns.at(-1)?.text).toBe(phase === "starting" ? note + "retry" : "retry");
});

it("没有 allowOnce 的审批、提问、密文、MCP 表单和 URL 都交给人", async () => {
  const driver = new FakeRuntime();
  const open = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await open(input), {
    async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      const prompt = "choose";
      await Promise.all([
        callbacks.requestPermission({ prompt, options: ["allowSession", "deny"], tool: tool("read", "read", "read", null) }),
        ...[false, true].map(secret => callbacks.askQuestion({ prompt, multiSelect: false, allowFreeText: true, secret,
          options: [], tool: tool(String(secret), "other", "question", null) })),
        elicit({ serverName: "s", requestedSchema: { type: "object", properties: {} } },
          tool("form", "other", "form", null), callbacks, callbacks.signal),
        elicit({ serverName: "s", mode: "url", url: "https://example.org/confirm" },
          tool("url", "other", "url", null), callbacks, callbacks.signal),
      ]);
      yield { type: "TurnEnded", status: "completed" };
    },
  }));
  const { delegate, snap } = await setup(driver);
  const child = await delegate();
  await vi.waitFor(async () => expect((await snap(child)).items.filter(i => i.type === "approval" || i.type === "question"))
    .toMatchObject([{ options: ["allowSession", "deny"] }, { secret: false }, { secret: true },
      { elicitation: { type: "form" } }, { elicitation: { type: "url" } }]));
  expect((await snap(child)).items.find(i => i.type === "approval")).not.toHaveProperty("reviewingSession");
});

it("只读命令限直接绑定和本机委派树，解绑撤销可见范围，子会话无发信权限", async () => {
  const { action, create, delegate, root, bind, snap, client, calls } = await setup();
  const child = await delegate("hello");
  const other = await create();
  for (const type of ["GetSnapshot", "GetDelegationTree", "Subscribe"]) {
    expect(await action("read:" + type + ":" + root)).toMatchObject({ text: "allowed" });
    expect(await action("read:" + type + ":" + other.id)).toMatchObject(outside);
  }
  expect(await action("read:GetSnapshot:" + child)).toMatchObject({ text: "allowed" });
  expect(await action("send:" + child + ":forbidden")).toMatchObject(outside);
  expect(await action("send:" + other.id + ":forbidden")).toMatchObject(outside);
  const waiting = action("read:Subscribe:" + child + ":" + (await snap(child)).cursor);
  await vi.waitFor(() => expect(calls("action.invoke").at(-1)?.params.values.text).toContain("Subscribe:" + child));
  await bind([]);
  await client.request({ type: "SendTurn", sessionId: child, text: "after removal" });
  expect(await waiting).toMatchObject(outside);
  expect(await action("read:GetSnapshot:" + child)).toMatchObject(outside);
});

it("对项目生效的插件收到已有会话的绑定通知，能读和发信，清空后收回", async () => {
  const { action, client, create, calls } = await setup();
  const { id } = await create();
  const update = (pluginIds: string[]) => client.request({ type: "UpdateProject", projectId: "work", pluginIds });
  await update([pluginId]);
  await vi.waitFor(() => expect(calls("session.bound").map(c => c.params.sessionId)).toContain(id));
  expect(await action("read:GetSnapshot:" + id)).toMatchObject({ text: "allowed" });
  expect(await action("send:" + id + ":hello")).toMatchObject({ text: "allowed" });
  await update([]);
  expect(await action("read:GetSnapshot:" + id)).toMatchObject(outside);
});

it("协调插件只读自己主对话的话题和搭档任务，普通绑定、查看主对话和解绑都不授权", async () => {
  const project = testProject();
  const { core, call, runtime } = testCore(new FakeRuntime(), project);
  const signal = new AbortController().signal;
  for (const path of [bossPlugin(), sessionProbe(false), sessionProbe(true, "extra")]) {
    const { digest, manifest } = await inspect(path, signal);
    await core.plugins.install({ type: "InstallPlugin", path, digest }, signal);
    await core.plugins.setEnabled({ type: "SetPluginEnabled", pluginId: manifest.id, enabled: true });
  }
  const open = async (pluginId: string) => {
    const main = await call({ type: "CreateSession", runtimeId: runtime.id, plugins: [{ pluginId, projectIds: ["work"] }] });
    if (main.type !== "Session") throw new Error("Expected Domo");
    const topic = await call({ type: "OpenTopic", sessionId: main.id });
    if (topic.type !== "Session") throw new Error("Expected topic");
    return { main, topic };
  };
  const { main, topic } = await open("boss");
  const other = await open("probe");
  expect(topic.plugins).toEqual([]);
  await call({ type: "SavePartner", partner: { id: "p", name: "审查", runtimeId: runtime.id, config: { modelId: "demo", options: { effort: "high" } } } });
  await call({ type: "SendTurn", sessionId: topic.id, text: "wait", partners: [{ id: "p", name: "审查" }] });
  const job = await call({ type: "Delegate", sessionId: topic.id, delegationId: "d", partnerId: "p",
    targetRuntimeId: runtime.id, projectId: "work", canDelegate: false, task: "review", notification: "none" });
  if (job.type !== "Delegation" || !job.childSessionId) throw new Error("Expected partner task");
  const action = (pluginId: string, text: string, sessionId?: string) => core.plugins.invoke(
    { type: "InvokePluginAction", pluginId, actionId: "echo", values: { text } }, { sessionId }, signal);
  const bind = (plugins: SessionPlugin[]) => call({ type: "SetSessionPlugins", sessionId: main.id, plugins });
  await bind([...main.plugins!, { pluginId: "extra" }]);
  for (const id of [topic.id, job.childSessionId]) {
    for (const type of ["GetSnapshot", "GetDelegationTree", "Subscribe"]) {
      const read = "read:" + type + ":" + id;
      expect.soft(await action("boss", read)).toMatchObject({ text: "allowed" });
      expect(await action("probe", read, main.id)).toMatchObject(outside);
      expect(await action("extra", read)).toMatchObject(outside);
    }
    expect(await action("boss", "send:" + id + ":forbidden")).toMatchObject(outside);
  }
  expect(await action("boss", "read:GetSnapshot:" + other.topic.id)).toMatchObject(outside);
  for (const enabled of [false, true]) await core.plugins.setEnabled({ type: "SetPluginEnabled", pluginId: "boss", enabled });
  const pending = readSession(core, "boss", { type: "Subscribe", sessionId: topic.id, cursor: core.store.highWater(topic.id) }, signal);
  await bind([]);
  await call({ type: "UpdateSession", sessionId: topic.id, title: "新标题" });
  await expect(pending).rejects.toThrow(outside.text);
  expect(await action("boss", "read:GetSnapshot:" + job.childSessionId)).toMatchObject(outside);
  const calls = readFileSync(join(project.path, "plugin-data", "boss", "calls.ndjson"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(call => call.method === "session.bound");
  // 新开、重新绑定、插件进程重启都只通知自己的话题。
  const pair = [{ sessionId: main.id }, { sessionId: topic.id, topicOf: main.id }];
  expect(calls.map(call => call.params)).toMatchObject([...pair, ...pair, ...pair]);
});

it("声明 usageHistory 的插件能查全部会话的用量，其他命令仍拒绝", async () => {
  const driver = new FakeRuntime();
  driver.usageRequest = { at: 100, model: "demo", inputTokens: 3, outputTokens: 7 };
  const { action, send, done, root, create, client } = await setup(driver, true);
  await send("one");
  await done();
  const query = (command: object) => action("usage:" + JSON.stringify(command));
  expect(await query({ type: "ListUsageRequests" })).toMatchObject({ text: "Plugin did not declare usageHistory" });
  expect(await query({ type: "SummarizeUsage" })).toMatchObject({ text: "Plugin did not declare usageHistory" });

  await client.request({ type: "RemovePlugin", pluginId });
  const path = sessionProbe(true, pluginId, { usageHistory: true });
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId, enabled: true });
  const { id: other } = await create();
  await client.request({ type: "SendTurn", sessionId: other, text: "two" });
  await done(1, other);
  const result = async (command: object) => JSON.parse((await query(command)).text);
  const page = await result({ type: "ListUsageRequests", limit: 1 });
  expect(page).toMatchObject({ type: "UsageRequestPage", requests: [{ sessionId: other, request: driver.usageRequest,
    nativeSessionId: driver.started.at(-1), projectPath: expect.any(String) }] });
  expect(await result({ type: "ListUsageRequests", cursor: page.nextCursor })).toMatchObject({ requests: [{ sessionId: root }] });
  expect(await result({ type: "SummarizeUsage", groupBy: "model" })).toMatchObject({ type: "UsageSummary",
    groups: [{ key: "demo", main: { requests: 2, inputTokens: 6, outputTokens: 14 } }] });
  expect(await action("read:GetSnapshot:" + other)).toMatchObject(outside);
});

it("未声明 sessionMessages 也不能给直接绑定的会话发信", async () => {
  const { action, root } = await setup(new FakeRuntime(), false);
  expect(await action("send:" + root + ":forbidden")).toMatchObject(outside);
});

it.each([true, false])("忙时发信遵从 steer 能力 %s，排队消息在原生轮次结束后投递", async steer => {
  const driver = new FakeRuntime();
  driver.capabilities.steer = steer;
  const { action, root, done, client, send, snap, turns } = await setup(driver);
  await send("warmup");
  await done();
  const { id: turnId } = await send("wait");
  await driver.ready.promise;
  expect(await action("send:" + root + ":hello")).toMatchObject({ text: "allowed" });
  if (steer) {
    expect(await done(2)).not.toHaveProperty("origin");
    const messages = (await snap()).items.filter(i => i.turnId === turnId && i.type === "userMessage");
    expect(messages[0]).not.toHaveProperty("origin");
    expect(messages.at(-1)).toMatchObject({ origin: { kind: "plugin", pluginId } });
    expect((await snap()).items.filter(i => i.turnId === turnId && i.type === "userMessage").at(-1)).toMatchObject({ text: expect.stringMatching(/^<tenon-event kind="plugin">\n.*\nhello\n<\/tenon-event>$/) });
  } else {
    expect(await turns()).toHaveLength(2);
    await client.request({ type: "CancelTurn", sessionId: root, turnId });
    expect(await done(3)).toMatchObject({ text: expect.stringMatching(/^<tenon-event kind="plugin">\n.*\nhello\n<\/tenon-event>$/), origin: { kind: "plugin", pluginId } });
  }
});

it("交接到新原生上下文重新发送说明，与交接回放都只发送一次", async () => {
  const target = Object.assign(viaMessage(), { harness: "other" });
  const { send, done, client, root } = await setup(new FakeRuntime(), true, target);
  const toRuntimeId = (await client.request({ type: "ListRuntimes" })).runtimes.find(r => r.harness === "other")!.id;
  await send("first");
  await done();
  const { id: sessionId } = await client.request({ type: "Handoff", sessionId: root, toRuntimeId });
  await client.request({ type: "SendTurn", sessionId, text: "second" });
  await done(1, sessionId);
  await client.request({ type: "SendTurn", sessionId, text: "third" });
  await done(2, sessionId);
  const { text } = target.turns[0]!;
  expect(text.startsWith(note + '<tenon-event kind="handoff">')).toBe(true);
  expect(text.endsWith("</tenon-event>\nsecond")).toBe(true);
  expect(target.turns[1]?.text).toBe("third");
});

it("驱动报告失败也先运行结束钩子，保留驱动给出的失败原因", async () => {
  const driver = new FakeRuntime();
  const open = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await open(input), {
    async *sendTurn(): AsyncIterable<RuntimeEvent> {
      yield { type: "TurnEnded", status: "failed", reason: "native failure" };
    },
  }));
  const { config, send, calls, turns, done } = await setup(driver);
  config({ "turn.ending": { delay: 300 } });
  await send("fail");
  await vi.waitFor(() => expect(calls("turn.ending")[0]?.params.status).toBe("failed"));
  expect((await turns())[0]?.status).toBe("running");
  expect(await done()).toMatchObject({ status: "failed", reason: "native failure" });
});

it("协调插件只影响直接绑定的上级，普通下级不继承", async () => {
  const { root, client, delegate, approval, done } = await setup(new FakeRuntime(), false);
  const names = async (sessionId: string) => (await client.request({ type: "GetSessionInjections", sessionId })).items.map(i => i.name);
  expect(await names(root)).toContain("approve");
  const parent = await delegate("first");
  await done(1, parent);
  expect(await names(parent)).not.toContain("approve");
  const child = await delegate("approve", parent);
  await vi.waitFor(async () => expect(await approval(child)).toMatchObject({ status: "pending" }));
  expect(await approval(child)).not.toHaveProperty("reviewingSession");
  const direct = await delegate();
  await vi.waitFor(async () => expect(await approval(direct)).toMatchObject({ reviewingSession: root }));
  await client.request({ type: "SetAgentApproval", sessions: true, superAgent: false });
  expect(await approval(direct)).not.toHaveProperty("reviewingSession");
  expect(await names(root)).not.toContain("approve");
});

it("CLI 部分更新总管设置，有变化才通知，重启保留，逐项恢复后省略字段", async () => {
  const { root, client, snap, home, daemon, driver, connect } = await setup(new FakeRuntime(), false);
  const cli = useCli(home);
  const settings = (...args: string[]) => cli("session", "super-agent", root, ...args);
  expect(await settings()).not.toHaveProperty("superAgentSettings");
  const { cursor } = await snap();
  const stream = await subscribe(client, root, cursor);
  stream.credit(1);
  const changed = vi.fn();
  client.on("list", changed);
  await client.request({ type: "ListSessions", subscribe: true });
  const result = await settings("--agent-approval", "off", "--role", " 先问。 ");
  expect(result).toMatchObject({ id: root, plugins: [{ pluginId, projectIds: ["work"] }], superAgentSettings: { agentApproval: false, roleInstructions: " 先问。 " } });
  expect(await stream.event()).toEqual({ type: "SessionUpdated", sessionId: root, seq: cursor + 1, session: result });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith("sessions"));
  expect(await settings("--agent-approval", "off")).toEqual(result);
  expect((await snap()).cursor).toBe(cursor + 1);
  expect(changed).toHaveBeenCalledTimes(1);
  const file = join(home, "role.txt");
  const roleInstructions = " \n先核对\r\n再派任务。\n ";
  writeFileSync(file, roleInstructions);
  const saved = await settings("--role-file", file);
  expect(saved.superAgentSettings).toEqual({ agentApproval: false, roleInstructions });
  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  const local = await connect();
  expect((await local.request({ type: "GetSnapshot", sessionId: root })).entities[0]).toEqual(saved);
  expect(await settings()).toEqual(saved);
  expect((await settings("--agent-approval", "on")).superAgentSettings).toEqual({ agentApproval: true, roleInstructions });
  expect((await settings("--agent-approval", "follow")).superAgentSettings).toEqual({ roleInstructions });
  expect(await settings("--clear-role")).not.toHaveProperty("superAgentSettings");
});

it("总管停用后可保存，解绑后保留但拒绝修改，重新绑定启用后才生效", async () => {
  const { client, root, bind, enable, create } = await setup(new FakeRuntime(), false);
  const set = { type: "SetSuperAgentSettings", sessionId: root } as const;
  const forbidden = { detail: { code: "Forbidden" } };
  await expect(client.request({ ...set, sessionId: (await create()).id, agentApproval: true })).rejects.toMatchObject(forbidden);
  for (const fields of [{}, { roleInstructions: "" }, { roleInstructions: " \n\t" }, { roleInstructions: "🦊".repeat(4001) }]) {
    await expect(client.request({ ...set, ...fields })).rejects.toThrow();
  }
  await enable(false);
  const settings = { agentApproval: true, roleInstructions: "🦊".repeat(4000) };
  const names = async () => (await client.request({ type: "GetSessionInjections", sessionId: root })).items.map(i => i.name);
  expect((await client.request({ ...set, ...settings })).superAgentSettings).toEqual(settings);
  expect(await names()).not.toContain("roleInstructions");
  expect(await names()).not.toContain("approve");
  expect((await bind([])).superAgentSettings).toEqual(settings);
  await enable(true);
  await expect(client.request({ ...set, roleInstructions: null })).rejects.toMatchObject(forbidden);
  expect(await names()).not.toContain("roleInstructions");
  expect((await bind(plugins)).superAgentSettings).toEqual(settings);
  expect(await names()).toContain("roleInstructions");
  expect(await names()).toContain("approve");
});

it("总管审批双向覆盖全局，关闭和恢复跟随时按有效值撤回正在判断的请求", async () => {
  const { client, root: sessionId, delegate, approval } = await setup(new FakeRuntime(), false);
  const global = (superAgent: boolean) => client.request({ type: "SetAgentApproval", sessions: false, superAgent });
  const set = (agentApproval: boolean | null) => client.request({ type: "SetSuperAgentSettings", sessionId, agentApproval });
  const reviewing = { status: "pending", reviewingSession: sessionId };
  await set(true);
  const first = await delegate();
  await vi.waitFor(async () => expect(await approval(first)).toMatchObject(reviewing));
  await global(false);
  expect(await approval(first)).toMatchObject(reviewing);
  await set(null);
  expect(await approval(first)).not.toHaveProperty("reviewingSession");
  await set(true);
  const second = await delegate();
  await vi.waitFor(async () => expect(await approval(second)).toMatchObject(reviewing));
  await set(false);
  expect(await approval(second)).not.toHaveProperty("reviewingSession");
  await global(true);
  const third = await delegate();
  await vi.waitFor(async () => expect(await approval(third)).toMatchObject({ status: "pending" }));
  expect(await approval(third)).not.toHaveProperty("reviewingSession");
  await set(null);
  const fourth = await delegate();
  await vi.waitFor(async () => expect(await approval(fourth)).toMatchObject(reviewing));
  expect(await approval(second)).not.toHaveProperty("reviewingSession");
});
