import { hash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Session, StreamEnd } from "@tenonade/protocol";
import { expect, it, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { clientFeatures, requireFeatures } from "../src/peers/features.js";
import type { OpenSession } from "../src/runtime/driver.js";
import { FakeRuntime } from "./fake-runtime.js";
import { bossPlugin } from "./helpers.js";
import { launch } from "./socket.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const wait = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { interval: 10, timeout: 4000 });

class TrackedRuntime extends FakeRuntime {
  readonly natives = new Map<string, Awaited<ReturnType<FakeRuntime["startSession"]>>>();
  readonly cancelled: string[] = [];
  readonly closed: string[] = [];

  override async startSession(input: OpenSession) {
    const id = input.session.id;
    const native = await super.startSession(input);
    const cancel = native.cancelTurn.bind(native);
    const close = native.close.bind(native);
    native.cancelTurn = async (...args) => {
      this.cancelled.push(id);
      await cancel(...args);
    };
    native.close = async () => {
      this.closed.push(id);
      await close();
    };
    this.natives.set(id, native);
    return native;
  }
}

async function setup(driver = new TrackedRuntime()) {
  const daemon = await launch(driver);
  const { client, runtime, home } = daemon;
  const path = bossPlugin();
  const manifest = JSON.parse(readFileSync(join(path, "tenon-plugin.json"), "utf8"));
  writeFileSync(
    join(path, "tenon-plugin.json"),
    JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, session: { instructions: "Boss rules." } } }),
  );
  const { digest } = await client.request({ type: "InspectPlugin", path });
  await client.request({ type: "InstallPlugin", path, digest });
  await client.request({ type: "SetPluginEnabled", pluginId: "boss", enabled: true });

  const createDomo = (title: string) => client.request({
    type: "CreateSession",
    runtimeId: runtime.id,
    title,
    plugins: [{ pluginId: "boss", projectIds: ["work"] }] satisfies Session["plugins"],
    config: { permissionMode: "auto", modelId: "demo" },
  });

  const idle = (...ids: string[]) => wait(async () => {
    for (const id of ids) {
      const snapshot = await client.request({ type: "GetSnapshot", sessionId: id });
      const turns = snapshot.entities.filter(e => e.type === "Turn");
      expect(turns.every(t => t.status !== "running")).toBe(true);
    }
  });

  return { ...daemon, driver, createDomo, idle, home };
}

it("禁止归档 Domo，但允许恢复历史已归档的 Domo 且保留话题与普通对话归档", async () => {
  const { client, runtime, createDomo, files } = await setup();
  const domo = await createDomo("总管");
  const topic = await client.request({ type: "OpenTopic", sessionId: domo.id, title: "讨论" });
  const regular = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id, title: "普通" });

  await expect(client.request({ type: "UpdateSession", sessionId: domo.id, archived: true }))
    .rejects.toMatchObject({ detail: { code: "Forbidden" } });

  // 模拟历史旧数据里已归档的 Domo，应允许恢复。
  const db = new DatabaseSync(files.database);
  try {
    db.prepare("UPDATE sessions SET payload = json_set(payload, '$.archived', json('true')) WHERE id = ?").run(domo.id);
  } finally {
    db.close();
  }
  expect((await client.request({ type: "ListSessions" })).sessions.map(s => s.id)).not.toContain(domo.id);
  const restored = await client.request({ type: "UpdateSession", sessionId: domo.id, archived: false });
  expect(restored.archived).toBeUndefined();
  expect((await client.request({ type: "ListSessions" })).sessions.map(s => s.id)).toContain(domo.id);

  // 话题和普通对话仍可正常归档。
  expect((await client.request({ type: "UpdateSession", sessionId: topic.id, archived: true })).archived).toBe(true);
  expect((await client.request({ type: "UpdateSession", sessionId: regular.id, archived: true })).archived).toBe(true);
});

it("仅允许删除 Domo，校验权限位、目标类型与不存在错误", async () => {
  const { client, runtime, createDomo } = await setup();
  const domo = await createDomo("总管");
  const topic = await client.request({ type: "OpenTopic", sessionId: domo.id, title: "话题" });
  const regular = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id, title: "普通" });

  expect(() => requireFeatures({ type: "DeleteSession", sessionId: domo.id }, { ...clientFeatures, sessionDeletion: false }))
    .toThrow(/delete Domo/i);
  await expect(client.request({ type: "DeleteSession", sessionId: "missing" }))
    .rejects.toMatchObject({ detail: { code: "NotFound" } });
  await expect(client.request({ type: "DeleteSession", sessionId: regular.id }))
    .rejects.toMatchObject({ detail: { code: "Forbidden" } });
  await expect(client.request({ type: "DeleteSession", sessionId: topic.id }))
    .rejects.toMatchObject({ detail: { code: "Forbidden" } });
});

