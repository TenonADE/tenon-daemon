import { join } from "node:path";
import type { ForkPoint, ForkSession, Session, Turn } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { FakeRuntime } from "./fake-runtime.js";
import { launch } from "./socket.js";
import { tempHome, testCore, testProject } from "./helpers.js";

async function fixture() {
  const dir = tempHome();
  const file = join(dir, "fork.db");
  const project = testProject(dir);
  const driver = new FakeRuntime();
  const f = testCore(driver, project, file);
  const { call, runtime, store } = f;
  const source = await call({ type: "CreateSession", projectId: project.id, runtimeId: runtime.id,
    unattended: true, delegationTools: false, canDelegate: false, config: { permissionMode: "auto" } });
  if (source.type !== "Session") throw new Error("Missing source");
  const sessionId = source.id;
  const send = async (id: string, text: string) => {
    const turn = await call({ type: "SendTurn", sessionId: id, text });
    if (turn.type !== "Turn") throw new Error();
    await vi.waitFor(() => expect(store.snapshot(id).entities.at(-1)).toMatchObject({ status: "completed" }));
    return turn;
  };
  const fork = async (at: ForkPoint, opts: Partial<ForkSession> = {}, id?: string): Promise<Session> => {
    const result = await call({ type: "ForkSession", sessionId, at, ...opts }, id);
    if (result.type !== "Session") throw new Error();
    return result;
  };
  return { ...f, dir, file, project, driver, source, sessionId, fork, send };
}

it.each([["发布计划", "发布计划（分叉）"], ["Release plan", "Release plan (fork)"]])(
  "分叉立即沿用原对话的当前标题 %s，首句不覆盖，再次分叉不叠后缀", async (title, expected) => {
    const { store, sessionId, fork, send, call } = await fixture();
    const first = await send(sessionId, "原来的第一句");
    await call({ type: "UpdateSession", sessionId, title });
    const copy = await fork({ kind: "turn", id: first.id });
    expect(copy.title).toBe(expected);
    const next = await send(copy.id, "另一条路线");
    expect(store.session(copy.id).title).toBe(expected);
    const again = await fork({ kind: "turn", id: next.id }, { sessionId: copy.id });
    expect(again.title).toBe(expected);
    await call({ type: "UpdateSession", sessionId: again.id, title: "手动命名" });
    await send(again.id, "再来");
    expect(store.session(again.id)).toMatchObject({ title: "手动命名", titleSource: "user" });
  },
);

it("轮次包含 TurnEnded，分叉是独立会话，重发复用结果，预算内前缀只随一次显式输入发送", async () => {
  const { store, driver, sessionId, fork, send, call, source } = await fixture();
  driver.usageRequest = { at: 100, inputTokens: 2 };
  const first = await send(sessionId, "earlier");
  const throughSeq = store.highWater(sessionId);
  await send(sessionId, "later");
  await call({ type: "UpdateSession", sessionId, readSeq: throughSeq });
  const at = { kind: "turn", id: first.id } as const;
  const before = store.snapshot(sessionId);
  const create = () => fork(at, { title: "new" }, "same");
  const [copy, retry] = await Promise.all([create(), create()]);
  expect(await create()).toEqual(retry);
  expect(copy).toEqual(retry);
  expect(copy.id).not.toBe(sessionId);
  expect(copy).not.toHaveProperty("readSeq");
  expect(copy).toMatchObject({ title: "new", runtimeId: source.runtimeId, projectId: source.projectId, kind: "main",
    readOnly: false, canDelegate: false, config: source.config, unattended: false,
    forkedFrom: { at, sessionId, throughSeq, method: "replay", replayBudgetTokens: 16000 } });
  expect(copy.forkedFrom!.replayedTokens).toBeGreaterThan(0);
  expect(copy.forkedFrom).not.toHaveProperty("cache");
  expect(store.work.override(copy.id)).toBe(false);
  expect(store.events(copy.id, 0, 100).map(e => e.type)).toEqual(["SessionCreated", "RunStarted"]);
  expect(store.snapshot(copy.id).items).toEqual([]);
  expect(driver.turns).toHaveLength(2);
  expect(driver.started).toHaveLength(2);
  await send(copy.id, "next");
  await send(copy.id, "last");
  expect(driver.turns[2]!.text).toContain("earlier");
  expect(driver.turns[2]!.text).not.toContain("later");
  expect(driver.turns[3]!.text).toBe("last");
  expect(store.snapshot(sessionId)).toEqual(before);
  await expect(call({ type: "ReadHistory", sessionId: copy.id })).rejects.toMatchObject({ detail: { code: "HistoryUnavailable" } });
});

