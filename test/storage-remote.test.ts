import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import type {
  AcceptRemoteDelegation, AttentionRef, CancelRemoteDelegation, Delegate, DelegationItem, RemoteReceipt,
  QuestionItem, Run, Session, Turn, WatchRemoteDelegation,
} from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import type { RemoteBinding } from "../src/storage/remote.js";
import { Store } from "../src/storage/store.js";
import { tempHome, untimed } from "./helpers.js";

const source = "B".repeat(42) + "A";
const target = "C".repeat(42) + "A";
const key = { parentSessionId: "parent", delegationId: "d" };
const base = { type: "Branch", value: "main", resolvedCommit: "a".repeat(40) } as const;
const request: AcceptRemoteDelegation = {
  type: "AcceptRemoteDelegation", key, base, projectId: "p", task: "task", canDelegate: false,
  targetRuntimeId: "r", notification: "after_turn", config: { planMode: false, permissionMode: "auto" },
  parentContext: { rootDeviceId: "A", rootSessionId: "parent", path: [{ sessionId: "parent", deviceId: "A" }],
    permissionMode: "full-access", unattended: false, canSteer: true },
};
const binding: RemoteBinding = { childSessionId: "child", workspaceId: "work", config: { permissionMode: "auto" },
  deviceId: "B", permissionMode: "auto", effectiveAccess: "collaborate" };
const command: Delegate = { type: "Delegate", sessionId: "parent", delegationId: "d", targetPeerId: target,
  targetRuntimeId: "r", task: "task", canDelegate: false, config: request.config };
const parent: Session = { type: "Session", id: "parent", runtimeId: "local", projectId: "local",
  readOnly: false, canDelegate: true, kind: "main", config: {} };
const child: Session = { ...parent, id: "child", runtimeId: "r", projectId: "p", workspaceId: "work",
  canDelegate: false, delegatedFrom: { sessionId: "parent", delegationId: "d", deviceId: "A", peerId: source } };
const run: Run = { type: "Run", id: "run", sessionId: "child", runtimeId: "r", nativeSessionId: "n", status: "running" };
const turn: Turn = { type: "Turn", id: "t", runId: "run", config: {}, status: "running", text: "task" };
const watch: WatchRemoteDelegation = { type: "WatchRemoteDelegation", key, afterRevision: 0, afterChangeSeq: 0 };
const cancel: CancelRemoteDelegation = { type: "CancelRemoteDelegation", key, cancelId: "stop" };
const ref: AttentionRef = { kind: "approval", status: "pending", itemId: "i", sessionId: "native", turnId: "t", deviceId: "B" };

function open(path = ":memory:") {
  const store = new Store(path);
  onTestFinished(() => store.close());
  return store;
}

function queue(store: Store, notification = request.notification) {
  store.commit(parent.id, [{ type: "SessionCreated", session: parent }]);
  const item: DelegationItem = { id: "card", type: "delegation", task: command.task, notification, status: "pending",
    delegation: { type: "Delegation", parentSessionId: "parent", id: "d", depth: 1, rootSessionId: "parent",
      parentDeviceId: "A", rootDeviceId: "A", state: "queued", projectId: "p", runtimeId: "r", deviceId: "B",
      targetPeerId: target, base, revision: 0 } };
  const original = notification === "after_turn" ? command : { ...command, notification };
  expect(store.remote.queue(original, { ...request, notification }, item).created).toBe(true);
  store.remote.updateOutbound(key, { state: "running", childSessionId: "child" }, 2);
  return item;
}

function start(store: Store, notification = request.notification) {
  store.remote.accept(source, { ...request, notification }, binding);
  store.commit(child.id, [
    { type: "SessionCreated", session: child }, { type: "RunStarted", run }, { type: "TurnStarted", turn },
  ]);
  store.remote.change(child.id, { state: "running" });
}

function receipts(store: Store) {
  return store.remote.replay(source, watch).events.filter(event => event.type === "RemoteReceipt");
}

