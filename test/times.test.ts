import { join } from "node:path";
import { applyItemDelta, type Run, type Session, type SessionEvent, type SessionItem, type ToolItem, type Turn } from "@tenonade/protocol";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { Store } from "../src/storage/store.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore } from "./helpers.js";

let now = 0;
let session: Session;
let turn: Turn;
const run: Run = { type: "Run", id: "r", sessionId: "s", runtimeId: "runtime", nativeSessionId: "native", status: "running" };

beforeEach(() => {
  now = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => void vi.restoreAllMocks());
  session = { type: "Session", id: "s", projectId: "p", runtimeId: "runtime", kind: "main", readOnly: false, canDelegate: true, config: {} };
  turn = { type: "Turn", id: "t", runId: "r", text: "hello", status: "running", config: {} };
});

function open(path = ":memory:") {
  const store = new Store(path);
  onTestFinished(() => store.close());
  return store;
}

function begin(store: Store) {
  store.commit("s", [{ type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn }]);
}

const message = (status: "running" | "completed", text = ""): SessionItem => ({ type: "agentMessage", id: "m", turnId: "t", status, text });
const command: Omit<ToolItem, "status"> = { type: "tool", id: "tool", turnId: "t", kind: "execute", title: "run", command: "pwd",
  rawInput: null, content: [], locations: [], output: "" };

// 与客户端相同的折叠方式。
function fold(events: SessionEvent[]) {
  const items = new Map<string, SessionItem>();
  let updatedAt: number | undefined;
  for (const event of events) {
    if (event.type === "SessionCreated") updatedAt = event.session.updatedAt;
    if (event.type === "TurnStarted") updatedAt = event.turn.startedAt ?? updatedAt;
    if (event.type === "TurnEnded") updatedAt = event.endedAt ?? updatedAt;
    if ("item" in event) items.set(event.item.id, event.item);
    if (event.type === "ItemDelta") items.set(event.itemId, applyItemDelta(items.get(event.itemId)!, event));
  }
  return { items: [...items.values()], updatedAt };
}

it("条目记录起止时间，流式输出和改配置不推进会话的更新时间", () => {
  const store = open();
  begin(store);
  const stale = store.session("s");
  now = 2000;
  store.commit("s", [
    { type: "ItemAdded", item: { type: "userMessage", id: "u", turnId: "t", status: "completed", text: "hello" } },
    { type: "ItemAdded", item: message("running") }, { type: "ItemAdded", item: { ...command, status: "pending" } },
    { type: "ItemAdded", item: { type: "approval", id: "a", turnId: "t", parentItemId: "tool", status: "pending", prompt: "?", options: ["deny"] } },
  ]);
  now = 3000;
  store.commit("s", [{ type: "ItemDelta", itemId: "m", field: "text", delta: "hi" }]);
  expect(store.session("s")).toMatchObject({ createdAt: 1000, updatedAt: 1000 });
  store.commit("s", [
    { type: "ItemDelta", itemId: "m", field: "text", delta: "", endStatus: "completed" },
    { type: "ItemUpdated", item: { type: "approval", id: "a", turnId: "t", parentItemId: "tool", status: "answered", prompt: "?", options: ["deny"], decision: "deny" } },
  ]);
  now = 4000;
  store.commit("s", [{ type: "ItemUpdated", item: message("completed", "fixed") }, { type: "TurnEnded", turnId: "t", status: "completed" }]);
  const [user, reply, tool, approval] = store.snapshot("s").items;
  expect(user).toMatchObject({ startedAt: 2000 });
  expect(user).not.toHaveProperty("endedAt");
  expect(reply).toMatchObject({ text: "fixed", startedAt: 2000, endedAt: 3000 });
  expect(tool).toMatchObject({ status: "cancelled", startedAt: 2000, endedAt: 4000 });
  expect(approval).toMatchObject({ startedAt: 2000, endedAt: 3000 });
  expect(store.snapshot("s").entities.at(-1)).toMatchObject({ startedAt: 1000, endedAt: 4000 });

  now = 5000;
  store.commit("s", [{ type: "SessionUpdated", session: { ...stale, config: { modelId: "m" } } }]);
  expect(store.listSessions()).toMatchObject([{ createdAt: 1000, updatedAt: 4000, config: { modelId: "m" } }]);
  const cursor = store.highWater("s");
  store.commit("s", [{ type: "SessionUpdated", session: { ...stale, config: { modelId: "m" } } }]);
  expect(store.highWater("s")).toBe(cursor);
  expect(fold(store.events("s", 0, cursor))).toEqual({ items: store.snapshot("s").items, updatedAt: 4000 });
});

