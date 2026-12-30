import { once } from "node:events";
import {
  cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginActionValues } from "@tenonade/protocol";
import { decodePluginManifest } from "@tenonade/protocol/plugin-manifest";
import { expect, it, onTestFinished, vi } from "vitest";
import { startDaemon } from "../src/api/server.js";
import { Client } from "../src/api/client.js";
import { paths } from "../src/paths.js";
import { tempHome } from "./helpers.js";
import { launch } from "./socket.js";

const probe = resolve("test/fixtures/plugins/probe");
const pluginId = "probe";
const view = { type: "GetPluginView", pluginId, viewId: "recent" } as const;
const enable = { type: "SetPluginEnabled", pluginId, enabled: true } as const;
const disable = { ...enable, enabled: false };
const remove = { type: "RemovePlugin", pluginId } as const;
const action = (values: PluginActionValues) => ({ type: "InvokePluginAction", pluginId, actionId: "echo", values } as const);

async function setup() {
  const instance = await launch();
  const { home, client } = instance;
  const path = tempHome();
  cpSync(probe, path, { recursive: true });
  const file = join(path, "tenon-plugin.json");
  const manifest = decodePluginManifest(JSON.parse(readFileSync(file, "utf8")));
  const data = join(home, "plugin-data", pluginId);
  const installed = join(home, "plugins", pluginId);
  const save = () => writeFileSync(file, JSON.stringify(manifest));
  const inspect = () => client.request({ type: "InspectPlugin", path });
  async function install(link = false) {
    const { digest } = await inspect();
    return client.request({ type: "InstallPlugin", path, digest, link });
  }
  const starts = () => readFileSync(join(data, "starts"), "utf8").trim().split("\n").map(Number);
  const run = (text: string) => client.request(action({ text }));
  const info = async () => (await client.request({ type: "ListPlugins" })).plugins.find(p => p.manifest.id === pluginId)!;
  return { ...instance, path, data, installed, manifest, save, inspect, install, starts, run, info };
}

it("预览只读，估算逐项取整，拒绝未知贡献和目录变化，安装复制后默认停用", async () => {
  const { client, path, data, installed, manifest, save, inspect, install } = await setup();
  const mark = join(path, "executed");
  writeFileSync(join(path, manifest.entry),
    'import { writeFileSync } from "node:fs"; writeFileSync(' + JSON.stringify(mark) + ', "");');
  const tool = { name: "echo", description: "💬", inputSchema: { type: "object" as const } };
  manifest.contributes.session = { instructions: "一二三💬", tools: [tool, { ...tool, name: "test" }] };
  save();
  const { digest, estimatedTokens } = await inspect();
  expect(estimatedTokens).toBe(1 + Math.ceil([...JSON.stringify(tool)].length / 4) * 2);
  expect(existsSync(mark)).toBe(false);
  expect(existsSync(data)).toBe(false);
  const request = { type: "InstallPlugin", path, digest } as const;
  writeFileSync(join(path, "other"), "modified");
  await expect(client.request(request)).rejects.toMatchObject({ detail: { code: "PluginChanged" } });
  Object.assign(manifest.contributes, { unknown: true });
  save();
  await expect(inspect()).rejects.toThrow(/additional properties/);
  await expect(client.request(request)).rejects.toThrow(/additional properties/);
  Reflect.deleteProperty(manifest.contributes, "unknown");
  save();
  expect(await install()).toMatchObject({ manifest, enabled: false, status: "disabled" });
  expect(existsSync(mark)).toBe(false);
  expect(existsSync(data)).toBe(false);
  unlinkSync(join(path, manifest.entry));
  expect(existsSync(join(installed, manifest.entry))).toBe(true);
  await expect(client.request(view)).rejects.toMatchObject({ detail: { code: "PluginUnavailable" } });
});

it("拒绝同名动作和同一动作内重名的字段", async () => {
  const { manifest, save, inspect } = await setup();
  const actions = manifest.contributes.actions!;
  const echo = actions[0]!;
  actions.push(echo);
  save();
  await expect(inspect()).rejects.toThrow("Duplicate");
  actions.pop();
  echo.fields.push(echo.fields[0]!);
  save();
  await expect(inspect()).rejects.toThrow("Duplicate");
});

it("插件工具不能占用内置工具名", async () => {
  const { manifest, save, inspect } = await setup();
  for (const name of ["delegate", "approve", "read_history", "list_projects", "session_reference"]) {
    manifest.contributes.session = { tools: [{ name, description: "x", inputSchema: { type: "object" } }] };
    save();
    await expect(inspect()).rejects.toThrow("Duplicate tool name: " + name);
  }
});

