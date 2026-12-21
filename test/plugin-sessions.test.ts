import { randomUUID } from "node:crypto";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SessionPlugin } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { writePrivateJson } from "../src/paths.js";
import { startDaemon } from "../src/api/server.js";
import type { RuntimeEvent, TurnCallbacks } from "../src/runtime/driver.js";
import { elicit } from "../src/runtime/elicitation.js";
import { tool } from "../src/runtime/items.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";
import { launch } from "./socket.js";

const pluginId = "probe";
const plugins = [{ pluginId, autoApprove: true }];
const off = [{ pluginId, autoApprove: false }];
const outside = { text: "Session outside plugin scope" };

async function setup(driver = new FakeRuntime(), messages = true, ...others: FakeRuntime[]) {
  const instance = await launch(driver, ...others);
  const { client, runtime, home } = instance;
  const path = tempHome();
  cpSync(resolve("test/fixtures/plugins/probe"), path, { recursive: true });
  if (!messages) {
    const file = join(path, "tenon-plugin.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    delete manifest.contributes.sessionMessages;
    writeFileSync(file, JSON.stringify(manifest));
  }
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  const enable = (enabled: boolean) => client.request({ type: "SetPluginEnabled", pluginId, enabled });
  await enable(true);
  const data = join(home, "plugin-data", pluginId);
  const config = (value: object) => writePrivateJson(join(data, "config.json"), value);
  const calls = (method?: string) => readFileSync(join(data, "calls.ndjson"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(c => !method || c.method === method);
  const { id: root } = await client.request({ type: "CreateSession", runtimeId: runtime.id, projectId: "work", plugins });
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
  const { driver, home, files, root, send, done, calls, bind, daemon } = await setup();
  await send("one");
  await done();
  await bind(off);
  await send("two");
  await done(2);
  expect(driver.turns.map(turn => turn.text)).toEqual(["Use probe_echo to echo text.\none", "two"]);
  expect(calls().map(c => c.method)).toEqual(["initialize", "session.bound", "turn.starting", "turn.ending",
    "session.bound", "turn.starting", "turn.ending"]);
  expect(calls("session.bound").map(c => c.params.autoApprove)).toEqual([true, false]);
  expect(calls("session.bound")[0].params.projectRoot).toBe(home);
  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  await vi.waitFor(() => expect(calls("session.bound")).toHaveLength(3));
  expect((await local.request({ type: "GetSnapshot", sessionId: root })).entities[0]).toMatchObject({ plugins: off });
  expect(await local.request({ type: "SetSessionPlugins", sessionId: root, plugins: [] })).toMatchObject({ plugins: [] });
  expect((await local.request({ type: "GetSnapshot", sessionId: root })).entities[0]).toMatchObject({ plugins: [] });
});

it.each(["starting", "ending"])("等待 %s 时可见、拒绝改绑定和引导，取消会撤销 RPC", async phase => {
  const { root, config, calls, send, done, snap, driver, client, bind } = await setup();
  const method = "turn." + phase;
  config({ [method]: { delay: 60_000 } });
  const { id: turnId } = await send("first");
  await vi.waitFor(() => expect(calls(method)).toHaveLength(1));
  const { items, entities } = await snap();
  expect(entities.at(-1)).toMatchObject({ status: "running" });
  expect(items.at(-1)).toMatchObject({ title: "probe · " + method, status: "running" });
  expect(driver.turns).toHaveLength(phase === "starting" ? 0 : 1);
  await expect(bind([])).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await expect(client.request({ type: "SteerTurn", sessionId: root, turnId, text: "no" }))
    .rejects.toMatchObject({ detail: { code: "TurnBusy" } });
  await client.request({ type: "CancelTurn", sessionId: root, turnId });
  expect(await done()).toMatchObject({ status: "cancelled" });
  await vi.waitFor(() => expect(calls("$/cancelRequest")[0].params.id).toBe(calls(method)[0].id));
  expect(calls("turn.ending")).toHaveLength(1);
  if (phase === "starting") expect(calls("turn.ending")[0].params.status).toBe("cancelled");
});

it.each(["starting", "ending"])("%s 钩子失败结算 plugin 错误，未发送的首轮不消耗说明", async phase => {
  const { config, calls, send, done, driver } = await setup();
  config({ ["turn." + phase]: { fail: true } });
  await send("first");
  expect(await done()).toMatchObject({ status: "failed", error: { kind: "plugin" }, reason: expect.stringContaining("probe failure") });
  expect(calls("turn.ending")[0].params.status).toBe(phase === "starting" ? "failed" : "completed");
  expect(driver.turns).toHaveLength(phase === "starting" ? 0 : 1);
  config({});
  await send("retry");
  await done(2);
  expect(driver.turns.at(-1)?.text).toBe(phase === "starting" ? "Use probe_echo to echo text.\nretry" : "retry");
});

it("委派后代按根绑定代批，记录原因并能通过消息唤醒根会话", async () => {
  const { delegate, approval, calls, root, config, done } = await setup();
  config({ review: "allowOnce", wake: "review" });
  const parent = await delegate("hello");
  const child = await delegate("approve", parent);
  await done(1, child);
  expect(await approval(child)).toMatchObject({ status: "answered", decision: "allowOnce", decidedBy: "plugin",
    decidedByPlugin: { pluginId, reason: "probe reason" } });
  expect(await approval(child)).not.toHaveProperty("reviewingPlugin");
  expect(calls("approval.review")[0].params).toMatchObject({ rootSessionId: root, sessionId: child,
    approval: { status: "pending", reviewingPlugin: pluginId }, tool: { title: "read" } });
  expect(await done()).toMatchObject({ status: "completed", text: "review", origin: { kind: "plugin", pluginId } });
});

it.each(["human", "unattended", "off", "disabled", "cancel"])("判断挂起时 %s 撤销并丢弃迟到的 allowOnce", async op => {
  const { client, config, calls, delegate, bind, approval, done, enable } = await setup();
  config({ review: "hang" });
  const sessionId = await delegate();
  await vi.waitFor(() => expect(calls("approval.review")).toHaveLength(1));
  const item = (await approval(sessionId))!;
  expect(item).toMatchObject({ status: "pending", reviewingPlugin: pluginId });
  switch (op) {
    case "human":
      await client.request({ type: "DecideApproval", sessionId, approvalId: item.id, decision: "deny" });
      break;
    case "unattended": await client.request({ type: "SetUnattended", sessionId, enabled: true }); break;
    case "off": await bind(off); break;
    case "disabled": await enable(false); break;
    case "cancel": await client.request({ type: "CancelTurn", sessionId, turnId: item.turnId }); break;
  }
  await vi.waitFor(() => expect(calls("$/cancelRequest")[0]?.params.id).toBe(calls("approval.review")[0].id));
  if (op === "human" || op === "cancel" || op === "unattended") await done(1, sessionId);
  const result = await approval(sessionId);
  expect(result).not.toHaveProperty("reviewingPlugin");
  expect(result).not.toHaveProperty("decidedByPlugin");
  if (op === "human") expect(result).toMatchObject({ decision: "deny", decidedBy: "user" });
  else if (op === "unattended") expect(result).toMatchObject({ decision: "allowOnce", decidedBy: "unattended" });
  else expect(result?.status).toBe(op === "cancel" ? "expired" : "pending");
});

it("pass 和非法持久许可都留给人", async () => {
  const { config, delegate, approval, calls } = await setup();
  for (const review of ["pass", "allowSession"]) {
    config({ review });
    const child = await delegate();
    await vi.waitFor(() => {
      expect(calls("approval.review").at(-1)?.params.sessionId).toBe(child);
      const current = approval(child);
      return expect(current).resolves.not.toHaveProperty("reviewingPlugin");
    });
    expect(await approval(child)).toMatchObject({ status: "pending" });
  }
});

it("根自身、别的树、代批关闭和无人值守均不调用审批插件", async () => {
  const { root, client, delegate, approval, done, calls, send, create, bind } = await setup();
  await send("warmup");
  await done();
  await send("approve");
  await vi.waitFor(async () => expect(await approval(root)).toMatchObject({ status: "pending" }));
  const other = await create();
  const sibling = await delegate("approve", other.id);
  await bind(plugins, other.id);
  await client.request({ type: "SetUnattended", sessionId: other.id, enabled: true });
  const unattended = await delegate("approve", other.id);
  await done(1, unattended);
  expect(await approval(unattended)).toMatchObject({ decidedBy: "unattended" });
  await bind(off, other.id);
  await client.request({ type: "SetUnattended", sessionId: other.id, enabled: false });
  const manual = await delegate("approve", other.id);
  for (const id of [root, sibling, manual]) expect(await approval(id)).toMatchObject({ status: "pending" });
  expect(calls("approval.review")).toEqual([]);
});

it("没有 allowOnce 的审批、提问、密文、MCP 表单和 URL 都不调用代批", async () => {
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
  const { delegate, snap, calls } = await setup(driver);
  const child = await delegate();
  await vi.waitFor(async () => expect((await snap(child)).items.filter(i => i.type === "approval" || i.type === "question"))
    .toMatchObject([{ options: ["allowSession", "deny"] }, { secret: false }, { secret: true },
      { elicitation: { type: "form" } }, { elicitation: { type: "url" } }]));
  expect(calls("approval.review")).toEqual([]);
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
    expect((await snap()).items.filter(i => i.turnId === turnId && i.type === "userMessage").at(-1)).toMatchObject({ text: "hello" });
  } else {
    expect(await turns()).toHaveLength(2);
    await client.request({ type: "CancelTurn", sessionId: root, turnId });
    expect(await done(3)).toMatchObject({ text: "hello", origin: { kind: "plugin", pluginId } });
  }
});

it("交接到新原生上下文重新发送说明，与交接回放都只发送一次", async () => {
  const target = Object.assign(new FakeRuntime(), { harness: "other" });
  const { send, done, client, root } = await setup(new FakeRuntime(), true, target);
  const toRuntimeId = (await client.request({ type: "ListRuntimes" })).runtimes.find(r => r.harness === "other")!.id;
  await send("first");
  await done();
  await client.request({ type: "Handoff", sessionId: root, toRuntimeId });
  await send("second");
  await done(2);
  await send("third");
  await done(3);
  expect(target.turns[0]?.text).toContain("[Tenon handoff]");
  expect(target.turns[0]?.text).toMatch(/Use probe_echo to echo text\.\nsecond$/);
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

it("关闭代批后即使换 Run 仍在等待也不再发起判断", async () => {
  const { driver, send, done, config, bind, delegate, calls, approval } = await setup();
  await send("warmup");
  await done();
  const resume = driver.resumeSession.bind(driver);
  const started = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  vi.spyOn(driver, "resumeSession").mockImplementation(async (...args) => {
    started.resolve();
    await proceed.promise;
    return resume(...args);
  });
  config({ review: "allowOnce" });
  const changing = bind(off);
  await started.promise;
  try {
    const child = await delegate();
    await vi.waitFor(async () => expect(await approval(child)).toMatchObject({ status: "pending" }));
    expect(await approval(child)).not.toHaveProperty("reviewingPlugin");
  } finally {
    proceed.resolve();
    await changing;
  }
  expect(calls("approval.review")).toEqual([]);
});
