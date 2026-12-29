import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applyItemDelta, type ItemDelta, type SessionItem, type Run, type Session, type Turn } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Timeline } from "../src/core/timeline.js";
import { encodeFrame, maxFrameBytes } from "../src/wire.js";
import { Store } from "../src/storage/store.js";
import { request, tempHome, untimed } from "./helpers.js";

const session: Session = { type: "Session", id: "s", projectId: "project", runtimeId: "runtime", kind: "main", readOnly: false, canDelegate: true, config: {} };
const run: Run = { type: "Run", id: "r", sessionId: "s", runtimeId: "runtime", nativeSessionId: "native", status: "running" };
const turn: Turn = { type: "Turn", id: "t", runId: "r", text: "hello", status: "running", config: {} };
const receipt = {
  request: request({ type: "CreateSession", runtimeId: "runtime", projectId: "project" }),
  result: session,
};

it("重启清除后台状态，完整快照和首屏保留改名前的轮次结束序号", () => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  store.commit(session.id, [
    { type: "SessionCreated", session: { ...session } }, { type: "RunStarted", run },
    { type: "TurnStarted", turn: { ...turn } }, { type: "TurnEnded", turnId: turn.id, status: "completed" },
    { type: "SessionUpdated", session: { ...session, background: true, title: "new",
      backgroundTasks: [{ id: "a", name: "build", startedAt: 1, kind: "command", stoppable: true }] } },
  ]);
  expect(store.snapshot(session.id).lastTurnEndedSeq).toBe(4);
  store.recover();
  expect(store.session(session.id).background).toBeUndefined();
  expect(store.session(session.id).backgroundTasks).toBeUndefined();
  expect(store.events(session.id, 5, store.highWater(session.id))).toContainEqual(expect.objectContaining({ type: "SessionUpdated" }));
  for (const snapshot of [store.snapshot(session.id), store.snapshotPage(session.id, 1)]) {
    expect(snapshot.cursor).toBeGreaterThan(4);
    expect(snapshot.lastTurnEndedSeq).toBe(4);
  }
});

it("最后一步失败回滚事件和投影，不留回执或通知，重试不重复发布", () => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const notify = vi.fn();
  store.subscribe(session.id, notify);
  expect(() => store.commit(session.id, [
    { type: "SessionCreated", session }, { type: "TurnStarted", turn },
  ], receipt)).toThrow();
  expect(store.listSessions()).toEqual([]);
  expect(store.receipt(receipt.request)).toBeUndefined();
  expect(store.highWater(session.id)).toBe(0);
  expect(notify).not.toHaveBeenCalled();

  store.commit(session.id, [{ type: "SessionCreated", session }, { type: "RunStarted", run }], receipt);
  expect(store.commit(session.id, [{ type: "SessionCreated", session }], receipt)).toEqual(session);
  expect(notify).toHaveBeenCalledExactlyOnceWith(2);
  expect(store.events(session.id, 1, 2)).toEqual([{ type: "RunStarted", run, sessionId: "s", seq: 2 }]);
});

it("重启正常关闭空闲 Run，不给已完成的轮次加错误卡", () => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  store.commit(session.id, [
    { type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn },
    { type: "TurnEnded", turnId: turn.id, status: "completed" },
  ]);
  store.recover();
  expect(store.snapshot(session.id).items).toEqual([]);
  expect(store.events(session.id, 4, 5)).toEqual([{ type: "RunEnded", sessionId: session.id, seq: 5, runId: run.id, status: "completed" }]);
});

