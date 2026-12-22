import { expect, it, vi } from "vitest";
import { FakeRuntime } from "./fake-runtime.js";
import { testCore } from "./helpers.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import type { RuntimeEvent } from "../src/runtime/driver.js";

it("用主机、harness、账号区分 Runtime，拒绝重复注册", () => {
  const registry = new RuntimeRegistry("host");
  const driver = new FakeRuntime();
  const runtime = registry.register(driver);
  expect(runtime.id).toBe("host:fake:test");
  expect(() => registry.register(driver)).toThrow("Duplicate runtime");
  expect(new RuntimeRegistry("other").register(driver).id).not.toBe(runtime.id);
  const second = new FakeRuntime();
  Object.assign(second, { accountId: "other", discover: undefined });
  registry.register(second);
  expect(registry.list()).toMatchObject([{ discoveryStatus: "discovering" }, { discoveryStatus: "ready" }]);
});

it("同 ID 并发创建只开一次原生会话，同 ID 不同载荷报错", async () => {
  const driver = new FakeRuntime();
  const { call, runtime } = testCore(driver);
  const command = { type: "CreateSession", projectId: "work", runtimeId: runtime.id } as const;
  const [a, b] = await Promise.all([call(command, "same"), call(command, "same")]);
  expect(a).toEqual(b);
  expect(driver.started).toHaveLength(1);
  await expect(call({ ...command, title: "another" }, "same")).rejects.toMatchObject({
    detail: { code: "RequestConflict" },
  });
  await expect(call({ ...command, projectId: "unlisted" })).rejects.toMatchObject({
    detail: { code: "ProjectNotFound" },
  });
});

it("活动轮次互斥，steer 与取消必须命中正确的轮次", async () => {
  const driver = new FakeRuntime();
  const { call, create, store } = testCore(driver);
  const { id: sessionId } = await create();
  const send = { type: "SendTurn", sessionId, text: "wait" } as const;
  const turn = await call(send);
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await driver.ready.promise;
  await expect(call(send)).rejects.toMatchObject({ detail: { code: "TurnBusy" } });
  await expect(call({ type: "CancelTurn", sessionId, turnId: "other" })).rejects.toMatchObject({
    detail: { code: "TurnNotActive" },
  });
  await call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "next" });
  await vi.waitFor(() => expect(store.events(sessionId, 0, store.highWater(sessionId)).at(-1)).toMatchObject({
    type: "TurnEnded", status: "completed",
  }));
  expect(store.snapshot(sessionId).items).toContainEqual(expect.objectContaining({
    type: "userMessage", text: "next",
  }));
  const second = await call(send);
  if (second.type !== "Turn") throw new Error("Expected turn");
  await call({ type: "CancelTurn", sessionId, turnId: second.id });
  await vi.waitFor(() => expect(store.events(sessionId, 0, store.highWater(sessionId)).at(-1)).toMatchObject({
    type: "TurnEnded", status: "cancelled",
  }));
});

it("原生端已执行的插话晚于轮次结束才确认，回执和消息仍归原轮", async () => {
  const driver = new FakeRuntime();
  const { core, call, create, store } = testCore(driver);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await driver.ready.promise;
  const live = core.runs.live.get(sessionId)!;
  const steer = live.native.steerTurn!.bind(live.native);
  const confirm = Promise.withResolvers<void>();
  const submit = vi.spyOn(live.native, "steerTurn").mockImplementation(async (...args) => {
    await steer(...args);
    await confirm.promise;
  });
  const command = { type: "SteerTurn", sessionId, turnId: turn.id, text: "once" } as const;
  const pending = call(command, "same");
  await vi.waitFor(() => expect(live.active).toBeUndefined());
  confirm.resolve();
  await expect(pending).resolves.toEqual({ type: "Ok" });
  expect(await call(command, "same")).toEqual({ type: "Ok" });
  expect(submit).toHaveBeenCalledOnce();
  expect(store.snapshot(sessionId).items.filter(i => i.type === "userMessage")).toMatchObject([
    { text: "wait" }, { text: "once", turnId: turn.id },
  ]);
});

