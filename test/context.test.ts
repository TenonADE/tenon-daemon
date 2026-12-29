import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextRefreshItem, SessionPlugin, Turn, UsageUpdated } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { contextTokens } from "../src/core/context.js";
import { fail } from "../src/core/errors.js";
import { call as callTool } from "../src/mcp/server.js";
import { writePrivateJson } from "../src/paths.js";
import type { OpenSession, RuntimeEvent, TurnCallbacks } from "../src/runtime/driver.js";
import { taskText } from "./fixtures/task.js";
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
  /** 每轮最后的回复之前说的话。 */
  progress: string[] = [];
  broken = false;
  gate?: PromiseWithResolvers<void>;
  opening = 0;
  /** 收到匹配的输入后断开。answer 表示断开前已有回应，refuse 表示进程还在，只是拒绝这一轮。 */
  drop?: { match: string; answer?: boolean; refuse?: boolean };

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
    const progress = () => this.progress;
    const drop = () => this.drop;
    let alive = true;
    Object.defineProperty(session, "alive", { get: () => alive });
    const send = session.sendTurn.bind(session);
    session.sendTurn = async function* (turn: Turn, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      inputs.push({ native: session.nativeSessionId, text: turn.text });
      const lost = drop();
      if (lost && turn.text.includes(lost.match)) {
        if (lost.answer) yield { type: "ItemAdded", item: { type: "agentMessage", id: "partial", status: "running", text: "par" } };
        alive = !!lost.refuse;
        throw new Error("Disconnected");
      }
      const text = taskText(turn.text.split("</tenon-event>\n").at(-1)!);
      for (const [i, text] of progress().entries()) yield { type: "ItemAdded", item: { type: "agentMessage", id: "progress" + i, status: "completed", text } };
      if (text === "subagent") yield { type: "ChildStarted", id: "native", task: "look", watch };
      for await (const event of send({ ...turn, text: text.includes("<tenon-event") || text === "" ? "ok" : text }, callbacks)) {
        if (event.type !== "UsageUpdated") yield event;
        else if (usage()) yield { ...event, ...usage() };
      }
    };
    return session;
  }
}

