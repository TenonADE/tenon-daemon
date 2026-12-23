import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { PluginToolArguments, SessionPlugin } from "@tenonade/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { call } from "../src/mcp/server.js";
import { paths, writePrivateJson } from "../src/paths.js";
import { FakeRuntime } from "./fake-runtime.js";
import { useCli } from "./cli.js";
import { tempHome } from "./helpers.js";

const builtins = resolve("dist/builtins");
const bundled = ["files", "git", "memory", "remote-hand", "requests", "super-agent", "terminal", "usage"];
const memory: SessionPlugin = { pluginId: "memory" };
const managed: SessionPlugin[] = [{ pluginId: "super-agent", projectIds: ["a", "b"] }];
const denied = { detail: { code: "PermissionDenied" } };

async function setup() {
  const home = tempHome(), files = paths(home);
  const projects = ["a", "b", "c"].map(id => ({ id, name: id, path: tempHome() }));
  writePrivateJson(files.config, { projects, instructions: { base: false } });
  const driver = new FakeRuntime();
  const pi = Object.assign(new FakeRuntime(), { harness: "pi" as string });
  pi.capabilities.permissionModes = ["full-access"];
  pi.capabilities.defaultPermissionMode = "full-access";
  async function start() {
    const daemon = await startDaemon({ home, builtins, drivers: [driver, pi] });
    onTestFinished(() => daemon.close());
    const client = await Client.connect(files.socket);
    onTestFinished(() => client.close());
    const list = async () => (await client.request({ type: "ListPlugins" })).plugins;
    const memoryInfo = async () => (await list()).find(p => p.manifest.id === "memory");
    const runtimeId = (await client.request({ type: "ListRuntimes" })).runtimes[0]!.id;
    const enable = (pluginId: string, enabled = true, autoBind?: boolean) =>
      client.request({ type: "SetPluginEnabled", pluginId, enabled, autoBind });
    const create = async (projectId = "a", plugins?: SessionPlugin[]) => {
      const { id } = await client.request({ type: "CreateSession", runtimeId, projectId, plugins, delegationTools: !!plugins });
      return { id, ...await agent(id) };
    };
    async function agent(id: string) {
      const mcp = await Client.connect(files.socket, { sessionId: id });
      onTestFinished(() => mcp.close());
      const invoke = (name: string, args: PluginToolArguments = {}) => call(mcp, id, name, args);
      async function data(name: string, args: PluginToolArguments = {}) {
        const result = await invoke(name, args);
        if (!("type" in result) || result.type !== "PluginToolResult") throw new Error("Expected a plugin tool");
        return JSON.parse(result.text);
      }
      return { invoke, data };
    }
    return { daemon, client, list, memoryInfo, runtimeId, enable, create, agent };
  }
  return { ...await start(), home, projects, driver, start };
}

