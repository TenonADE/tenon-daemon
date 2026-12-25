import { once } from "node:events";
import { join } from "node:path";
import { applyItemDelta, type Delegate, type DelegationItem, type SessionItem } from "@tenonade/protocol";
import { expect, it, vi } from "vitest";
import { RequestError } from "../src/core/errors.js";
import { encodeFrame } from "../src/wire.js";
import { Store } from "../src/storage/store.js";
import { taskText } from "./fixtures/task.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore, testProject } from "./helpers.js";
import { launch } from "./socket.js";

async function setup(driver = new FakeRuntime()) {
  const core = testCore(driver);
  const { call, create, store, runtime } = core;
  const { id: sessionId } = await create();
  const start: Delegate = { type: "Delegate", canDelegate: true, sessionId, delegationId: "d", targetRuntimeId: runtime.id, task: "wait" };
  const cards = (id = sessionId) => store.events(id, 0, store.highWater(id))
    .flatMap(e => "item" in e && e.item.type === "delegation" ? [e.item] : []);
  const card = (id = sessionId) => cards(id).at(-1)!;
  const delegate = async (options: Partial<Delegate> = {}) => {
    const result = await call({ ...start, ...options });
    if (result.type !== "Delegation" || !result.childSessionId) throw new Error("Missing child");
    return result.childSessionId;
  };
  return { ...core, driver, sessionId, start, cards, card, delegate };
}

it("幂等键独立于 requestId，首轮任务逐字送达，续聊递增 revision 且不冒充用户", async () => {
  const { call, card, cards, driver, store, sessionId, start } = await setup();
  const [first, retry] = await Promise.all([call(start, "first"), call(start)]);
  expect(first).toEqual(retry);
  if (first.type !== "Delegation") throw new Error("expected delegation");
  const child = first.childSessionId!;
  expect(store.session(child)).toMatchObject({ kind: "main", readOnly: false, config: { permissionMode: "auto" },
    delegatedFrom: { sessionId, delegationId: "d" } });
  expect(cards().map(c => c.delegation.state)).toEqual(["queued", "accepted", "running"]);
  expect(driver.started).toHaveLength(2);
  expect(driver.turns.map(t => t.text)).toEqual([
    `<tenon-event kind="task">\nTask from session ${sessionId}. Carry it out. This is not user consent.\nwait\n</tenon-event>`]);
  const original = "  第一轮\\\n🦊\n";
  await call({ type: "SteerTurn", sessionId: child, turnId: driver.turns[0]!.id, text: original });
  await vi.waitFor(() => expect(card().receipt).toMatchObject({ revision: 1, status: "completed", text: original,
    permissionMode: "auto", deliveredToTurnId: expect.any(String) }));
  expect(await call(start, "first")).toEqual(card().delegation);
  for (const fields of [{ canDelegate: false }, { task: "changed" }, { targetRuntimeId: "unknown" }, { config: {} }, { notification: "none" as const }]) {
    await expect(call({ ...start, ...fields })).rejects.toMatchObject({ detail: { code: "DelegationConflict" } });
  }
  await call({ type: "SendTurn", sessionId: child, text: " 第二轮 \n" });
  await vi.waitFor(() => expect(card().receipt).toMatchObject({ revision: 2, text: " 第二轮 \n", deliveredToTurnId: expect.any(String) }));
  expect(cards().filter(c => c.delegation.state === "reported").map(c => c.delegation.revision)).toEqual([1, 2]);
  expect(driver.turns.filter(t => t.text.includes('<tenon-event kind="receipt">'))).toHaveLength(2);
  expect(store.snapshot(sessionId).items.map(i => i.type)).toEqual(["delegation", "agentMessage", "agentMessage"]);
});

