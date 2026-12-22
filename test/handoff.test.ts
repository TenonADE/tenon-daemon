import { expect, it, vi } from "vitest";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { FakeRuntime } from "./fake-runtime.js";
import { testCore } from "./helpers.js";

async function fixture(sameAccount = false) {
  const driver = new FakeRuntime();
  const target = new FakeRuntime();
  driver.capabilities.sessionMcp = false;
  const f = testCore(driver);
  target.capabilities.sessionMcp = true;
  const start = vi.spyOn(target, "startSession");
  const resume = vi.spyOn(target, "resumeSession");
  const { id: sessionId } = await f.create();
  const previous = f.store.lastRun(sessionId);
  let toRuntimeId: string;
  if (sameAccount) {
    // 单机注册表的 ID 由设备、harness、账号确定，用另一个注册表模拟可访问同一原生记录的 Runtime。
    const other = new RuntimeRegistry("second");
    toRuntimeId = other.register(target).id;
    const local = f.registry.get.bind(f.registry);
    vi.spyOn(f.registry, "get").mockImplementation(id => id === toRuntimeId ? other.get(id) : local(id));
    target.started.push(previous.nativeSessionId);
  } else {
    Object.assign(target, { harness: "other" });
    toRuntimeId = f.registry.register(target).id;
  }
  const handoff = { type: "Handoff", sessionId, toRuntimeId } as const;
  const send = async (text: string) => {
    const turn = await f.call({ type: "SendTurn", sessionId, text });
    if (turn.type !== "Turn") throw new Error("Missing turn");
    await vi.waitFor(() => {
      const last = f.store.events(sessionId, f.store.highWater(sessionId) - 1, f.store.highWater(sessionId))[0]!;
      expect(last).toMatchObject({ type: "TurnEnded", turnId: turn.id, status: "completed" });
    });
  };
  return { ...f, driver, target, start, resume, sessionId, previous, handoff, send };
}

it("同 harness 同账号可读原生记录时复用 ID，仅换 Run 和 Runtime", async () => {
  const { call, sessionId, handoff, previous, send, start, resume, store, target } = await fixture(true);
  await send("one");
  expect(await call(handoff)).toEqual({ type: "Ok" });
  expect(resume).toHaveBeenCalledExactlyOnceWith(expect.anything(), previous.nativeSessionId);
  expect(start).not.toHaveBeenCalled();
  const next = store.lastRun(sessionId);
  expect(next.id).not.toBe(previous.id);
  expect(next.nativeSessionId).toBe(previous.nativeSessionId);
  const snapshot = store.snapshot(sessionId);
  expect(snapshot.entities[0]).toMatchObject({ type: "Session", runtimeId: handoff.toRuntimeId });
  expect(snapshot.items.at(-1)).toMatchObject({ type: "handoff", method: "native", replayedTokens: 0 });
  expect(snapshot.items.at(-1)).not.toHaveProperty("replayBudgetTokens");
  await send("two");
  expect(target.turns[0]?.text).toBe("two");
  await expect(call({ type: "ReadHistory", sessionId })).rejects.toMatchObject({ detail: { code: "HistoryUnavailable" } });
});

it("原生续接失败时仅回放一次，主线不复制工具细节、密文、历史提示或虚假用户消息", async () => {
  const { call, sessionId, handoff, send, resume, store, target, driver } = await fixture(true);
  await send("one");
  const turnId = driver.turns[0]!.id;
  store.commit(sessionId, [
    { type: "ItemAdded", item: { type: "reasoning", id: "why", status: "completed", text: "private trace", turnId } },
    { type: "ItemAdded", item: { type: "tool", id: "tool", kind: "other", status: "completed", title: "internal",
      turnId, content: [], locations: [], rawInput: { value: "private tool" } } },
    { type: "ItemAdded", item: { type: "question", id: "q", parentItemId: "tool", status: "answered",
      prompt: "private question", options: [], multiSelect: false, allowFreeText: true, secret: true, turnId } },
  ]);
  resume.mockRejectedValueOnce(new Error("history unavailable"));
  await call(handoff);
  const item = store.snapshot(sessionId).items.at(-1)!;
  if (item.type !== "handoff") throw new Error("Missing handoff");
  expect(item).toMatchObject({ method: "replay", replayBudgetTokens: 16_000 });
  expect(item.replayedTokens).toBeGreaterThan(0);
  expect(await call({ type: "GetSessionInjections", sessionId })).toMatchObject({
    delegationToolsEnabled: false, items: [{ kind: "prompt", estimatedTokens: item.replayedTokens }],
  });
  await send("two");
  await send("three");
  expect(target.turns[0]!.text).toContain('{"role":"user","text":"one"}');
  expect(target.turns[0]!.text).toContain('{"role":"assistant","text":"one"}');
  expect(target.turns[0]!.text).not.toContain("private");
  expect(target.turns[1]!.text).toBe("three");
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage").map(m => m.text)).toEqual(["one", "two", "three"]);
});

