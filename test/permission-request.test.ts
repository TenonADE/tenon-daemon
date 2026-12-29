import type { Delegate, Partner, PermissionMode } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { paths, writePrivateJson } from "../src/paths.js";
import { useCli } from "./cli.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin, tempHome } from "./helpers.js";

async function setup(permissionMode: PermissionMode = "auto", requireApproval = true) {
  const home = tempHome();
  const files = paths(home);
  writePrivateJson(files.config, { projects: [{ id: "a", path: home }, { id: "b", path: tempHome() }] });
  const source = new FakeRuntime();
  source.capabilities.permissionModes.push("full-access");
  const pi = Object.assign(new FakeRuntime(), { harness: "pi" as string });
  pi.capabilities.permissionModes = ["full-access"];
  pi.capabilities.defaultPermissionMode = "full-access";
  const other = Object.assign(new FakeRuntime(), { harness: "other" as string });
  other.capabilities.permissionModes.push("full-access");
  async function start() {
    const daemon = await startDaemon({ home, drivers: [source, pi, other] });
    onTestFinished(() => daemon.close());
    const client = await Client.connect(files.socket);
    onTestFinished(() => client.close());
    return { daemon, client };
  }
  const { client, daemon } = await start();
  await client.request({ type: "SetGlobalDelegationTools", enabled: true, requireApproval });
  const { runtimes } = await client.request({ type: "ListRuntimes" });
  const runtimeId = runtimes[0]!.id;
  const create = () => client.request({ type: "CreateSession", runtimeId, projectId: "a", config: { permissionMode } });
  const { id: sessionId } = await create();
  const command: Delegate = { type: "Delegate", sessionId, delegationId: "d", targetRuntimeId: runtimes[1]!.id,
    task: "hello", canDelegate: false, notification: "none" };
  const allow = { type: "DecideDelegation", sessionId, delegationId: "d", decision: "allowOnce" } as const;
  return { home, client, daemon, runtimeId, sessionId, command, allow, source, pi, other, otherId: runtimes[2]!.id, start, files, create };
}

it.each(["approval-required", "auto"] as const)("默认不要求审批：%s 派更高权限的任务直接启动，原生实际档位更高也照常", async mode => {
  const { client, command, runtimeId, source, pi } = await setup(mode, false);
  const edge = await client.request(command);
  expect(edge).toMatchObject({ state: "running", permissionMode: "full-access" });
  expect(edge.permissionRequest).toBeUndefined();
  expect(pi.started).toHaveLength(1);
  vi.spyOn(source, "startSession").mockImplementationOnce(async input =>
    Object.assign(await FakeRuntime.prototype.startSession.call(source, input), { permissionMode: "full-access" as const }));
  expect(await client.request({ ...command, delegationId: "same", targetRuntimeId: runtimeId })).toMatchObject({ state: "running", permissionMode: "full-access" });
});

it("协作关闭时审批开关不生效，总管派活始终不问用户", async () => {
  const { client, command, runtimeId } = await setup();
  const path = bossPlugin();
  const pluginId = "boss";
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId, enabled: true });
  for (const enabled of [true, false]) {
    await client.request({ type: "SetGlobalDelegationTools", enabled, requireApproval: true });
    const boss = await client.request({ type: "CreateSession", runtimeId, config: { permissionMode: "auto" }, plugins: [{ pluginId, projectIds: ["a"] }] });
    const edge = await client.request({ ...command, sessionId: boss.id, projectId: "a" });
    expect(edge).toMatchObject({ state: "running", permissionMode: "full-access" });
    expect(edge.permissionRequest).toBeUndefined();
  }
});

it("auto 派 Pi 时按实际档位等待用户，允许一次不会延续，也不能由 agent 或无人值守代批", async () => {
  const { client, pi, command, sessionId, allow, files, home } = await setup();
  await client.request({ type: "SetUnattended", sessionId, enabled: true });
  const edge = await client.request(command);
  expect(edge).toMatchObject({ state: "queued", permissionRequest: { parentMode: "auto", requestedMode: "full-access", harness: "pi" } });
  expect(edge.childSessionId).toBeUndefined();
  expect(await client.request(command)).toEqual(edge);
  const mcp = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => mcp.close());
  await expect(mcp.request(allow)).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  expect(pi.started).toHaveLength(0);
  const granted = await useCli(home)("delegation", "decide", sessionId, "d", "allowOnce");
  expect(granted).toMatchObject({ state: "running", childSessionId: expect.any(String), permissionRequest: { decision: "allowOnce" } });
  await expect(client.request(allow)).rejects.toMatchObject({ detail: { code: "NotPending" } });
  expect((await client.request({ ...command, delegationId: "next" })).state).toBe("queued");
  expect(pi.started).toHaveLength(1);
});

