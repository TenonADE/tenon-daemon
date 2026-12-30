import { join } from "node:path";
import { PassThrough } from "node:stream";
import type {
  ActivitySummary, Command, EndStatus, McpContext, Message, PeerFeatures, Run, Session, SessionItem, Turn,
} from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Subscriptions } from "../src/api/subscriptions.js";
import { clientFeatures, peerFeatures, requireFeatures } from "../src/peers/features.js";
import { Store } from "../src/storage/store.js";
import { request, tempHome } from "./helpers.js";
import { launch, phone as raw } from "./socket.js";

const config = {};
const turnId = "turn";

/** 只写库的会话，不经过 Runtime。 */
function memory(...ids: string[]) {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  for (const id of ids) seed(store, id);
  const changed: string[] = [];
  store.lists.on("activity", id => changed.push(id));
  const put = (id: string, item: SessionItem, type: "ItemAdded" | "ItemUpdated" = "ItemUpdated") => store.commit(id, [{ type, item }]);
  return { store, changed, put };
}

function seed(store: Store, id: string, fields: Partial<Session> = {}) {
  const session: Session = { type: "Session", id, projectId: "work", runtimeId: "r", kind: "main", readOnly: false, canDelegate: true, config, ...fields };
  const run: Run = { type: "Run", id: id + ":run", sessionId: id, runtimeId: "r", nativeSessionId: "n", status: "running" };
  store.commit(id, [{ type: "SessionCreated", session }, { type: "RunStarted", run }]);
}

const start = (store: Store, id: string, turn = turnId, runId = id + ":run") => store.commit(id, [{ type: "TurnStarted",
  turn: { type: "Turn", id: id + turn, runId, text: "x", config, status: "running" } satisfies Turn }]);
const end = (store: Store, id: string, status: EndStatus, turn = turnId) =>
  store.commit(id, [{ type: "TurnEnded", turnId: id + turn, status }]);

/** 带列表和摘要推送的手机连接。 */
async function phone(path: string, features?: PeerFeatures, mcp?: McpContext) {
  const connection = await raw(path, features ?? { ...clientFeatures, sessionActivity: true }, mcp);
  const { frames, call } = connection;
  async function list(command: Partial<Command> = {}) {
    const result = await call({ type: "ListSessions", ...command } as Command);
    if (result.type !== "ListSessionsResult") throw new Error("Expected list");
    return result;
  }
  const pushes = () => frames.flatMap(frame => frame.type === "ActivityUpdated" ? [frame.activity] : []);
  return { ...connection, list, pushes };
}

it("状态取最近一轮，换 Run 后仍按最新的算，时间与会话一致", () => {
  const { store, changed } = memory("s");
  const { createdAt } = store.session("s");
  expect(store.activity("s")).toEqual({ sessionId: "s", waitingCount: 0, updatedAt: createdAt });
  let now = createdAt!;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => ++now);
  onTestFinished(() => { clock.mockRestore(); });
  for (const status of ["completed", "failed", "cancelled"] as const) {
    start(store, "s", status);
    expect(store.activity("s")).toEqual({ sessionId: "s", status: "running", waitingCount: 0, updatedAt: store.session("s").updatedAt });
    end(store, "s", status, status);
    const endedSeq = store.highWater("s");
    expect(store.snapshot("s").lastTurnEndedSeq).toBe(endedSeq);
    expect(store.activity("s")).toEqual({ sessionId: "s", status, endedSeq, waitingCount: 0, updatedAt: now });
  }
  store.commit("s", [{ type: "RunEnded", runId: "s:run", status: "completed" },
    { type: "RunStarted", run: { type: "Run", id: "next", sessionId: "s", runtimeId: "r", nativeSessionId: "n2", status: "running" } }]);
  expect(store.activity("s")).toMatchObject({ status: "cancelled", endedSeq: store.snapshot("s").lastTurnEndedSeq });
  start(store, "s", "again", "next");
  expect(store.activity("s").status).toBe("running");
  expect(changed).toHaveLength(7);
});

