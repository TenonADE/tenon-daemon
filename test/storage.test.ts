import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Run, Session, Turn } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Store } from "../src/storage/store.js";
import { request, tempHome } from "./helpers.js";

const session: Session = { type: "Session", id: "s", projectId: "project", runtimeId: "runtime" };
const run: Run = { type: "Run", id: "r", sessionId: "s", runtimeId: "runtime", nativeSessionId: "native" };
const turn: Turn = { type: "Turn", id: "t", runId: "r", text: "hello" };
const receipt = {
  request: request({ type: "CreateSession", runtimeId: "runtime", projectId: "project" }),
  result: session,
};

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

it("WAL 文件重开后保留回执，异常中断只补一次终态并关闭未决审批", () => {
  const path = join(tempHome(), "test.db");
  const first = new Store(path);
  first.commit(session.id, [
    { type: "SessionCreated", session }, { type: "RunStarted", run }, { type: "TurnStarted", turn },
    { type: "ApprovalRequested", approvalId: "a", turnId: turn.id, prompt: "Read?" },
  ], receipt);
  first.close();
  const next = new Store(path);
  onTestFinished(() => next.close());
  next.recover();
  next.recover();
  expect(next.receipt(receipt.request)).toEqual(session);
  const snapshot = next.snapshot(session.id);
  expect(snapshot.entities).toEqual([session, run, turn]);
  expect(snapshot.cursor).toBe(6);
  expect(snapshot.events.slice(-2)).toMatchObject([
    { type: "TurnEnded", status: "failed" }, { type: "RunEnded", status: "failed" },
  ]);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
    expect(db.prepare("SELECT closed, reply FROM approvals WHERE id='a'").get()).toMatchObject({
      closed: 1, reply: null,
    });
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
