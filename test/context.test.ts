import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextRefreshItem, Turn, UsageUpdated } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { contextTokens } from "../src/core/context.js";
import { call as callTool } from "../src/mcp/server.js";
import { writePrivateJson } from "../src/paths.js";
import type { OpenSession, RuntimeEvent, TurnCallbacks } from "../src/runtime/driver.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin } from "./helpers.js";
import { launch } from "./socket.js";

const wait = <T>(test: () => T | Promise<T>) => vi.waitFor(test, { interval: 10, timeout: 4000 });
const hour = 3_600_000;
// 一直不结束的原生后台任务。
async function* watch(signal: AbortSignal): AsyncIterable<RuntimeEvent> {
  await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  yield* [];
}

// 去掉 Tenon 附加的内容再决定怎么回复，用量由测试指定。
class Boss extends FakeRuntime {
  readonly inputs: { native: string; text: string }[] = [];
  usage?: Partial<UsageUpdated>;
  broken = false;
  gate?: PromiseWithResolvers<void>;
  opening = 0;

  override async startSession(input: OpenSession) {
    this.opening++;
    await this.gate?.promise;
    if (this.broken) throw new Error("no native session");
    return this.wrap(await super.startSession(input));
  }
  override async resumeSession(input: OpenSession, id: string) { return this.wrap(await super.resumeSession(input, id)); }

  private wrap<T extends Awaited<ReturnType<FakeRuntime["startSession"]>>>(session: T) {
    const { inputs } = this;
    const usage = () => this.usage;
    const send = session.sendTurn.bind(session);
    session.sendTurn = async function* (turn: Turn, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      inputs.push({ native: session.nativeSessionId, text: turn.text });
      const text = turn.text.split("</tenon-event>\n").at(-1)!;
      if (text === "subagent") yield { type: "ChildStarted", id: "native", task: "look", watch };
      for await (const event of send({ ...turn, text: text.includes("<tenon-event") || text === "" ? "ok" : text }, callbacks)) {
        if (event.type !== "UsageUpdated") yield event;
        else if (usage()) yield { ...event, ...usage() };
      }
    };
    return session;
  }
}

async function setup(collect: object = {}, contributes = true, driver = new Boss()) {
  const daemon = await launch(driver);
  const { client, runtime, home, files } = daemon;
  const path = bossPlugin();
  const file = join(path, "tenon-plugin.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, contextRefresh: contributes,
    session: { instructions: "Boss rules." } } }));
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const data = join(home, "plugin-data", "boss");
  const config = (value: object) => writePrivateJson(join(data, "config.json"), { "context.collect": value });
  config(collect);
  const calls = () => readFileSync(join(data, "calls.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(c => c.method === "context.collect");
  const { id: root } = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id, plugins: [{ pluginId: "boss" }] });
  const api = (client: Client) => {
    const snap = (sessionId = root) => client.request({ type: "GetSnapshot", sessionId });
    const turns = async (id = root) => (await snap(id)).entities.filter(e => e.type === "Turn");
    const start = (text: string) => client.request({ type: "SendTurn", sessionId: root, text });
    const idle = (id = root) => wait(async () => expect((await turns(id)).at(-1)!.status).not.toBe("running"));
    const send = async (text: string) => {
      await start(text);
      await idle();
    };
    const refresh = (sessionId = root) => client.request({ type: "RefreshContext", sessionId });
    const status = () => client.request({ type: "GetContextStatus", sessionId: root });
    const refreshes = async () => (await snap()).items.filter((i): i is ContextRefreshItem & { startedAt: number } => i.type === "contextRefresh");
    const native = async () => (await snap()).entities.findLast(e => e.type === "Run")!.nativeSessionId;
    const delegate = async (task: string) => (await client.request({ type: "Delegate", sessionId: root, delegationId: randomUUID(),
      targetRuntimeId: runtime.id, canDelegate: false, task })).childSessionId!;
    const finish = async (id: string, text: string) => client.request({ type: "SteerTurn", sessionId: id, turnId: (await turns(id)).at(-1)!.id, text });
    return { client, snap, turns, start, idle, send, refresh, status, refreshes, native, delegate, finish };
  };
  const restart = async (stop = true) => {
    if (stop) await daemon.daemon.close();
    const next = await startDaemon({ home, drivers: [driver] });
    onTestFinished(() => next.close());
    const client = await Client.connect(files.socket);
    onTestFinished(() => client.close());
    return api(client);
  };
  const mcp = async (name: string, args: object = {}) => {
    const local = await Client.connect(files.socket, { sessionId: root });
    try { return await callTool(local, root, name, args as Record<string, unknown>) as Record<string, any>; } finally { local.close(); }
  };
  return { ...daemon, ...api(client), driver, root, config, calls, restart, mcp };
}