it("已读位置可以回退和清除，重开数据库保留结果，不影响列表属性和活动时间", () => {
  const file = join(tempHome(), "read.db");
  let store = new Store(file);
  onTestFinished(() => store.close());
  seed(store, "s", { pinned: true, snoozedUntil: Date.now() + 3_600_000, group: { id: "g", name: "工作", updatedAt: 1 } });
  start(store, "s", "one");
  end(store, "s", "completed", "one");
  const first = store.highWater("s");
  start(store, "s", "two");
  end(store, "s", "completed", "two");
  const before = store.session("s");
  const activity = store.activity("s");
  expect(before).not.toHaveProperty("readSeq");
  for (const readSeq of [store.highWater("s"), first, null]) {
    const command = { type: "UpdateSession", sessionId: "s", readSeq } as const;
    store.updateSession(request(command), command);
    store.close();
    store = new Store(file);
    expect(store.session("s")).toStrictEqual(readSeq === null ? before : { ...before, readSeq });
    expect(store.activity("s")).toEqual(activity);
  }
});

it("标为已读只向列表和会话订阅者推送属性变化", async () => {
  const { store } = memory("s");
  start(store, "s");
  end(store, "s", "completed");
  const readSeq = store.highWater("s");
  const output = new PassThrough();
  const frames: Message[] = [];
  const other = new Subscriptions({ output, send: frame => { frames.push(frame); return true; } }, store);
  onTestFinished(() => { output.destroy(); });
  other.watchList("sessions", true, true);
  const { streamId } = other.start({ type: "Subscribe", sessionId: "s", cursor: readSeq });
  other.credit({ type: "Credit", streamId, credit: 1 });
  const command = { type: "UpdateSession", sessionId: "s", readSeq } as const;
  store.updateSession(request(command), command);
  await new Promise(setImmediate);
  expect(frames).toMatchObject([
    { type: "ListChanged", list: "sessions" },
    { type: "StreamData", streamId, event: { type: "SessionUpdated", session: { readSeq } } },
  ]);
});

it("写入或清除已读位置同时要求 readSync 和 sessionManagement，普通用户无需协商分组", () => {
  expect(peerFeatures.readSync).toBe(false);
  for (const readSeq of [1, null]) {
    const command = { type: "UpdateSession", sessionId: "s", readSeq } as const;
    expect(() => requireFeatures(command, { sessionManagement: true })).toThrow("sync read status");
    expect(() => requireFeatures(command, { readSync: true })).toThrow("session management");
    expect(() => requireFeatures(command, { readSync: true, sessionManagement: true })).not.toThrow();
  }
});