it("链接入口在启用前被替换到目录外时拒绝运行，移除保留源目录", async () => {
  const { path, manifest, install, client } = await setup();
  await install(true);
  const entry = join(path, manifest.entry);
  unlinkSync(entry);
  symlinkSync(join(probe, manifest.entry), entry);
  expect(await client.request(enable)).toMatchObject({ status: "failed", error: "Invalid plugin entry" });
  await client.request(remove);
  expect(existsSync(entry)).toBe(true);
});

it("目录与视图可重复订阅、取消，动作完成推送刷新，移除只发 ID", async () => {
  const { client, install, run } = await setup();
  vi.stubEnv("PROBE_TOKEN", "private");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(client.features.plugins).toBe(true);
  const list = { type: "ListPlugins", subscribe: true } as const;
  expect(await client.request(list)).toMatchObject({ type: "PluginList", plugins: [{ manifest: { id: "workbench" } }] });
  await client.request(list);
  const added = once(client, "plugin");
  const info = await install();
  expect(await added).toEqual([{ type: "PluginUpdated", pluginId, plugin: info }]);
  expect(await client.request(enable)).toMatchObject({ status: "running" });
  await client.request({ ...list, subscribe: false });
  const updated = vi.fn(), changed = vi.fn();
  client.on("plugin", updated);
  client.on("pluginView", changed);
  for (let i = 0; i < 2; i++) expect(await client.request({ ...view, subscribe: true })).toMatchObject({ content: { items: [] } });
  const refresh = once(client, "pluginView");
  expect(await run("你好")).toEqual({ type: "PluginActionResult", text: "你好" });
  expect(await refresh).toEqual([{ type: "PluginViewChanged", pluginId, viewId: "recent" }]);
  expect(await client.request({ ...view, subscribe: false })).toMatchObject({ content: { items: [{ title: "你好" }] } });
  await run("second");
  await client.request(disable);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(updated).not.toHaveBeenCalled();
  await client.request(list);
  const deleted = once(client, "plugin");
  await client.request(remove);
  expect(await deleted).toEqual([{ type: "PluginUpdated", pluginId }]);
});

it("视图快照读取期间的变化在响应之后补推", async () => {
  const { client, install, data } = await setup();
  await install();
  await client.request(enable);
  writeFileSync(join(data, "change-during-read"), "");
  const order: string[] = [];
  const refresh = once(client, "pluginView").then(() => order.push("change"));
  await client.request({ ...view, subscribe: true });
  order.push("view");
  await refresh;
  expect(order).toEqual(["view", "change"]);
});