it("条目按首个终态截断，保留终段增量，排除稍后插入和更正的正文", async () => {
  const { store, sessionId, fork, call, runtime, registry } = await fixture();
  const turn: Turn = { type: "Turn", id: "t", runId: store.lastRun(sessionId).id, text: "input", config: {}, status: "running" };
  const item = { type: "agentMessage", turnId: turn.id, id: "a", text: "one", status: "running" } as const;
  store.commit(sessionId, [
    { type: "TurnStarted", turn },
    { type: "ItemAdded", item: { type: "userMessage", turnId: "t", id: "u", status: "completed", text: "input" } },
    { type: "ItemAdded", item },
    { type: "ItemAdded", item: { ...item, id: "later", status: "completed", text: "skip" } },
    { type: "ItemDelta", itemId: "a", field: "text", delta: " two", endStatus: "completed" },
    { type: "ItemUpdated", item: { ...item, text: "revised", status: "completed" } },
    { type: "TurnEnded", turnId: turn.id, status: "completed" },
  ]);
  runtime.capabilities.fork = true;
  const native = registry.get(runtime.id).driver.forkSession = vi.fn();
  store.work.savePoint(turn.id, "ambiguous", { id: item.id });
  const copy = await fork({ kind: "item", id: item.id }, { replayBudgetTokens: 1 });
  expect(native).not.toHaveBeenCalled();
  expect(copy.forkedFrom).toMatchObject({ throughSeq: 7, replayedTokens: 0, replayBudgetTokens: 1 });
  const page = await call({ type: "ReadHistory", sessionId: copy.id });
  expect(page).toEqual({ type: "HistoryPage", sessionId: copy.id, messages: [
    { itemId: "u", role: "user", text: "input" }, { itemId: "a", role: "assistant", text: "one two" },
  ] });
  expect(store.snapshot(sessionId).items[1]).toMatchObject({ text: "revised" });
  await expect(call({ type: "ReadHistory", sessionId })).rejects.toMatchObject({ detail: { code: "HistoryUnavailable" } });
});

it("多级分叉、交接与重启都只回读祖先允许的前缀，预算外历史要求会话 MCP", async () => {
  const { driver, source, store, fork, send, call, core, registry, project, file } = await fixture();
  const first = await send(source.id, "inside");
  await send(source.id, "outside");
  const at = { kind: "turn", id: first.id } as const;
  const caps = registry.get(source.runtimeId).runtime.capabilities;
  caps.sessionMcp = false;
  await expect(fork(at, { replayBudgetTokens: 1 })).rejects.toMatchObject({ detail: { capability: "sessionMcp" } });
  caps.sessionMcp = true;
  const one = await fork(at, { replayBudgetTokens: 1 });
  const second = await send(one.id, "next");
  await send(one.id, "hidden");
  const two = await fork({ kind: "turn", id: second.id }, { sessionId: one.id, replayBudgetTokens: 1 });
  const read = { type: "ReadHistory", sessionId: two.id } as const;
  const expected = { messages: ["inside", "inside", "next", "next"].map(text => ({ text })) };
  expect(await call(read)).toMatchObject(expected);
  expect(store.snapshot(two.id).items).toEqual([]);
  const other = Object.assign(new FakeRuntime(), { accountId: "different" });
  const target = registry.register(other);
  const moved = await call({ type: "Handoff", sessionId: two.id, toRuntimeId: target.id });
  if (moved.type !== "Session") throw new Error();
  expect(Array.from(store.work.prefix(moved.id), row => row.message)).toMatchObject(expected.messages);
  expect(await call(read)).toMatchObject(expected);
  await core.close();
  const next = testCore(driver, project, file);
  next.registry.register(other);
  await next.call({ type: "SendTurn", sessionId: two.id, text: "go" });
  expect(await next.call(read)).toMatchObject(expected);
});

