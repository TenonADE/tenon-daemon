import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import type { GetPluginAsset, JsonValue, OpenPluginPanel, PluginPanelData, StreamEnd } from "@tenonade/protocol";
import { decodePluginManifest } from "@tenonade/protocol/plugin-manifest";
import { expect, it, vi } from "vitest";
import type { Client } from "../src/api/client.js";
import { PluginHost } from "../src/plugins/host.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";
import { launch } from "./socket.js";

const pluginId = "panels";
const enable = { type: "SetPluginEnabled", pluginId, enabled: true } as const;
const list = { type: "GetPluginView", pluginId, viewId: "list" } as const;

async function setup(link = false) {
  // 停止前的等待时间只有测试会改。
  const hosts: PluginHost[] = [];
  const start = PluginHost.prototype.start;
  const spy = vi.spyOn(PluginHost.prototype, "start").mockImplementation(function (this: PluginHost) {
    hosts.push(this);
    start.call(this);
  });
  const instance = await launch(new FakeRuntime());
  spy.mockRestore();
  const { client, home } = instance;
  const path = join(tempHome(), "panels");
  cpSync(resolve("test/fixtures/plugins/panels"), path, { recursive: true });
  writeFileSync(join(path, "ui/index.html"), "<head></head><p>hi</p>");
  mkdirSync(join(path, "ui/assets"));
  writeFileSync(join(path, "ui/assets/large.bin"), Buffer.alloc(600 * 1024, 7));
  const file = join(path, "tenon-plugin.json");
  const manifest = decodePluginManifest(JSON.parse(readFileSync(file, "utf8")));
  const save = () => writeFileSync(file, JSON.stringify(manifest));
  const inspect = () => client.request({ type: "InspectPlugin", path });
  const install = async () => {
    await client.request({ type: "InstallPlugin", path, digest: (await inspect()).digest, link });
    return client.request(enable);
  };
  const data = join(home, "plugin-data", pluginId);
  const lines = (name: string) => existsSync(join(data, name)) ? readFileSync(join(data, name), "utf8").trim().split("\n") : [];
  const calls = (method: string) => lines("calls.ndjson").map(line => JSON.parse(line)).filter(c => c.method === method).map(c => c.params);
  const info = async () => (await client.request({ type: "ListPlugins" })).plugins.find(p => p.manifest.id === pluginId)!;
  return { ...instance, host: hosts[0]!, path, manifest, save, inspect, install, data, lines, calls, info };
}

async function openPanel(client: Client, options: Partial<OpenPluginPanel> = {}) {
  const messages: PluginPanelData[] = [], ends: StreamEnd[] = [];
  const opened = await client.request({ type: "OpenPluginPanel", pluginId, viewId: "web", projectId: "work", ...options });
  const { streamId } = opened;
  client.on("panel", message => {
    if (message.streamId !== streamId) return;
    if (message.type === "StreamEnd") ends.push(message);
    else messages.push(message);
  });
  const send = (payload: JsonValue) => client.request({ type: "PluginPanelMessage", streamId, payload });
  return { ...opened, messages, ends, send, close: () => client.request({ type: "ClosePluginPanel", streamId }) };
}

it("清单拒绝重复的界面 ID、指向原生面板的打开方式、缺失的网页和平时不启动却要后台能力的插件", async () => {
  const { path, manifest, save, inspect } = await setup();
  const { panels, openers } = manifest.contributes;
  const original = structuredClone(manifest.contributes);
  const rejects = async (message: string | RegExp) => {
    save();
    await expect(inspect()).rejects.toThrow(message);
    manifest.contributes = structuredClone(original);
  };
  manifest.contributes.panels = [...panels!, panels![0]!];
  await rejects("Duplicate view ID");
  manifest.contributes.openers = [{ ...openers![0]!, panel: "list" }];
  await rejects("Opener requires a web panel");
  manifest.contributes.cards = [{ id: "card", title: "Card", icon: "list" }];
  await rejects("On-demand");
  manifest.contributes.session = { instructions: "Hi" };
  await rejects("On-demand");
  save();
  expect(await inspect()).toMatchObject({ estimatedTokens: 0 });
  rmSync(join(path, "ui/index.html"));
  await expect(inspect()).rejects.toThrow();
});

