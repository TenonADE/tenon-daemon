import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { RuntimeEvent, TurnCallbacks } from "../src/runtime/driver.js";
import { elicit } from "../src/runtime/elicitation.js";
import { tool } from "../src/runtime/items.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore, testProject, untimed } from "./helpers.js";

it.each([true, false])("开启与人工回答竞争，自动先到 %s，只提交一次并保留来源", async first => {
  const driver = new FakeRuntime();
  const { create, call, store } = testCore(driver);
  const { id: sessionId, unattended } = await create();
  expect(unattended).toBe(false);
  await call({ type: "SendTurn", sessionId, text: "approve", config: { permissionMode: "approval-required" } });
  const approval = () => store.snapshot(sessionId).items.find(item => item.type === "approval");
  await vi.waitFor(() => expect(approval()?.status).toBe("pending"));
  const enable = () => call({ type: "SetUnattended", sessionId, enabled: true });
  const answer = () => call({ type: "DecideApproval", sessionId, approvalId: approval()!.id, decision: "deny" });
  if (first) {
    await Promise.all([enable(), expect(answer()).rejects.toMatchObject({ detail: { code: "NotPending" } })]);
  } else await Promise.all([answer(), enable()]);
  await enable();
  const decision = first ? "allowOnce" : "deny";
  await vi.waitFor(() => expect(driver.replies).toEqual([decision]));
  expect(approval()).toMatchObject({ status: "answered", decidedBy: first ? "unattended" : "user", decision });
  expect(store.session(sessionId)).toMatchObject({ unattended: true, config: { permissionMode: "approval-required" } });
  const events = store.events(sessionId, 0, store.highWater(sessionId));
  expect(untimed(events.filter(e => e.type === "SessionUpdated").map(e => e.session))).toEqual(untimed([
    { ...store.session(sessionId), unattended: false }, store.session(sessionId),
  ]));
  expect(events.filter(e => e.type === "UnattendedChanged")).toHaveLength(1);
  expect(events.filter(e => e.type === "ItemUpdated" && e.item.type === "approval")).toHaveLength(1);
});

it("原生子任务用所属会话开关，优先本次许可，其次会话许可，持久授权和提问等人回答", async () => {
  const driver = new FakeRuntime();
  const open = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await open(input), {
    async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      const route = "child";
      yield { type: "ChildStarted", id: route, task: "read" };
      const prompt = "allow?";
      const approve = (id: string, options: Parameters<TurnCallbacks["requestPermission"]>[0]["options"]) =>
        callbacks.requestPermission({ tool: tool(id, "read", "file", null), prompt, options, route });
      driver.replies.push(await approve("a", ["allowAlways", "allowSession", "allowOnce"]));
      driver.replies.push(await approve("b", ["deny", "allowSession"]));
      const [manual, answer] = await Promise.all([
        approve("c", ["allowAlways", "deny"]),
        callbacks.askQuestion({ route, tool: tool("q", "other", "q", null), prompt, options: [],
          allowFreeText: true, multiSelect: false, secret: false }),
      ]);
      if ("type" in answer) throw new Error("Unexpected skip");
      driver.replies.push(manual, answer.text);
      yield { type: "ChildEnded", id: route, status: "completed", result: "done" };
      yield { type: "TurnEnded", status: "completed" };
    },
  }));
  const { call, store, runtime } = testCore(driver);
  const session = await call({ type: "CreateSession", projectId: "work", runtimeId: runtime.id, unattended: true });
  if (session.type !== "Session") throw new Error();
  await call({ type: "SendTurn", sessionId: session.id, text: "go" });
  await vi.waitFor(() => expect(driver.replies).toEqual(["allowOnce", "allowSession"]));
  const { id: sessionId, canDelegate } = store.listSessions().find(s => s.readOnly)!;
  expect(canDelegate).toBe(false);
  const waiting = () => store.snapshot(sessionId).items.filter(i => i.status === "pending" && i.type !== "tool");
  const [approval, question] = waiting();
  expect(waiting().map(i => i.type)).toEqual(["approval", "question"]);
  await expect(call({ type: "SetUnattended", sessionId, enabled: true })).rejects.toMatchObject({ detail: { code: "ReadOnlySession" } });
  await call({ type: "SetUnattended", sessionId: session.id, enabled: false });
  await call({ type: "SetUnattended", sessionId: session.id, enabled: true });
  expect(waiting()).toEqual([approval, question]);
  await call({ type: "DecideApproval", sessionId, approvalId: approval!.id, decision: "deny" });
  await call({ type: "AnswerQuestion", sessionId, questionId: question!.id, answer: { selected: [], text: "manual" } });
  await vi.waitFor(() => expect(driver.replies).toEqual(["allowOnce", "allowSession", "deny", "manual"]));
});