it("同档和降档均不拦截，明确不支持的档位直接报错", async () => {
  const { client, command, runtimeId, otherId } = await setup("full-access");
  expect((await client.request(command)).permissionRequest).toBeUndefined();
  expect((await client.request({ ...command, delegationId: "other", targetRuntimeId: otherId })).permissionRequest).toBeUndefined();
  for (const permissionMode of ["full-access", "auto"] as const) {
    const edge = await client.request({ ...command, delegationId: permissionMode, targetRuntimeId: runtimeId, config: { permissionMode } });
    expect(edge.state).toBe("running");
    expect(edge.permissionRequest).toBeUndefined();
  }
  await expect(client.request({ ...command, delegationId: "bad", config: { permissionMode: "auto" } }))
    .rejects.toMatchObject({ detail: { type: "UnsupportedCapability" } });
});

it("本机同 harness 默认升到 auto 也要等用户，允许本会话后再升到完全权限自动获准", async () => {
  const { client, command, runtimeId, allow, source } = await setup("approval-required");
  const local = { ...command, targetRuntimeId: runtimeId };
  const edge = await client.request(local);
  expect(edge.state).toBe("queued");
  expect(edge.permissionRequest).toEqual({ harness: source.harness, parentMode: "approval-required", requestedMode: "auto" });
  expect(edge.childSessionId).toBeUndefined();
  expect(source.started).toHaveLength(1);
  expect(await client.request({ ...allow, decision: "allowSession" })).toMatchObject({ state: "running", permissionMode: "auto" });
  const next = await client.request({ ...local, delegationId: "next", config: { permissionMode: "full-access" } });
  expect(next).toMatchObject({ state: "running", permissionMode: "full-access", permissionRequest: { decision: "allowSession" } });
});