it("永久删除 Domo 级联清理主对话、话题、本机任务(含置顶)、子 Agent、目录、记忆、账本和附件，并保留分叉和其他项目对话", async () => {
  const { client, runtime, createDomo, idle, home, files } = await setup();
  const domo = await createDomo("待删总管");
  const otherDomo = await createDomo("保留总管");
  const regular = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id, title: "普通对话" });

  // 上传头像和附件到待删 Domo，再给普通对话发一个独立附件。
  await client.request({
    type: "SetSuperAgentSettings",
    sessionId: domo.id,
    avatar: { type: "image", data: png.toString("base64") },
  });
  const domoAttachId = randomUUID();
  await client.request({
    type: "UploadAttachment",
    attachmentId: domoAttachId,
    name: "domo.txt",
    size: 4,
    offset: 0,
    data: Buffer.from("domo").toString("base64"),
  });
  await client.request({ type: "SendTurn", sessionId: domo.id, text: "hello", attachments: [domoAttachId] });
  const keepAttachId = randomUUID();
  await client.request({
    type: "UploadAttachment",
    attachmentId: keepAttachId,
    name: "keep.txt",
    size: 4,
    offset: 0,
    data: Buffer.from("keep").toString("base64"),
  });
  await client.request({ type: "SendTurn", sessionId: regular.id, text: "keep", attachments: [keepAttachId] });
  await idle(domo.id, regular.id);

  // 话题、本机派出任务（含置顶和孙任务）、原生子 Agent、以及从本机任务分叉出的独立普通对话。
  const topic = await client.request({ type: "OpenTopic", sessionId: domo.id, title: "话题一" });
  const pinnedTask = (await client.request({
    type: "Delegate",
    sessionId: domo.id,
    delegationId: "d-pinned",
    targetRuntimeId: runtime.id,
    projectId: "work",
    canDelegate: true,
    task: "done",
    notification: "none",
  })).childSessionId!;
  await idle(pinnedTask);
  await client.request({ type: "UpdateSession", sessionId: pinnedTask, pin: "global" });

  const nestedTask = (await client.request({
    type: "Delegate",
    sessionId: pinnedTask,
    delegationId: "d-nested",
    targetRuntimeId: runtime.id,
    projectId: "work",
    canDelegate: false,
    task: "done",
    notification: "none",
  })).childSessionId!;
  await idle(nestedTask);

  // 从本机派出任务分叉出来的独立普通对话（必须保留）。
  const taskSnapshot = await client.request({ type: "GetSnapshot", sessionId: pinnedTask });
  const firstTurn = taskSnapshot.entities.find(e => e.type === "Turn")!;
  const forked = await client.request({
    type: "ForkSession",
    sessionId: pinnedTask,
    at: { kind: "turn", id: firstTurn.id },
    title: "独立分叉",
  });

  // 在 Domo 下挂载一个原生只读子 Agent 记录。
  const subagentId = "subagent-1";
  const db = new DatabaseSync(files.database);
  try {
    const subSession: Session = {
      type: "Session",
      id: subagentId,
      projectId: domo.projectId,
      runtimeId: runtime.id,
      kind: "subagent",
      readOnly: true,
      canDelegate: false,
      parentSessionId: domo.id,
      parentItemId: "card-1",
      config: {},
    };
    db.prepare("INSERT INTO sessions(id, project_id, payload) VALUES (?, ?, ?)").run(
      subagentId,
      domo.projectId,
      JSON.stringify(subSession),
    );
  } finally {
    db.close();
  }

  // 创建 Domo 专属目录内容、私有记忆、任务账本，以及不应被删的项目共享记忆与项目代码文件。
  const agentDir = join(home, "agents", domo.id);
  writeFileSync(join(agentDir, "notes.md"), "domo notes");
  const memoryDir = join(home, "plugin-data", "memory", "agents", hash("sha256", JSON.stringify(domo.id)));
  mkdirSync(memoryDir, { recursive: true });
  writeFileSync(join(memoryDir, "m1.json"), "{}");
  const sharedMemoryDir = join(home, "plugin-data", "memory", "projects", hash("sha256", JSON.stringify("work")));
  mkdirSync(sharedMemoryDir, { recursive: true });
  writeFileSync(join(sharedMemoryDir, "p1.json"), "{}");
  const ledgerFile = join(home, "plugin-data", "super-agent", hash("sha256", domo.id) + ".json");
  mkdirSync(join(home, "plugin-data", "super-agent"), { recursive: true });
  writeFileSync(ledgerFile, "{}");
  const projectCode = join(home, "keep-code.txt");
  writeFileSync(projectCode, "safe");

  // 第二个客户端订阅列表与被删会话，验证实时推送与流关闭。
  const peerClient = await Client.connect(files.socket);
  const deletedEvents: string[][] = [];
  const listChanges: string[] = [];
  const endedStreams: StreamEnd[] = [];
  peerClient.on("deleted", ids => deletedEvents.push(ids));
  peerClient.on("list", list => listChanges.push(list));
  peerClient.on("stream", msg => {
    if (msg.type === "StreamEnd") endedStreams.push(msg);
  });
  await peerClient.request({ type: "ListSessions", subscribe: true });
  const sub = await peerClient.request({ type: "Subscribe", sessionId: topic.id, cursor: 0 });

  // 执行永久删除。
  const deleted = await client.request({ type: "DeleteSession", sessionId: domo.id }, "del-req-1");
  const expectedDeleted = [domo.id, topic.id, pinnedTask, nestedTask, subagentId];
  expect(new Set(deleted.sessionIds)).toEqual(new Set(expectedDeleted));
  // 同一 requestId 幂等重发应返回一致结果。
  expect(await client.request({ type: "DeleteSession", sessionId: domo.id }, "del-req-1")).toEqual(deleted);

  // 被删会话全部从列表和数据库消失，头像和 Domo 专属附件被清理。
  const remaining = (await client.request({ type: "ListSessions", includeArchived: true })).sessions.map(s => s.id);
  for (const id of expectedDeleted) {
    expect(remaining).not.toContain(id);
    await expect(client.request({ type: "GetSnapshot", sessionId: id })).rejects.toMatchObject({ detail: { code: "SessionNotFound" } });
  }
  expect(existsSync(agentDir)).toBe(false);
  expect(existsSync(memoryDir)).toBe(false);
  expect(existsSync(ledgerFile)).toBe(false);
  expect(existsSync(join(home, "data", "attachments", domoAttachId))).toBe(false);

  // 保留分叉对话、其他 Domo、普通对话、项目代码、项目共享记忆与普通对话附件。
  expect(remaining).toEqual(expect.arrayContaining([forked.id, otherDomo.id, regular.id]));
  expect(existsSync(sharedMemoryDir)).toBe(true);
  expect(existsSync(projectCode)).toBe(true);
  expect(existsSync(join(home, "data", "attachments", keepAttachId))).toBe(true);
  // 删后分叉对话仍能正常读取快照和委派树，不因源会话消失崩溃。
  expect(await client.request({ type: "GetSnapshot", sessionId: forked.id })).toMatchObject({ type: "Snapshot" });
  expect(await client.request({ type: "GetDelegationTree", sessionId: forked.id })).toMatchObject({ type: "DelegationTree" });

  // 验证其他客户端实时收到 SessionsDeleted、ListChanged 和 StreamEnd。
  await wait(() => {
    expect(deletedEvents.flat()).toEqual(expect.arrayContaining(expectedDeleted));
    expect(listChanges).toContain("sessions");
    expect(endedStreams).toContainEqual({ type: "StreamEnd", streamId: sub.streamId, reason: "deleted" });
  });
  peerClient.close();
});