it("原生插话确认丢失后，同 ID 稍后重试仍返回送达不明，不重复交给驱动", async () => {
  const driver = new FakeRuntime();
  const { core, call, create } = testCore(driver);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await driver.ready.promise;
  const native = core.runs.live.get(sessionId)!.native;
  const submit = vi.spyOn(native, "steerTurn").mockRejectedValue(new Error("Missing confirmation"));
  const command = { type: "SteerTurn", sessionId, turnId: turn.id, text: "once" } as const;
  const missing = { detail: { code: "SteerUnconfirmed" } };
  await expect(call(command, "same")).rejects.toMatchObject(missing);
  await expect(call(command, "same")).rejects.toMatchObject(missing);
  expect(submit).toHaveBeenCalledOnce();
  await call({ type: "CancelTurn", sessionId, turnId: turn.id });
  await vi.waitFor(() => expect(core.runs.live.get(sessionId)?.active).toBeUndefined());
  await expect(call(command, "same")).rejects.toMatchObject(missing);
  await expect(call({ ...command, text: "different" }, "same")).rejects.toMatchObject({ detail: { code: "RequestConflict" } });
});

it.each(["driver", "session"])("检查 %s 的 steer 能力位，不伪装成普通发言", async scope => {
  const driver = new FakeRuntime();
  if (scope === "driver") driver.capabilities.steer = false;
  const original = driver.startSession.bind(driver);
  const steerTurn = vi.fn();
  vi.spyOn(driver, "startSession").mockImplementation(async input =>
    Object.assign(await original(input), {
      steerTurn, capabilities: { steer: scope === "driver" },
    }));
  const { call, create, runtime } = testCore(driver);
  const { id: sessionId } = await create();
  const turn = await call({ type: "SendTurn", sessionId, text: "wait" });
  if (turn.type !== "Turn") throw new Error("Expected turn");
  await expect(call({ type: "SteerTurn", sessionId, turnId: turn.id, text: "more" })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "steer", runtimeId: runtime.id },
  });
  expect(steerTurn).not.toHaveBeenCalled();
  expect(driver.turns).toHaveLength(1);
});

it.each(["early-exit", "throw", "spoof", "duplicate", "invalid-end", "oversize"])("异常流 %s 恰好写入一个终态且不能伪造决定", async mode => {
  const driver = new FakeRuntime();
  const original = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input =>
    Object.assign(await original(input), {
      async *sendTurn(): AsyncIterable<RuntimeEvent> {
        if (mode === "throw") throw new Error("EOF");
        if (mode === "invalid-end") yield { type: "TurnEnded", status: "failed", reason: "" };
        if (mode === "oversize") yield { type: "ItemDelta", itemId: "m", field: "text", delta: "x".repeat(1024 * 1024) };
        if (mode === "spoof") yield { type: "ItemAdded", item: { type: "approval", status: "answered" } } as unknown as RuntimeEvent;
        if (mode === "duplicate") {
          yield { type: "TurnEnded", status: "completed" };
          yield { type: "TurnEnded", status: "cancelled" };
        }
      },
    }));
  const { call, create, store } = testCore(driver);
  const { id: sessionId } = await create();
  await call({ type: "SendTurn", sessionId, text: "go" });
  const events = () => store.events(sessionId, 0, store.highWater(sessionId));
  await vi.waitFor(() => expect(events().filter(e => e.type === "TurnEnded")).toHaveLength(1));
  expect(events().find(e => e.type === "TurnEnded")?.status).toBe(mode === "duplicate" ? "completed" : "failed");
  expect(events().some(e => "item" in e && e.item.type === "approval")).toBe(false);
});

it("原生会话可以收窄权限、模型和计划模式，拒绝配置时不启动新轮次", async () => {
  const driver = new FakeRuntime();
  const open = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await open(input), {
    capabilities: { permissionModes: ["approval-required"] as ["approval-required"], planMode: false },
    models: [],
  }));
  const { create, call, store } = testCore(driver);
  const { id: sessionId } = await create();
  const input = { type: "SendTurn", text: "must not send", sessionId } as const;
  await expect(call({ ...input, config: { modelId: "demo" } })).rejects.toMatchObject({
    detail: { type: "CommandError", code: "InvalidSessionConfig" },
  });
  await expect(call({ ...input, config: { permissionMode: "auto" } })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "permissionModes", permissionMode: "auto" },
  });
  await expect(call({ ...input, config: { planMode: true } })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "planMode" },
  });
  expect(store.highWater(sessionId)).toBe(2);
  expect(driver.turns).toHaveLength(0);
});
