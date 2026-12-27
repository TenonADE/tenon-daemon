import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Command, CommandResult, Delegate, Partner } from "@tenonade/protocol";
import { expect, it, vi } from "vitest";
import { readPartners, savePartner } from "../src/paths.js";
import { clientFeatures } from "../src/peers/features.js";
import { encodeFrame } from "../src/wire.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore, testProject } from "./helpers.js";
import { launch, phone } from "./socket.js";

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
  for (const [change, code] of [[{ id: "x" }, "InvalidArguments"], [{ id: "x", name: "tester" }, "InvalidArguments"],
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

  await c.save({ name: "改名", instructions: "新提示词", config: {} });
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
  const { partners } = await cli("partner", "save", "审查", "--runtime", runtime.id, "--rename", "代码审查");
  expect(partners).toEqual([{ id: expect.any(String), name: "代码审查", runtimeId: runtime.id, config: {} }]);
  const session = await create();
  expect(await cli("delegate", "--from", session.id, "--partner", "代码审查", "--task", "one", "--notify", "none"))
    .toMatchObject({ partner: { name: "代码审查" } });
  expect(await cli("partner", "remove", "代码审查")).toEqual({ type: "PartnerList", partners: [] });
});

it("会话里的 Agent 从列表、快照和事件里都读不到提示词，用户客户端照常读到", async () => {
  const { runtime, files, client, create } = await launch();
  await client.request({ type: "SavePartner", partner: { id: "p", name: "审查", runtimeId: runtime.id, config: {}, instructions: text } });
  const { id: sessionId } = await create();
  const agent = await phone(files.socket, clientFeatures, { sessionId });
  await agent.call({ type: "ListPartners" });
  const edge = await agent.call({ type: "Delegate", sessionId, delegationId: "d", targetRuntimeId: runtime.id, partnerId: "p",
    canDelegate: false, task: "wait", notification: "none" });
  if (edge.type !== "Delegation") throw new Error();
  const child = edge.childSessionId!;
  await client.request({ type: "UpdateSession", sessionId: child, title: "改名" });
  const read = async (call: (command: Command) => Promise<CommandResult>) => {
    const list = await call({ type: "ListSessions" });
    const snapshot = await call({ type: "GetSnapshot", sessionId: child });
    if (list.type !== "ListSessionsResult" || snapshot.type !== "Snapshot") throw new Error();
    return [list.sessions.find(s => s.id === child), snapshot.entities.find(e => e.type === "Session")].map(s => s?.partner);
  };
  const { instructions: _own, ...seen } = { id: "p", name: "审查", instructions: text };
  expect(await read(agent.call)).toEqual([seen, seen]);
  expect(await read(command => client.request(command))).toEqual([{ ...seen, instructions: text }, { ...seen, instructions: text }]);

  const stream = await agent.call({ type: "Subscribe", sessionId: child, cursor: 0 });
  if (stream.type !== "Subscribed") throw new Error();
  agent.send({ type: "Credit", streamId: stream.streamId, credit: 100 });
  await vi.waitFor(() => {
    const sessions = agent.frames.flatMap(f => f.type === "StreamData" && "session" in f.event ? [f.event.session.partner] : []);
    expect(sessions).toEqual([seen, seen]);
  });
  expect(JSON.stringify(agent.frames)).not.toContain(text);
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