it("界面文件分块读取，只开放声明过的目录，软链不能指到外面", async () => {
  const { client, path, install } = await setup(true);
  await install();
  const read = (path: string, offset?: number) => client.request({ type: "GetPluginAsset", pluginId, path, offset } satisfies GetPluginAsset);
  expect(await read("ui/index.html")).toMatchObject({ size: 22, data: Buffer.from("<head></head><p>hi</p>").toString("base64") });
  const chunks = [await read("ui/assets/large.bin"), await read("ui/assets/large.bin", 512 * 1024)];
  expect(chunks.map(chunk => Buffer.from(chunk.data, "base64").length)).toEqual([512 * 1024, 88 * 1024]);
  await expect(read("ui/index.html", 23)).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });

  const outside = join(path, "..", "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret"), "secret");
  symlinkSync(join(outside, "secret"), join(path, "ui/file"));
  symlinkSync(outside, join(path, "ui/folder"));
  symlinkSync("../main.mjs", join(path, "ui/entry"));
  for (const target of ["main.mjs", "ui/../main.mjs", "ui/../../outside/secret", "ui/file", "ui/folder/secret", "ui/entry",
    join(outside, "secret")]) {
    await expect(read(target)).rejects.toMatchObject({ detail: { code: "Forbidden" } });
  }
  for (const target of ["ui/assets", "ui/missing", "ui/index.html/x"]) {
    await expect(read(target)).rejects.toMatchObject({ detail: { code: "NotFound" } });
  }
  renameSync(join(path, "ui"), join(outside, "ui"));
  symlinkSync(join(outside, "ui"), join(path, "ui"));
  await expect(read("ui/index.html")).rejects.toMatchObject({ detail: { code: "Forbidden" } });
  await client.request({ ...enable, enabled: false });
  await expect(read("ui/index.html")).rejects.toMatchObject({ detail: { code: "PluginUnavailable" } });
});

it("平时不占进程，打开才启动，用完停下，仍在工作时保留", async () => {
  const { client, host, install, lines, info } = await setup();
  host.idleMs = 50;
  expect(await install()).toMatchObject({ status: "idle" });
  expect(lines("starts")).toHaveLength(0);
  await client.request({ ...list, subscribe: true });
  await new Promise(done => setTimeout(done, 200));
  expect((await info()).status).toBe("running");
  await client.request({ ...list, subscribe: false });
  await vi.waitFor(async () => expect((await info()).status).toBe("idle"));
  // 取消订阅不能把已经停下的插件再拉起来。
  await expect(client.request({ ...list, subscribe: false })).rejects.toMatchObject({ detail: { code: "PluginUnavailable" } });
  expect(lines("starts")).toHaveLength(1);

  const panel = await openPanel(client);
  await panel.send({ text: "keep:on" });
  await panel.close();
  await new Promise(done => setTimeout(done, 200));
  expect((await info()).status).toBe("running");
  expect(await client.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: true });
  const again = await openPanel(client);
  await again.send({ text: "keep:idle" });
  await again.close();
  await new Promise(done => setTimeout(done, 200));
  expect((await info()).status).toBe("running");
  expect(await client.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: false });
  const last = await openPanel(client);
  await last.send({ text: "keep:on" });
  await vi.waitFor(async () => expect(await client.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: true }));
  await last.send({ text: "keep:off" });
  await vi.waitFor(async () => expect(await client.request({ type: "GetDaemonStatus" })).toMatchObject({ busy: false }));
  await last.close();
  await vi.waitFor(async () => expect((await info()).status).toBe("idle"));
  expect(lines("starts")).toHaveLength(2);
});