it("超过单帧的终稿分段后仍带结束时间，回放和投影一致", () => {
  const store = open();
  begin(store);
  const text = '行🦊\n"\\'.repeat(100_000);
  store.commit("s", [{ type: "ItemAdded", item: message("running", "wrong") }, { type: "ItemAdded", item: { ...command, status: "running" } },
    { type: "ItemDelta", itemId: "tool", field: "output", delta: text }]);
  now = 2000;
  store.commit("s", [{ type: "ItemUpdated", item: message("completed", text) },
    { type: "ItemUpdated", item: { ...command, status: "completed", output: text, exitCode: 0 } },
    { type: "ItemAdded", item: { ...message("completed", text), id: "once" } }]);
  const { items } = fold(store.events("s", 0, store.highWater("s")));
  expect(items.map(({ id, status, startedAt, endedAt }) => ({ id, status, startedAt, endedAt }))).toEqual([
    { id: "m", status: "completed", startedAt: 1000, endedAt: 2000 }, { id: "tool", status: "completed", startedAt: 1000, endedAt: 2000 },
    { id: "once", status: "completed", startedAt: 2000, endedAt: undefined },
  ]);
  for (const item of items) expect(store.item("s", item.id)).toEqual(item);
});

it("异常退出后的重启时间不算结束时间，已有时间在重开后保留", () => {
  const path = join(tempHome(), "times.db");
  const first = new Store(path);
  begin(first);
  first.commit("s", [{ type: "ItemAdded", item: message("running") }]);
  first.close();
  now = 9000;
  const store = open(path);
  store.recover();
  expect(store.session("s")).toMatchObject({ createdAt: 1000, updatedAt: 1000 });
  const { entities, items } = store.snapshot("s");
  expect(entities.at(-1)).toMatchObject({ status: "failed", startedAt: 1000 });
  expect(items[0]).toMatchObject({ status: "cancelled", startedAt: 1000 });
  for (const value of [entities.at(-1), ...items]) expect(value).not.toHaveProperty("endedAt");
});

it("命令结果带创建和开始时间，委派续聊时清除结束时间，回执送达不改它", async () => {
  const { call, create, store } = testCore(new FakeRuntime());
  const parent = await create();
  expect(parent).toMatchObject({ createdAt: 1000, updatedAt: 1000 });
  const runtimeId = parent.runtimeId;
  const result = await call({ type: "Delegate", sessionId: parent.id, delegationId: "d", targetRuntimeId: runtimeId, task: "one",
    canDelegate: false, notification: "after_turn" });
  if (result.type !== "Delegation") throw new Error("Expected delegation");
  const child = result.childSessionId!;
  const card = () => {
    const item = store.snapshot(parent.id).items[0]!;
    if (item.type !== "delegation") throw new Error("Expected card");
    return item;
  };
  await vi.waitFor(() => expect(card().receipt?.deliveredToTurnId).toBeDefined());
  expect(card()).toMatchObject({ startedAt: 1000, endedAt: 1000 });
  await vi.waitFor(() => expect(store.snapshot(parent.id).entities.at(-1)).toMatchObject({ status: "completed" }));

  now = 2000;
  const turn = await call({ type: "SendTurn", sessionId: child, text: "wait" });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  expect(turn.startedAt).toBe(2000);
  expect(card()).toMatchObject({ status: "running", startedAt: 1000 });
  expect(card()).not.toHaveProperty("endedAt");
  now = 3000;
  await call({ type: "SteerTurn", sessionId: child, turnId: turn.id, text: "go" });
  await vi.waitFor(() => expect(card().receipt).toMatchObject({ revision: 2, deliveredToTurnId: expect.any(String) }));
  expect(card()).toMatchObject({ startedAt: 1000, endedAt: 3000 });
  expect(store.session(child)).toMatchObject({ createdAt: 1000, updatedAt: 3000 });
});
