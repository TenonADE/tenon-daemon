import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Command, Delegate, Partner } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { RequestError } from "../src/core/errors.js";
import { call as callTool } from "../src/mcp/server.js";
import { readPartners, savePartner } from "../src/paths.js";
import { clientFeatures, requireFeatures } from "../src/peers/features.js";
import { encodeFrame } from "../src/wire.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore, testProject } from "./helpers.js";
import { launch } from "./socket.js";

const text = "只看不改，按严重程度列出问题。";

async function setup(system = true) {
  const driver = new FakeRuntime();
  driver.systemInstructions = system;
  const project = testProject();
  const start = vi.spyOn(driver, "startSession");
  const c = testCore(driver, project);
  const { id: sessionId } = await c.create();
  const partner: Partner = { id: "p", name: "代码审查", runtimeId: c.runtime.id,
    config: { modelId: "demo", options: { effort: "high" } }, description: "只读审查改动", instructions: text };
  const save = (change: Partial<Partner> = {}) => c.call({ type: "SavePartner", partner: { ...partner, ...change } });
  const command: Delegate = { type: "Delegate", sessionId, delegationId: "d", targetRuntimeId: c.runtime.id, partnerId: "p",
    canDelegate: false, task: "wait", notification: "none" };
  const delegate = async (change: Partial<Delegate> = {}) => {
    const result = await c.call({ ...command, ...change });
    if (result.type !== "Delegation") throw new Error();
    return { delegation: result, child: c.store.session(result.childSessionId!) };
  };
  return { ...c, driver, start, sessionId, partner, save, command, delegate, config: join(project.path, "config.json") };
}