it("WAL 文件重开后保留回执，异常中断只补一次终态并关闭未决审批", () => {
  const path = join(tempHome(), "test.db");
  const first = new Store(path);
  // 让创建和轮次开始稳定落在不同毫秒。
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => ++now);
  onTestFinished(() => { clock.mockRestore(); });
  first.commit(session.id, [
    { type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn },
    { type: "ItemAdded", item: { type: "tool", id: "tool", turnId: turn.id, kind: "read", status: "pending",
      title: "Read", rawInput: null, content: [], locations: [] } },
    { type: "ItemAdded", item: { type: "approval", id: "a", turnId: turn.id, prompt: "Read?",
      status: "pending", parentItemId: "tool", options: ["allowOnce", "deny"] } },
  ], receipt);
  first.close();
  const next = new Store(path);
  onTestFinished(() => next.close());
  next.recover();
  next.recover();
  // 创建回执保持创建时刻，投影的最后一次活动是 TurnStarted。恢复不刷新活动时间。
  expect(session.updatedAt).toBe(session.createdAt);
  expect(turn.startedAt).toBeGreaterThan(session.createdAt!);
  expect(next.receipt(receipt.request)).toEqual(session);
  const snapshot = next.snapshot(session.id);
  expect(snapshot.entities).toMatchObject([
    { ...session, updatedAt: turn.startedAt }, { status: "failed" }, { status: "failed", startedAt: turn.startedAt },
  ]);
  expect(snapshot.cursor).toBe(10);
  expect(snapshot.items).toMatchObject([{ status: "cancelled" }, { status: "expired" }, { type: "error" }]);
  expect(next.events(session.id, 8, 10)).toMatchObject([
    { type: "TurnEnded", status: "failed" }, { type: "RunEnded", status: "failed" },
  ]);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
    expect(db.prepare("SELECT status FROM items WHERE id='a'").get()).toMatchObject({ status: "expired" });
  } finally {
    db.close();
  }
});

it("拒绝覆盖更新版本的数据库", () => {
  const path = join(tempHome(), "future.db");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA user_version = 999");
  db.close();
  expect(() => new Store(path)).toThrow("Unsupported database version");
});

it("超长任务、结果、命令输出和更正终稿完整回放，终态只占一帧", () => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const text = '行🦊\n"\\'.repeat(100_000);
  const initial = { id: "child", type: "subagent", turnId: turn.id, childSessionId: "s-child",
    status: "running", task: text } as const;
  const command = { id: "exec", type: "tool", turnId: turn.id, title: "run", kind: "execute",
    command: "pwd", locations: [], content: [], rawInput: null, status: "running", output: "" } as const;
  store.commit(session.id, [
    { type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn },
    { type: "ItemAdded", item: initial },
    { type: "ItemUpdated", item: { ...initial, result: text, status: "completed" } },
    { type: "ItemAdded", item: { ...command, content: [], locations: [] } },
    { type: "ItemDelta", field: "output", itemId: command.id, delta: text },
    { type: "ItemUpdated", item: { ...command, content: [], locations: [], output: text, exitCode: 0, status: "completed" } },
    { type: "ItemAdded", item: { id: "m", turnId: turn.id, type: "agentMessage", status: "running", text: "wrong" } },
    { type: "ItemUpdated", item: { id: "m", turnId: turn.id, type: "agentMessage", status: "completed", text } },
  ]);
  const replay = new Map<string, SessionItem>();
  const terminal: ItemDelta[] = [];
  for (const event of store.events(session.id, 0, store.highWater(session.id))) {
    expect(Buffer.byteLength(encodeFrame({ type: "StreamData", streamId: "x".repeat(36), event }))).toBeLessThanOrEqual(1048576);
    if ("item" in event) replay.set(event.item.id, event.item);
    if (event.type === "ItemDelta") {
      expect(event.delta.isWellFormed()).toBe(true);
      replay.set(event.itemId, applyItemDelta(replay.get(event.itemId)!, event));
      if (event.endStatus) terminal.push(event);
    }
  }
  expect(terminal).toMatchObject([
    { field: "result", endStatus: "completed" }, { field: "output", exitCode: 0, endStatus: "completed" },
    { field: "text", endStatus: "completed" },
  ]);
  expect(untimed(replay.get("child"))).toEqual({ ...initial, result: text, status: "completed" });
  expect(untimed(replay.get("exec"))).toEqual({ ...command, status: "completed", output: text, exitCode: 0 });
  expect(replay.get("m")).toMatchObject({ status: "completed", text });
  for (const [id, item] of replay) expect(store.item(session.id, id)).toEqual(item);
}, 15_000);