it("两个独立连接同时登记时只有一个执行者，重开后复用胜出的工作区和继承值", async () => {
  const path = join(tempHome(), "race.db");
  new Store(path).close();
  // 两个线程都打开数据库后一起竞争写锁。Node 直接加载 TS 源码时补齐 NodeNext 的扩展名映射。
  const barrier = new SharedArrayBuffer(4);
  const results = await Promise.all(["one", "two"].map(id => new Promise<boolean>((resolve, reject) => {
    const worker = new Worker(`
      const { workerData, parentPort } = require("node:worker_threads");
      require("node:module").registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL?.endsWith(".ts") && specifier.startsWith(".")) specifier = specifier.replace(/\\.js$/, ".ts");
        return next(specifier, context);
      } });
      import("./src/storage/store.ts").then(({ Store }) => {
        const { path, source, request, binding, barrier } = workerData;
        const store = new Store(path);
        const ready = new Int32Array(barrier);
        if (!Atomics.add(ready, 0, 1)) Atomics.wait(ready, 0, 1, 3000);
        else Atomics.notify(ready, 0);
        const { created } = store.remote.accept(source, request, binding);
        store.close();
        parentPort.postMessage(created);
      });
    `, { eval: true, execArgv: ["--experimental-transform-types"],
      workerData: { barrier, path, source, request, binding: { ...binding, childSessionId: id, workspaceId: id } } });
    worker.once("message", resolve);
    worker.once("error", reject);
  })));
  expect(results.sort()).toEqual([false, true]);
  const { remote } = open(path);
  const record = remote.inbound(source, key)!;
  expect(record.workspaceId).toBe(record.delegation.childSessionId);
  expect(remote.accept(source, { ...request, fetch: false, config: { permissionMode: "auto", planMode: false } },
    { ...binding, config: {}, permissionMode: "full-access" })).toEqual({ created: false, record });
  expect(remote.replay(source, watch).events).toHaveLength(1);
  const db = new DatabaseSync(path);
  try {
    expect(() => db.exec(`INSERT INTO remote_delegations SELECT source_peer_id,parent_id,id,'other',payload
      FROM remote_delegations`)).toThrow("UNIQUE");
  } finally {
    db.close();
  }
}, 15000);

it("同键更改目标、项目、基线、拉取、任务、授权、配置、通知或父上下文均冲突，不同来源相互隔离", () => {
  const { remote } = open();
  remote.accept(source, request, binding);
  const changes: Partial<AcceptRemoteDelegation>[] = [
    { targetRuntimeId: "other" }, { projectId: "other" }, { base: { ...base, resolvedCommit: "b".repeat(40) } },
    { fetch: true }, { task: "other" }, { canDelegate: true }, { config: {} }, { notification: "none" },
    { parentContext: { ...request.parentContext, unattended: true } },
  ];
  for (const patch of changes) {
    expect(() => remote.accept(source, { ...request, ...patch }, binding))
      .toThrow(expect.objectContaining({ detail: expect.objectContaining({ code: "DelegationConflict" }) }));
  }
  expect(remote.inbound(target, key)).toBeUndefined();
  expect(remote.accept(target, { ...request, task: "other" }, { ...binding, childSessionId: "other", workspaceId: "w2" })
    .created).toBe(true);
  expect(remote.inbound(source, key)?.request).toEqual(request);
  expect(remote.replay(target, watch).events).toMatchObject([{ childSessionId: "other" }]);
  expect(remote.cancel(source, cancel)).toBe(true);
  expect(remote.cancel(source, cancel)).toBe(false);
  expect(remote.cancel(target, cancel)).toBe(true);
});

it("A 按原请求查重，重开保留 unknown、取消键与待办全量，重复取消不能命中新轮次", () => {
  const path = join(tempHome(), "out.db");
  const a = new Store(path);
  const item = queue(a);
  expect(a.remote.queue({ ...command, fetch: false }, request, item)).toMatchObject({ created: false,
    item: { delegation: { state: "running" } } });
  for (const patch of [{ targetPeerId: source }, { fetch: true }, { task: "other" }, { projectId: "new" }]) {
    expect(() => a.remote.queue({ ...command, ...patch }, request, item)).toThrow("different parameters");
  }
  expect(a.remote.requestCancel(cancel)).toBe(true);
  a.remote.updateOutbound(key, { pending: [ref] }, 3);
  a.remote.updateOutbound(key, { state: "unknown", reason: "disconnected" });
  a.close();
  const next = open(path);
  next.recover();
  next.recover();
  expect(next.work.unfinished()).toEqual([]);
  expect(next.remote.outboundKeys(target)).toEqual([key]);
  expect(next.remote.outboundKeys(source)).toEqual([]);
  expect(next.remote.outbound(key)).toMatchObject({ peerId: target, request, pendingCancels: ["stop"], changeSeq: 3,
    item: { pending: [ref], delegation: { state: "unknown", cancelPending: true, childSessionId: "child" } } });
  expect(next.remote.requestCancel(cancel)).toBe(false);
  expect(next.remote.updateOutbound(key, { pending: [] }, 3)).toBe(false);
  expect(next.remote.confirmCancel(cancel)).toBe(true);
  next.remote.updateOutbound(key, { state: "running", pending: [] }, 4);
  expect(next.remote.requestCancel(cancel)).toBe(false);
  expect(next.remote.outbound(key)).toMatchObject({ pendingCancels: [], changeSeq: 4,
    item: { pending: [], delegation: { state: "running", cancelPending: false } } });
});