it("审批、提问、提问卡和派活授权增减等待数，代审中的审批、普通工具和增量不算", () => {
  const { store, changed, put } = memory("s", "other");
  start(store, "s");
  const turn = "s" + turnId;
  changed.length = 0;
  const count = (expected: number, pushed: boolean) => {
    expect(store.activity("s").waitingCount).toBe(expected);
    expect(changed.splice(0)).toEqual(pushed ? ["s"] : []);
  };
  const tool: SessionItem = { type: "tool", id: "tool", turnId: turn, kind: "read", status: "pending", title: "Read", rawInput: null, content: [], locations: [] };
  put("s", tool, "ItemAdded");
  count(0, false);

  const approval = { type: "approval", id: "a", turnId: turn, parentItemId: "tool", prompt: "Read?", status: "pending", options: ["allowOnce", "deny"] } satisfies SessionItem;
  put("s", approval, "ItemAdded");
  count(1, true);
  put("s", { ...approval, reviewingSession: "other" });
  count(0, true);
  put("s", approval);
  count(1, true);
  const question: SessionItem = { type: "question", id: "q", turnId: turn, parentItemId: "tool", prompt: "Which?", status: "pending",
    options: [{ id: "1", label: "a" }], multiSelect: false, allowFreeText: false, secret: false };
  put("s", question, "ItemAdded");
  count(2, true);
  put("s", { ...approval, status: "answered", decision: "deny", decidedBy: "user" });
  count(1, true);

  const delegation = { type: "delegation", id: "d", turnId: turn, status: "pending", task: "x", notification: "none",
    delegation: { type: "Delegation", id: "d", rootSessionId: "s", parentSessionId: "s", depth: 1, deviceId: "test", runtimeId: "r", projectId: "work",
      state: "queued", revision: 0, permissionRequest: { harness: "pi", parentMode: "auto", requestedMode: "full-access" } } } satisfies SessionItem;
  put("s", delegation, "ItemAdded");
  count(2, true);
  const allowed = { ...delegation.delegation, permissionRequest: { ...delegation.delegation.permissionRequest, decision: "allowOnce" as const } };
  put("s", { ...delegation, delegation: allowed });
  count(1, true);
  put("s", { ...delegation, status: "running", delegation: { ...allowed, state: "running", childSessionId: "other" } });
  count(1, false);

  const batch = { type: "questionBatch", id: "b", turnId: turn, status: "pending", questions: [{ title: "库", question: "用哪个？",
    options: [{ label: "A", description: "快" }, { label: "B", description: "稳" }] }] } satisfies SessionItem;
  put("s", batch, "ItemAdded");
  count(2, true);

  const reply: SessionItem = { type: "agentMessage", id: "m", turnId: turn, status: "running", text: "" };
  put("s", reply, "ItemAdded");
  for (const delta of ["你", "好"]) store.commit("s", [{ type: "ItemDelta", itemId: "m", field: "text", delta }]);
  store.commit("s", [{ type: "SessionUpdated", session: { ...store.session("s"), title: "改名" } }]);
  count(2, false);
  // 轮次结束让提问过期，提问卡继续等。
  end(store, "s", "completed");
  count(1, true);
  expect(store.activity("s").status).toBe("completed");
  put("s", { ...batch, status: "skipped" });
  count(0, true);
  expect(store.activity("other")).toMatchObject({ waitingCount: 0 });
});

it("列表带每个会话的摘要，之后只推变化的会话，流式输出不推", async () => {
  const { files, client, create, driver } = await launch();
  const { id } = await create();
  const { id: idle } = await create();
  const { list, call, pushes, features } = await phone(files.socket);
  expect(features.sessionActivity).toBe(true);
  const { sessions, activities } = await list({ subscribe: true });
  expect(activities!.map(a => a.sessionId)).toEqual(sessions.map(s => s.id));
  expect(activities).toContainEqual({ sessionId: id, waitingCount: 0, updatedAt: expect.any(Number) });

  await call({ type: "SendTurn", sessionId: id, text: "approve" });
  await vi.waitFor(() => expect(pushes().at(-1)).toMatchObject({ sessionId: id, status: "running", waitingCount: 1 }));
  const { items } = await client.request({ type: "GetSnapshot", sessionId: id });
  await call({ type: "DecideApproval", sessionId: id, approvalId: items.find(item => item.type === "approval")!.id, decision: "allowOnce" });
  await vi.waitFor(() => expect(pushes().at(-1)).toMatchObject({ status: "completed", waitingCount: 0 }));
  expect(driver.replies).toEqual(["allowOnce"]);
  expect((await list()).activities).toContainEqual(pushes().at(-1));

  const before = pushes().length;
  await call({ type: "SendTurn", sessionId: id, text: "burst" });
  await vi.waitFor(() => expect(pushes().length > before && pushes().at(-1)!.status).toBe("completed"), 20_000);
  expect(pushes().length - before).toBeLessThanOrEqual(2);
  expect(pushes().map(a => a.sessionId)).not.toContain(idle);

  await list({ subscribe: false });
  const stopped = pushes().length;
  await call({ type: "SendTurn", sessionId: id, text: "hi" });
  await vi.waitFor(async () => expect((await list()).activities!.find(a => a.sessionId === id)!.status).toBe("completed"));
  expect(pushes()).toHaveLength(stopped);
}, 30_000);

