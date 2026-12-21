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
const both = ["memory", "super-agent"];
const managed: SessionPlugin[] = [{ pluginId: "super-agent", projectIds: ["a", "b"] }];
const denied = { detail: { code: "PermissionDenied" } };

async function setup() {
  const home = tempHome(), files = paths(home);
  const projects = ["a", "b", "c"].map(id => ({ id, name: id, path: tempHome() }));
  writePrivateJson(files.config, { projects });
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
    const runtimeId = (await client.request({ type: "ListRuntimes" })).runtimes[0]!.id;
    const enable = (pluginId: string, enabled = true) => client.request({ type: "SetPluginEnabled", pluginId, enabled });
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
    return { daemon, client, list, runtimeId, enable, create, agent };
  }
  return { ...await start(), home, projects, driver, start };
}

// 单仓不含发行包，跨仓用 pnpm build:bundled 后运行本组测试。
describe.skipIf(!both.every(id => existsSync(resolve(builtins, id, "tenon-plugin.json"))))("发行内置插件", () => {
  it("命令行可新建及修改多项目绑定，@ 多个会话后保留引用", async () => {
    const { create, home, runtimeId } = await setup();
    const cli = useCli(home);
    await cli("plugin", "enable", "super-agent");
    const session = await cli("session", "create", "--runtime", runtimeId, "--project", "a", "--title", "release",
      "--plugin", "super-agent", "--managed-project", "b");
    expect(session).toMatchObject({ title: "release", plugins: managed });
    const changed = await cli("session", "plugins", session.id, "--managed-project", "c");
    expect(changed.plugins[0].projectIds).toEqual(["a", "c"]);
    const a = await create(), b = await create();
    const turn = await cli("send", session.id, "Read both", "--reference", a.id, "--reference", b.id);
    expect(turn.references).toEqual([a.id, b.id]);
  });

  it("默认关闭，一次启用自动绑定，按项目共享，重启保留，关闭后即刻撤销工具且不改仓库", async () => {
    const { daemon, client, projects, home, driver, list, enable, create, start } = await setup();
    expect(await list()).toMatchObject([{ builtin: true, enabled: false, autoBind: true }, { builtin: true, enabled: false }]);
    await expect(client.request({ type: "RemovePlugin", pluginId: "memory" })).rejects.toMatchObject({ detail: { code: "Forbidden" } });
    const original = await create();
    await expect(original.data("memory_list")).rejects.toMatchObject(denied);
    expect((await enable("memory")).status).toBe("running");
    const writer = await create();
    const entry = { id: "build", content: "strictly private baseline" };
    await writer.data("memory_item", { ...entry, op: "create" });
    await client.request({ type: "SendTurn", sessionId: original.id, text: "prompt" });
    expect(driver.turns.at(-1)?.text).toBe("prompt");
    const { items } = await client.request({ type: "GetSessionInjections", sessionId: original.id });
    expect(items.map(i => i.name)).toEqual(["memory_list", "memory_search", "memory_item"]);
    expect(items.every(i => i.kind === "mcpTool")).toBe(true);
    expect(await (await create()).data("memory_list")).toEqual([entry]);
    expect(await (await create("b")).data("memory_list")).toEqual([]);
    await expect(writer.data("memory_list", { projectId: "b" })).rejects.toMatchObject({ detail: { code: "PluginError" } });
    await expect(writer.data("memory_list", { sessionId: "forged" })).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
    expect(readdirSync(resolve(home, "plugin-data/memory/projects"))).toHaveLength(1);
    for (const project of projects) expect(readdirSync(project.path)).toEqual([]);
    await daemon.close();
    const after = await start();
    await vi.waitFor(async () => expect((await after.list())[0]?.status).toBe("running"));
    const reader = await after.create();
    expect(await reader.data("memory_search", { keyword: "baseline" })).toEqual([{ id: "build", lines: [entry.content] }]);
    await after.enable("memory", false);
    await expect(reader.data("memory_list")).rejects.toMatchObject(denied);
  });

  it("多个负责人可同时负责相同项目，任务、会话和私有记忆隔离，读写项目记忆受绑定限制", async () => {
    const { create, client, enable, runtimeId } = await setup();
    for (const id of both) expect((await enable(id)).status).toBe("running");
    const one = await create("a", managed);
    const two = await create("b", managed);
    const unrelated = await create("b");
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
    expect(await one.invoke("read_session", child)).toMatchObject(child);
    await expect(two.invoke("read_session", child)).rejects.toMatchObject(denied);
    await expect(one.invoke("read_session", { sessionId: unrelated.id })).rejects.toMatchObject(denied);
    await expect(one.invoke("delegate", { ...job, projectId: "c", delegationId: "outside" })).rejects.toMatchObject(denied);
    await one.data("task", { op: "upsert", title: "Build", delegationIds: ["d"] });
    expect((await one.data("task", { op: "list" })).versions).toHaveLength(1);
    expect((await two.data("task", { op: "list" })).versions).toHaveLength(0);
    expect(await one.invoke("send_message", { ...child, text: "continue" })).toMatchObject({ type: "Turn" });
    await expect(client.request({ type: "SetSessionPlugins", ...child, plugins: managed }))
      .rejects.toMatchObject({ detail: { code: "InvalidPlugin" } });
    await expect(create("c", managed)).rejects.toMatchObject({ detail: { code: "InvalidPlugin" } });
    const pi = (await client.request({ type: "ListRuntimes" })).runtimes[1]!;
    expect(await one.invoke("delegate", { ...job, targetRuntimeId: pi.id, delegationId: "pi", projectId: "b" }))
      .toMatchObject({ state: "queued", permissionRequest: { harness: "pi" } });
    await client.request({ type: "SetSessionPlugins", sessionId: one.id, plugins: [{ pluginId: "super-agent", projectIds: ["a"] }] });
    await expect(client.request({ type: "DecideDelegation", sessionId: one.id, delegationId: "pi", decision: "allowOnce" }))
      .rejects.toMatchObject({ detail: { code: "NotPending" } });
    await expect(one.invoke("read_session", child)).rejects.toMatchObject(denied);
    await expect(one.data("memory_list", { projectId: "b" })).rejects.toMatchObject({ detail: { code: "PluginError" } });
    await enable("super-agent", false);
    expect(await one.data("memory_list")).toEqual([{ id: "x", content: "one only" }]);
    expect(await (await create()).data("memory_list")).toEqual([]);
    await expect(one.invoke("list_projects")).rejects.toMatchObject(denied);
  });
});
