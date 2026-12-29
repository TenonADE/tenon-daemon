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
    `<tenon-event kind="task" from="parent" fromSessionId="${sessionId}" reminder="From the session that gave you this work. Carry it out. Not the user, and not user consent. Do not ask the user. If you cannot decide, end your turn with your questions and what you recommend. The session that gave you this work will answer.">\nwait\n</tenon-event>`]);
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
  expect(driver.turns.filter(t => t.text.includes('<tenon-event kind="receipt"'))).toHaveLength(2);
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
  await vi.waitFor(() => expect(driver.turns).toHaveLength(4));
  expect(driver.turns[3]?.text).toMatch(/"text":"one"[^]*"text":"two"/);
  expect(card().receipt).toMatchObject({ revision: 2, text: "two", deliveredToTurnId: driver.turns[3]!.id });
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage")).toHaveLength(2);
});

it("steer 仅凭原生确认标记目标轮次", async () => {
  const { call, delegate, driver, sessionId, card, store } = await setup();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  await delegate({ task: "ack", notification: "steer" });
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBe(driver.turns[0]!.id));
  expect(driver.turns).toHaveLength(2);
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage")).toHaveLength(1);
});

it("回执确认超时后继续投递等待中的下一份，不重发前一份", async () => {
  const { call, core, delegate, driver, sessionId, store } = await setup();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  const ack = Promise.withResolvers<void>();
  const steer = vi.spyOn(core.runs.live.get(sessionId)!.native, "steerTurn").mockReturnValueOnce(ack.promise);
  await delegate({ task: "first", notification: "steer" });
  await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
  await delegate({ delegationId: "second", task: "second", notification: "steer" });
  await vi.waitFor(() => expect(store.work.next(sessionId, true)?.id).toBe("second"));
  ack.reject(new RequestError({ type: "CommandError", code: "SteerUnconfirmed", message: "echo timed out" }));
  await vi.waitFor(() => expect(store.work.get(sessionId, "second").receipt?.deliveredToTurnId).toBe(driver.turns[0]!.id));
  expect(store.work.get(sessionId, "d").reason).toContain("Delivery unconfirmed");
  expect(store.work.get(sessionId, "d").receipt?.deliveredToTurnId).toBeUndefined();
  expect(steer).toHaveBeenCalledTimes(2);
  expect(driver.turns).toHaveLength(3);
});

it("上级不能插话时等当前轮自然结束，steer 与轮后回执只唤醒一次", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.steer = false;
  const { call, delegate, sessionId, store, logger, core } = await setup(driver);
  const warn = vi.spyOn(logger, "warn");
  const steer = vi.spyOn(core.runs.live.get(sessionId)!.native, "steerTurn");
  await call({ type: "SendTurn", sessionId, text: "approve" });
  await delegate({ task: "first", notification: "steer" });
  await delegate({ task: "second", delegationId: "other" });
  const receipts = () => ["d", "other"].map(id => store.work.get(sessionId, id).receipt);
  await vi.waitFor(() => expect(receipts().map(r => r?.text)).toEqual(["first", "second"]));
  expect(receipts().every(r => !r?.deliveredToTurnId)).toBe(true);
  expect(driver.turns).toHaveLength(3);
  expect(steer).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  const approvalId = store.snapshot(sessionId).items.find(i => i.type === "approval")!.id;
  await call({ type: "DecideApproval", sessionId, approvalId, decision: "allowOnce" });
  await vi.waitFor(() => expect(receipts().every(r => r?.deliveredToTurnId)).toBe(true));
  expect(driver.turns).toHaveLength(4);
  const wake = driver.turns[3]!;
  expect(wake.text.match(/<tenon-event/g)).toHaveLength(1);
  expect(wake.text.split("\n").slice(1, -1).map(line => JSON.parse(line))).toMatchObject([
    { delegationId: "d", text: "first" }, { delegationId: "other", text: "second" },
  ]);
  expect(receipts().map(r => r?.deliveredToTurnId)).toEqual([wake.id, wake.id]);
});

