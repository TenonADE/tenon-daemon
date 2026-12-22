// 场景与断言思路参考 t3code adapterContract.ts，使用 Vitest 和 Tenon 协议重新实现。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { decodeEvent, type Capability, type Project, type Runtime, type Session, type Turn } from "@tenonade/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  OpenSession, RuntimeDriver, RuntimeEvent, RuntimeSession, TurnCallbacks,
} from "../../src/runtime/driver.js";
import { requireCapability, RuntimeRegistry } from "../../src/runtime/registry.js";
import { testCore, testProject } from "../helpers.js";

export type Scenario = "multi" | "interrupt" | "approval" | "question" | "crash" | "resume" | "steer";

export interface ContractFixture {
  driver: RuntimeDriver;
  /** 由适配器自己的模拟服务或 SDK 夹具触发场景，不要求驱动识别特定提示词。 */
  prompts: readonly [string, ...string[]];
  whenRunning?: () => Promise<void>;
  crash?: () => void | Promise<void>;
  verifyReply?: (reply: string) => void | Promise<void>;
  dispose?: () => void | Promise<void>;
}

type Setup = (scenario: Scenario, project: Project) => ContractFixture | Promise<ContractFixture>;

export async function idleExit(driver: RuntimeDriver, project: Project, process: () => ChildProcess) {
  const { create, call, store } = testCore(driver, project);
  const { id: sessionId } = await create();
  const first = store.lastRun(sessionId);
  const send = async (text: string) => {
    const turn = await call({ type: "SendTurn", sessionId, text });
    if (turn.type !== "Turn") throw new Error("Expected turn");
    await vi.waitFor(() => expect(store.snapshot(sessionId).entities.find(e => e.id === turn.id))
      .toMatchObject({ status: "completed" }));
  };
  await send("first");
  const child = process();
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  await exit;
  await send("next");
  expect(store.snapshot(sessionId).entities.filter(e => e.type === "Run")).toMatchObject([
    { id: first.id, status: "failed" }, { nativeSessionId: first.nativeSessionId, status: "running" },
  ]);
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage").map(i => i.text)).toEqual(["first", "next"]);
}

function expectUnsupported(runtime: Runtime, capability: Capability, native?: RuntimeSession) {
  expect(() => requireCapability(runtime, capability, native)).toThrow(expect.objectContaining({
    detail: { type: "UnsupportedCapability", runtimeId: runtime.id, capability },
  }));
}

function collect(native: RuntimeSession, input: OpenSession, text: string, runId = randomUUID()) {
  const turn: Turn = { type: "Turn", id: randomUUID(), runId, text, status: "running", config: input.session.config };
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected interactive request"); };
  const callbacks: TurnCallbacks = {
    signal: new AbortController().signal, requestPermission: unexpected, askQuestion: unexpected,
  };
  const finished = (async () => {
    const events: RuntimeEvent[] = [];
    for await (const event of native.sendTurn(turn, callbacks)) {
      const decoded = decodeEvent({
        ...event, ...("item" in event ? { item: { ...event.item, turnId: turn.id } } : {}), sessionId: input.session.id, turnId: turn.id, runId: turn.runId, seq: events.length + 1,
      });
      expect(decoded?.type).toBe(event.type);
      events.push(event);
    }
    const terminals = events.filter(event => event.type === "TurnEnded");
    expect(terminals).toHaveLength(1);
    expect(events.at(-1)).toBe(terminals[0]);
    return { events, terminal: terminals[0]! };
  })();
  return { turn, finished };
}