it("无效、跨会话、未完成和忙碌分叉点拒绝创建", async () => {
  const { create, fork, sessionId, call, send, store } = await fixture();
  const other = await create();
  const t = await send(other.id, "other");
  for (const at of [{ kind: "turn", id: t.id }, { kind: "item", id: store.snapshot(other.id).items[0]!.id }] as const) {
    await expect(fork(at)).rejects.toMatchObject({ detail: { code: "InvalidForkPoint" } });
  }
  const turn = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error();
  await expect(fork({ kind: "turn", id: turn.id })).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  await call({ type: "CancelTurn", sessionId, turnId: turn.id });
  await vi.waitFor(() => expect(store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "cancelled" }));
  store.commit(sessionId, [{ type: "ItemAdded", item: {
    type: "agentMessage", turnId: turn.id, id: "running", text: "", status: "running",
  } }]);
  await expect(fork({ kind: "item", id: "running" })).rejects.toMatchObject({ detail: { code: "InvalidForkPoint" } });
  expect(store.listSessions()).toHaveLength(2);
});

it("无项目委派分叉保持目录，断开父链，MCP 只能回读新会话，旧 Run 和游标失效", async () => {
  const { client, files, home, runtime, daemon, driver, connect } = await launch();
  const root = await client.request({ type: "CreateSession", runtimeId: runtime.id, unattended: true });
  const child = await client.request({ type: "Delegate", sessionId: root.id, task: "huge", notification: "none",
    delegationId: "id", targetRuntimeId: runtime.id, canDelegate: false });
  const source = child.childSessionId!;
  await vi.waitFor(async () => expect((await client.request({ type: "GetDelegationTree", sessionId: root.id }))
    .delegations[0]?.state).toBe("completed"));
  const at = { kind: "turn", id: driver.turns[0]!.id } as const;
  const command = { type: "ForkSession", sessionId: source, at, replayBudgetTokens: 1 } as const;
  const copy = await client.request(command, "copy");
  expect(copy).toMatchObject({ projectId: root.projectId, unattended: false, canDelegate: false });
  expect(copy).not.toHaveProperty("delegatedFrom");
  expect((await client.request({ type: "GetDelegationTree", sessionId: root.id })).delegations).toHaveLength(1);
  const read = { type: "ReadHistory", sessionId: copy.id } as const;
  const scoped = await Client.connect(files.socket, { sessionId: copy.id });
  onTestFinished(() => scoped.close());
  const page = await scoped.request(read);
  expect(page.messages[0]?.text).toBe("huge");
  expect(page.nextCursor).toBeTruthy();
  await expect(scoped.request({ ...read, sessionId: source })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  const next = await connect();
  expect(await next.request(command, "copy")).toEqual(copy);
  await next.request({ type: "SendTurn", sessionId: copy.id, text: "resume" });
  await expect(next.request({ ...read, cursor: page.nextCursor })).rejects.toMatchObject({ detail: { code: "InvalidHistoryCursor" } });
  expect((await next.request(read)).messages).toEqual(page.messages);
}, 12000);

it("精确标识绑定原 Run，重启后优先原生，不带回放预算", async () => {
  const { store, source, driver, send, core, project, file } = await fixture();
  driver.usageRequest = { at: 100, inputTokens: 2 };
  const t = await send(source.id, "first");
  store.work.savePoint(t.id, "native-turn");
  const input = store.snapshot(source.id).items[0]!.id;
  store.work.savePoint(t.id, "native-input", "input");
  driver.usageRequest = { at: 200, inputTokens: 3 };
  await send(source.id, "excluded");
  const previous = store.lastRun(source.id);
  await core.close();
  driver.capabilities.fork = true;
  const forkSession = vi.fn(driver.startSession.bind(driver));
  const next = testCore(Object.assign(driver, { forkSession }), project, file);
  const command = { type: "ForkSession", sessionId: source.id, at: { kind: "turn", id: t.id }, replayBudgetTokens: 1 } as const;
  const copy = await next.call(command, "same");
  if (copy.type !== "Session") throw new Error();
  expect(await next.call(command, "same")).toEqual(copy);
  expect(forkSession).toHaveBeenCalledTimes(1);
  expect(forkSession).toHaveBeenCalledWith(expect.anything(), {
    nativeSessionId: previous.nativeSessionId, boundaryId: "native-turn", latest: false,
  });
  expect(copy.title).toBe("first (fork)");
  expect(copy.forkedFrom).toMatchObject({ method: "native", replayedTokens: 0, cache: { lastRequestAt: 100 } });
  expect(next.store.snapshot(copy.id).usage).toBeUndefined();
  expect(copy.forkedFrom).not.toHaveProperty("replayBudgetTokens");
  expect(next.store.work.replay(copy.id)).toBeUndefined();
  const byItem = await next.call({ ...command, at: { kind: "item", id: input } });
  expect(byItem).toMatchObject({ forkedFrom: { method: "native" } });
  expect(byItem).not.toHaveProperty("forkedFrom.cache");
  expect(forkSession).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ boundaryId: "native-input" }));
  const changed = next.store.session(source.id);
  next.store.commit(source.id, [{ type: "SessionUpdated", session: { ...changed, config: { modelId: "demo" } } }]);
  expect(await next.call(command)).not.toHaveProperty("forkedFrom.cache");
  await next.call({ type: "SendTurn", sessionId: copy.id, text: "continue" });
  await vi.waitFor(() => expect(driver.turns.at(-1)?.text).toBe("continue"));
});