it("运行中的快照可直接接后续增量，不接受跨条目或跨轮更新", () => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const item = { id: "m", type: "agentMessage", turnId: turn.id, status: "running", text: "" } as const;
  store.commit(session.id, [
    { type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn },
    { type: "ItemAdded", item },
    { type: "ItemDelta", field: "text", itemId: item.id, delta: "partial" },
    { type: "UsageUpdated", runId: run.id, inputTokens: 10, outputTokens: 2, contextUsedTokens: 8 },
    { type: "UsageUpdated", runId: run.id, inputTokens: 12, outputTokens: 4, contextUsedTokens: 3 },
  ]);
  const snapshot = store.snapshot(session.id);
  expect(untimed(snapshot.items)).toEqual([{ ...item, text: "partial" }]);
  expect(snapshot).not.toHaveProperty("delegations");
  expect(snapshot.usage).toMatchObject({ contextUsedTokens: 3, inputTokens: 12 });
  expect(() => store.commit(session.id, [{ type: "ItemUpdated", item: { ...item, turnId: "another" } }])).toThrow();
  expect(() => store.commit(session.id, [{ type: "ItemDelta", itemId: "m", field: "output", delta: "wrong" }])).toThrow();
  expect(store.highWater(session.id)).toBe(snapshot.cursor);
});

it.each([
  { task: "work", result: undefined, reason: "Original subtask result", childStatus: "failed" },
  { task: "", result: undefined, reason: "Original subtask text and result", childStatus: "failed" },
  { task: "", result: "x".repeat(maxFrameBytes), reason: "result too long", childStatus: "completed" },
])("原生完成通知没有可写入卡片的终稿时说明原因（$reason，任务『$task』）", ({ task, result, reason, childStatus }) => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  store.commit(session.id, [{ type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn }]);
  const timeline = new Timeline(store, run, turn, new AbortController().signal, new Set());
  timeline.accept({ type: "ChildStarted", id: "child", task }, () => {});
  timeline.accept({ type: "ChildEnded", id: "child", status: "completed", result }, () => {});
  const card = store.snapshot(session.id).items.find(item => item.type === "subagent")!;
  expect(card).toMatchObject({ task, status: "failed", reason: expect.stringContaining(reason) });
  expect(card).not.toHaveProperty("result");
  expect(store.snapshot(card.childSessionId).entities.slice(1)).toMatchObject([{ status: childStatus }, { status: childStatus }]);
});

it("任务原文缺失时立即发运行卡，重启后清除临时标记且不重建", () => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  store.commit(session.id, [{ type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn }]);
  const timeline = new Timeline(store, run, turn, new AbortController().signal, new Set());
  timeline.accept({ type: "ChildStarted", id: "child", agentName: "audit" }, () => {});
  const [card] = store.snapshot(session.id).items;
  expect(card).toMatchObject({ status: "running", taskPending: true, agentName: "audit" });
  store.recover();
  const cards = store.snapshot(session.id).items;
  expect(cards.filter(item => item.type === "subagent")).toMatchObject([{ id: card!.id, status: "failed", task: "" }]);
  expect(cards[0]).not.toHaveProperty("taskPending");
});

it("原生子任务尚未回读出原文时中断，恢复父卡片与只读子会话的双向链接", () => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const child: Session = {
    ...session, id: "child", kind: "subagent", readOnly: true, canDelegate: false, parentSessionId: session.id, parentItemId: turn.id + ":child:native",
  };
  store.commit(session.id, [{ type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn }]);
  store.commit(child.id, [
    { type: "SessionCreated", session: child },
    { type: "RunStarted", run: { ...run, id: "cr", sessionId: child.id } },
    { type: "TurnStarted", turn: { ...turn, id: "ct", runId: "cr" } },
  ]);
  store.recover();
  store.recover();
  expect(store.snapshot(session.id).items.filter(item => item.type === "subagent")).toMatchObject([{
    id: child.parentItemId, status: "failed", task: "", childSessionId: child.id, reason: expect.stringContaining("original native subtask text"),
  }]);
  expect(store.snapshot(child.id).entities.at(-1)).toMatchObject({ status: "failed" });
});