it("异步回答等待回执时不再提醒远端上级作答", () => {
  const store = open();
  start(store);
  const question: QuestionItem = { type: "question", id: "q", parentItemId: "tool", turnId: turn.id, status: "pending",
    prompt: "Which?", options: [], allowFreeText: true, multiSelect: false, secret: false };
  store.commit(child.id, [
    { type: "ItemAdded", item: { type: "tool", id: "tool", turnId: turn.id, kind: "other", title: "ask",
      status: "running", rawInput: null, locations: [], content: [] } },
    { type: "ItemAdded", item: question },
  ]);
  expect(store.remote.byChild(child.id)?.pending).toMatchObject([{ itemId: "q" }]);
  store.commit(child.id, [{ type: "ItemUpdated", item: { ...question, submission: { answer: { selected: [], text: "yes" } } } }]);
  expect(store.remote.byChild(child.id)?.pending).toEqual([]);
});

it("B 事务尾部失败时 TurnEnded、回执、变化和通知共同回滚，崩溃恢复只结算一次", () => {
  const path = join(tempHome(), "in.db");
  const b = new Store(path);
  start(b);
  const notify = vi.fn();
  b.subscribe(child.id, notify);
  const before = b.snapshot(child.id);
  expect(() => b.commitBatch([{ sessionId: child.id, drafts: [
    { type: "TurnEnded", turnId: turn.id, status: "completed" },
  ] }], undefined, () => {
    expect(b.remote.byChild(child.id)?.delegation.revision).toBe(1);
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(notify).not.toHaveBeenCalled();
  expect(b.snapshot(child.id)).toEqual(before);
  expect(b.remote.byChild(child.id)).toMatchObject({ changeSeq: 2, delegation: { revision: 0 } });
  expect(receipts(b)).toEqual([]);
  expect(b.remote.cancel(source, cancel)).toBe(true);
  b.close();

  const next = open(path);
  next.recover();
  next.recover();
  expect(next.events(child.id, 0, 10).filter(event => event.type === "TurnEnded")).toHaveLength(1);
  expect(receipts(next)).toMatchObject([{ changeSeq: 3, revision: 1, turnId: "t",
    receipt: { status: "failed", reason: "Daemon interrupted" } }]);
  expect(next.remote.cancel(source, cancel)).toBe(false);
  expect(next.remote.accept(source, request, binding)).toMatchObject({ created: false, record: { changeSeq: 3 } });
});

it("A 末步失败不推进水位，分片按序恢复，重传从首片开始，不向会话写半份正文", () => {
  const path = join(tempHome(), "parts.db");
  const a = new Store(path);
  queue(a);
  const first: RemoteReceipt = { type: "RemoteReceipt", key, revision: 1, turnId: "t", changeSeq: 3,
    receipt: { revision: 1, turnId: "t", status: "completed", text: "start", partial: true } };
  const delta = (seq: number, text: string, end = false): RemoteReceipt => ({
    ...first, receipt: undefined, delta: { type: "ItemDelta", sessionId: "parent", itemId: "d", seq,
      field: "result", delta: text, endStatus: end ? "completed" : undefined },
  });
  const cursor = a.highWater(parent.id);
  expect(() => a.remote.receive(source, first)).toThrow("Unknown remote delegation");
  expect(a.remote.receive(target, first)).toBeUndefined();
  expect(() => a.remote.updateOutbound(key, { pending: [] }, 4)).toThrow("Incomplete remote receipt");
  expect(() => a.remote.receive(target, delta(2, "wrong"))).toThrow();
  expect(a.remote.receive(target, delta(1, "old"))).toBeUndefined();
  expect(a.highWater(parent.id)).toBe(cursor);
  a.close();

  const next = open(path);
  expect(next.remote.outbound(key)).toMatchObject({ revision: 0, changeSeq: 2,
    partial: { nextSeq: 2, receipt: { text: "startold" } } });
  expect(next.work.next(parent.id, false)).toBeUndefined();
  next.remote.receive(target, first);
  const db = new DatabaseSync(path);
  db.exec(`CREATE TRIGGER stop_receipt BEFORE INSERT ON remote_received BEGIN SELECT RAISE(ABORT,'rollback'); END`);
  const last = delta(1, " 完成", true);
  try {
    expect(() => next.remote.receive(target, last)).toThrow("rollback");
    expect(next.highWater(parent.id)).toBe(cursor);
    expect(next.remote.outbound(key)).toMatchObject({ revision: 0, changeSeq: 2, partial: first });
    expect(next.work.next(parent.id, false)).toBeUndefined();
    db.exec("DROP TRIGGER stop_receipt");
  } finally {
    db.close();
  }
  const ack = next.remote.receive(target, last);
  expect(ack).toEqual({ type: "AckRemoteReceipt", key, revision: 1, turnId: "t" });
  expect(next.remote.outbound(key)).toMatchObject({ revision: 1, changeSeq: 3, partial: undefined,
    item: { receipt: { text: "start 完成" } } });
  expect(next.remote.receive(target, first)).toBeUndefined();
  expect(next.remote.receive(target, last)).toEqual(ack);
  expect(next.highWater(parent.id)).toBe(cursor + 1);
});

it("准备唤醒时取消了远端委派，整批撤回不能重新排入已取消的回执", () => {
  const a = open();
  queue(a);
  a.remote.receive(target, { type: "RemoteReceipt", key, revision: 1, turnId: "t", changeSeq: 3,
    receipt: { revision: 1, turnId: "t", status: "completed", text: "done" } });
  const notice = a.work.next(parent.id, false)!;
  a.remote.requestCancel(cancel);
  expect(() => a.work.acknowledge(parent.id, notice, "wake")).toThrow("no longer pending");
  a.work.reopen(parent.id, notice, "wake");
  expect(a.work.next(parent.id, false)).toBeUndefined();
});

it("跨两轮补推与 ACK 独立于变化水位和真实送达，旧 ACK 不覆盖新状态", () => {
  const a = open();
  const path = join(tempHome(), "ack.db");
  const b = new Store(path);
  queue(a);
  start(b);
  b.commit(child.id, [
    { type: "ItemAdded", item: { type: "agentMessage", status: "completed", text: " hello\n", turnId: "t", id: "msg" } },
    { type: "TurnEnded", turnId: "t", status: "completed" },
  ]);
  const first = receipts(b)[0]!;
  const ack = a.remote.receive(target, first)!;
  const cursor = a.highWater(parent.id);
  b.close();

  const next = open(path);
  const replay = next.remote.replay(source, { ...watch, afterRevision: 1, afterChangeSeq: 3 });
  expect(replay.events).toEqual([first]);
  expect(a.remote.receive(target, first)).toEqual(ack);
  expect(() => a.remote.receive(target, { ...first, turnId: "other", receipt: { ...first.receipt!, turnId: "other" } }))
    .toThrow("Receipt changed");
  expect(a.highWater(parent.id)).toBe(cursor);
  next.remote.change(child.id, { state: "running" });
  next.commitBatch([{ sessionId: child.id, remoteResult: { text: "second", permissionMode: "approval-required" },
    drafts: [{ type: "TurnStarted", turn: { ...turn, id: "t2" } },
      { type: "TurnEnded", turnId: "t2", status: "completed" }] }]);
  const second = receipts(next)[1]!;
  expect(second).toMatchObject({ revision: 2, changeSeq: 5, receipt: { text: "second", permissionMode: "approval-required" } });
  expect(() => next.remote.acknowledge(source, { ...ack, turnId: "t2" })).toThrow("Unknown receipt");
  expect(next.remote.acknowledge(source, ack)).toBe(true);
  expect(next.remote.acknowledge(source, ack)).toBe(false);
  a.remote.markAcked(ack);
  expect(a.remote.delivery(key, 1)).toMatchObject({ acked: true, deliveredToTurnId: undefined });
  expect(next.remote.byChild(child.id)?.delegation.state).toBe("reported");
  const other = open();
  queue(other);
  expect(() => other.remote.receive(target, second)).toThrow("Missing remote receipt");
  a.remote.updateOutbound(key, { state: "running" }, 4);
  const ack2 = a.remote.receive(target, second)!;
  expect(next.remote.acknowledge(source, ack2)).toBe(true);
  expect(next.remote.replay(source, { ...watch, afterRevision: 2, afterChangeSeq: 6 }).events).toEqual([]);
  expect(next.remote.replay(source, { ...watch, afterRevision: 1, afterChangeSeq: 6 }).events).toEqual([second]);
  expect(next.remote.replay(source, { ...watch, afterChangeSeq: undefined, afterRevision: 2 }).events)
    .toMatchObject([{ state: "completed", revision: 2, pending: [] }]);
  const notice = a.work.next(parent.id, false)!;
  expect(notice.receipt.text).toBe(" hello\n");
  a.work.acknowledge(parent.id, notice, "parent-turn");
  expect(a.remote.delivery(key, 1)).toMatchObject({ acked: true, deliveredToTurnId: "parent-turn" });
  expect(a.remote.receive(target, first)).toEqual(ack);
  expect(a.work.next(parent.id, false)?.receipt).toEqual(second.receipt);
  expect(a.remote.outbound(key)?.item.receipt).toEqual(second.receipt);
  expect(a.remote.outboundKeys()).toEqual([key]);
  expect(untimed(a.listSessions())).toEqual([untimed(parent)]);
});

it("none 只保留回执元数据，待办和树变化在同一 revision 下有独立序号", () => {
  const a = open();
  const b = open();
  queue(a, "none");
  start(b, "none");
  const pending = b.remote.change(child.id, { state: "awaiting_input", pending: [ref] });
  const tree = b.remote.treeChanged(child.id);
  const clear = b.remote.change(child.id, { state: "running", pending: [] });
  expect(b.remote.replay(source, { ...watch, afterChangeSeq: 2 }).events).toEqual([pending, tree, clear]);
  a.remote.updateOutbound(key, pending, pending.changeSeq);
  expect(a.remote.outbound(key)?.item.pending).toEqual([ref]);
  a.remote.updateOutbound(key, clear, clear.changeSeq);
  expect(a.remote.outbound(key)?.item.pending).toEqual([]);
  b.commitBatch([{ sessionId: child.id, remoteResult: { text: "private" },
    drafts: [{ type: "TurnEnded", turnId: "t", status: "completed" }] }]);
  const frame = receipts(b)[0]!;
  expect(frame).toEqual({ type: "RemoteReceipt", key, revision: 1, changeSeq: 6, turnId: "t" });
  const ack = a.remote.receive(target, frame)!;
  expect(b.remote.acknowledge(source, ack)).toBe(true);
  expect(a.remote.outbound(key)?.item.receipt).toBeUndefined();
  expect(a.work.next(parent.id, false)).toBeUndefined();
});

it("先登记再创建工作区时只允许绑定匹配项目和固定提交的工作区一次", () => {
  const b = open();
  const { remote } = b;
  expect(() => remote.accept(source, { ...request, base: { type: "Branch", value: "main" } }, binding)).toThrow();
  remote.accept(source, request, { ...binding, workspaceId: undefined });
  const workspace = { id: "work", projectId: "p", path: "/work", baseCommit: base.resolvedCommit, createdAt: "now" };
  b.createWorkspace({ ...workspace, id: "moved", baseCommit: "b".repeat(40) });
  b.createWorkspace({ ...workspace, id: "other", projectId: "other" });
  for (const id of ["missing", "moved", "other"]) {
    expect(() => remote.bindWorkspace(child.id, id)).toThrow("does not match");
  }
  b.createWorkspace(workspace);
  remote.bindWorkspace(child.id, "work");
  remote.bindWorkspace(child.id, "work");
  expect(() => remote.bindWorkspace(child.id, "other")).toThrow("already bound");
  const retry = remote.accept(source, request, { ...binding, workspaceId: "other" });
  expect(retry).toMatchObject({ created: false, record: { workspaceId: "work", changeSeq: 1 } });
});