const usage = (percent: number, age = 2 * hour, extra: Partial<UsageUpdated> = {}): Partial<UsageUpdated> => ({
  contextUsedTokens: percent * 10, contextLimitTokens: 1000, request: { at: Date.now() - age, inputTokens: 1 }, ...extra });

it("手动更换：同一会话换新的原生会话，带上插件内容、用户原话和最近对话，并重送说明", async () => {
  const s = await setup({ title: "Open tasks", entries: ["Ship v1\nneeds review"], omitted: 2, more: "Call boss_tasks." });
  await s.send("先别发布");
  for (let i = 0; i < 8; i++) await s.send("step " + i);
  const old = await s.native();
  expect(s.driver.inputs[0]!.text).toBe("先别发布");
  expect(await s.refresh()).toEqual({ type: "Ok" });
  expect(await s.native()).not.toBe(old);
  const [item] = await s.refreshes();
  expect(item).toMatchObject({ status: "completed", trigger: "manual", startedAt: expect.any(Number), sections: [
    { kind: "plugin", pluginId: "boss", count: 1, omitted: 2, text: "- Ship v1\n  needs review\n(2 not included. Call boss_tasks.)" },
    { kind: "userMessages", count: 3, omitted: 0, text: "- 先别发布\n- step 0\n- step 1" },
    { kind: "recentMessages", count: 12, omitted: 3 },
  ] });
  const latest = item!.sections[2]!.text;
  expect(latest).toMatch(/^- User: step 2\n- You: step 2\n/);
  expect(latest).toContain("3 not included. Search older messages with read_session, sessionId " + s.root);
  expect(s.calls()[0].params).toEqual({ sessionId: s.root, maxTokens: 4000 });

  await s.send("next");
  const { native, text } = s.driver.inputs.at(-1)!;
  expect(native).toBe(await s.native());
  expect(text).toMatch(/^<tenon-event kind="context">\n/);
  expect(text).toMatch(/## Open tasks\n- Ship v1[^]*## What the user said earlier[^]*先别发布[^]*## Latest messages[^]*<\/tenon-event>\nnext$/);
  expect((await s.snap()).items.filter(i => i.type === "userMessage").at(-1)).toMatchObject({ text: "next" });
  await s.send("again");
  expect(s.driver.inputs.at(-1)!.text).toBe("again");
  expect((await s.turns()).length).toBe(11);
});

it("分层说明在新的原生会话里重新送达", async () => {
  const s = await setup({}, true, Object.assign(new Boss(), { systemInstructions: false }));
  await s.send("one");
  await s.send("two");
  await s.refresh();
  await s.send("three");
  expect(s.driver.inputs.map(i => i.text.includes("Boss rules."))).toEqual([true, false, true]);
});

it("总管能用关键词和翻页读到更换前的历史", async () => {
  const s = await setup();
  await s.send("the needle is here");
  await s.refresh();
  await s.send("next");
  expect(await s.mcp("read_session", { sessionId: s.root, query: "needle" })).toMatchObject({ items: [
    { excerpt: expect.stringContaining("needle") }, { excerpt: expect.stringContaining("needle") }] });
  expect(JSON.stringify(await s.mcp("read_history"))).toContain("the needle is here");
});

it.each([
  ["超过阈值且缓存已过期", usage(70), {}, true],
  ["刚好等于阈值", usage(65), {}, false],
  ["缓存还在，按一小时算", usage(90, hour / 2), {}, false],
  ["五分钟缓存已过期", usage(70, hour / 2, { cacheTtlSeconds: 300 }), {}, true],
  ["五分钟缓存还在", usage(70, 60_000, { cacheTtlSeconds: 300 }), {}, false],
  ["自定义阈值 50", usage(51), { percent: 50 }, true],
  ["自定义阈值 90", usage(89), { percent: 90 }, false],
  ["100 为关闭", usage(100), { percent: 100 }, false],
  ["没有报告占用", { request: { at: 1, inputTokens: 1 } }, {}, false],
  ["没有报告请求时间", { contextUsedTokens: 900, contextLimitTokens: 1000 }, {}, false],
] as const)("自动更换：%s", async (_, report, { percent }: { percent?: number }, expected) => {
  const s = await setup();
  if (percent) await s.client.request({ type: "SetContextSettings", autoRefreshPercent: percent });
  s.driver.usage = report as Partial<UsageUpdated>;
  await s.send("one");
  expect(await s.status()).toMatchObject({ canRefresh: true, autoRefresh: expected,
    suggestRefresh: ((report as Partial<UsageUpdated>).contextUsedTokens ?? 0) >= 800 });
  s.driver.usage = undefined;
  const old = await s.native();
  await s.send("two");
  expect(await s.native() !== old).toBe(expected);
  const { native, text } = s.driver.inputs.at(-1)!;
  expect(native).toBe(await s.native());
  expect(text.endsWith("two")).toBe(true);
  expect(await s.refreshes()).toMatchObject(expected ? [{ status: "completed", trigger: "auto" }] : []);
  // 换过之后旧用量不再算数，不会连着换。
  if (expected) {
    expect(await s.status()).not.toHaveProperty("usedTokens");
    await s.send("three");
    expect(await s.refreshes()).toHaveLength(1);
  }
});

it("阈值只接受 50 到 100，默认 65", async () => {
  const { client } = await setup();
  expect(await client.request({ type: "GetContextSettings" })).toMatchObject({ autoRefreshPercent: 65 });
  await expect(client.request({ type: "SetContextSettings", autoRefreshPercent: 49 })).rejects.toThrow();
  expect(await client.request({ type: "SetContextSettings", autoRefreshPercent: 80 })).toMatchObject({ autoRefreshPercent: 80 });
  expect(await client.request({ type: "GetContextSettings" })).toMatchObject({ autoRefreshPercent: 80 });
});

it("普通会话不能更换，也不提示", async () => {
  const s = await setup();
  const { id } = await s.create();
  await expect(s.refresh(id)).rejects.toMatchObject({ detail: { code: "Forbidden" } });
  expect(await s.client.request({ type: "GetContextStatus", sessionId: id })).toMatchObject({ canRefresh: false, suggestRefresh: false, autoRefresh: false });
});

it("正在回复、等审批或原生子任务在跑时不换", async () => {
  const s = await setup();
  s.driver.usage = usage(90);
  await s.start("wait");
  await wait(() => expect(s.driver.inputs).toHaveLength(1));
  await expect(s.refresh()).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await s.finish(s.root, "done");
  await s.idle();
  const old = await s.native();
  await s.client.request({ type: "SetContextSettings", autoRefreshPercent: 100 });
  await s.start("approve");
  await wait(async () => expect((await s.snap()).items.some(i => i.type === "approval" && i.status === "pending")).toBe(true));
  await expect(s.refresh()).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await s.client.request({ type: "CancelSession", sessionId: s.root });
  await s.idle();
  expect(await s.native()).toBe(old);
  expect(await s.refreshes()).toEqual([]);
});

it("派出的任务在跑时可以换，更换期间到达的回执只送一次，进新的原生会话", async () => {
  const s = await setup();
  await s.send("先别发布");
  const child = await s.delegate("wait");
  await wait(() => expect(s.driver.inputs.at(-1)!.text).toMatch(/wait$/));
  const gate = s.driver.gate = Promise.withResolvers<void>();
  const opened = s.driver.opening;
  const refreshing = s.refresh();
  await wait(() => expect(s.driver.opening).toBe(opened + 1));
  await s.finish(child, "child result");
  await s.idle(child);
  await new Promise(resolve => setTimeout(resolve, 50));
  const wakes = () => s.driver.inputs.filter(i => i.text.includes('kind="receipt"'));
  expect(wakes()).toEqual([]);
  gate.resolve();
  await refreshing;
  await wait(() => expect(wakes()).toHaveLength(1));
  await s.idle();
  expect(wakes()[0]!.native).toBe(await s.native());
  expect(wakes()[0]!.text).toMatch(/kind="context"[^]*先别发布[^]*child result/);
  await s.send("next");
  expect(wakes()).toHaveLength(1);
});

it.each(["手动", "自动"])("%s更换时打不开新的原生会话，继续用旧的并说明原因", async mode => {
  const s = await setup();
  s.driver.usage = usage(70);
  await s.send("one");
  const old = await s.native();
  s.driver.broken = true;
  if (mode === "手动") await expect(s.refresh()).rejects.toMatchObject({ detail: { code: "ContextRefreshFailed" } });
  await s.send("two");
  expect(s.driver.inputs.at(-1)).toEqual({ native: old, text: "two" });
  expect((await s.refreshes()).at(-1)).toMatchObject({ status: "failed", reason: expect.any(String), sections: [] });
  s.driver.broken = false;
  await s.send("three");
  expect(await s.native()).not.toBe(old);
  expect(s.driver.inputs.at(-1)!.text).toMatch(/two[^]*three$/);
});

it("更换途中 daemon 重启，仍是旧的原生会话。更换后重启，带过去的内容不丢", async () => {
  const s = await setup();
  await s.send("one");
  const old = await s.native();
  s.driver.gate = Promise.withResolvers<void>();
  const opened = s.driver.opening;
  const refreshing = s.refresh().catch((error: unknown) => error);
  await wait(() => expect(s.driver.opening).toBe(opened + 1));
  const closing = s.daemon.close();
  s.driver.gate.resolve();
  await closing;
  await refreshing;
  s.driver.gate = undefined;
  const second = await s.restart(false);
  expect(await second.native()).toBe(old);
  await second.send("two");
  expect(s.driver.inputs.at(-1)).toMatchObject({ native: old, text: "two" });
  await second.refresh();
  const fresh = await second.native();
  expect(fresh).not.toBe(old);
});

it("更换后还没发消息就重启，下一条消息仍带上整理过的内容", async () => {
  const s = await setup({ entries: ["remember this"] });
  await s.send("one");
  await s.refresh();
  const next = await s.restart();
  await next.send("two");
  expect(s.driver.inputs.at(-1)!.text).toMatch(/kind="context"[^]*remember this[^]*User: one[^]*two$/);
  expect(await next.refreshes()).toHaveLength(1);
});

it("内容超限时各部分互不挤占，总量不超过 16k，被截的写明去处", async () => {
  const s = await setup({ entries: Array.from({ length: 50 }, (_, i) => `task ${i} ` + "记".repeat(500)), more: "Call boss_tasks." });
  await s.send("最早的要求" + "旧".repeat(9000));
  await s.send("长要求" + "新".repeat(3000));
  for (let i = 0; i < 8; i++) await s.send(`step ${i} ` + "话".repeat(700));
  await s.refresh();
  const [{ sections, estimatedTokens }] = await s.refreshes() as [ContextRefreshItem];
  const [plugin, users, recent] = sections;
  expect(estimatedTokens).toBeLessThanOrEqual(16_000);
  expect(estimatedTokens).toBeGreaterThan(12_000);
  expect(plugin!.estimatedTokens).toBeLessThanOrEqual(4000);
  expect(plugin!.text).toMatch(/^- task 0 [^]*not included\. Call boss_tasks\.\)$/);
  expect(recent!.estimatedTokens).toBeLessThanOrEqual(3100);
  expect(recent!.text).toContain("You: step 7");
  // 从新到旧放，放满为止，最早那条只留开头。
  expect(users!.text).toContain("长要求" + "新".repeat(3000));
  expect(users!.text).toMatch(/最早的要求旧+ \[truncated\]/);
  expect(users!.text).toMatch(/Search older messages with read_session/);
  await s.send("next");
  expect(contextTokens(s.driver.inputs.at(-1)!.text)).toBeLessThanOrEqual(16_010);
});