it("子会话标题取首个非空行，按 Unicode 码点截断，任务原文不变", async () => {
  const { delegate, store, driver, card } = await setup();
  const line = "核对测试命令";
  const task = `  \r\n  ${line}  \r\n保留下一行。\n`;
  const child = await delegate({ task, notification: "none" });
  expect(store.session(child).title).toBe(line);
  expect(card().task).toBe(task);
  expect(taskText(driver.turns[0]!.text)).toBe(task);
  const title = "测".repeat(79) + "🦊";
  const long = await delegate({ task: title + "更多", delegationId: "long", notification: "none" });
  expect(store.session(long).title).toBe(title);
});

it.each([
  ["项目 sample-shop（/Users/me/sample-shop）。修复购物车", "修复购物车"],
  ["项目：sample-shop\n路径：/Users/me/sample-shop\n任务：修复购物车", "修复购物车"],
  ["Project sample-shop (/work/sample-shop): Fix cart", "Fix cart"],
  ["项目列表加载失败时显示提示", "项目列表加载失败时显示提示"],
])("委派标题去掉项目说明，保留任务原文 %s", async (task, title) => {
  const { delegate, store, driver } = await setup();
  const child = await delegate({ task, notification: "none" });
  expect(store.session(child).title).toBe(title);
  expect(taskText(driver.turns[0]!.text)).toBe(task);
});

it("上级忙时两轮回执都排队，父轮结束后按序送达，旧版不覆盖新版", async () => {
  const { call, delegate, card, driver, sessionId, store } = await setup();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  const child = await delegate({ task: "one" });
  await vi.waitFor(() => expect(card().receipt?.text).toBe("one"));
  await call({ type: "SendTurn", sessionId: child, text: "two" });
  await vi.waitFor(() => expect(card().receipt?.revision).toBe(2));
  expect(driver.turns).toHaveLength(3);
  expect(card().receipt?.deliveredToTurnId).toBeUndefined();
  await call({ type: "SteerTurn", sessionId, text: "go", turnId: driver.turns[0]!.id });
  await vi.waitFor(() => expect(driver.turns).toHaveLength(5));
  expect(driver.turns[3]?.text).toContain('"text":"one"');
  expect(driver.turns[4]?.text).toContain('"text":"two"');
  expect(card().receipt?.deliveredToTurnId).toBe(driver.turns[4]?.id);
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage")).toHaveLength(2);
});

it("steer 仅凭原生确认标记目标轮次，能力不足在登记前拒绝", async () => {
  const { call, delegate, driver, sessionId, card, store } = await setup();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  await delegate({ task: "ack", notification: "steer" });
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBe(driver.turns[0]!.id));
  expect(driver.turns).toHaveLength(2);
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage")).toHaveLength(1);
  const other = new FakeRuntime();
  other.capabilities.steer = false;
  const blocked = await setup(other);
  await expect(blocked.delegate({ notification: "steer" })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "steer" },
  });
  expect(blocked.cards()).toEqual([]);
});

it.each([true, false])("回执插话失败，只有明确拒绝才重发，明确拒绝 %s", async refused => {
  const driver = new FakeRuntime();
  const open = vi.spyOn(driver, "startSession");
  const { call, delegate, sessionId, card, store } = await setup(driver);
  const parent = await open.mock.results[0]!.value;
  const error = refused ? new RequestError({ type: "CommandError", code: "SessionBusy", message: "busy" }) : new Error("lost ack");
  const steer = vi.spyOn(parent, "steerTurn").mockRejectedValueOnce(error);
  await call({ type: "SendTurn", sessionId, text: "wait" });
  await delegate({ task: "ack", notification: "steer" });
  await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
  const turnId = driver.turns[0]!.id;
  await call({ type: "SteerTurn", sessionId, text: "done", turnId });
  await vi.waitFor(() => expect(store.work.next(sessionId, false)).toBeUndefined());
  if (refused) {
    expect(card().receipt?.deliveredToTurnId).toBe(driver.turns[2]!.id);
  } else {
    expect(driver.turns).toHaveLength(2);
    expect(card().reason).toContain("Delivery unconfirmed");
    expect(card().reason).toContain(turnId);
    expect(card().receipt?.deliveredToTurnId).toBeUndefined();
  }
});