it("保存、改名和删除搭档，重名、未知 Agent 和不支持的配置都拒绝", async () => {
  const c = await setup();
  expect(await c.call({ type: "ListPartners" })).toEqual({ type: "PartnerList", partners: [] });
  expect(await c.save()).toEqual({ type: "PartnerList", partners: [c.partner] });
  await c.save({ id: "q", name: "Tester" });
  for (const [change, code] of [[{ id: "x" }, "PartnerNameTaken"], [{ id: "x", name: "tester" }, "PartnerNameTaken"],
    [{ config: {} }, "InvalidArguments"], [{ config: { modelId: "demo" } }, "InvalidArguments"],
    [{ config: { modelId: "gone" } }, "InvalidSessionConfig"], [{ config: { modelId: "demo", options: { effort: "max" } } }, "InvalidSessionConfig"]] as const) {
    await expect(c.save(change)).rejects.toMatchObject({ detail: { code } });
  }
  await expect(c.save({ id: "x", name: "其他", runtimeId: "gone" })).rejects.toThrow();
  await c.save({ name: "审查" });
  expect(readPartners(c.config).map(p => p.name)).toEqual(["审查", "Tester"]);
  await c.call({ type: "RemovePartner", partnerId: "p" });
  expect(readPartners(c.config).map(p => p.id)).toEqual(["q"]);
  await expect(c.call({ type: "RemovePartner", partnerId: "p" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
});

it("派给搭档时由 daemon 填配置和提示词，之后修改、删除和重试都不影响派出的活", async () => {
  const c = await setup();
  await c.save();
  const { delegation, child } = await c.delegate();
  expect(delegation.partner).toEqual({ id: "p", name: "代码审查" });
  expect(child).toMatchObject({ config: { ...c.partner.config, permissionMode: "auto" }, partner: { id: "p", name: "代码审查", instructions: text } });
  expect(c.start.mock.calls.at(-1)![0].instructions).toContain(text);
  const injected = await c.call({ type: "GetSessionInjections", sessionId: child.id });
  expect(injected).toMatchObject({ items: expect.arrayContaining([{ source: "tenon", name: "partner", kind: "prompt", estimatedTokens: expect.any(Number) }]) });
  // 发起方的卡片和请求里没有提示词。
  expect(JSON.stringify(c.store.events(c.sessionId, 0, c.store.highWater(c.sessionId)))).not.toContain(text);

  await c.save({ name: "改名", instructions: "新提示词" });
  expect((await c.delegate()).delegation.childSessionId).toBe(child.id);
  await c.call({ type: "RemovePartner", partnerId: "p" });
  expect((await c.delegate()).delegation.partner?.name).toBe("代码审查");
  expect(c.store.session(child.id).partner?.instructions).toBe(text);
  await expect(c.delegate({ delegationId: "new" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
});

it("临时换模型时不带原来的选项，只换权限时保留模型，Agent 对不上就拒绝", async () => {
  const c = await setup();
  await c.save({ config: { ...c.partner.config, permissionMode: "approval-required" } });
  expect((await c.delegate()).child.config).toEqual({ ...c.partner.config, permissionMode: "approval-required" });
  expect((await c.delegate({ delegationId: "model", config: { modelId: "demo" } })).child.config).toEqual({ modelId: "demo", permissionMode: "approval-required" });
  await expect(c.delegate({ delegationId: "other", targetRuntimeId: "other" })).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
});

it("不支持系统提示的 Agent 随首条消息收到提示词，只收一次", async () => {
  const c = await setup(false);
  await c.save();
  const { child } = await c.delegate({ task: "one" });
  await vi.waitFor(() => expect(c.core.runs.live.get(child.id)?.active).toBeUndefined());
  await c.call({ type: "SendTurn", sessionId: child.id, text: "two" });
  await vi.waitFor(() => expect(c.driver.turns).toHaveLength(2));
  expect(c.driver.turns.map(t => t.text.includes(text))).toEqual([true, false]);
});

it("CLI 按名字新建、替换、改名、派活和删除", async () => {
  const { runtime, home, create } = await launch();
  const cli = useCli(home);
  await cli("partner", "save", "审查", "--runtime", runtime.id, "--model", "demo", "--option", "effort=high", "--instructions", text);
  const { partners } = await cli("partner", "save", "审查", "--runtime", runtime.id, "--model", "demo", "--option", "effort=high", "--rename", "代码审查");
  expect(partners).toEqual([{ id: expect.any(String), name: "代码审查", runtimeId: runtime.id, config: { modelId: "demo", options: { effort: "high" } } }]);
  const session = await create();
  expect(await cli("delegate", "--from", session.id, "--partner", "代码审查", "--task", "one", "--notify", "none"))
    .toMatchObject({ partner: { name: "代码审查" } });
  expect(await cli("partner", "remove", "代码审查")).toEqual({ type: "PartnerList", partners: [] });
});

const denied = (code: string) => ({ detail: { type: "CommandError", code } });
const partners = [{ id: "p", name: "随便写" }] satisfies Extract<Command, { type: "SendTurn" }>["partners"];

/** 两个搭档和一个会话。工具都以会话自己的身份在进行中的一轮里调用。 */
async function mention(session: { canDelegate?: boolean; delegationTools?: boolean } = { canDelegate: false }, driver = new FakeRuntime(), ...others: FakeRuntime[]) {
  const resume = vi.spyOn(driver, "resumeSession");
  const daemon = await launch(driver, ...others);
  const { client, runtime, files } = daemon;
  for (const partner of [{ id: "p", name: "审查" }, { id: "q", name: "测试", description: "跑测试", instructions: text }]) {
    await client.request({ type: "SavePartner", partner: { ...partner, runtimeId: runtime.id, config: { modelId: "demo", options: { effort: "high" } } } });
  }
  const { id: sessionId } = await client.request({ type: "CreateSession", runtimeId: runtime.id, projectId: "work", ...session });
  const as = async (id = sessionId) => {
    const mcp = await Client.connect(files.socket, { sessionId: id });
    onTestFinished(() => mcp.close());
    return mcp;
  };
  const tool = async (name: string, args: Record<string, unknown> = {}, id = sessionId) => await callTool(await as(id), id, name, args) as any;
  const injections = (id = sessionId) => client.request({ type: "GetSessionInjections", sessionId: id });
  const names = async (id = sessionId) => (await injections(id)).items.map(i => i.name);
  const send = (fields: object = {}, id = sessionId) => client.request({ type: "SendTurn", sessionId: id, text: "wait", ...fields });
  const idle = (id = sessionId) => vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId: id })).entities
    .some(e => e.type === "Turn" && e.status === "running")).toBe(false));
  const job = { delegationId: "d", partner: "审查", canDelegate: false, task: "wait", notification: "none" };
  return { ...daemon, resume, sessionId, as, tool, injections, names, send, idle, job };
}

it.each([["不能继续委派", { canDelegate: false }, true], ["按会话关闭", { delegationTools: false }, true], ["全局关闭", {}, false]])(
  "%s的会话 @ 搭档后能派给它，子会话不能再派", async (_name, session, global) => {
    const c = await mention(session);
    if (!global) await c.client.request({ type: "SetGlobalDelegationTools", enabled: false });
    await c.send({ text: "你好" });
    await c.idle();
    const before = await c.injections();
    expect(before).toMatchObject({ delegationToolsEnabled: false, items: [], totalEstimatedTokens: 0 });
    expect(before).not.toHaveProperty("partnerToolsEnabled");
    expect(c.driver.turns.at(-1)!.text).toBe("你好");

    await c.send({ partners });
    expect(await c.names()).toEqual(["delegate", "list_runtimes", "list_sessions", "read_session", "send_message", "cancel", "get_delegation_tree", "approve", "escalate", "agentApproval", "partnerMentions"]);
    expect(await c.injections()).toMatchObject({ delegationToolsEnabled: false, partnerToolsEnabled: true });
    await expect(c.tool("delegate", { ...c.job, partner: "测试" })).rejects.toMatchObject(denied("NotFound"));
    for (const change of [{ canDelegate: true }, { partner: undefined, targetRuntimeId: c.runtime.id }]) {
      await expect(c.tool("delegate", { ...c.job, ...change })).rejects.toMatchObject(denied("DelegationNotAllowed"));
    }
    const mcp = await c.as();
    await expect(mcp.request({ type: "Delegate", sessionId: c.sessionId, delegationId: "q", partnerId: "q", targetRuntimeId: c.runtime.id,
      canDelegate: false, task: "x" })).rejects.toMatchObject(denied("DelegationNotAllowed"));
    const { childSessionId: child } = await c.tool("delegate", c.job);
    expect(await c.names(child)).toEqual([]);
    await expect(c.tool("delegate", c.job, child)).rejects.toMatchObject(denied("PermissionDenied"));
    await expect(c.client.request({ type: "Delegate", sessionId: child, delegationId: "x", targetRuntimeId: c.runtime.id, canDelegate: false, task: "x" }))
      .rejects.toMatchObject(denied("DelegationNotAllowed"));
    // 之后不带 @ 的消息仍有授权，不重开 Run。
    const opened = c.driver.resumed.length;
    await c.tool("cancel", { delegationId: "d" });
    await c.client.request({ type: "SteerTurn", sessionId: c.sessionId, turnId: c.driver.turns.find(t => t.partners)!.id, text: "done" });
    await c.idle();
    await c.send();
    expect(c.driver.resumed).toHaveLength(opened);
    expect(await c.tool("delegate", { ...c.job, delegationId: "again" })).toMatchObject({ partner: { name: "审查" } });
  });

it("原本就有委派工具的会话不重开、不收窄，只多一段说明", async () => {
  const c = await mention({});
  const before = await c.injections();
  await c.send({ partners: [...partners, { id: "q", name: "测试" }] });
  // 描述和提示词随消息给模型，没填的省略。
  expect(c.driver.turns.at(-1)!.text).toContain(`\n[{"name":"审查"},{"name":"测试","description":"跑测试","instructions":"${text}"}]\n`);
  expect(c.driver.started).toHaveLength(1);
  expect(c.driver.resumed).toEqual([]);
  const after = await c.injections();
  expect(after).toMatchObject({ delegationToolsEnabled: true });
  expect(after).not.toHaveProperty("partnerToolsEnabled");
  expect(after.items).toEqual([...before.items, { source: "tenon", name: "partnerMentions", kind: "prompt", estimatedTokens: 105 }]);
  expect(await c.tool("delegate", { ...c.job, partner: "测试", canDelegate: true })).toMatchObject({ partner: { name: "测试" } });
});

it("只认用户消息里的 @，会话工具带 partners 被拒，未知搭档不发出", async () => {
  const c = await mention({});
  await c.send();
  const { childSessionId: child } = await c.tool("delegate", c.job);
  const mcp = await c.as();
  const [turn] = (await c.client.request({ type: "GetSnapshot", sessionId: child })).entities.filter(e => e.type === "Turn");
  for (const command of [{ type: "SendTurn", sessionId: child, text: "x", partners },
    { type: "SteerTurn", sessionId: child, turnId: turn!.id, text: "x", partners }] as const) {
    await expect(mcp.request(command)).rejects.toMatchObject(denied("PermissionDenied"));
  }
  expect(await c.tool("send_message", { sessionId: child, text: "@审查 看看" })).toEqual({ type: "Ok" });
  await c.idle(child);
  await c.send({ text: "你好" }, child);
  await c.idle(child);
  expect(await c.names(child)).toEqual([]);
  await expect(c.send({ partners: [{ id: "gone", name: "审查" }] }, child)).rejects.toMatchObject(denied("NotFound"));
});

it("分叉和交接出的对话不继承 @ 授权", async () => {
  const c = await mention(undefined, undefined, Object.assign(new FakeRuntime(), { accountId: "other" }));
  const turn = await c.send({ text: "你好", partners });
  await c.idle();
  const fork = await c.client.request({ type: "ForkSession", sessionId: c.sessionId, at: { kind: "turn", id: turn.id } });
  const toRuntimeId = (await c.client.request({ type: "ListRuntimes" })).runtimes[1]!.id;
  const moved = await c.client.request({ type: "Handoff", sessionId: c.sessionId, toRuntimeId });
  for (const { id } of [fork, moved]) {
    await c.send({ text: "继续" }, id);
    await c.idle(id);
    expect(await c.injections(id)).not.toHaveProperty("partnerToolsEnabled");
    expect(await c.names(id)).not.toContain("delegate");
  }
});

it("正在回复且没有委派工具时引导返回 TurnBusy，已有工具时当轮生效，没送达就不授权", async () => {
  const c = await mention();
  const steer = (turnId: string, fields: object) => c.client.request({ type: "SteerTurn", sessionId: c.sessionId, turnId, text: "x", ...fields });
  const first = await c.send();
  await expect(steer(first.id, { partners })).rejects.toMatchObject(denied("TurnBusy"));
  await steer(first.id, { text: "done" });
  await c.idle();
  expect(await c.names()).toEqual([]);

  const { id } = await c.send({ partners });
  const q = [{ id: "q", name: "测试" }];
  const native = await c.resume.mock.results.at(-1)!.value;
  const lost = vi.spyOn(native, "steerTurn").mockRejectedValueOnce(new RequestError({ type: "CommandError", code: "TurnNotActive", message: "Ended" }));
  await expect(steer(id, { partners: q })).rejects.toMatchObject(denied("TurnNotActive"));
  await expect(c.tool("delegate", { ...c.job, partner: "测试" })).rejects.toMatchObject(denied("NotFound"));
  lost.mockResolvedValueOnce(undefined);
  await steer(id, { partners: q });
  expect(lost.mock.lastCall![1]).toMatch(/^x\n\n<tenon-event kind="partners" reminder="[^"]*When the user asks a mentioned partner[^"]*">\n\[\{"name":"测试","description":"跑测试","instructions":"[^\n]+"\}\]\n<\/tenon-event>$/);
  expect(await c.tool("delegate", { ...c.job, partner: "测试" })).toMatchObject({ partner: { name: "测试" } });
  const { items } = await c.client.request({ type: "GetSnapshot", sessionId: c.sessionId });
  expect(items.filter(i => i.type === "userMessage").at(-1)).toMatchObject({ text: "x", partners: q });
});

it("Runtime 不支持会话工具时 @ 搭档明确报错，不发出消息", async () => {
  for (const session of [{ canDelegate: false }, {}]) {
    const driver = new FakeRuntime();
    driver.capabilities.sessionMcp = false;
    const c = await mention(session, driver);
    const unsupported = { detail: { type: "UnsupportedCapability", capability: "sessionMcp" } };
    await expect(c.send({ partners })).rejects.toMatchObject(unsupported);
    const { id: turnId } = await c.send();
    await expect(c.client.request({ type: "SteerTurn", sessionId: c.sessionId, turnId, text: "x", partners })).rejects.toMatchObject(unsupported);
    expect(driver.turns).toHaveLength(1);
  }
});

it("用户在受托会话里 @ 搭档，上级的委派树照常读取", async () => {
  const c = await mention({});
  await c.send();
  const { childSessionId: child } = await c.tool("delegate", c.job);
  await c.client.request({ type: "CancelSession", sessionId: child });
  await c.idle(child);
  await c.send({ partners }, child);
  await c.tool("delegate", c.job, child);
  expect((await c.client.request({ type: "GetDelegationTree", sessionId: c.sessionId })).delegations)
    .toMatchObject([{ depth: 1, canDelegate: false }, { depth: 2, parentSessionId: child, partner: { id: "p" } }]);
});

it("对端不支持搭档时，带 @ 的消息和引导都不发出", () => {
  const commands: Command[] = [
    { type: "SendTurn", sessionId: "s", text: "x", partners },
    { type: "SteerTurn", sessionId: "s", turnId: "t", text: "x", partners },
    { type: "OpenTopic", sessionId: "s", message: { text: "x", partners } },
  ];
  for (const command of commands) {
    expect(() => requireFeatures(command, { ...clientFeatures, partners: false })).toThrow("partners");
    expect(() => requireFeatures(command, clientFeatures)).not.toThrow();
  }
});

it("会话里的 Agent 从搭档列表看提示词，对话列表不重复带，也不能保存或删除搭档", async () => {
  const { runtime, files, client, create } = await launch();
  const partner: Partner = { id: "p", name: "审查", runtimeId: runtime.id, config: { modelId: "demo", options: { effort: "high" } }, instructions: text };
  await client.request({ type: "SavePartner", partner });
  const { id: sessionId } = await create();
  const agent = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => agent.close());
  expect((await agent.request({ type: "ListPartners" })).partners).toEqual([partner]);
  const { childSessionId } = await agent.request({ type: "Delegate", sessionId, delegationId: "d", targetRuntimeId: runtime.id, partnerId: "p",
    canDelegate: false, task: "wait", notification: "none" });
  const listed = async (from: Client) => (await from.request({ type: "ListSessions" })).sessions.find(s => s.id === childSessionId)?.partner;
  expect(await listed(agent)).toEqual({ id: "p", name: "审查" });
  expect(await listed(client)).toEqual({ id: "p", name: "审查", instructions: text });
  for (const command of [{ type: "SavePartner", partner }, { type: "RemovePartner", partnerId: "p" }] satisfies Command[]) {
    await expect(agent.request(command)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  }
});

it("搭档写满也装得进一帧，超过数量或配置过大时不保存", () => {
  const file = join(tempHome(), "config.json");
  // 控制字符在 JSON 里占 6 字节，是最长的写法。
  const long = (size: number, end = "") => "\u0001".repeat(size - end.length) + end;
  const partner = (index: number): Partner => ({ id: long(64, "-" + index), name: long(40, "-" + index), runtimeId: "r",
    config: { modelId: "m".repeat(8000) }, description: long(300), instructions: long(4000) });
  let list = savePartner(file, partner(0));
  for (let i = 1; i < 30; i++) list = savePartner(file, partner(i));
  expect(list.partners).toHaveLength(30);
  encodeFrame({ type: "Response", requestId: randomUUID(), result: list });
  encodeFrame({ type: "PartnersUpdated", partners: list.partners });

  expect(() => savePartner(file, partner(30))).toThrow("30 partners");
  expect(() => savePartner(file, { ...partner(0), config: { modelId: "m".repeat(9000) } })).toThrow("8 KiB");
  expect(readPartners(file)).toEqual(list.partners);
  expect(savePartner(file, { ...partner(0), name: "改名" }).partners).toHaveLength(30);
});