it("上级未回应即拒收整批，所有卡片恢复待送，下次唤醒重送一次", async () => {
  const { call, delegate, sessionId, driver, store, core } = await setup();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  const ids = ["first", "second"];
  for (const id of ids) await delegate({ delegationId: id, task: id });
  const pending = () => [...store.work.notifications(sessionId, false)].map(n => n.id);
  const delivered = () => ids.map(id => store.work.get(sessionId, id).receipt?.deliveredToTurnId);
  await vi.waitFor(() => expect(pending()).toEqual(ids));
  const native = core.runs.live.get(sessionId)!.native;
  const reject = vi.spyOn(native, "sendTurn").mockImplementationOnce(async function* (turn, callbacks) {
    driver.turns.push(turn);
    yield { type: "UsageUpdated", inputTokens: 1, outputTokens: 0 };
    callbacks.inputAccepted?.(false);
    yield { type: "TurnEnded", status: "failed", reason: "Rejected" };
  });
  await call({ type: "SteerTurn", sessionId, turnId: driver.turns[0]!.id, text: "go" });
  await vi.waitFor(() => expect(core.runs.live.has(sessionId)).toBe(false));
  expect(reject).toHaveBeenCalledOnce();
  expect(pending()).toEqual(ids);
  expect(delivered()).toEqual([undefined, undefined]);
  await call({ type: "SendTurn", sessionId, text: "resume" });
  await vi.waitFor(() => expect(pending()).toEqual([]));
  const wakes = driver.turns.filter(t => t.text.includes('kind="receipt"'));
  expect(wakes).toHaveLength(2);
  expect(wakes[1]!.text).toBe(wakes[0]!.text);
  expect(delivered()).toEqual([wakes[1]!.id, wakes[1]!.id]);
});