it("首次受理时逐层继承，重试不覆盖单独设置，重启保留快照", async () => {
  const home = tempHome();
  const file = join(home, "test.db");
  const driver = new FakeRuntime();
  const { core, create, call, store, runtime } = testCore(driver, testProject(home), file);
  const root = await create();
  await call({ type: "SetUnattended", sessionId: root.id, enabled: true });
  const child = async (sessionId: string) => {
    const result = await call({ type: "Delegate", sessionId, targetRuntimeId: runtime.id, canDelegate: true,
      task: "approve", notification: "none", delegationId: "d" });
    if (result.type !== "Delegation") throw new Error();
    return result.childSessionId!;
  };
  const one = await child(root.id);
  await call({ type: "SetUnattended", sessionId: root.id, enabled: false });
  expect(await child(root.id)).toBe(one);
  const two = await child(one);
  await vi.waitFor(() => expect(driver.replies).toEqual(["allowOnce", "allowOnce"]));
  await call({ type: "SetUnattended", sessionId: one, enabled: false });
  expect([root.id, one, two].map(id => store.session(id).unattended)).toEqual([false, false, true]);
  await core.close();
  const restarted = testCore(driver, testProject(home), file);
  expect(restarted.store.snapshot(two).entities[0]).toMatchObject({ unattended: true });
  expect(restarted.store.listSessions().map(s => s.unattended)).toEqual([true, false, false]);
});

it("无人值守开启和重新开启时，MCP 表单和 URL 都要等待用户", async () => {
  const driver = new FakeRuntime();
  const open = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await open(input), {
    async *sendTurn(_: unknown, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
      const ask = (id: string, params: object) => elicit({ serverName: "server", ...params },
        tool(id, "other", "MCP", null), callbacks, callbacks.signal);
      const replies = await Promise.all([
        ask("form", { requestedSchema: { type: "object", properties: {} } }),
        ask("url", { mode: "url", url: "https://example.org/confirm" }),
      ]);
      driver.replies.push(...replies.map(reply => reply.action));
      yield { type: "TurnEnded", status: "completed" };
    },
  }));
  const { call, create, store } = testCore(driver);
  const { id: sessionId } = await create();
  const toggle = (enabled: boolean) => call({ type: "SetUnattended", sessionId, enabled });
  await toggle(true);
  await call({ type: "SendTurn", sessionId, text: "go" });
  const questions = () => store.snapshot(sessionId).items.filter(i => i.type === "question");
  await vi.waitFor(() => expect(questions()).toHaveLength(2));
  await toggle(false);
  await toggle(true);
  expect(questions()).toMatchObject([
    { status: "pending", elicitation: { type: "form" } }, { status: "pending", elicitation: { type: "url" } },
  ]);
  for (const { id } of questions()) {
    await call({ type: "AnswerQuestion", sessionId, questionId: id, answer: { selected: ["decline"], text: "" } });
  }
  await vi.waitFor(() => expect(driver.replies).toEqual(["decline", "decline"]));
});