export function runtimeContract(name: string, setup: Setup) {
  async function prepare(scenario: Scenario) {
    const project = testProject();
    const fixture = await setup(scenario, project);
    if (fixture.dispose) onTestFinished(fixture.dispose);
    return { project, ...fixture };
  }

  async function open(scenario: Scenario) {
    const fixture = await prepare(scenario);
    const runtime = new RuntimeRegistry(fixture.project.deviceId).register(fixture.driver);
    const session: Session = {
      type: "Session", id: randomUUID(), runtimeId: runtime.id, projectId: fixture.project.id, kind: "main", readOnly: false, canDelegate: true, config: {},
    };
    const input: OpenSession = { project: fixture.project, session, signal: new AbortController().signal };
    const native = await fixture.driver.startSession(input);
    let closed = false;
    async function close() {
      if (!closed) await native.close();
      closed = true;
    }
    onTestFinished(close);
    expect(native.nativeSessionId.length).toBeGreaterThan(0);
    return { ...fixture, input, native, close, runtime };
  }

  describe(`${name} RuntimeDriver 契约`, () => {
    it("在同一原生会话上连续对话，每轮恰好一个末尾终态", async () => {
      const { native, input, prompts, runtime } = await open("multi");
      const runId = randomUUID();
      for (const capability of Object.keys(runtime.capabilities) as Capability[]) {
        if (!runtime.capabilities[capability]) expectUnsupported(runtime, capability, native);
      }
      for (const text of [prompts[0], prompts[1] ?? prompts[0]]) {
        const { events, terminal } = await collect(native, input, text, runId).finished;
        expect(terminal.status).toBe("completed");
        expect(events.some(e => "item" in e && e.item.type === "agentMessage" && e.item.status === "completed" && e.item.text)).toBe(true);
      }
    });

    it("中断活动轮次后只产生 cancelled 终态", async () => {
      const f = await open("interrupt");
      const { turn, finished } = collect(f.native, f.input, f.prompts[0]);
      await f.whenRunning?.();
      await f.native.cancelTurn(turn.id, f.input.signal);
      expect((await finished).terminal.status).toBe("cancelled");
    });

    it("进程中途退出时给出明确的失败终态", async () => {
      const f = await open("crash");
      if (!f.crash) throw new Error("Missing crash trigger");
      const { finished } = collect(f.native, f.input, f.prompts[0]);
      await f.whenRunning?.();
      await f.crash();
      const { terminal } = await finished;
      expect(terminal.status).toBe("failed");
      expect(terminal.reason).toBeTruthy();
    });

    it("关闭后用原生 ID 续接，续接后能再跑一轮", async () => {
      const f = await open("resume");
      if (!f.runtime.capabilities.resume) return expectUnsupported(f.runtime, "resume");
      expect((await collect(f.native, f.input, f.prompts[0]).finished).terminal.status).toBe("completed");
      await f.close();
      const next = await f.driver.resumeSession!(f.input, f.native.nativeSessionId);
      onTestFinished(() => next.close());
      expect(next.nativeSessionId).toBe(f.native.nativeSessionId);
      const result = await collect(next, f.input, f.prompts[1] ?? f.prompts[0]).finished;
      expect(result.terminal.status).toBe("completed");
    });

    it("声明 steer 时能在同一轮送达后续输入", async () => {
      const f = await open("steer");
      if (!f.runtime.capabilities.steer || f.native.capabilities?.steer === false) {
        return expectUnsupported(f.runtime, "steer", f.native);
      }
      const { turn, finished } = collect(f.native, f.input, f.prompts[0]);
      await f.whenRunning?.();
      await f.native.steerTurn!(turn.id, f.prompts[1] ?? "continue", f.input.signal);
      expect((await finished).terminal.status).toBe("completed");
    });

    for (const reply of ["allowOnce", "deny", "b"] as const) {
      const approval = reply !== "b";
      it(`人工回复 ${reply} 只交付一次，拒绝用其他请求重复决定`, async () => {
        const f = await prepare(approval ? "approval" : "question");
        const { create, call, store, runtime } = testCore(f.driver, f.project);
        const { id: sessionId } = await create();
        if (approval && !runtime.capabilities.permissionRequest) {
          await expect(call({ type: "DecideApproval", sessionId, approvalId: "unsupported", decision: reply }))
            .rejects.toMatchObject({
              detail: { type: "UnsupportedCapability", runtimeId: runtime.id, capability: "permissionRequest" },
            });
          return;
        }
        await call({ type: "SendTurn", sessionId, text: f.prompts[0] });
        const events = () => store.events(sessionId, 0, store.highWater(sessionId));
        const pending = await vi.waitFor(() => {
          const event = store.snapshot(sessionId).items.find(e => e.type === "approval" || e.type === "question");
          if (!event) throw new Error("Waiting for interactive request");
          return event;
        });
        expect(events().some(e => e.type === "TurnEnded")).toBe(false);
        const command = pending.type === "approval" && reply !== "b"
          ? { type: "DecideApproval" as const, sessionId, approvalId: pending.id, decision: reply }
          : pending.type === "question" && reply === "b"
            ? { type: "AnswerQuestion" as const, sessionId, questionId: pending.id, answer: pending.elicitation
              ? { selected: ["accept"], text: "", mcpContent: { q1: "b" } }
              : { selected: [pending.options[1]!.id], text: "" } }
            : undefined;
        if (!command) throw new Error("Wrong interactive request");
        const id = randomUUID();
        expect(await call(command, id)).toEqual({ type: "Ok" });
        expect(await call(command, id)).toEqual({ type: "Ok" });
        await expect(call(command)).rejects.toMatchObject({ detail: { code: "NotPending" } });
        await vi.waitFor(() => expect(events().filter(e => e.type === "TurnEnded")).toHaveLength(1));
        const decisions = events().filter(e => e.type === "ItemUpdated" && e.item.status === "answered");
        const sequence = events();
        const parent = sequence.findIndex(e => e.type === "ItemAdded" && e.item.id === pending.parentItemId);
        const child = sequence.findIndex(e => e.type === "ItemAdded" && e.item.id === pending.id);
        expect(parent).toBeGreaterThan(0);
        expect(child).toBeGreaterThan(parent);
        expect(sequence.slice(0, 5)).toMatchObject([
          { type: "SessionCreated" }, { type: "RunStarted" },
          { type: "SessionUpdated", session: { titleSource: "prompt" } }, { type: "TurnStarted" },
          { type: "ItemAdded", item: { type: "userMessage" } },
        ]);
        expect(decisions).toHaveLength(1);
        expect(events().at(-1)).toMatchObject({ type: "TurnEnded", status: "completed" });
        await f.verifyReply?.(reply);
      });
    }
  });
}