it("取列表和发出响应之间的变化不漏，且排在响应之后", async () => {
  const { files, create } = await launch();
  const { id } = await create();
  const { frames, list, pushes } = await phone(files.socket);
  const { activities, listSessions } = Store.prototype;
  // 读完列表后开始一轮，算完摘要后又结束。
  vi.spyOn(Store.prototype, "listSessions").mockImplementationOnce(function (this: Store, ...args) {
    const sessions = listSessions.apply(this, args);
    start(this, id, turnId, this.lastRun(id).id);
    return sessions;
  });
  vi.spyOn(Store.prototype, "activities").mockImplementationOnce(function (this: Store, ids) {
    const summaries = activities.call(this, ids);
    end(this, id, "completed");
    return summaries;
  });
  onTestFinished(() => { vi.restoreAllMocks(); });
  expect((await list({ subscribe: true })).activities).toMatchObject([{ sessionId: id, status: "running" }]);
  await vi.waitFor(() => expect(pushes()).toMatchObject([{ sessionId: id, status: "completed" }]));
  expect(frames.findIndex(f => f.type === "Response")).toBeLessThan(frames.findIndex(f => f.type === "ActivityUpdated"));
});

it("按需订阅不读正文也能知道委派、缓存状态和实时待办，重读列表不重放提示", async () => {
  const { store, put } = memory("a");
  const output = new PassThrough();
  const updates: Extract<Message, { type: "ActivityUpdated" }>[] = [];
  const streams = new Subscriptions({ output, send: frame => {
    if (frame.type === "ActivityUpdated") updates.push(frame);
    return true;
  } }, store);
  onTestFinished(() => { output.destroy(); });
  const begin = () => streams.watchList("sessions", true, true, undefined, true);
  begin();
  start(store, "a");
  store.commit("a", [{ type: "UsageUpdated", runId: "a:run", inputTokens: 5, outputTokens: 4, lastRequestAt: 42,
    request: { at: 42, inputTokens: 5, outputTokens: 4, model: "current" }, cacheTtlSeconds: 300 }]);
  const delegation = { type: "delegation", id: "d", turnId: "aturn", status: "pending", task: "x", notification: "none",
    delegation: { type: "Delegation", id: "d", rootSessionId: "a", parentSessionId: "a", depth: 1, deviceId: "test", runtimeId: "r", projectId: "work",
      state: "queued", revision: 0, permissionRequest: { harness: "pi", parentMode: "auto", requestedMode: "full-access" } } } satisfies SessionItem;
  put("a", delegation, "ItemAdded");
  const seq = store.highWater("a");
  begin();
  await new Promise(setImmediate);
  expect(updates).toMatchObject([{ activity: { delegating: true, waitingCount: 1, lastRequestAt: 42,
    cacheTtlSeconds: 300, requestModel: "current" }, notices: [{ seq, itemId: "d" }] }]);
  expect(store.activity("a")).not.toHaveProperty("delegating");
  expect(store.activity("a", true)).not.toHaveProperty("notices");
  put("a", { ...delegation, status: "cancelled", delegation: { ...delegation.delegation, state: "cancelled" } });
  end(store, "a", "completed");
  await new Promise(setImmediate);
  expect(updates.at(-1)?.activity.delegating).toBeUndefined();
  expect(updates.at(-1)?.notices).toEqual([{ seq: store.highWater("a") }]);
  store.commit("a", [{ type: "RunEnded", runId: "a:run", status: "completed" },
    { type: "RunStarted", run: { type: "Run", id: "next", sessionId: "a", runtimeId: "r", nativeSessionId: "other", status: "running" } }]);
  await new Promise(setImmediate);
  expect(updates.at(-1)?.activity.lastRequestAt).toBeUndefined();
  expect(updates.at(-1)?.notices).toBeUndefined();
});