it("同 harness 打开 Run 后实际权限超出授权，拒绝首轮", async () => {
  const { client, command, runtimeId, source } = await setup();
  vi.spyOn(source, "startSession").mockImplementationOnce(async input =>
    Object.assign(await FakeRuntime.prototype.startSession.call(source, input), { permissionMode: "full-access" as const }));
  await expect(client.request({ ...command, targetRuntimeId: runtimeId })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  expect(source.turns).toHaveLength(0);
});

it("待授权卡和本会话许可跨重启，换项目、harness 后仍有效，别的会话不继承，原档位不变", async () => {
  const { client, daemon, command, allow, sessionId, otherId, start, create } = await setup();
  const other = await create();
  await client.request(command);
  await daemon.close();
  const resumed = await start();
  await resumed.client.request({ ...allow, decision: "allowSession" });
  await resumed.daemon.close();
  const again = await start();
  const next = await again.client.request({ ...command, delegationId: "other", projectId: "b", targetRuntimeId: otherId,
    config: { permissionMode: "full-access" } });
  expect(next).toMatchObject({ state: "running", permissionRequest: { decision: "allowSession" } });
  expect((await again.client.request({ ...command, sessionId: other.id })).state).toBe("queued");
  expect((await again.client.request({ type: "GetSnapshot", sessionId })).entities.find(e => e.type === "Session")?.config.permissionMode).toBe("auto");
});

it("拒绝或取消未决委派均不创建会话，迟到的同意无效", async () => {
  const { client, command, sessionId, allow, pi } = await setup();
  await client.request(command);
  expect((await client.request({ ...allow, decision: "deny" })).state).toBe("cancelled");
  await expect(client.request(allow)).rejects.toMatchObject({ detail: { code: "NotPending" } });
  await client.request({ ...command, delegationId: "next" });
  await client.request({ type: "CancelSession", sessionId });
  await expect(client.request({ ...allow, delegationId: "next" })).rejects.toMatchObject({ detail: { code: "NotPending" } });
  expect(pi.started).toHaveLength(0);
});

it("拒绝时只告知上级结果，不伪造用户消息或启动子会话", async () => {
  const { client, command, sessionId, allow, source, pi } = await setup();
  await client.request({ ...command, notification: "after_turn" });
  await client.request({ ...allow, decision: "deny" });
  await vi.waitFor(() => expect(source.turns.at(-1)?.text).toContain("User declined delegation"));
  const { items } = await client.request({ type: "GetSnapshot", sessionId });
  expect(items.some(item => item.type === "userMessage")).toBe(false);
  expect(pi.started).toHaveLength(0);
});

it.each(["allowOnce", "deny"] as const)("交接后仍从原卡授权创建，结果只送接手者 %s", async decision => {
  const { client, sessionId, command, allow, source, other, otherId } = await setup();
  expect(await client.request({ ...command, notification: "after_turn" })).toMatchObject({ state: "queued" });
  const { id } = await client.request({ type: "Handoff", sessionId, toRuntimeId: otherId });
  await client.request({ ...allow, decision });
  await vi.waitFor(() => expect(other.turns).toHaveLength(1));
  expect(other.turns[0]!.text).toContain(decision === "deny" ? "User declined delegation" : '"text":"hello"');
  expect(source.turns).toEqual([]);
  expect((await client.request({ type: "GetSnapshot", sessionId })).items[0]).toMatchObject({
    takenOverBy: id, delegation: { state: decision === "deny" ? "cancelled" : "completed" },
  });
});

it("等授权期间改或删搭档，重启后同意仍按派出时的配置和提示词启动，卡片里没有提示词", async () => {
  const { client, daemon, command, allow, sessionId, otherId, runtimeId, start, pi } = await setup();
  const saved: Partner = { id: "p", name: "审查", runtimeId: command.targetRuntimeId, instructions: "旧提示词",
    config: { modelId: "demo", options: { effort: "high" } } };
  const ids = ["edited", "moved", "removed"];
  for (const id of ids) {
    await client.request({ type: "SavePartner", partner: { ...saved, id, name: id } });
    const job = { ...command, delegationId: id, partnerId: id };
    expect((await client.request(job)).state).toBe("queued");
  }
  await client.request({ type: "SavePartner", partner: { ...saved, id: "edited", name: "改名", instructions: "新提示词", config: { modelId: "demo", options: { effort: "high" } } } });
  await client.request({ type: "SavePartner", partner: { ...saved, id: "moved", name: "moved", runtimeId: otherId } });
  await client.request({ type: "RemovePartner", partnerId: "removed" });
  await daemon.close();

  const resumed = await start();
  for (const id of ids) {
    // 重试仍对得上原请求。
    expect((await resumed.client.request({ ...command, delegationId: id, partnerId: id })).state).toBe("queued");
    const edge = await resumed.client.request({ ...allow, delegationId: id });
    expect(edge).toMatchObject({ state: "running", runtimeId: command.targetRuntimeId, partner: { id, name: id } });
    const { entities } = await resumed.client.request({ type: "GetSnapshot", sessionId: edge.childSessionId! });
    expect(entities.find(e => e.type === "Session")).toMatchObject({ config: saved.config, partner: { id, name: id, instructions: "旧提示词" } });
  }
  expect(pi.started).toHaveLength(3);
  expect(JSON.stringify(await resumed.client.request({ type: "GetSnapshot", sessionId }))).not.toContain("提示词");
  await expect(resumed.client.request({ ...command, targetRuntimeId: runtimeId, delegationId: "late", partnerId: "removed" }))
    .rejects.toMatchObject({ detail: { code: "NotFound" } });
});

it("用户 @ 的搭档直接启动，不再问用户，模型自己选的搭档仍要问", async () => {
  const { client, command, runtimeId, sessionId: plain } = await setup();
  await client.request({ type: "SavePartner", partner: { id: "p", name: "审查", runtimeId: command.targetRuntimeId, config: { modelId: "demo", options: { effort: "high" } } } });
  expect((await client.request({ ...command, partnerId: "p" })).state).toBe("queued");
  await client.request({ type: "SendTurn", sessionId: plain, text: "hello", partners: [{ id: "p", name: "审查" }] });
  expect(await client.request({ ...command, delegationId: "mentioned", partnerId: "p" })).toMatchObject({ state: "running" });

  const { id: sessionId } = await client.request({ type: "CreateSession", runtimeId, projectId: "a", canDelegate: false, config: { permissionMode: "auto" } });
  await client.request({ type: "SendTurn", sessionId, text: "hello", partners: [{ id: "p", name: "审查" }] });
  const edge = await client.request({ ...command, sessionId, partnerId: "p" });
  expect(edge).toMatchObject({ state: "running", canDelegate: false });
  expect(edge.permissionRequest).toBeUndefined();
});