async function setup(collect: object = {}, contributes = true, driver = new Boss(), hooks = false,
  plugins: SessionPlugin[] = [{ pluginId: "boss", projectIds: ["work"] }]) {
  const daemon = await launch(driver);
  const { client, runtime, home, files } = daemon;
  const path = bossPlugin();
  const file = join(path, "tenon-plugin.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, contextRefresh: contributes, ...(hooks && { turnHooks: ["starting"] }),
    session: { instructions: "Boss rules." } } }));
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });
  const data = join(home, "plugin-data", "boss");
  const config = (value: object, starting = {}) => writePrivateJson(join(data, "config.json"), { "context.collect": value, "turn.starting": starting });
  config(collect);
  const calls = () => readFileSync(join(data, "calls.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(c => c.method === "context.collect");
  const { id: root } = await client.request({ type: "CreateSession", runtimeId: runtime.id, plugins });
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
  for (let i = 0; i < 8; i++) await s.send(`step ${i} ` + "话".repeat(700));
  const old = await s.native();
  expect(s.driver.inputs[0]!.text).toBe("先别发布");
  expect(await s.refresh()).toEqual({ type: "Ok" });
  expect(await s.native()).not.toBe(old);
  const [item] = await s.refreshes();
  expect(item).toMatchObject({ status: "completed", trigger: "manual", startedAt: expect.any(Number), sections: [
    { kind: "plugin", pluginId: "boss", count: 1, omitted: 2, text: "- Ship v1\n  needs review\n(2 not included. Call boss_tasks.)" },
    { kind: "userMessages", count: 5, omitted: 0, text: expect.stringMatching(/^- 先别发布\n- step 0 [^]*\n- step 3 话+$/) },
    { kind: "recentMessages", count: 8, omitted: 5 },
  ] });
  const latest = item!.sections[2]!.text;
  expect(latest).toMatch(/^- User: step 4 话+\n- You: step 4 话+\n/);
  expect(latest).toContain("5 not included. Search older messages with read_session, sessionId " + s.root);
  expect(s.calls()[0].params).toEqual({ sessionId: s.root, maxTokens: 4000 });

  await s.send("next");
  const { native, text } = s.driver.inputs.at(-1)!;
  expect(native).toBe(await s.native());
  expect(await s.client.request({ type: "SearchMessages", query: "先别发布", limit: 10 })).toMatchObject({
    matches: [{ role: "assistant" }, { role: "user" }], hasMore: false,
  });
  expect(text).toMatch(/^<tenon-event kind="context" reminder="[^"]+">\n/);
  expect(text).toMatch(/## Open tasks\n- Ship v1[^]*## What the user said earlier[^]*先别发布[^]*## Latest messages[^]*<\/tenon-event>\nnext$/);
  expect((await s.snap()).items.filter(i => i.type === "userMessage").at(-1)).toMatchObject({ text: "next" });
  await s.send("again");
  expect(s.driver.inputs.at(-1)!.text).toBe("again");
  expect((await s.turns()).length).toBe(11);
});

it("每轮只带最后的回复，过程中的话不占篇幅", async () => {
  const s = await setup();
  s.driver.progress = ["先看代码", "再跑测试"];
  for (let i = 0; i < 8; i++) await s.send("step " + i);
  await s.refresh();
  const [{ sections }] = await s.refreshes() as [ContextRefreshItem];
  expect(sections.at(-1)).toMatchObject({ kind: "recentMessages", count: 16, omitted: 16 });
  expect(sections.at(-1)!.text).toMatch(/^- User: step 0\n- You: step 0\n- User: step 1\n/);
  expect(sections.at(-1)!.text).not.toMatch(/先看代码|再跑测试/);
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
  await wait(() => expect(s.driver.inputs.at(-1)!.text).toContain("wait"));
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

it("Agent 没登录时保留原错误码，失败仍记一条", async () => {
  const s = await setup();
  await s.send("one");
  vi.spyOn(s.driver, "startSession").mockImplementation(async () => fail("RuntimeNotLoggedIn", "Runtime authentication required"));
  await expect(s.refresh()).rejects.toMatchObject({ detail: { code: "RuntimeNotLoggedIn" } });
  expect(await s.refreshes()).toMatchObject([{ status: "failed", trigger: "manual", reason: "Runtime authentication required" }]);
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
  await s.send("长要求" + "新".repeat(2000));
  for (let i = 0; i < 8; i++) await s.send(`step ${i} ` + "话".repeat(700));
  await s.refresh();
  const [{ sections, estimatedTokens }] = await s.refreshes() as [ContextRefreshItem];
  const [plugin, users, recent] = sections;
  expect(estimatedTokens).toBeLessThanOrEqual(16_000);
  expect(estimatedTokens).toBeGreaterThan(12_000);
  expect(plugin!.estimatedTokens).toBeLessThanOrEqual(4000);
  expect(plugin!.text).toMatch(/^- task 0 [^]*not included\. Call boss_tasks\.\)$/);
  expect(recent!.estimatedTokens).toBeLessThanOrEqual(6100);
  expect(recent!.text).toContain("You: step 7");
  // 从新到旧放，放满为止，最早那条只留开头。
  expect(users!.text).toContain("长要求" + "新".repeat(2000));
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

// 派出一个在跑的子任务。refresh 时在更换期间收回执，否则在总管空闲时收。
async function receipt(s: Awaited<ReturnType<typeof setup>>, refresh: boolean, before = () => {}) {
  await s.send("先别发布");
  const child = await s.delegate("wait");
  await wait(() => expect(s.driver.inputs.at(-1)!.text).toContain("wait"));
  before();
  if (!refresh) return s.finish(child, "child result");
  const gate = s.driver.gate = Promise.withResolvers<void>();
  const opened = s.driver.opening;
  const refreshing = s.refresh();
  await wait(() => expect(s.driver.opening).toBe(opened + 1));
  await s.finish(child, "child result");
  await s.idle(child);
  gate.resolve();
  await refreshing;
}
const wakes = (s: { driver: Boss }) => s.driver.inputs.filter(i => i.text.includes('kind="receipt"'));
const delivered = async (s: { snap: Awaited<ReturnType<typeof setup>>["snap"] }) =>
  (await s.snap()).items.flatMap(i => i.type === "delegation" ? [i.receipt?.deliveredToTurnId] : [])[0];
// 失败的唤醒轮结束后留一点时间，确认没有自己反复重试。
const failedOnce = async (s: Awaited<ReturnType<typeof setup>>) => {
  await wait(async () => expect((await s.turns()).at(-1)!).toMatchObject({ status: "failed" }));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect((await s.turns()).map(t => t.status)).toEqual(["completed", "failed"]);
  expect(await delivered(s)).toBeUndefined();
};

it.each([["更换期间", true], ["平时", false]])("%s到达的回执，轮前插件失败时保留，下次有动静时只送一次", async (_, refresh) => {
  const s = await setup({}, true, new Boss(), true);
  await receipt(s, refresh, () => s.config({}, { fail: true }));
  await failedOnce(s);
  expect(wakes(s)).toEqual([]);

  s.config({});
  await s.send("next");
  await wait(() => expect(wakes(s)).toHaveLength(1));
  await s.idle();
  await s.send("later");
  expect(wakes(s)).toHaveLength(1);
  expect(await delivered(s)).toBe((await s.turns()).at(-2)!.id);
  if (refresh) expect(s.driver.inputs.find(i => i.text.endsWith("next"))!.text).toMatch(/kind="context"[^]*先别发布/);
});

it.each([["更换期间", "断开", true, false], ["平时", "断开", false, false], ["更换期间", "拒绝", true, true], ["平时", "拒绝", false, true]])("%s到达的回执，Agent 没回应就%s时保留，整理过的上下文也重新附上", async (_, _how, refresh, refuse) => {
  const s = await setup();
  s.driver.drop = { match: 'kind="receipt"', refuse };
  await receipt(s, refresh);
  await failedOnce(s);
  s.driver.drop = undefined;
  await s.send("next");
  await wait(() => expect(wakes(s)).toHaveLength(2));
  await s.idle();
  expect(wakes(s)[1]!.text).toContain("child result");
  expect(await delivered(s)).toBe((await s.turns()).at(-1)!.id);
  if (refresh) expect(s.driver.inputs.find(i => i.text.endsWith("next"))!.text).toMatch(/kind="context"[^]*先别发布/);
  await s.send("later");
  expect(wakes(s)).toHaveLength(2);
});

it("Agent 已经开始回应才断开的，不再重送", async () => {
  const s = await setup();
  s.driver.drop = { match: 'kind="receipt"', answer: true };
  await receipt(s, false);
  await wait(async () => expect((await s.turns()).at(-1)!.status).toBe("failed"));
  expect(await delivered(s)).toBe((await s.turns()).at(-1)!.id);
  s.driver.drop = undefined;
  await s.send("next");
  await s.send("later");
  expect(wakes(s)).toHaveLength(1);
});

it("插件提醒走同一条路：没送到就保留，下次只送一次", async () => {
  const s = await setup();
  await s.send("one");
  s.driver.drop = { match: 'kind="plugin"' };
  await s.client.request({ type: "InvokePluginAction", pluginId: "boss", actionId: "echo", values: { text: `send:${s.root}:check the ledger` } });
  await wait(async () => expect((await s.turns()).at(-1)!.status).toBe("failed"));
  s.driver.drop = undefined;
  // 支持插话时直接并入正在进行的轮次。
  const reminders = async () => {
    const turns = await s.turns();
    return (await s.snap()).items.flatMap(i => i.type === "userMessage" && i.text.includes("check the ledger")
      ? [turns.find(t => t.id === i.turnId)!.text] : []);
  };
  await s.send("two");
  await wait(async () => expect((await reminders()).at(-1)).toBe("two"));
  const count = (await reminders()).length;
  await s.send("three");
  expect(await reminders()).toHaveLength(count);
});

it("轮前插件还没放行时重启，回执在重启后送达一次", async () => {
  const s = await setup({}, true, new Boss(), true);
  await s.send("one");
  const child = await s.delegate("wait");
  await wait(() => expect(s.driver.inputs.at(-1)!.text).toContain("wait"));
  s.config({}, { delay: 60_000 });
  await s.finish(child, "child result");
  await wait(async () => expect(await s.turns()).toHaveLength(2));
  await s.daemon.close();
  expect(wakes(s)).toEqual([]);
  s.config({});
  const next = await s.restart(false);
  await wait(() => expect(wakes(s)).toHaveLength(1));
  await next.idle();
  await next.send("two");
  expect(wakes(s)).toHaveLength(1);
});

it("换过上下文并聊过之后重启，仍能回读更早的历史，整理过的内容不重发", async () => {
  const s = await setup();
  await s.send("the needle is here");
  await s.refresh();
  await s.send("two");
  const next = await s.restart();
  await next.send("three");
  expect(s.driver.inputs.at(-1)!.text).toBe("three");
  const page = await next.client.request({ type: "ReadHistory", sessionId: s.root });
  expect(page.messages.map(m => m.text)).toEqual(["the needle is here", "the needle is here"]);
  expect(JSON.stringify(await s.mcp("read_history"))).toContain("the needle is here");
  // 再换一次工具，范围仍在。
  await next.client.request({ type: "SetDelegationTools", sessionId: s.root, enabled: false });
  expect((await next.client.request({ type: "ReadHistory", sessionId: s.root })).messages).toHaveLength(2);
});

it("归档时连同下级回收空闲的原生会话，忙碌时拒绝，恢复后沿用原生会话", async () => {
  // Domo 不能归档，这里测普通会话。
  const s = await setup({}, true, new Boss(), false, []);
  await s.send("one");
  const child = await s.delegate("wait");
  await wait(() => expect(s.driver.inputs.at(-1)!.text).toContain("wait"));
  const run = async (id: string) => (await s.snap(id)).entities.findLast(e => e.type === "Run")!;
  const archive = () => s.client.request({ type: "UpdateSession", sessionId: s.root, archived: true });
  await expect(archive()).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  expect((await run(s.root)).status).toBe("running");
  await s.finish(child, "child result");
  await wait(() => expect(wakes(s)).toHaveLength(1));
  await s.idle();
  const old = await s.native();
  await archive();
  expect([(await run(s.root)).status, (await run(child)).status]).toEqual(["completed", "completed"]);
  await s.send("two");
  expect(await s.native()).toBe(old);
  expect((await run(s.root)).status).toBe("running");
});

it.each([true, false])("角色说明保留原文，补发一次，换上下文才采用编辑后的内容，系统入口 %s", async systemInstructions => {
  const driver = Object.assign(new Boss(), { systemInstructions });
  const open = vi.spyOn(driver, "startSession");
  const { root: sessionId, client, send, refresh, delegate, idle } = await setup({}, true, driver);
  const set = (roleInstructions: string | null) => client.request({ type: "SetSuperAgentSettings", sessionId, roleInstructions });
  const injections = (id = sessionId) => client.request({ type: "GetSessionInjections", sessionId: id });
  const baseline = await injections();
  await set(null);
  expect(await injections()).toEqual(baseline);
  expect(baseline.items.filter(i => i.source === "plugin:boss")).toEqual([
    { source: "plugin:boss", kind: "prompt", name: "instructions", estimatedTokens: 3 },
  ]);
  await send("first");
  const original = " \n🦊🦊\r\n  ";
  await set(original);
  const role = { source: "plugin:boss", kind: "prompt", name: "roleInstructions", estimatedTokens: 2 };
  expect((await injections()).items.at(-1)).toEqual(role);
  expect((await injections()).totalEstimatedTokens).toBe(baseline.totalEstimatedTokens + 2);
  await send("second");
  expect(driver.inputs.at(-1)!.text).toBe('<tenon-event kind="instructions">\n' + original + '\n</tenon-event>\nsecond');
  await set("edited");
  await send("third");
  await set(null);
  await send("fourth");
  const edited = "  新说明\n保留空白。\n";
  await set(edited);
  await send("fifth");
  expect(driver.inputs.slice(-3).map(i => i.text)).toEqual(["third", "fourth", "fifth"]);
  expect((await injections()).items.at(-1)).toEqual(role);
  await refresh();
  const layers = "Boss rules.\n\n" + edited;
  if (systemInstructions) expect(open.mock.lastCall![0].instructions?.endsWith(layers)).toBe(true);
  else expect(open.mock.lastCall![0].instructions).toBeUndefined();
  await send("sixth");
  const text = driver.inputs.at(-1)!.text;
  if (systemInstructions) expect(text).not.toContain(edited);
  else expect(text).toContain(layers + "\n</tenon-event>");
  await set("after compaction");
  await send("compact");
  await send("seventh");
  await send("eighth");
  expect(driver.inputs.at(-2)!.text.includes("Boss rules.\n\nafter compaction")).toBe(!systemInstructions);
  expect(driver.inputs.at(-1)!.text).toBe("eighth");
  const child = await delegate("child");
  await idle(child);
  const input = open.mock.lastCall![0];
  expect(input.session).not.toHaveProperty("superAgentSettings");
  expect(input.instructions ?? "").not.toContain("after compaction");
  expect(driver.inputs.find(i => i.native === driver.started.at(-1))!.text).not.toContain("after compaction");
  expect((await injections(child)).items.map(i => i.name)).not.toContain("roleInstructions");
});