it("背压期间每个会话只留最新值", async () => {
  const { store } = memory("a", "b");
  const output = new PassThrough({ highWaterMark: 1 });
  const sent: ActivitySummary[] = [];
  const streams = new Subscriptions({ output, send: message => {
    if (message.type === "ActivityUpdated") sent.push(message.activity);
    return output.write(JSON.stringify(message));
  } }, store);
  onTestFinished(() => { output.destroy(); });
  streams.watchList("sessions", true, true);
  output.write("full");
  expect(output.writableNeedDrain).toBe(true);
  for (const id of ["a", "b"]) start(store, id);
  end(store, "a", "failed");
  for (const turn of ["2", "3"]) {
    start(store, "a", turn);
    end(store, "a", "completed", turn);
  }
  await new Promise(setImmediate);
  expect(sent).toEqual([]);
  output.resume();
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(sent).toEqual([store.activity("a"), store.activity("b")]);
  expect(sent).toMatchObject([{ status: "completed" }, { status: "running" }]);
  streams.watchList("sessions", false);
  end(store, "b", "completed");
  await new Promise(setImmediate);
  expect(sent).toHaveLength(2);
});

it("未协商时列表和推送不变，MCP 连接协商不到", async () => {
  const { files, client, create } = await launch();
  const { id } = await create();
  const old = await phone(files.socket, { ...clientFeatures, readSync: false });
  const agent = await phone(files.socket, undefined, { sessionId: id });
  const current = await phone(files.socket);
  expect([current.features.readSync, old.features.readSync, agent.features.readSync]).toEqual([true, false, false]);
  await expect(old.call({ type: "UpdateSession", sessionId: id, readSeq: null })).rejects.toThrow("PeerUnsupported");
  expect([old, agent].map(c => c.features.sessionActivity)).toEqual([false, false]);
  const { sessions } = await current.list({ subscribe: true });
  expect(await old.list({ subscribe: true })).toEqual({ type: "ListSessionsResult", sessions });
  expect(await agent.list()).not.toHaveProperty("activities");
  expect(await client.request({ type: "ListSessions" })).not.toHaveProperty("activities");
  await old.call({ type: "UpdateSession", sessionId: id, title: "固定标题" });
  await vi.waitFor(() => expect(old.frames.at(-1)).toEqual({ type: "ListChanged", list: "sessions" }));
  const before = old.frames.length;
  await client.request({ type: "SendTurn", sessionId: id, text: "hi" });
  await vi.waitFor(() => expect(current.pushes().at(-1)).toMatchObject({ status: "completed" }));
  await old.list();
  expect(old.frames.slice(before).map(frame => frame.type)).toEqual(["Response"]);
});

it("归档的会话不在默认列表的摘要里，恢复运行后重新给出", async () => {
  const { files, create, driver } = await launch();
  const { id } = await create();
  const { id: other } = await create();
  const { frames, call, list, pushes } = await phone(files.socket);
  await call({ type: "UpdateSession", sessionId: id, archived: true });
  expect((await list({ subscribe: true })).activities!.map(a => a.sessionId)).toEqual([other]);
  expect((await list({ includeArchived: true })).activities!.map(a => a.sessionId)).toEqual([other, id]);
  await call({ type: "SendTurn", sessionId: id, text: "wait" });
  await driver.ready.promise;
  await vi.waitFor(() => expect(pushes().at(-1)).toMatchObject({ sessionId: id, status: "running" }));
  expect(frames).toContainEqual({ type: "ListChanged", list: "sessions" });
  expect((await list()).activities).toContainEqual(pushes().at(-1));
});