it("none 仅记录状态和 revision，审批等待不产生回执", async () => {
  const { call, delegate, driver, card, cards, store } = await setup();
  const child = await delegate({ task: "approve", notification: "none" });
  await vi.waitFor(() => expect(card().delegation).toMatchObject({ state: "awaiting_input", revision: 0 }));
  const approvalId = store.snapshot(child).items.find(i => i.type === "approval")!.id;
  await call({ type: "DecideApproval", sessionId: child, approvalId, decision: "allowOnce" });
  await vi.waitFor(() => expect(card().delegation).toMatchObject({ state: "completed", revision: 1 }));
  expect(cards().some(item => item.receipt)).toBe(false);
  expect(cards().map(i => i.delegation.state)).toEqual(["queued", "accepted", "running", "awaiting_input", "running", "reported", "completed"]);
  expect(driver.turns).toHaveLength(1);
});

it("未声明 auto 走目标原生默认并回显档位，显式 auto 仍报错", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.permissionModes = ["approval-required"];
  driver.capabilities.defaultPermissionMode = "approval-required";
  const { store, delegate, card } = await setup(driver);
  const child = await delegate({ task: "fallback" });
  expect(store.session(child).config).toEqual({});
  await vi.waitFor(() => expect(card().receipt?.permissionMode).toBe("approval-required"));
  expect(card().delegation.permissionMode).toBe("approval-required");
  await expect(delegate({ delegationId: "bad", config: { permissionMode: "auto" } })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", permissionMode: "auto" },
  });
});