it.each([["失败", { fail: true }], ["返回格式不对", { entries: 1 }], ["超时", { hang: true }]])("插件%s时跳过并注明，不阻塞更换", async (_, collect) => {
  const s = await setup(collect);
  await s.send("one");
  await s.refresh();
  expect((await s.refreshes())[0]).toMatchObject({ status: "completed", sections: [
    { kind: "plugin", pluginId: "boss", count: 0, text: "", error: "Plugin did not provide its content" },
    { kind: "userMessages" }, { kind: "recentMessages", count: 2 }] });
  await s.send("two");
  expect(s.driver.inputs.at(-1)!.text).toContain("(Plugin did not provide its content. Use its tools if you need it.)");
}, 10_000);

it("带附件的用户消息保留附件路径，没有声明的插件不会被询问", async () => {
  const s = await setup({}, false);
  const attachmentId = randomUUID();
  await s.client.request({ type: "UploadAttachment", attachmentId, name: "spec.txt", size: 5, offset: 0, data: Buffer.from("hello").toString("base64") });
  await s.client.request({ type: "SendTurn", sessionId: s.root, text: "see file", attachments: [attachmentId] });
  await s.idle();
  await s.refresh();
  const [{ sections }] = await s.refreshes() as [ContextRefreshItem];
  expect(sections.map(x => x.kind)).toEqual(["userMessages", "recentMessages"]);
  const [, path] = /see file\n[^]*saved at (.+?)\]/.exec(sections[1]!.text)!;
  expect(readFileSync(path!, "utf8")).toBe("hello");
  expect(s.calls()).toEqual([]);
});

it("原生子任务未结束时不换", async () => {
  const s = await setup();
  s.driver.usage = usage(90);
  const old = await s.native();
  await s.start("subagent");
  await s.idle();
  expect((await s.snap()).items.find(i => i.type === "subagent")).toMatchObject({ status: "running" });
  await expect(s.refresh()).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await s.send("two");
  expect(await s.native()).toBe(old);
});