it("动作核对清单字段、选项和宿主选择器，无绑定时三种只读命令均不可见", async () => {
  const { manifest, save, install, client, create, run } = await setup();
  const { id } = await create();
  manifest.contributes.actions![0]!.fields.push(
    { id: "ok", type: "boolean", title: "确认" },
    { id: "choice", type: "enum", title: "选择", options: ["one"] },
    { id: "session", type: "selector", source: "session", title: "会话" },
    { id: "project", type: "selector", source: "project", title: "项目" },
  );
  save();
  await install();
  await client.request(enable);
  const values = { text: "yes", ok: false, choice: "one", session: id, project: "work" };
  const invalid: PluginActionValues[] = [{ text: true }, { ok: "false" }, { choice: "two" },
    { session: "missing" }, { project: "missing" }, { extra: true }];
  for (const bad of invalid) {
    await expect(client.request(action({ ...values, ...bad }))).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  }
  await expect(run("missing")).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  await expect(client.request({ ...action(values), actionId: "other" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  for (const type of ["GetSnapshot", "Subscribe", "GetDelegationTree"]) {
    expect(await client.request(action({ ...values, text: "read:" + type + ":" + id }))).toMatchObject({
      text: "Session outside plugin scope",
    });
  }
});

it("崩溃中止在途调用，按声明重启，超限后停在失败并允许手动重试", async () => {
  const { install, client, data, starts, run, info } = await setup();
  await install();
  await client.request(enable);
  const crash = join(data, "crash");
  writeFileSync(crash, "");
  await expect(run("crash")).rejects.toThrow();
  await vi.waitFor(async () => expect(await info()).toMatchObject({ enabled: true, status: "failed", error: expect.any(String) }));
  expect(starts()).toHaveLength(3);
  unlinkSync(crash);
  expect(await client.request(enable)).toMatchObject({ status: "running" });
  expect(starts()).toHaveLength(4);
  expect(await run("again")).toMatchObject({ text: "again" });
});

it("滑动窗口外的重启不计入本次额度，崩溃不会重放在途请求", async () => {
  const { manifest, save, install, data, client, run, starts, info } = await setup();
  manifest.restart = { max: 1, windowSec: 1 };
  save();
  await install();
  await client.request(enable);
  await client.request(enable);
  expect(starts()).toHaveLength(1);
  const waiting = expect(run("hang")).rejects.toThrow();
  await vi.waitFor(() => expect(existsSync(join(data, "waiting"))).toBe(true));
  for (const count of [2, 3]) {
    await expect(run("crash")).rejects.toThrow();
    await vi.waitFor(async () => {
      expect(starts()).toHaveLength(count);
      expect((await info()).status).toBe("running");
    });
    if (count === 2) {
      await waiting;
      await delay(1050);
    }
  }
});

it.each(["crash", "oversize", "wrong-result"])("未声明重启时 %s 断开且不重启", async mode => {
  const { manifest, save, install, client, run, starts, info } = await setup();
  delete manifest.restart;
  save();
  await install();
  await client.request(enable);
  await expect(run(mode)).rejects.toThrow();
  await vi.waitFor(async () => expect(await info()).toMatchObject({ status: "failed" }));
  expect(starts()).toHaveLength(1);
});

it("取消动作通知子进程，忽略迟到回复，停用回收忽略 SIGTERM 的后代", async () => {
  const { client, install, run, data, starts } = await setup();
  await install();
  await client.request(enable);
  const pending = client.request(action({ text: "hang" }), "cancel-me");
  await vi.waitFor(() => expect(existsSync(join(data, "waiting"))).toBe(true));
  client.cancel("cancel-me");
  await expect(pending).rejects.toMatchObject({ detail: { code: "Cancelled" } });
  await vi.waitFor(() => expect(readFileSync(join(data, "cancelled"), "utf8")).toBe(readFileSync(join(data, "waiting"), "utf8")));
  const child = Number((await run("child")).text);
  const parent = starts()[0]!;
  expect(process.kill(child, 0)).toBe(true);
  expect(await client.request(disable)).toMatchObject({ status: "disabled" });
  expect(existsSync(join(data, "shutdown"))).toBe(true);
  for (const pid of [parent, child]) await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
});

it("daemon 重启恢复已启用插件和独立数据目录", async () => {
  const { daemon, home, client, install, starts, files } = await setup();
  await install();
  await client.request(enable);
  await daemon.close();
  const next = await startDaemon({ home });
  onTestFinished(() => next.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  await vi.waitFor(async () => expect((await local.request({ type: "ListPlugins" })).plugins.find(p => p.manifest.id === pluginId)?.status).toBe("running"));
  expect(starts()).toHaveLength(2);
});

it("登记的旧清单不兼容时只跳过这个插件，重新安装后沿用数据目录", async () => {
  const { daemon, home, client, install, path, data, files } = await setup();
  await install();
  await client.request(enable);
  await client.request(disable);
  await daemon.close();
  const file = join(home, "data", "plugins.json");
  const saved = JSON.parse(readFileSync(file, "utf8")).find((p: { builtin?: boolean }) => !p.builtin);
  saved.manifest.contributes.view = { title: "Old" };
  writeFileSync(file, JSON.stringify([saved]));
  const next = await startDaemon({ home });
  onTestFinished(() => next.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  expect((await local.request({ type: "ListPlugins" })).plugins.filter(p => !p.builtin)).toEqual([]);
  const { digest } = await local.request({ type: "InspectPlugin", path });
  await local.request({ type: "InstallPlugin", path, digest });
  expect((await local.request({ type: "ListPlugins" })).plugins.filter(p => !p.builtin)).toHaveLength(1);
  expect(existsSync(join(data, "starts"))).toBe(true);
});

it("旧版仅因 Domo 启用而未全局绑定的内置记忆插件，升级后保持关闭", async () => {
  const home = tempHome();
  const files = paths(home);
  const builtinsDir = tempHome();
  const memDir = join(builtinsDir, "memory");
  mkdirSync(memDir, { recursive: true });
  const manifest = {
    id: "memory",
    name: { zh: "记忆", en: "Memory" },
    description: { zh: "测试记忆", en: "Test memory" },
    version: "0.1.0",
    api: 1,
    entry: "main.mjs",
    contributes: {
      session: {
        tools: [{ name: "memory_list", description: "List memory", inputSchema: { type: "object", properties: {} } }],
      },
    },
  };
  writeFileSync(join(memDir, "tenon-plugin.json"), JSON.stringify(manifest));
  writeFileSync(join(memDir, "main.mjs"), "setInterval(() => {}, 10_000);\n");
  mkdirSync(join(home, "data"), { recursive: true });
  writeFileSync(join(home, "data", "plugins.json"), JSON.stringify([
    { type: "PluginInfo", manifest, enabled: true, builtin: true, status: "running", autoBind: false },
  ]));

  const daemon = await startDaemon({ home, builtins: builtinsDir });
  onTestFinished(() => daemon.close());
  const client = await Client.connect(files.socket);
  onTestFinished(() => client.close());
  const mem = (await client.request({ type: "ListPlugins" })).plugins.find(p => p.manifest.id === "memory");
  expect(mem?.enabled).toBe(false);
  expect(mem?.autoBind).toBe(false);
});