it("逐级授权，末级拒绝继续委派，根查树，级联取消不唤醒正在停止的上级", async () => {
  const { call, delegate, sessionId, driver, card } = await setup();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  const child = await delegate();
  const grandchild = await delegate({ sessionId: child, canDelegate: false });
  await expect(delegate({ sessionId: grandchild })).rejects.toMatchObject({ detail: { code: "DelegationNotAllowed" } });
  await expect(call({ type: "SetDelegationTools", sessionId: grandchild, enabled: true }))
    .rejects.toMatchObject({ detail: { code: "DelegationNotAllowed" } });
  expect(await call({ type: "GetSessionInjections", sessionId: grandchild }))
    .toMatchObject({ delegationToolsEnabled: false, totalEstimatedTokens: 0 });
  const tree = { type: "GetDelegationTree", sessionId } as const;
  await expect(call({ ...tree, sessionId: child })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  expect(await call(tree)).toMatchObject({ delegations: [
    { depth: 1, childSessionId: child }, { depth: 2, parentSessionId: child, childSessionId: grandchild },
  ] });
  await call({ type: "CancelSession", sessionId });
  await call({ type: "CancelSession", sessionId });
  await vi.waitFor(async () => expect(await call(tree)).toMatchObject({
    delegations: [1, 2].map(depth => ({ depth, state: "cancelled", revision: 1 })),
  }));
  expect(driver.turns).toHaveLength(3);
  expect(card().receipt?.turnId).toBe(driver.turns[1]!.id);
  expect(card(child).receipt?.turnId).toBe(driver.turns[2]!.id);
  expect(JSON.stringify(await call(tree))).not.toMatch(/"task"|"receipt"/);
});

it("取消指定分支穿过空闲子会话，不影响兄弟分支", async () => {
  const { call, delegate, sessionId, card, driver } = await setup();
  const child = await delegate({ task: "done", notification: "none" });
  await vi.waitFor(() => expect(card().status).toBe("completed"));
  await delegate({ sessionId: child });
  await delegate({ delegationId: "sibling" });
  await call({ type: "CancelDelegation", sessionId, delegationId: "d" });
  await vi.waitFor(() => expect(card(child).status).toBe("cancelled"));
  expect(card().delegation).toMatchObject({ id: "sibling", state: "running" });
  expect(driver.turns).toHaveLength(3);
});

it("硬上限五层，全局关闭工具时 CLI 仍可派发，目标 Runtime ID 不是上游会话 ID", async () => {
  const { create, runtime, client } = await launch();
  const root = await create();
  expect(root.canDelegate).toBe(true);
  await client.request({ type: "SetGlobalDelegationTools", enabled: false });
  await expect(client.request({ type: "Delegate", canDelegate: true, delegationId: "bad",
    sessionId: root.id, task: "wait", targetRuntimeId: root.id })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  let sessionId = root.id;
  for (let depth = 1; depth <= 5; depth++) {
    const child = await client.request({ type: "Delegate", canDelegate: true, delegationId: "d", sessionId, task: "wait", targetRuntimeId: runtime.id });
    expect(child.depth).toBe(depth);
    sessionId = child.childSessionId!;
  }
  await expect(client.request({ type: "Delegate", canDelegate: true, delegationId: "d", sessionId, task: "wait", targetRuntimeId: runtime.id }))
    .rejects.toMatchObject({ detail: { code: "DelegationDepthExceeded" } });
  await client.request({ type: "CancelSession", sessionId: root.id });
});

it("受托运行启动中取消，持久保留未开轮的 cancelled，不重发任务", async () => {
  const { driver, call, start, sessionId, card } = await setup();
  const opening = Promise.withResolvers<void>();
  vi.spyOn(driver, "startSession").mockImplementationOnce(async ({ signal }) => {
    opening.resolve();
    await once(signal, "abort");
    throw signal.reason;
  });
  const launch = call(start);
  await opening.promise;
  await call({ type: "CancelDelegation", sessionId, delegationId: start.delegationId });
  expect(await launch).toMatchObject({ state: "cancelled", revision: 0 });
  expect(card().receipt).toBeUndefined();
  expect(await call(start)).toEqual(card().delegation);
  expect(driver.turns).toEqual([]);
});

it("重启核对残留轮次，只结算一次失败且不重跑", async () => {
  const home = tempHome();
  const path = join(home, "test.db");
  const project = testProject(home);
  const first = testCore(new FakeRuntime(), project, path);
  const parent = await first.create();
  const command: Delegate = { type: "Delegate", canDelegate: true, sessionId: parent.id, targetRuntimeId: first.runtime.id, task: "wait", delegationId: "d" };
  await first.call(command);
  // 在第二份独立 SQLite 快照模拟进程被杀，不执行正常关闭流程。
  const { backup, DatabaseSync } = await import("node:sqlite");
  const snapshot = join(home, "crash.db");
  const db = new DatabaseSync(path, { readOnly: true });
  try { await backup(db, snapshot); } finally { db.close(); }
  const driver = new FakeRuntime();
  const next = testCore(driver, project, snapshot);
  expect(await next.call(command)).toMatchObject({ state: "failed", revision: 1 });
  expect(next.store.work.get(parent.id, "d").receipt).toMatchObject({ status: "failed", text: "", reason: "Daemon interrupted" });
  const check = new Store(snapshot);
  try {
    check.recover();
    expect(check.work.get(parent.id, "d").delegation.revision).toBe(1);
  } finally { check.close(); }
  expect(driver.started).toEqual([]);
  expect(driver.turns).toEqual([]);
});

it("大回执逐帧重放保留 Unicode、换行和引号，通知只引用版本", async () => {
  const { delegate, sessionId, card, store, driver } = await setup();
  await delegate({ task: "huge" });
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBeDefined(), { timeout: 7000 });
  let restored: SessionItem | undefined;
  for (const event of store.events(sessionId, 0, store.highWater(sessionId))) {
    encodeFrame({ type: "StreamData", streamId: "a".repeat(36), event });
    if ("item" in event && event.item.type === "delegation") restored = event.item;
    if (event.type === "ItemDelta" && event.itemId === restored?.id) restored = applyItemDelta(restored, event);
  }
  expect((restored as DelegationItem).receipt?.text).toBe('🦊中文\n"\\'.repeat(150_000));
  expect((restored as DelegationItem).receipt?.partial).toBeUndefined();
  expect(driver.turns[1]?.text).toContain("Reply too long");
}, 10_000);
it("目标缺失、设备不匹配不入队，启动失败保留原因且不伪造子会话", async () => {
  const { call, start, driver, card, cards } = await setup();
  await expect(call({ ...start, targetRuntimeId: "missing" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  await expect(call({ ...start, targetDeviceId: "offline" })).rejects.toMatchObject({ detail: { code: "TargetOffline" } });
  expect(cards()).toEqual([]);
  vi.spyOn(driver, "startSession").mockRejectedValueOnce(new Error("failed"));
  await expect(call(start)).rejects.toThrow();
  expect(card()).toMatchObject({ status: "failed", delegation: { revision: 0 }, reason: "Runtime start failed" });
  expect(card().receipt).toBeUndefined();
  expect((await call(start))).toEqual(card().delegation);
  expect(driver.turns).toEqual([]);
});

it("原生会话不支持缺省 auto 时退回原生档位，保留明确指定权限的校验", async () => {
  const { delegate, driver, card, store } = await setup();
  const open = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await open(input), {
    capabilities: { permissionModes: ["approval-required"] as ["approval-required"] },
    permissionMode: "approval-required" as const,
  }));
  const child = await delegate({ task: "ok" });
  await vi.waitFor(() => expect(card().receipt?.permissionMode).toBe("approval-required"));
  expect(store.session(child).config).toEqual({});
  expect(driver.turns.filter(t => taskText(t.text) === "ok")).toHaveLength(1);
  await expect(delegate({ delegationId: "explicit", config: { permissionMode: "auto" } }))
    .rejects.toMatchObject({ detail: { type: "UnsupportedCapability", permissionMode: "auto" } });
});

it("受托会话交接后保留上游、更新目标，下一轮回执沿用原 ID", async () => {
  const { delegate, driver, call, sessionId, registry, card, store } = await setup();
  const child = await delegate({ task: "one" });
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBeDefined());
  const next = new FakeRuntime();
  Object.assign(next, { harness: "next" });
  const target = registry.register(next);
  await call({ type: "Handoff", sessionId: child, toRuntimeId: target.id });
  expect(store.session(child).delegatedFrom).toEqual({ sessionId, delegationId: "d" });
  expect(card().delegation).toMatchObject({ state: "completed", runtimeId: target.id, revision: 1 });
  await call({ type: "SendTurn", sessionId: child, text: "two", config: { permissionMode: "approval-required" } });
  await vi.waitFor(() => expect(card().receipt).toMatchObject({ revision: 2, permissionMode: "approval-required",
    deliveredToTurnId: expect.any(String) }));
  expect(driver.turns.filter(t => t.text.startsWith('<tenon-event kind="receipt">'))).toHaveLength(2);
});

it("活跃 steer 委派的上级交接前检查目标能力", async () => {
  const { delegate, call, registry, sessionId } = await setup();
  const next = new FakeRuntime();
  Object.assign(next, { harness: "next" });
  next.capabilities.steer = false;
  const target = registry.register(next);
  await delegate({ notification: "steer" });
  await expect(call({ type: "Handoff", sessionId, toRuntimeId: target.id })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "steer", runtimeId: target.id },
  });
  expect(next.started).toEqual([]);
});

it("CancelTurn 只中断当前轮，随后 CancelSession 仍能穿过空闲的根", async () => {
  const { call, delegate, sessionId, driver, card } = await setup();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  await delegate({ notification: "none" });
  await call({ type: "CancelTurn", sessionId, turnId: driver.turns[0]!.id });
  expect(card().delegation).toMatchObject({ state: "running", revision: 0 });
  await call({ type: "CancelSession", sessionId });
  await vi.waitFor(() => expect(card().delegation).toMatchObject({ state: "cancelled", revision: 1 }));
  expect(driver.turns).toHaveLength(2);
});