it("删除 Domo 前先停止运行中的轮次与后台命令", async () => {
  const driver = new TrackedRuntime();
  const { client, runtime, createDomo, idle } = await setup(driver);
  const domo = await createDomo("运行中总管");
  await client.request({ type: "SendTurn", sessionId: domo.id, text: "done" });
  await idle(domo.id);

  // 在 Domo 主会话标记原生后台命令运行中，并派出一个阻塞中的本机任务。
  const domoNative = driver.natives.get(domo.id)!;
  Object.assign(domoNative, { background: true });

  const runningTask = (await client.request({
    type: "Delegate",
    sessionId: domo.id,
    delegationId: "d-running",
    targetRuntimeId: runtime.id,
    projectId: "work",
    canDelegate: false,
    task: "wait",
    notification: "none",
  })).childSessionId!;
  await wait(() => expect(driver.natives.has(runningTask)).toBe(true));

  const deleted = await client.request({ type: "DeleteSession", sessionId: domo.id });
  expect(new Set(deleted.sessionIds)).toEqual(new Set([domo.id, runningTask]));
  expect(driver.cancelled).toContain(runningTask);
  expect(driver.closed).toEqual(expect.arrayContaining([domo.id, runningTask]));
  const remaining = (await client.request({ type: "ListSessions", includeArchived: true })).sessions.map(s => s.id);
  expect(remaining).not.toContain(domo.id);
  expect(remaining).not.toContain(runningTask);
});

