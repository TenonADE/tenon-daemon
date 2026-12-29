import { fork, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import { applyItemDelta, decodeEvent, type DelegationItem, type Session, type SessionEvent, type SessionItem } from "@tenonade/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createAgyDriver, createGrokDriver } from "../../src/runtime/acp/index.js";
import { createClaudeDriver } from "../../src/runtime/claude/index.js";
import { createCodexDriver } from "../../src/runtime/codex/index.js";
import { createPiDriver } from "../../src/runtime/pi/index.js";
import { Store } from "../../src/storage/store.js";
import { testCore, testProject, untimed } from "../helpers.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(), getSessionMessages: async () => [], getSubagentMessages: async () => [],
}));
afterEach(() => vi.resetAllMocks());

const fixtures = new URL("../fixtures/", import.meta.url);
const files = readdirSync(fixtures, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".ndjson")).sort();

function project(events: SessionEvent[]) {
  const items = new Map<string, SessionItem>();
  for (const [index, event] of events.entries()) {
    expect(event.seq).toBe(index + 1);
    expect(decodeEvent(event)).toEqual(event);
    if (event.type === "ItemAdded") {
      expect(items.has(event.item.id)).toBe(false);
      items.set(event.item.id, event.item);
    } else if (event.type === "ItemUpdated") {
      expect(items.get(event.item.id)?.type).toBe(event.item.type);
      items.set(event.item.id, event.item);
    } else if (event.type === "ItemDelta") {
      items.set(event.itemId, applyItemDelta(items.get(event.itemId)!, event));
    }
  }
  return [...items.values()];
}

// 协议按单会话提供样本。子会话出现待办时，存储层会沿委派键核对父卡片。
function seedParent(store: Store, child: Session, task: string) {
  if (!child.delegatedFrom || child.delegatedFrom.peerId) return;
  const { sessionId, delegationId } = child.delegatedFrom;
  const { projectId, runtimeId, canDelegate } = child;
  const parent: Session = { type: "Session", id: sessionId, projectId, runtimeId,
    kind: "main", readOnly: false, canDelegate: true, config: {} };
  const item: DelegationItem = { type: "delegation", id: "card", task, status: "running", notification: "after_turn",
    delegation: { type: "Delegation", id: delegationId, rootSessionId: sessionId, parentSessionId: sessionId,
      childSessionId: child.id, depth: 1, state: "running", deviceId: "local", runtimeId, projectId, revision: 0, canDelegate } };
  store.commitBatch([{ sessionId, drafts: [{ type: "SessionCreated", session: parent }, { type: "ItemAdded", item }] }],
    undefined, () => store.work.register({ type: "Delegate", sessionId, delegationId, targetRuntimeId: runtimeId, canDelegate, task }, item));
}

const samples = new URL("../../../protocol/fixtures/events/", import.meta.url);
it.each(readdirSync(samples).filter(path => path.endsWith(".ndjson")))("协议样本 %s 能按原顺序入库并还原投影", path => {
  const rows = untimed(readFileSync(new URL(path, samples), "utf8").trimEnd().split("\n").map(line => JSON.parse(line)));
  const store = new Store(":memory:");
  try {
    const id = rows[0].sessionId;
    const items = project(rows);
    seedParent(store, rows[0].session, rows.find(row => row.type === "TurnStarted").turn.text);
    for (const row of structuredClone(rows)) store.commit(id, [row]);
    const events = store.events(id, 0, rows.length + 5);
    // 失败样本可以只提供 TurnEnded，Store 会在它之前补写可重试的错误卡片。
    const end = rows.at(-2);
    if (end.status === "failed" && !items.some(item => item.type === "error" && item.turnId === end.turnId)) {
      const added = { type: "ItemAdded", sessionId: id, seq: end.seq, item: { type: "error", id: expect.any(String),
        turnId: end.turnId, status: "failed", message: end.reason, retryable: true } };
      expect(untimed(events)).toEqual([...rows.slice(0, -2), added, { ...end, seq: end.seq + 1 },
        { ...rows.at(-1), seq: end.seq + 2 }]);
    } else expect(untimed(events)).toEqual(rows);
    const snapshot = store.snapshot(id);
    expect(snapshot.items).toEqual(project(events));
    expect(snapshot.usage).toEqual(events.findLast(event => event.type === "UsageUpdated"));
    expect(untimed(snapshot.entities[0])).toEqual(rows.findLast(row => row.type === "SessionUpdated" || row.type === "SessionCreated").session);
    expect(snapshot.entities.at(-1)).toMatchObject({ status: rows.at(-2).status });
  } finally {
    store.close();
  }
});

