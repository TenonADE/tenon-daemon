import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import type { SubagentItem } from "@tenonade/protocol";
import { childHistory } from "../src/core/child-history.js";
import { createCodexDriver } from "../src/runtime/codex/index.js";
import { tempHome, testCore } from "./helpers.js";

it("老卡片回放核对所属父子关系和终稿，已改动的原生记录不能借用别轮时间", async () => {
  const home = tempHome();
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("CODEX_SQLITE_HOME", home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const thread = randomUUID();
  mkdirSync(join(home, "sessions"));
  const log = join(home, "sessions", "rollout-test-" + thread + ".jsonl");
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT, agent_path TEXT)");
  db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(thread, log, "/root/check_ui");
  db.close();
  writeFileSync(log, JSON.stringify({ type: "event_msg", payload: {
    type: "task_complete", duration_ms: 34567, last_agent_message: "OK",
  } }));
  const { core, store, runtime } = testCore(createCodexDriver());
  const card: SubagentItem = { type: "subagent", id: "t:child:" + thread, turnId: "t", task: "Check",
    childSessionId: "child", status: "completed", result: "OK" };
  const session = { type: "Session", id: "parent", kind: "main", config: {}, readOnly: false,
    canDelegate: true, projectId: "project", runtimeId: runtime.id } as const;
  store.commit("parent", [{ type: "SessionCreated", session }]);
  store.commit("child", [
    { type: "SessionCreated", session: { ...session, id: "child", kind: "subagent", readOnly: true, canDelegate: false,
      parentSessionId: "parent", parentItemId: card.id } },
    { type: "RunStarted", run: { type: "Run", id: "r", sessionId: "child", runtimeId: runtime.id, nativeSessionId: thread, status: "running" } },
    { type: "TurnStarted", turn: { type: "Turn", id: "tr", text: "Check", runId: "r", config: {}, status: "running" } },
    { type: "ItemAdded", item: { type: "tool", id: "read", kind: "read", turnId: "tr", title: "Read", status: "completed",
      content: [], locations: [], rawInput: null } },
  ]);
  const fill = (sessionId: string, item = card) => childHistory({ type: "StreamData", streamId: "stream",
    event: { type: "ItemAdded", sessionId, item, seq: 2 } }, core);
  const expected = { agentName: "check_ui", durationMs: 34567, toolCount: 1 };
  expect(fill("parent")).toMatchObject({ event: { item: expected } });
  expect(fill("parent", { ...card, result: "OTHER" })).not.toHaveProperty("event.item.durationMs");
  expect(fill("different")).not.toHaveProperty("event.item.agentName");
  const response = childHistory({ type: "Response", requestId: "r", result: { type: "Snapshot", sessionId: "parent",
    cursor: 1, entities: [], items: [card] } }, core);
  expect(response).toMatchObject({ result: { items: [expected] } });
  expect(card).not.toHaveProperty("toolCount");
});