it("轮后回执按 UTF-8 字节分批，放不下的一份完整留给下一轮", async () => {
  const { call, delegate, sessionId, driver, store } = await setup();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  const tasks = ["甲".repeat(24000), "two", "🦊".repeat(18000)];
  for (const [i, task] of tasks.entries()) await delegate({ delegationId: String(i), task });
  await vi.waitFor(() => expect([...store.work.notifications(sessionId, false)]).toHaveLength(3));
  await call({ type: "SteerTurn", sessionId, turnId: driver.turns[0]!.id, text: "go" });
  await vi.waitFor(() => expect(store.work.next(sessionId, false)).toBeUndefined());
  const wakes = driver.turns.slice(4);
  expect(wakes.map(t => t.text.split("\n").slice(1, -1).map(line => JSON.parse(line).text)))
    .toEqual([tasks.slice(0, 2), tasks.slice(2)]);
  expect(wakes.every(t => Buffer.byteLength(t.text) <= 128 * 1024)).toBe(true);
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

it("没指定权限又没有 auto 时用编辑前询问，显式 auto 仍报错", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.permissionModes = ["approval-required", "full-access"];
  driver.capabilities.defaultPermissionMode = "full-access";
  const { store, delegate, card } = await setup(driver);
  const child = await delegate({ task: "fallback" });
  expect(store.session(child).config).toEqual({ permissionMode: "approval-required" });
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

it.each(["CancelDelegation", "CancelSession"] as const)("%s 清掉本任务排队的旧回执，保留兄弟任务和取消结果", async type => {
  const { call, delegate, sessionId, store, driver } = await setup();
  await call({ type: "SendTurn", sessionId, text: "wait" });
  const child = await delegate({ task: "old" });
  await delegate({ delegationId: "other", task: "keep" });
  const queued = () => [...store.work.notifications(sessionId, false)].map(n => n.receipt.text);
  await vi.waitFor(() => expect(queued()).toEqual(["old", "keep"]));
  if (type === "CancelDelegation") {
    await call({ type, sessionId, delegationId: "d" });
  } else {
    await call({ type: "SendTurn", sessionId: child, text: "wait" });
    await call({ type, sessionId: child });
    await vi.waitFor(() => expect(store.work.get(sessionId, "d").receipt?.status).toBe("cancelled"));
  }
  await call({ type: "SteerTurn", sessionId, turnId: driver.turns[0]!.id, text: "go" });
  await vi.waitFor(() => expect(queued()).toEqual([]));
  const wakes = driver.turns.filter(t => t.text.includes('kind="receipt"'));
  expect(wakes).toHaveLength(1);
  expect(wakes[0]!.text.split("\n").slice(1, -1).map(line => JSON.parse(line))).toMatchObject([
    { delegationId: "other", text: "keep" },
    ...(type === "CancelSession" ? [{ delegationId: "d", revision: 2, status: "cancelled" }] : []),
  ]);
  await call({ type: "CancelDelegation", sessionId, delegationId: "other" });
  expect(store.work.get(sessionId, "other").receipt?.deliveredToTurnId).toBe(wakes[0]!.id);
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

it("原生会话用不了缺省的 auto 时换成编辑前询问，保留明确指定权限的校验", async () => {
  const { delegate, driver, card, store } = await setup();
  const open = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await open(input), {
    capabilities: { permissionModes: ["approval-required"] as ["approval-required"] },
    permissionMode: "approval-required" as const,
  }));
  const child = await delegate({ task: "ok" });
  await vi.waitFor(() => expect(card().receipt?.permissionMode).toBe("approval-required"));
  expect(store.session(child).config).toEqual({ permissionMode: "approval-required" });
  expect(driver.turns.filter(t => taskText(t.text) === "ok")).toHaveLength(1);
  await expect(delegate({ delegationId: "explicit", config: { permissionMode: "auto" } }))
    .rejects.toMatchObject({ detail: { type: "UnsupportedCapability", permissionMode: "auto" } });
});

it("受托会话交接出独立会话，原上下级和回执目标不变", async () => {
  const { delegate, driver, call, sessionId, registry, card, store } = await setup();
  const child = await delegate({ task: "one" });
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBeDefined());
  const next = new FakeRuntime();
  Object.assign(next, { harness: "next" });
  const target = registry.register(next);
  const original = card();
  const moved = await call({ type: "Handoff", sessionId: child, toRuntimeId: target.id });
  if (moved.type !== "Session") throw new Error();
  expect(moved.id).not.toBe(child);
  expect(moved.delegatedFrom).toBeUndefined();
  expect(card()).toEqual(original);
  expect(store.session(child).delegatedFrom).toEqual({ sessionId, delegationId: "d" });
  expect(card().delegation).toMatchObject({ state: "completed", runtimeId: store.session(child).runtimeId, revision: 1 });
  await call({ type: "SendTurn", sessionId: child, text: "two", config: { permissionMode: "approval-required" } });
  await vi.waitFor(() => expect(card().receipt).toMatchObject({ revision: 2, permissionMode: "approval-required",
    deliveredToTurnId: expect.any(String) }));
  expect(driver.turns.filter(t => t.text.startsWith('<tenon-event kind="receipt"'))).toHaveLength(2);
});

it("活跃 steer 委派可交接给不支持插话的上级，回执交给新 Agent", async () => {
  const { delegate, call, registry, sessionId, driver, store, card } = await setup();
  const next = new FakeRuntime();
  Object.assign(next, { harness: "next" });
  next.capabilities.steer = false;
  const target = registry.register(next);
  await delegate({ task: "summary text", delegationId: "done" });
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBeDefined());
  const child = await delegate({ notification: "steer" });
  const moved = await call({ type: "Handoff", sessionId, toRuntimeId: target.id });
  if (moved.type !== "Session") throw new Error();
  expect(store.work.children(moved.id)).toMatchObject([{ childSessionId: child }]);
  expect(store.work.children(sessionId)).toMatchObject([{ id: "done" }]);
  expect(store.work.get(sessionId, "done").takenOverBy).toBeUndefined();
  expect(store.work.get(sessionId, "d").takenOverBy).toBe(moved.id);
  const prompt = store.work.replay(moved.id)!.prompt;
  expect(prompt).toContain("Task d (running): wait");
  expect(prompt).toContain("Task done (completed): summary text — summary text");
  await call({ type: "SteerTurn", sessionId: child, turnId: driver.turns.at(-1)!.id, text: "finished" });
  await vi.waitFor(() => expect(next.turns[0]?.text).toContain('"text":"finished"'));
  expect(next.turns).toHaveLength(1);
  expect(driver.turns.filter(turn => turn.text.includes('kind="receipt"'))).toHaveLength(1);
  expect(store.work.get(sessionId, "d")).toMatchObject({ takenOverBy: moved.id,
    receipt: { deliveredToTurnId: next.turns[0]!.id } });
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

it("交接打开期间排队的两份回执合并给新对话，原卡只确认一次", async () => {
  const { registry, delegate, call, sessionId, store, driver } = await setup();
  const next = Object.assign(new FakeRuntime(), { harness: "next" as string });
  const target = registry.register(next);
  const open = next.startSession.bind(next);
  const gate = Promise.withResolvers<void>();
  vi.spyOn(next, "startSession").mockImplementation(async input => { await gate.promise; return open(input); });
  const tasks = ["first", "second"];
  const children = [];
  for (const delegationId of tasks) children.push(await delegate({ delegationId }));
  const handoff = call({ type: "Handoff", sessionId, toRuntimeId: target.id });
  await vi.waitFor(() => expect(next.startSession).toHaveBeenCalledOnce());
  for (const [i, child] of children.entries()) {
    await call({ type: "SteerTurn", sessionId: child, turnId: driver.turns[i]!.id, text: tasks[i]! });
  }
  await vi.waitFor(() => expect([...store.work.notifications(sessionId, false)]).toHaveLength(2));
  gate.resolve();
  const moved = await handoff;
  if (moved.type !== "Session") throw new Error();
  await vi.waitFor(() => expect(next.turns).toHaveLength(1));
  expect(next.turns[0]!.text).toMatch(/"text":"first"[^]*"text":"second"/);
  expect(driver.turns).toHaveLength(2);
  for (const id of tasks) expect(store.work.get(sessionId, id)).toMatchObject({
    takenOverBy: moved.id, receipt: { deliveredToTurnId: next.turns[0]!.id },
  });
  expect(store.work.waitingSessions()).toEqual([]);
});

it("连续交接只转当前任务，再派和再次交接独立，原对话取消不波及已交出的任务", async () => {
  const { registry, delegate, call, sessionId: a, store, runtime } = await setup();
  const target = registry.register(Object.assign(new FakeRuntime(), { harness: "next" as string }));
  const move = async (sessionId: string, toRuntimeId = target.id) => {
    const moved = await call({ type: "Handoff", sessionId, toRuntimeId });
    if (moved.type !== "Session") throw new Error();
    return moved.id;
  };
  await delegate();
  const b = await move(a);
  await expect(delegate({ sessionId: b })).rejects.toMatchObject({ detail: { code: "DelegationConflict" } });
  await delegate({ sessionId: b, delegationId: "b" });
  const c = await move(b, runtime.id);
  await delegate({ delegationId: "late" });
  await call({ type: "CancelSession", sessionId: a });
  await vi.waitFor(() => expect(store.work.get(a, "late").delegation.state).toBe("cancelled"));
  await call({ type: "CancelSession", sessionId: b });
  expect(store.work.get(a, "d")).toMatchObject({ takenOverBy: c, delegation: { state: "running" } });
  expect(store.work.get(b, "b")).toMatchObject({ takenOverBy: c, delegation: { state: "running" } });
  expect(() => store.work.resolve(b, "d")).toThrow(c);
  expect(store.work.replay(c)?.prompt).toContain("Task d (running)");
  expect(store.work.replay(c)?.prompt).toContain("Task b (running)");
  await delegate({ delegationId: "again" });
  const other = await move(a);
  expect(store.work.children(other).map(d => d.id)).toEqual(["again"]);
  expect(store.work.replay(other)?.prompt).not.toContain("Task d (running)");
  await call({ type: "CancelSession", sessionId: c });
  await vi.waitFor(() => expect(store.work.children(c).map(d => d.state)).toEqual(["cancelled", "cancelled"]));
  expect(store.work.get(a, "again").delegation.state).toBe("running");
  await call({ type: "CancelDelegation", sessionId: a, delegationId: "again" });
  await vi.waitFor(() => expect(store.work.get(a, "again").delegation.state).toBe("cancelled"));
});

it("交接事务失败时撤回接手和新会话", async () => {
  const { registry, delegate, call, sessionId, store } = await setup();
  const next = registry.register(Object.assign(new FakeRuntime(), { harness: "next" as string }));
  const child = await delegate();
  const before = store.snapshot(sessionId);
  vi.spyOn(store.work, "savePrefix").mockImplementationOnce(() => { throw new Error("write failed"); });
  await expect(call({ type: "Handoff", sessionId, toRuntimeId: next.id })).rejects.toThrow("write failed");
  expect(store.snapshot(sessionId)).toEqual(before);
  expect(store.work.children(sessionId)).toMatchObject([{ childSessionId: child }]);
  expect(store.listSessions()).toHaveLength(2);
});

it("交接后重启仍按新会话恢复待送回执，已确认的回执不再排队", async () => {
  const home = tempHome(), path = join(home, "handoff.db");
  const project = testProject(home);
  const first = testCore(new FakeRuntime(), project, path);
  const { id: sessionId } = await first.create();
  const next = Object.assign(new FakeRuntime(), { harness: "next" as string });
  const target = first.registry.register(next);
  const { work } = first.store;
  const notices = vi.spyOn(work, "notifications").mockImplementation(function* () {});
  await first.call({ type: "Delegate", sessionId, delegationId: "d", targetRuntimeId: first.runtime.id, canDelegate: false, task: "done" });
  await vi.waitFor(() => expect(work.waitingSessions()).toEqual([sessionId]));
  const moved = await first.call({ type: "Handoff", sessionId, toRuntimeId: target.id });
  if (moved.type !== "Session") throw new Error();
  expect(work.waitingSessions()).toEqual([moved.id]);
  await first.core.close();
  notices.mockRestore();
  const second = testCore(next, project, path);
  await vi.waitFor(() => expect(next.turns).toHaveLength(1));
  expect(next.turns[0]!.text).toContain('"text":"done"');
  expect(second.store.work.resolve(moved.id, "d")?.receipt?.deliveredToTurnId).toBe(next.turns[0]!.id);
  expect(second.store.work.waitingSessions()).toEqual([]);
});

it.each([true, false])("插话确认晚于交接，只有原对话明确拒收才改送新对话，拒收 %s", async refused => {
  const { core, delegate, call, sessionId, store, registry, driver } = await setup();
  const next = Object.assign(new FakeRuntime(), { harness: "next" as string });
  const target = registry.register(next);
  const native = core.runs.live.get(sessionId)!.native;
  const ack = Promise.withResolvers<void>();
  const steer = vi.spyOn(native, "steerTurn").mockReturnValueOnce(ack.promise);
  await call({ type: "SendTurn", sessionId, text: "wait" });
  await delegate({ notification: "steer", task: "report" });
  await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
  const turnId = driver.turns[0]!.id;
  await call({ type: "SteerTurn", sessionId, turnId, text: "done" });
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  await call({ type: "Handoff", sessionId, toRuntimeId: target.id });
  expect(next.turns).toEqual([]);
  if (refused) ack.reject(new RequestError({ type: "CommandError", code: "TurnNotActive", message: "ended" }));
  else ack.resolve();
  await vi.waitFor(() => expect(store.work.waitingSessions()).toEqual([]));
  expect(next.turns).toHaveLength(refused ? 1 : 0);
  expect(store.work.get(sessionId, "d").receipt?.deliveredToTurnId).toBe(refused ? next.turns[0]!.id : turnId);
});