it("上下文由宿主填写，缺少任务或项目时拒绝，项目读取沿用任务的目录", async () => {
  const { client, home, create, install, calls } = await setup();
  await install();
  const { id: sessionId } = await create();
  const context = { sessionId, projectId: "work", projectRoot: home, cwd: home, computer: { name: hostname(), local: true } };
  const panel = await openPanel(client, { sessionId, projectId: "ignored", locale: "zh", state: { tab: 1 } });
  expect(panel.context).toEqual({ ...context, locale: "zh" });
  expect(calls("panel.open")).toEqual([{ streamId: panel.streamId, viewId: "web", context: panel.context, state: { tab: 1 } }]);
  await expect(openPanel(client, { projectId: undefined })).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  await expect(openPanel(client, { projectId: "missing" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  await expect(openPanel(client, { viewId: "list" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  const detail = { ...list, viewId: "detail" };
  await expect(client.request(detail)).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  expect(await client.request({ ...detail, sessionId })).toMatchObject({ content: { type: "detail", fields: [{ value: home }] } });
  expect(calls("view.get")).toEqual([{ viewId: "detail", context }]);
});

it("面板打开期间只能读它所在的任务", async () => {
  const { client, create, install } = await setup();
  await install();
  const mine = await create(), other = await create();
  const panel = await openPanel(client, { sessionId: mine.id });
  client.credit(panel.streamId, 10);
  await panel.send({ text: "read:" + mine.id });
  await panel.send({ text: "read:" + other.id });
  await vi.waitFor(() => expect(panel.messages.map(m => m.payload)).toEqual([{ read: mine.id }, { error: "Session outside plugin scope" }]));
  await panel.close();
  const general = await openPanel(client);
  client.credit(general.streamId, 10);
  await general.send({ text: "read:" + mine.id });
  await vi.waitFor(() => expect(general.messages.map(m => m.payload)).toEqual([{ error: "Session outside plugin scope" }]));
});

it("列表项动作带上 itemId，刷新只推给对应的视图", async () => {
  const { client, install } = await setup();
  await install();
  const invoke = { type: "InvokePluginAction", pluginId, actionId: "remove", values: {} } as const;
  await expect(client.request(invoke)).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
  const changed = vi.fn();
  client.on("pluginView", changed);
  await client.request({ ...list, projectId: "work", subscribe: true });
  await client.request({ ...list, viewId: "form", subscribe: true });
  const refresh = once(client, "pluginView");
  await client.request({ ...invoke, viewId: "list", itemId: "one" });
  await refresh;
  expect(changed.mock.calls).toEqual([[{ type: "PluginViewChanged", pluginId, viewId: "list", projectId: "work" }]]);
  expect(await client.request(list)).toMatchObject({ content: { items: [{ id: "two" }] } });
});

it("没有额度时插件的输出停在第一条，补多少发多少，不等待的插件会收到错误", async () => {
  const { client, install, lines, data } = await setup();
  await install();
  const panel = await openPanel(client);
  await panel.send({ text: "flood:200:20000" });
  await new Promise(done => setTimeout(done, 100));
  expect(panel.messages).toHaveLength(0);
  expect(lines("sent")).toHaveLength(0);
  client.credit(panel.streamId, 5);
  await vi.waitFor(() => expect(panel.messages).toHaveLength(5));
  await new Promise(done => setTimeout(done, 100));
  expect(lines("sent")).toHaveLength(5);
  // 其他命令不受大量输出影响。
  client.credit(panel.streamId, 1000);
  await client.request({ type: "ListPlugins" });
  await vi.waitFor(() => expect(panel.messages).toHaveLength(200));
  expect(panel.messages.map(m => (m.payload as { n: number }).n)).toEqual(Array.from({ length: 200 }, (_, n) => n));

  const burst = await openPanel(client);
  await burst.send({ text: "burst:300" });
  await new Promise(done => setTimeout(done, 100));
  client.credit(burst.streamId, 1000);
  await vi.waitFor(() => expect(existsSync(join(data, "burst"))).toBe(true));
  expect(JSON.parse(lines("burst")[0]!).filter((r: string) => r !== "ok")).toHaveLength(300 - 256);
});

it("打开完成前发消息立即报错，回复后紧跟着发的消息照常送达", async () => {
  const { client, install } = await setup();
  await install();
  const panel = await openPanel(client, { state: { early: true } });
  client.credit(panel.streamId, 5);
  await vi.waitFor(() => expect(panel.messages.map(m => m.payload)).toEqual([{ error: "Return from panel.open before sending panel messages" }]));
});

it("用户关闭、断线、插件结束和拒绝打开各有明确结果", async () => {
  const { client, connect, install, calls } = await setup();
  await install();
  const closed = await openPanel(client);
  await closed.close();
  await expect(closed.send({})).rejects.toMatchObject({ detail: { code: "StreamNotFound" } });
  const other = await connect();
  const detached = await openPanel(other);
  other.close();
  const ended = await openPanel(client);
  await ended.send({ text: "close" });
  await vi.waitFor(() => expect(ended.ends).toEqual([{ type: "StreamEnd", streamId: ended.streamId, reason: "done" }]));
  await expect(openPanel(client, { state: { refuse: true } })).rejects.toThrow("refused");
  const hanging = client.request({ type: "OpenPluginPanel", pluginId, viewId: "web", projectId: "work", state: { hang: true } }, "hang");
  await vi.waitFor(() => expect(calls("panel.open")).toHaveLength(5));
  client.cancel("hang");
  await expect(hanging).rejects.toMatchObject({ detail: { code: "Cancelled" } });
  const { streamId } = calls("panel.open")[4];
  await vi.waitFor(() => expect(calls("panel.close")).toEqual([
    { streamId: closed.streamId, reason: "closed" },
    { streamId: detached.streamId, reason: "detached" },
    { streamId, reason: "detached" },
  ]));
});

it("停用和崩溃都会结束面板，崩溃后重新打开就是重试", async () => {
  const { client, install, info, data, lines } = await setup();
  await install();
  const crashed = await openPanel(client);
  await crashed.send({ text: "crash" });
  await vi.waitFor(() => expect(crashed.ends).toMatchObject([{ reason: expect.any(String) }]));
  expect(await info()).toMatchObject({ status: "failed", error: expect.any(String) });
  writeFileSync(join(data, "crash"), "");
  await expect(openPanel(client)).rejects.toMatchObject({ detail: { code: "PluginUnavailable" } });
  unlinkSync(join(data, "crash"));
  const panel = await openPanel(client);
  expect(lines("starts")).toHaveLength(3);
  await client.request({ ...enable, enabled: false });
  await vi.waitFor(() => expect(panel.ends).toHaveLength(1));
  await expect(openPanel(client)).rejects.toMatchObject({ detail: { code: "PluginUnavailable" } });
});
