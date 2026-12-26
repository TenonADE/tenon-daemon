import { existsSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { FakeRuntime } from "./fake-runtime.js";
import { launch } from "./socket.js";
import type { RuntimeEvent } from "../src/runtime/driver.js";

it("临时工作区逐根隔离，委派、交接和重启复用，MCP 访问仍受项目和父链限制", async () => {
  const driver = new FakeRuntime();
  const other = new FakeRuntime();
  Object.assign(other, { accountId: "other" });
  const start = vi.spyOn(driver, "startSession");
  const moved = vi.spyOn(other, "startSession");
  const resume = vi.spyOn(other, "resumeSession");
  const { client, home, files, runtime, daemon, connect } = await launch(driver, other);
  const create = { type: "CreateSession", runtimeId: runtime.id } as const;
  const root = await client.request(create, "unique");
  expect(await client.request(create, "unique")).toEqual(root);
  const sessionId = root.id;
  const unrelated = await client.request(create);
  expect(root.projectId).not.toBe(unrelated.projectId);
  const list = await client.request({ type: "ListProjects" });
  const scratch = list.projects.filter(p => p.kind === "scratch");
  expect(scratch.map(p => p.id)).toEqual([root.projectId, unrelated.projectId]);
  const project = scratch[0]!;
  expect(dirname(project.path)).toBe(join(home, "scratch"));
  expect(statSync(project.path).mode & 0o777).toBe(0o700);
  expect(start.mock.calls[0]![0].project).toEqual(project);
  const marker = join(project.path, "marker");
  writeFileSync(marker, "saved");
  const scoped = await Client.connect(files.socket, { sessionId });
  onTestFinished(() => scoped.close());
  const delegate = { type: "Delegate", sessionId, targetRuntimeId: runtime.id, canDelegate: false,
    task: "done", delegationId: "child", notification: "none" } as const;
  await expect(scoped.request({ ...delegate, projectId: unrelated.projectId })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  await expect(scoped.request({ type: "GetSnapshot", sessionId: unrelated.id })).rejects.toMatchObject({ detail: { code: "PermissionDenied" } });
  const child = await scoped.request(delegate);
  expect(child.projectId).toBe(root.projectId);
  expect(start.mock.calls.at(-1)![0].project).toEqual(project);
  expect((await scoped.request({ type: "ListSessions" })).sessions.map(s => s.id)).toEqual([child.childSessionId, root.id]);
  const toRuntimeId = (await client.request({ type: "ListRuntimes" })).runtimes[1]!.id;
  const { id } = await client.request({ type: "Handoff", sessionId, toRuntimeId });
  expect(moved.mock.calls[0]![0].project).toEqual(project);
  await client.request({ type: "SendTurn", sessionId: id, text: "first" });
  await daemon.close();
  const restarted = await startDaemon({ home, drivers: [driver, other] });
  onTestFinished(() => restarted.close());
  const next = await connect();
  expect(await next.request({ type: "ListProjects" })).toEqual(list);
  await next.request({ type: "SendTurn", sessionId: id, text: "second" });
  expect(resume.mock.calls[0]![0].project).toEqual(project);
  expect(readFileSync(marker, "utf8")).toBe("saved");
});

it("显式未知项目不分配目录，分配失败或旧目录变成链接时拒绝启动", async () => {
  const { client, home, runtime, driver } = await launch();
  const create = { type: "CreateSession", runtimeId: runtime.id } as const;
  await expect(client.request({ ...create, projectId: "missing" })).rejects.toMatchObject({ detail: { code: "ProjectNotFound" } });
  const dir = join(home, "scratch");
  expect(existsSync(dir)).toBe(false);
  const root = await client.request(create);
  const project = (await client.request({ type: "ListProjects" })).projects.find(p => p.id === root.projectId)!;
  renameSync(project.path, project.path + "-kept");
  symlinkSync(home, project.path);
  await expect(client.request({ ...create, projectId: root.projectId })).rejects.toMatchObject({ detail: { code: "WorkspaceUnavailable" } });
  renameSync(dir, dir + "-kept");
  symlinkSync(home, dir);
  await expect(client.request(create)).rejects.toMatchObject({ detail: { code: "WorkspaceUnavailable" } });
  expect(driver.started).toHaveLength(1);
});

it("原生只读子任务沿用同一个临时项目，启动失败不登记项目", async () => {
  const { driver, client, runtime } = await launch();
  const open = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementationOnce(async input => Object.assign(await open(input), {
    async *sendTurn(): AsyncIterable<RuntimeEvent> {
      yield { type: "ChildStarted", id: "task", task: "work" };
      yield { type: "ChildEnded", id: "task", status: "completed", result: "done" };
      yield { type: "TurnEnded", status: "completed" };
    },
  })).mockRejectedValueOnce(new Error("failed"));
  const create = { type: "CreateSession", runtimeId: runtime.id } as const;
  const root = await client.request(create);
  await client.request({ type: "SendTurn", sessionId: root.id, text: "go" });
  await vi.waitFor(async () => expect((await client.request({ type: "ListSessions", projectId: root.projectId })).sessions)
    .toMatchObject([{ kind: "subagent", canDelegate: false }, { id: root.id }]));
  await expect(client.request(create)).rejects.toMatchObject({ detail: { code: "InternalError" } });
  expect((await client.request({ type: "ListProjects" })).projects.filter(p => p.kind === "scratch")).toHaveLength(1);
});

it("无项目空会话在首次输入前重启，没有原生历史时沿用原工作区重新打开", async () => {
  const { client, driver, runtime, daemon, connect, home } = await launch();
  const child = await client.request({ type: "CreateSession", runtimeId: runtime.id });
  const project = (await client.request({ type: "ListProjects" })).projects.find(p => p.id === child.projectId);
  await daemon.close();
  const fresh = new FakeRuntime();
  const start = vi.spyOn(fresh, "startSession");
  const restarted = await startDaemon({ home, drivers: [fresh] });
  onTestFinished(() => restarted.close());
  const next = await connect();
  const turn = await next.request({ type: "SendTurn", sessionId: child.id, text: "first" });
  expect(turn.text).toBe("first");
  expect(start.mock.calls[0]![0].project).toEqual(project);
  expect(driver.turns).toHaveLength(0);
  expect(fresh.resumed).toHaveLength(0);
  expect(fresh.turns).toHaveLength(1);
});