it("分叉对话引用 Domo 专属目录时，删除 Domo 保留该 scratch 项目和磁盘目录以便分叉对话续聊", async () => {
  const { client, runtime, idle, home } = await setup();
  // 不指定负责项目，Domo 仅拥有自己的 scratch:<domoId> 目录。
  const domo = await client.request({
    type: "CreateSession",
    runtimeId: runtime.id,
    title: "无项目总管",
    plugins: [{ pluginId: "boss" }] satisfies Session["plugins"],
    config: { permissionMode: "auto", modelId: "demo" },
  });
  const taskId = (await client.request({
    type: "Delegate",
    sessionId: domo.id,
    delegationId: "d-scratch",
    targetRuntimeId: runtime.id,
    canDelegate: false,
    task: "done",
    notification: "none",
  })).childSessionId!;
  await idle(taskId);

  const taskSnap = await client.request({ type: "GetSnapshot", sessionId: taskId });
  const firstTurn = taskSnap.entities.find(e => e.type === "Turn")!;
  const forked = await client.request({
    type: "ForkSession",
    sessionId: taskId,
    at: { kind: "turn", id: firstTurn.id },
    title: "专属目录分叉",
  });
  expect(forked.projectId).toBe(domo.projectId);

  const agentDir = join(home, "agents", domo.id);
  writeFileSync(join(agentDir, "shared.txt"), "keep for fork");

  const deleted = await client.request({ type: "DeleteSession", sessionId: domo.id });
  expect(new Set(deleted.sessionIds)).toEqual(new Set([domo.id, taskId]));

  // 分叉对话仍引用 scratch:<domoId>，因此专属目录和项目记录均保留，且可正常续聊。
  expect(existsSync(join(agentDir, "shared.txt"))).toBe(true);
  await client.request({ type: "SendTurn", sessionId: forked.id, text: "continue" });
  await idle(forked.id);
  const afterSnap = await client.request({ type: "GetSnapshot", sessionId: forked.id });
  expect(afterSnap.entities.filter(e => e.type === "Turn")).toHaveLength(1);
});

it("专属目录不可删时隔离磁盘清理异常：记忆和账本仍被删除且命令正常返回", async () => {
  const { client, createDomo, home } = await setup();
  const domo = await createDomo("只读目录总管");
  const agentDir = join(home, "agents", domo.id);
  const lockedSubdir = join(agentDir, "locked");
  mkdirSync(lockedSubdir, { recursive: true });
  writeFileSync(join(lockedSubdir, "keep.txt"), "readonly");

  const memoryDir = join(home, "plugin-data", "memory", "agents", hash("sha256", JSON.stringify(domo.id)));
  mkdirSync(memoryDir, { recursive: true });
  writeFileSync(join(memoryDir, "m1.json"), "{}");
  const ledgerFile = join(home, "plugin-data", "super-agent", hash("sha256", domo.id) + ".json");
  mkdirSync(join(home, "plugin-data", "super-agent"), { recursive: true });
  writeFileSync(ledgerFile, "{}");

  // 去掉 lockedSubdir 的写权限，使 rmSync(agentDir) 在删除内部文件时失败。
  chmodSync(lockedSubdir, 0o500);
  try {
    const deleted = await client.request({ type: "DeleteSession", sessionId: domo.id });
    expect(deleted.sessionIds).toEqual([domo.id]);
    expect(existsSync(memoryDir)).toBe(false);
    expect(existsSync(ledgerFile)).toBe(false);
    const remaining = (await client.request({ type: "ListSessions", includeArchived: true })).sessions.map(s => s.id);
    expect(remaining).not.toContain(domo.id);
  } finally {
    chmodSync(lockedSubdir, 0o700);
  }
});