it.each([1, 2, 3])("拒绝 v%i 旧数据库且保留文件，不在原地迁移会话", version => {
  const path = join(tempHome(), "v1.db");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA user_version = ${version}; CREATE TABLE proof (name TEXT); INSERT INTO proof VALUES ('preserved')`);
  db.close();
  expect(() => new Store(path)).toThrow("fresh TENON_HOME");
  const previous = new DatabaseSync(path, { readOnly: true });
  expect(previous.prepare("SELECT name FROM proof").get()?.name).toBe("preserved");
  previous.close();
});

it("父轮已完成时异常退出，重启把未取得终稿的原生后台卡片收尾一次", () => {
  const store = new Store(":memory:");
  onTestFinished(() => store.close());
  const id = turn.id + ":child:background";
  const child: Session = { ...session, id: "child", kind: "subagent", readOnly: true,
    canDelegate: false, parentSessionId: session.id, parentItemId: id };
  store.commit(session.id, [{ type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn }]);
  store.commit(child.id, [
    { type: "SessionCreated", session: child },
    { type: "RunStarted", run: { ...run, id: "cr", sessionId: child.id } },
    { type: "TurnStarted", turn: { ...turn, id: "ct", runId: "cr" } },
  ]);
  store.commit(session.id, [
    { type: "ItemAdded", item: { type: "subagent", id, turnId: turn.id, task: "task", childSessionId: child.id, status: "running" } },
    { type: "TurnEnded", turnId: turn.id, status: "completed" }, { type: "RunEnded", runId: run.id, status: "completed" },
  ]);
  expect(store.item(session.id, id)?.status).toBe("running");
  const cursor = store.highWater(session.id);
  store.recover();
  store.recover();
  expect(store.events(session.id, cursor, cursor + 5)).toMatchObject([{ type: "ItemUpdated", item: { id, status: "failed" } }]);
  expect(store.snapshot(child.id).entities.at(-1)).toMatchObject({ status: "failed" });
});

it("工作区 ID 唯一，远端来源和工作区随会话投影、日志和快照持久化", () => {
  const path = join(tempHome(), "workspace.db");
  const first = new Store(path);
  const workspace = { id: "w", projectId: session.projectId, path: "/work tree", baseCommit: "a".repeat(40),
    createdAt: "2026-12-21T00:00:00Z" };
  const child: Session = { ...session, workspaceId: workspace.id, delegatedFrom: {
    sessionId: session.id, delegationId: "d", deviceId: "source", peerId: "B".repeat(42) + "A",
  } };
  expect(first.getWorkspace("w")).toBeUndefined();
  first.createWorkspace(workspace);
  expect(() => first.createWorkspace({ ...workspace, path: "/other" })).toThrow();
  first.commit(child.id, [
    { type: "SessionCreated", session: child }, { type: "RunStarted", run }, { type: "TurnStarted", turn },
    { type: "UnattendedChanged", enabled: true }, { type: "SessionUpdated", session: { ...child, unattended: true } },
  ]);
  first.close();
  const next = new Store(path);
  onTestFinished(() => next.close());
  expect(next.getWorkspace("w")).toEqual(workspace);
  expect(next.events(child.id, 0, 1)[0]).toMatchObject({ session: child });
  // 开始轮次把 updatedAt 推到轮次起点，可能比创建晚 1 毫秒。
  const saved = { ...child, unattended: true, updatedAt: turn.startedAt };
  expect(next.session(child.id)).toEqual(saved);
  expect(next.listSessions()).toEqual([saved]);
  expect(next.snapshot(child.id).entities[0]).toEqual(saved);
});