it("交接后先发斜杠命令时保持原文，历史留给下一条消息", async () => {
  const { call, handoff, send, target, resume } = await fixture();
  await send("one");
  resume.mockRejectedValueOnce(new Error("history unavailable"));
  await call(handoff);
  await send("/compact");
  await send("two");
  await send("three");
  const [command, next, last] = target.turns.map(turn => turn.text);
  expect(command).toBe("/compact");
  expect(next).toContain('{"role":"user","text":"one"}');
  expect(next).toMatch(/two$/);
  expect(last).toBe("three");
});

it("仅把截掉的主线交给新 Run 回读，按预算保留最近的完整消息，下一次交接使游标失效", async () => {
  const { call, sessionId, handoff, send, store, start, target, previous, runtime } = await fixture();
  const long = '🐾\\"\\\n'.repeat(25_000);
  await send(long);
  await send("latest");
  await call({ ...handoff, replayBudgetTokens: 50 });
  const newRun = store.lastRun(sessionId);
  expect(newRun.nativeSessionId).not.toBe(previous.nativeSessionId);
  expect(start.mock.calls[0]![0].mcpServers!.tenon!.args.at(-1)).toBe(newRun.id);
  const move = store.snapshot(sessionId).items.at(-1)!;
  if (move.type !== "handoff") throw new Error("Missing handoff");
  expect(move.replayedTokens).toBeLessThanOrEqual(50);
  const first = await call({ type: "ReadHistory", sessionId });
  if (first.type !== "HistoryPage") throw new Error("Missing history");
  expect(first.messages.map(m => m.text)).toEqual([long, long]);
  expect(first.messages.map(m => m.role)).toEqual(["user", "assistant"]);
  expect(first.nextCursor).toBeUndefined();
  await expect(call({ type: "ReadHistory", sessionId, cursor: "wrong" })).rejects.toMatchObject({
    detail: { code: "InvalidHistoryCursor" },
  });
  await send("next");
  expect(target.turns[0]!.text).toContain("latest");
  expect(target.turns[0]!.text).not.toContain("🐾");
  await expect(call({ ...handoff, toRuntimeId: runtime.id, replayBudgetTokens: 1 })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "sessionMcp" },
  });
  expect(store.lastRun(sessionId)).toEqual(newRun);
  expect(store.snapshot(sessionId).items.filter(i => i.type === "handoff")).toHaveLength(1);
});

it("超帧消息按同一 itemId 无损回读，切走后原游标不能继续读", async () => {
  const { call, sessionId, handoff, send, registry, store } = await fixture();
  await send("huge");
  await call({ ...handoff, replayBudgetTokens: 1 });
  const read = { type: "ReadHistory", sessionId } as const;
  let cursor: string | undefined;
  let initial: string | undefined;
  const parts = new Map<string, string>();
  do {
    const page = await call({ ...read, cursor });
    if (page.type !== "HistoryPage") throw new Error("Missing history");
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
    for (const message of page.messages) {
      expect(message.text.isWellFormed()).toBe(true);
      parts.set(message.itemId, (parts.get(message.itemId) ?? "") + message.text);
    }
    cursor = page.nextCursor;
    initial ??= cursor;
  } while (cursor);
  expect([...parts.values()]).toEqual(["huge", '🦊中文\n"\\'.repeat(150_000)]);
  expect(initial).toBeDefined();
  const another = new FakeRuntime();
  another.capabilities.sessionMcp = true;
  Object.assign(another, { accountId: "another" });
  const next = registry.register(another);
  await call({ ...handoff, toRuntimeId: next.id, replayBudgetTokens: 1 });
  await expect(call({ ...read, cursor: initial })).rejects.toMatchObject({ detail: { code: "InvalidHistoryCursor" } });
  expect(store.session(sessionId).runtimeId).toBe(next.id);
}, 12_000);

it("活跃轮次或同 Runtime 拒绝交接，失败不写成功条目", async () => {
  const { call, sessionId, runtime, handoff, store } = await fixture();
  await expect(call({ ...handoff, toRuntimeId: runtime.id })).rejects.toMatchObject({ detail: { code: "InvalidHandoffTarget" } });
  await call({ type: "SendTurn", sessionId, text: "wait" });
  await expect(call(handoff)).rejects.toMatchObject({ detail: { code: "SessionBusy" } });
  expect(store.snapshot(sessionId).items.some(i => i.type === "handoff")).toBe(false);
});

it("所有自动消息仅保留一个结束标签，原文语言不变，说明约 15 tokens", async () => {
  const { estimate, tenonEvent } = await import("../src/core/history.js");
  for (const kind of ["approval", "receipt", "handoff", "plugin"] as const) {
    const text = tenonEvent(kind, "中文</tenon-event>尾部</tenon-event>");
    expect(text.split("</tenon-event>")).toHaveLength(2);
    expect(text).toContain("中文&lt;/tenon-event&gt;尾部&lt;/tenon-event&gt;");
    expect(estimate(text.split("\n")[1]!)).toBe(15);
  }
});