function recording(file: string) {
  return readFileSync(new URL(file, fixtures), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
}

function claude(file: string) {
  const [, ...rows] = recording(file);
  vi.mocked(query).mockImplementation(({ prompt, options }) => {
    async function* messages() {
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      for await (const input of prompt) {
        const start = rows.shift();
        expect(input.message.content).toBe(start.frame.message.content);
        while (rows[0]?.type === "emit_inbound" && rows[0].label !== "getSubagentMessages") {
          const { frame, label } = rows.shift();
          if (label === "canUseTool") {
            const actual = await options!.canUseTool!(frame.name, frame.input, {
              ...frame.options, signal: new AbortController().signal,
            });
            expect(actual).toMatchObject(rows.shift().frame);
          } else yield { ...frame, session_id: options!.sessionId };
        }
      }
    }
    const iterator = messages();
    return {
      next: () => iterator.next(), return: () => iterator.return(), initializationResult: async () => ({ models: [] }),
    } as unknown as Query;
  });
  return createClaudeDriver();
}

function codex(file: string) {
  return createCodexDriver({
    launch: () => fork(new URL("../fixtures/codex-replay.mjs", import.meta.url), [fileURLToPath(new URL(file, fixtures))],
      { silent: true }) as ChildProcessWithoutNullStreams,
  });
}

function stdio(provider: string, file: string, projectPath: string, rows: ReturnType<typeof recording>) {
  const driver = provider === "pi" ? createPiDriver : provider === "agy" ? createAgyDriver : createGrokDriver;
  const starts = rows.flatMap((row, offset) => row.frame.method === "initialize" ? [{ offset, args: row.args }] : []);
  let next = 0;
  return driver(provider, (cwd, args) => {
    // 发现能力的临时进程只读第一份目录，不消耗重启、切换权限时的握手。
    const start = starts[cwd === projectPath ? next++ : 0];
    if (starts.length) expect(start).toBeDefined();
    if (start?.args) expect(args).toEqual(start.args);
    return fork(new URL("../fixtures/stdio-replay.mjs", import.meta.url),
      [fileURLToPath(new URL(file, fixtures)), String(start?.offset ?? 0)], { silent: true, cwd }) as ChildProcessWithoutNullStreams;
  });
}

it.each(files)("离线回放原生事件 %s", async file => {
  const [header, ...rows] = recording(file);
  const { provider, scenario, version } = header;
  expect(header.type).toBe("transcript_start");
  expect(version).toMatch(/^\d+\.\d+\.\d+/);
  const work = testProject();
  const driver = provider === "claude" ? claude(file) :
    provider === "codex" ? codex(file) : stdio(provider, file, work.path, rows);
  const db = scenario === "resume" ? join(work.path, "replay.db") : ":memory:";
  let context = testCore(driver, work, db);
  if (scenario === "auth-required") {
    await expect(context.create()).rejects.toMatchObject({ detail: { code: "RuntimeNotLoggedIn" } });
    expect(context.store.listSessions()).toEqual([]);
    return;
  }
  // agy 的这两份录制用的是编辑前询问，其余没有声明档位。
  const { id: sessionId } = await context.create(provider === "agy" && ["modes", "resume"].includes(scenario) ? { permissionMode: "approval-required" } : undefined);
  const prompts = rows.filter(row => row.type === "expect_outbound" &&
    ["prompt.offer", "turn/start", "thread/compact/start", "session/prompt", "prompt"].includes(row.label));
  expect(prompts.length).toBeGreaterThan(0);
  let count = 0;
  for (const [index, prompt] of prompts.entries()) {
    if (scenario === "resume" && index === 1) {
      await context.core.close();
      context = testCore(driver, work, db);
    }
    const { call, store } = context;
    const text = prompt.frame.message?.content ?? prompt.frame.params?.input?.[0].text ??
      prompt.frame.params?.prompt?.[0].text ?? prompt.frame.message ?? "/compact";
    const turn = await call({ type: "SendTurn", text, sessionId, config: prompt.config });
    if (turn.type !== "Turn") throw new Error("Expected Turn");
    if (prompt.config) expect(turn.config).toEqual(prompt.config);
    await vi.waitFor(async () => {
      const state = store.snapshot(sessionId);
      for (const item of state.items.filter(item => item.status === "pending")) {
        if (item.type === "approval") {
          if (scenario === "cancel") {
            await call({ type: "CancelTurn", sessionId, turnId: turn.id });
            continue;
          }
          const decision = count++ === 0 ? "allowOnce" : "deny";
          await call({ type: "DecideApproval", sessionId, approvalId: item.id, decision });
        }
        if (item.type === "question") {
          await call({ type: "AnswerQuestion", sessionId, questionId: item.id, answer: {
            selected: [item.options[0]!.id], text: "Green",
          } });
        }
      }
      expect(state.entities.find(entity => entity.id === turn.id)).toMatchObject({
        status: scenario === "cancel" ? "cancelled" : "completed",
      });
    }, { interval: 10, timeout: 3000 });
  }
  const { store } = context;
  const snapshot = store.snapshot(sessionId);
  const events = store.events(sessionId, 0, snapshot.cursor);
  const items = project(events);
  expect(snapshot.items).toEqual(items);
  expect(items.filter(item => item.status === "pending" || item.status === "running")).toHaveLength(0);
  expect(events.filter(event => event.type === "TurnEnded")).toHaveLength(prompts.length);
  expect(snapshot.usage).toBeDefined();
  switch (scenario) {
    case "streaming":
      expect(events.some(event => event.type === "ItemDelta" && event.delta)).toBe(true);
      expect(items.filter(item => item.type === "agentMessage")).toHaveLength(1);
      if (provider === "agy") {
        const message = items.find(item => item.type === "agentMessage")!;
        expect(message.text).toBe(Array.from({ length: 80 }, (_, i) => i + 1).join(" "));
        expect(events.filter(e => e.type === "ItemDelta" && e.itemId === message.id)).toHaveLength(10);
        expect(snapshot.usage).toMatchObject({ inputTokens: 15096, outputTokens: 955, contextLimitTokens: 1048576 });
      } else if (["claude", "codex"].includes(provider)) expect(snapshot.usage?.contextLimitTokens).toBeGreaterThan(0);
      else expect(items.find(item => item.type === "agentMessage")).toMatchObject({ text: "TENON_OK" });
      break;
    case "resume":
      expect(events.filter(e => e.type === "RunStarted").map(e => e.run.nativeSessionId)).toEqual(["native-id", "native-id"]);
      expect(items.filter(item => item.type === "agentMessage").map(item => item.text)).toEqual(["TENON_OK", "TENON_OK"]);
      break;
    case "auto":
      expect(context.runtime.capabilities).toMatchObject({
        permissionModes: ["approval-required", "auto-accept-edits", "auto", "full-access"], planMode: true,
      });
      expect(items.some(item => item.type === "approval")).toBe(false);
      expect(items.find(item => item.type === "tool")).toMatchObject({
        kind: "execute", command: "printf 'TENON_SAFE'", output: expect.stringContaining("TENON_SAFE"), exitCode: 0,
      });
      break;
    case "modes":
      expect(items.some(item => item.type === "approval" || item.type === "plan")).toBe(false);
      expect(items.filter(item => item.type === "tool")).toMatchObject([
        { kind: "edit", status: "completed", content: [{ type: "diff", path: "/workspace/project/edit.txt", newText: "OK" }] },
        { kind: "execute", status: "completed", exitCode: 0 },
      ]);
      break;
    case "cancel":
      expect(items.filter(item => item.type === "approval")).toMatchObject([{ status: "expired" }]);
      expect(events.at(-1)).toMatchObject({ type: "TurnEnded", status: "cancelled" });
      break;
    case "execute":
      expect(items.find(item => item.type === "tool" && item.kind === "execute")).toMatchObject({
        status: "completed", output: expect.stringContaining("tenon-output"),
      });
      if (provider === "claude") expect(items.some(item => item.type === "reasoning")).toBe(false);
      break;
    case "edit": {
      const diffs = items.flatMap(item => item.type === "tool" ? item.content.filter(block => block.type === "diff") : []);
      expect(diffs).toMatchObject([{ additions: 2, deletions: 2, truncated: false,
        hunks: [{ oldStart: 1, oldText: "RED\n", newText: "BLUE\n" }, { oldStart: 23, newStart: 23 }] }]);
      break;
    }
    case "approval":
      if (provider === "grok") {
        expect(count).toBe(1);
        expect(items.filter(item => item.type === "approval")).toMatchObject([{ decision: "allowOnce", status: "answered" }]);
        expect(items.some(item => item.type === "tool" && item.kind === "execute" && item.status === "completed")).toBe(true);
        break;
      }
      expect(count).toBe(2);
      expect(items.filter(item => item.type === "approval")).toMatchObject([
        { decision: "allowOnce", status: "answered" }, { decision: "deny", status: "answered" },
      ]);
      if (provider === "agy") expect(items.filter(item => item.type === "tool")).toMatchObject([
        { kind: "execute", status: "completed", exitCode: 0 },
        { kind: "execute", status: "failed", output: expect.stringContaining("user denied permission") },
      ]);
      break;
    case "question":
      expect(items.find(item => item.type === "question")).toMatchObject({
        status: "answered", answer: { selected: ["1"], text: "Green" },
      });
      break;
    case "plan-mode":
      expect(items.filter(item => item.type === "plan")).toMatchObject([{ status: "completed", text: expect.any(String) }]);
      expect(events.some(event => event.type === "ItemDelta")).toBe(true);
      break;
    case "plan":
      // 这两次录制的 CLI 没有提供旧版待办工具，普通消息或 shell 输出不能冒充结构化计划。
      expect(items.some(item => item.type === "plan")).toBe(false);
      if (provider === "claude") expect(items.some(item => item.type === "reasoning" && item.text)).toBe(true);
      break;
    case "subagent": {
      const card = items.find(item => item.type === "subagent")!;
      expect(card.result).toBe("RED");
      if (provider === "claude") expect(card).toMatchObject({ status: "completed", task: expect.stringContaining("sample.txt") });
      else expect(card).toMatchObject({ status: "completed", task: "", reason: expect.stringContaining("Original subtask text") });
      const child = store.snapshot(card.childSessionId);
      expect(child.entities[0]).toMatchObject({ parentSessionId: sessionId, parentItemId: card.id, readOnly: true });
      expect(child.items).toEqual(project(store.events(card.childSessionId, 0, child.cursor)));
      expect(child.items.some(item => item.type === "tool")).toBe(true);
      expect(card.toolCount).toBe(child.items.filter(item => item.type === "tool").length);
      if (provider === "codex") {
        expect(card).toMatchObject({ agentName: "first_line", durationMs: 10339 });
        const changes = events.flatMap(e => (e.type === "ItemAdded" || e.type === "ItemUpdated") && e.item.id === card.id ? [e.item] : []);
        expect(changes[0]).toMatchObject({ status: "running", taskPending: true, toolCount: 0 });
        expect(changes).toContainEqual(expect.objectContaining({ status: "running", toolCount: 1 }));
        expect(changes.at(-1)).not.toHaveProperty("taskPending");
        const stop = events.findIndex(e => e.type === "ItemUpdated" && e.item.id === card.id && e.item.status === "completed");
        const wait = events.findIndex(e => e.type === "ItemUpdated" && e.item.type === "tool" && e.item.title === "wait_agent");
        expect(stop).toBeGreaterThan(0);
        expect(wait).toBeGreaterThan(stop);
        expect(child.entities.slice(1)).toMatchObject([
          { type: "Run", status: "completed" }, { type: "Turn", status: "completed", text: "tenon:item:" + card.id },
        ]);
        expect(child.items.some(item => item.type === "reasoning")).toBe(true);
        expect(child.items.some(item => item.type === "userMessage" || item.type === "error")).toBe(false);
      }
      expect(items.filter(item => item.type === "tool").map(item => item.title)).toEqual(provider === "codex" ? ["wait_agent"] : []);
      break;
    }
    case "compaction":
      expect(items.filter(item => item.type === "compaction")).toMatchObject([{ status: "completed" }]);
      break;
    default: throw new Error("Unknown scenario");
  }
});