// 单仓不含发行包，跨仓用 pnpm build:bundled 后运行本组测试。
describe.skipIf(!bundled.every(id => existsSync(resolve(builtins, id, "tenon-plugin.json"))))("发行内置插件", () => {
  it("命令行可新建及修改多项目绑定，@ 多个会话后保留引用", async () => {
    const { create, home, runtimeId } = await setup();
    const cli = useCli(home);
    await cli("plugin", "enable", "super-agent");
    const session = await cli("session", "create", "--runtime", runtimeId, "--project", "a", "--title", "release",
      "--plugin", "super-agent", "--managed-project", "b");
    expect(session).toMatchObject({ title: "release", plugins: [...managed, memory] });
    const changed = await cli("session", "plugins", session.id, "--managed-project", "c");
    expect(changed.plugins).toEqual([{ pluginId: "super-agent", projectIds: ["a", "c"] }, memory]);
    const a = await create(), b = await create();
    const turn = await cli("send", session.id, "Read both", "--reference", a.id, "--reference", b.id);
    expect(turn.references).toEqual([a.id, b.id]);
  });

  it("移除项目时收缩其他 Super Agent 的范围，它的工作项目不能移除", async () => {
    const { client, projects, home, enable, create } = await setup();
    await enable("super-agent");
    const owner = await create("a", [{ pluginId: "super-agent" }]);
    const manager = await create("c", [{ pluginId: "super-agent", projectIds: ["c", "a", "b"] }]);
    const remove = (projectId: string) => client.request({ type: "RemoveProject", projectId });
    await expect(remove("a")).rejects.toMatchObject({ detail: { code: "SuperAgentProject", sessionId: owner.id } });
    const session = async (id: string) => (await client.request({ type: "ListSessions" })).sessions.find(s => s.id === id);
    expect((await session(manager.id))?.plugins).toEqual([{ pluginId: "super-agent", projectIds: ["c", "a", "b"] }, memory]);
    await client.request({ type: "UpdateSession", sessionId: owner.id, archived: true });
    expect(await useCli(home)("project", "remove", "a")).toEqual({ type: "ProjectRemoved", superAgentIds: [manager.id] });
    expect((await session(manager.id))?.plugins).toEqual([{ pluginId: "super-agent", projectIds: ["c", "b"] }, memory]);
    await client.request({ type: "AddProject", path: projects[0]!.path });
    expect((await session(manager.id))?.plugins).toEqual([{ pluginId: "super-agent", projectIds: ["c", "b"] }, memory]);
  });

  it("默认关闭，只对绑定的会话生效，按项目共享，重启保留，关闭后即刻撤销工具且不改仓库", async () => {
    const { daemon, client, projects, home, driver, list, enable, create, start } = await setup();
    const panel = (id: string) => ({ enabled: true, status: "idle", manifest: { id } });
    const off = (id: string) => ({ builtin: true, enabled: false, manifest: { id } });
    expect(await list()).toMatchObject([panel("files"), panel("git"), { ...off("memory"), autoBind: false },
      { ...off("remote-hand"), peer: false }, panel("requests"), off("super-agent"), panel("terminal"), panel("usage")]);
    expect((await list()).filter(p => "autoBind" in p).map(p => p.manifest.id)).toEqual(["memory"]);
    await expect(client.request({ type: "RemovePlugin", pluginId: "memory" })).rejects.toMatchObject({ detail: { code: "Forbidden" } });
    const original = await create();
    expect(await enable("memory")).toMatchObject({ status: "running", autoBind: false });
    await client.request({ type: "SendTurn", sessionId: original.id, text: "prompt" });
    const injected = async () => (await client.request({ type: "GetSessionInjections", sessionId: original.id })).items;
    expect(await injected()).toEqual([]);
    await vi.waitFor(() => client.request({ type: "SetSessionPlugins", sessionId: original.id, plugins: [memory] }),
      { timeout: 10_000 });
    const items = await injected();
    expect(items.map(i => i.name)).toEqual(["memory_list", "memory_search", "memory_item"]);
    expect(items.every(i => i.kind === "mcpTool")).toBe(true);
    await expect((await create()).data("memory_list")).rejects.toMatchObject(denied);
    const writer = await create("a", [memory]);
    const entry = { id: "build", content: "strictly private baseline" };
    await writer.data("memory_item", { ...entry, op: "create" });
    await client.request({ type: "SendTurn", sessionId: original.id, text: "again" });
    expect(driver.turns.map(t => t.text)).toEqual(["prompt", "again"]);
    expect(await (await create("a", [memory])).data("memory_list")).toEqual([entry]);
    expect(await (await create("b", [memory])).data("memory_list")).toEqual([]);
    await expect(writer.data("memory_list", { projectId: "b" })).rejects.toMatchObject({ detail: { code: "PluginError" } });
    await expect(writer.data("memory_list", { sessionId: "forged" })).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
    expect(readdirSync(resolve(home, "plugin-data/memory/projects"))).toHaveLength(1);
    for (const project of projects) expect(readdirSync(project.path)).toEqual([]);
    await daemon.close();
    const after = await start();
    await vi.waitFor(async () => expect((await after.memoryInfo())?.status).toBe("running"), { timeout: 10_000 });
    const reader = await after.create("a", [memory]);
    expect(await reader.data("memory_search", { keyword: "baseline" })).toEqual([{ id: "build", lines: [entry.content] }]);
    await after.enable("memory", false);
    await expect(reader.data("memory_list")).rejects.toMatchObject(denied);
  }, 30_000);

  it("对所有会话生效是单独的开关，重启保留，停用后复位", async () => {
    const { daemon, enable, create, start, home } = await setup();
    const enabled = await useCli(home)("plugin", "enable", "memory", "--all-sessions", "true");
    expect(enabled).toMatchObject({ status: "running", autoBind: true });
    expect(await (await create()).data("memory_list")).toEqual([]);
    await expect(enable("super-agent", true, true)).rejects.toMatchObject({ detail: { code: "Forbidden" } });
    await daemon.close();
    const after = await start();
    await vi.waitFor(async () => expect(await after.memoryInfo()).toMatchObject({ status: "running", autoBind: true }),
      { timeout: 10_000 });
    expect(await (await after.create()).data("memory_list")).toEqual([]);
    expect(await after.enable("memory", true, false)).toMatchObject({ enabled: true, autoBind: false });
    await expect((await after.create()).data("memory_list")).rejects.toMatchObject(denied);
    await after.enable("memory", true, true);
    expect(await after.enable("memory", false)).toMatchObject({ autoBind: false });
    expect(await after.enable("memory")).toMatchObject({ autoBind: false });
  }, 30_000);

  it("多个负责人可同时负责相同项目，任务、会话和私有记忆隔离，读写项目记忆受绑定限制", async () => {
    const { create, client, enable, memoryInfo, runtimeId } = await setup();
    const before = await create();
    expect((await enable("super-agent")).status).toBe("running");
    const one = await create("a", managed);
    const two = await create("b", managed);
    // 创建 Super Agent 只为它自己打开记忆。
    expect(await memoryInfo()).toMatchObject({ enabled: true, status: "running", autoBind: false });
    for (const session of [before, await create()]) await expect(session.data("memory_list")).rejects.toMatchObject(denied);
    const unrelated = await create("b", [memory]);
    expect(await one.invoke("list_projects")).toEqual([{ id: "a", name: "a" }, { id: "b", name: "b" }]);
    const content = { op: "create", id: "x", content: "one only" };
    await one.data("memory_item", content);
    await one.data("memory_item", { ...content, projectId: "b", content: "shared" });
    expect(await two.data("memory_list")).toEqual([]);
    expect(await two.data("memory_list", { projectId: "b" })).toEqual([{ id: "x", content: "shared" }]);
    expect(await unrelated.data("memory_list")).toEqual([{ id: "x", content: "shared" }]);
    expect(await one.data("memory_item", { id: "x", op: "read" })).toEqual({ id: "x", content: "one only" });
    const job = { targetRuntimeId: runtimeId, delegationId: "d", task: "work", notification: "none", canDelegate: false };
    const edge = await one.invoke("delegate", { ...job, projectId: "b" });
    if (!("type" in edge) || edge.type !== "Delegation") throw new Error("Missing delegation");
    expect(edge.projectId).toBe("b");
    const child = { sessionId: edge.childSessionId! };
    expect(await one.invoke("read_session", child)).toMatchObject({ items: [{ text: "work" }, { text: "work" }] });
    await expect(two.invoke("read_session", child)).rejects.toMatchObject(denied);
    await expect(one.invoke("read_session", { sessionId: unrelated.id })).rejects.toMatchObject(denied);
    await expect(one.invoke("delegate", { ...job, projectId: "c", delegationId: "outside" })).rejects.toMatchObject(denied);
    await one.data("task", { op: "upsert", title: "Build", delegationIds: ["d"] });
    expect((await one.data("task", { op: "list" })).tasks).toMatchObject([{ title: "Build", delegations: [{ delegationId: "d" }] }]);
    expect((await two.data("task", { op: "list" })).tasks).toEqual([]);
    expect(await one.invoke("send_message", { ...child, text: "continue" })).toMatchObject({ type: "Turn" });
    await expect(client.request({ type: "SetSessionPlugins", ...child, plugins: managed }))
      .rejects.toMatchObject({ detail: { code: "InvalidPlugin" } });
    await expect(create("c", managed)).rejects.toMatchObject({ detail: { code: "InvalidPlugin" } });
    const pi = (await client.request({ type: "ListRuntimes" })).runtimes[1]!;
    expect(await one.invoke("delegate", { ...job, targetRuntimeId: pi.id, delegationId: "pi", projectId: "b" }))
      .toMatchObject({ state: "queued", permissionRequest: { harness: "pi" } });
    await client.request({ type: "SetSessionPlugins", sessionId: one.id, plugins: [{ pluginId: "super-agent", projectIds: ["a"] }, memory] });
    await expect(client.request({ type: "DecideDelegation", sessionId: one.id, delegationId: "pi", decision: "allowOnce" }))
      .rejects.toMatchObject({ detail: { code: "NotPending" } });
    await expect(one.invoke("read_session", child)).rejects.toMatchObject(denied);
    await expect(one.data("memory_list", { projectId: "b" })).rejects.toMatchObject({ detail: { code: "PluginError" } });
    await enable("super-agent", false);
    expect(await one.data("memory_list")).toEqual([{ id: "x", content: "one only" }]);
    await expect(one.invoke("list_projects")).rejects.toMatchObject(denied);
  });

  it("普通会话改为 Super Agent 时也打开记忆，之后按用户的选择保留或关闭", async () => {
    const { create, client, enable } = await setup();
    await enable("super-agent");
    const { id: sessionId } = await create();
    const bind = async (plugins: SessionPlugin[]) =>
      (await client.request({ type: "SetSessionPlugins", sessionId, plugins })).plugins;
    expect(await bind(managed)).toEqual([...managed, memory]);
    expect(await bind(managed)).toEqual(managed);
  });
});