it("原生分叉在首次输入前已有上下文，切换工具不能重开空会话", async () => {
  const driver = new FakeRuntime();
  driver.capabilities.fork = true;
  const f = testCore(Object.assign(driver, { forkSession: driver.startSession.bind(driver) }));
  const { id: sessionId } = await f.create();
  const t = await f.call({ type: "SendTurn", sessionId, text: "test" });
  if (t.type !== "Turn") throw new Error();
  await vi.waitFor(() => expect(f.store.snapshot(sessionId).entities.at(-1)).toMatchObject({ status: "completed" }));
  f.store.work.savePoint(t.id, "native");
  const copy = await f.call({ type: "ForkSession", sessionId, at: { kind: "turn", id: t.id } });
  if (copy.type !== "Session") throw new Error();
  const id = f.store.lastRun(copy.id).nativeSessionId;
  await f.call({ type: "SetDelegationTools", sessionId: copy.id, enabled: true });
  expect(driver.resumed).toEqual([id]);
  expect(driver.started).toHaveLength(2);
});

it("原生已发出后失败、结果不明和复用旧 ID 都报 ForkFailed，只有预检缺历史可以回放", async () => {
  const { store, driver, runtime, registry, send, sessionId, fork } = await fixture();
  const turn = await send(sessionId, "history");
  store.work.savePoint(turn.id, "native");
  const at = { kind: "turn", id: turn.id } as const;
  runtime.capabilities.fork = true;
  const method = registry.get(runtime.id).driver.forkSession = vi.fn()
    .mockRejectedValueOnce(new Error("native timeout"))
    .mockResolvedValueOnce({ nativeSessionId: store.lastRun(sessionId).nativeSessionId, close: vi.fn() })
    .mockResolvedValueOnce({ nativeSessionId: "", close: vi.fn() })
    .mockResolvedValueOnce(undefined);
  for (let i = 0; i < 3; i++) {
    await expect(fork(at)).rejects.toMatchObject({ detail: { code: "ForkFailed" } });
  }
  expect(driver.started).toHaveLength(1);
  expect(store.listSessions()).toHaveLength(1);
  expect((await fork(at)).forkedFrom?.method).toBe("replay");
  expect(method).toHaveBeenCalledTimes(4);
  expect(driver.started).toHaveLength(2);
});
