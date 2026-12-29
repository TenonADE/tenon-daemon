import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Client } from "../src/api/client.js";
import type { NativeCommand, RuntimeDriver } from "../src/runtime/driver.js";
import { useCli } from "./cli.js";
import { taskText } from "./fixtures/task.js";
import { FakeRuntime } from "./fake-runtime.js";
import { sessionProbe, tempHome } from "./helpers.js";
import { launch } from "./socket.js";

const native: NativeCommand[] = [
  { source: "runtime", name: "compact", text: "/compact" },
  { source: "skill", name: "release", text: "$release", description: "Prepare\n  a release.", argumentHint: "[version]" },
];
const tenon = ["new", "handoff", "stop"].map(name => ({ source: "tenon", name }));

async function setup(listCommands: NonNullable<RuntimeDriver["listCommands"]>) {
  const driver = Object.assign(new FakeRuntime(), { listCommands: vi.fn(listCommands) });
  const instance = await launch(driver);
  const { client, runtime, home } = instance;
  const install = async () => {
    const path = sessionProbe();
    const file = join(path, "tenon-plugin.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    delete manifest.contributes.turnHooks;
    manifest.contributes.commands = [{ name: "review", description: "Review changes.", argumentHint: "[focus]", prompt: "Review the diff." }];
    writeFileSync(file, JSON.stringify(manifest));
    const { digest } = await client.request({ type: "InspectPlugin", path });
    await client.request({ type: "InstallPlugin", path, digest });
    await client.request({ type: "SetPluginEnabled", pluginId: "probe", enabled: true });
  };
  const list = (command = {}) => client.request({ type: "ListCommands", projectId: "work", runtimeId: runtime.id, ...command });
  return { ...instance, driver, list, install, cli: useCli(home) };
}

it("建会话前后都能列出三种来源，按目录复用原生结果，不产生轮次", async () => {
  const { driver, home, list, install, create, client, cli, runtime } = await setup(async () => native);
  await install();
  const plugin = { source: "plugin", name: "probe:review", text: "/probe:review", description: "Review changes.",
    argumentHint: "[focus]", pluginId: "probe" };
  const commands = [...tenon, plugin, native[0], { ...native[1], description: "Prepare a release." }];
  expect(await list()).toEqual({ type: "CommandList", commands });
  const { id: sessionId } = await create();
  expect(await client.request({ type: "ListCommands", sessionId })).toEqual({ type: "CommandList", commands });
  expect(await cli("commands", "--project", "work", "--runtime", runtime.id)).toMatchObject({ commands });
  expect(driver.listCommands.mock.calls.map(([cwd]) => cwd)).toEqual([home]);
  expect((await client.request({ type: "ListCommands", runtimeId: runtime.id })).commands).toEqual(commands);
  expect((await client.request({ type: "ListCommands" })).commands).toEqual([...tenon, plugin]);
  expect(driver.turns).toEqual([]);
  await expect(list({ projectId: "missing" })).rejects.toMatchObject({ detail: { code: "NotFound" } });
  await client.request({ type: "SetPluginEnabled", pluginId: "probe", enabled: false });
  expect((await list()).commands).not.toContainEqual(plugin);
});

it("原生列举失败时仍返回其他命令，下次打开重新尝试", async () => {
  const { list, driver } = await setup(async () => { throw new Error("offline"); });
  expect(await list()).toEqual({ type: "CommandList", commands: tenon, incomplete: true });
  driver.listCommands.mockResolvedValueOnce(native);
  expect((await list()).commands).toHaveLength(tenon.length + native.length);
});

it("插件命令只展开给模型，原生命令始终在消息开头，说明留到下一条", async () => {
  const { client, driver, install, runtime, files } = await setup(async () => native);
  await install();
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id,
    plugins: [{ pluginId: "probe" }] });
  const send = async (text: string) => {
    const turn = await client.request({ type: "SendTurn", sessionId, text });
    await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId })).entities)
      .toContainEqual(expect.objectContaining({ id: turn.id, status: "completed" })));
    return turn.text;
  };
  expect(await send("/compact keep names")).toBe("/compact keep names");
  expect(await send("/probe:review only tests")).toBe("/probe:review only tests");
  await send("/probe:missing");
  await send("/Users/me/file.txt");
  expect(driver.turns.map(turn => turn.text)).toEqual(["/compact keep names", "Review the diff.\n\nonly tests",
    "/probe:missing", "/Users/me/file.txt"]);
  const { id: agentId } = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id });
  const { id: referenced } = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id });
  const agent = await Client.connect(files.socket, { sessionId: agentId });
  onTestFinished(() => agent.close());
  const { childSessionId } = await agent.request({ type: "Delegate", sessionId: agentId, delegationId: "d",
    targetRuntimeId: runtime.id, task: "/probe:review", canDelegate: false, notification: "none" });
  await vi.waitFor(() => expect(taskText(driver.turns.at(-1)!.text)).toBe("/probe:review"));
  await vi.waitFor(async () => expect((await client.request({ type: "GetSnapshot", sessionId: childSessionId! })).entities)
    .toContainEqual(expect.objectContaining({ type: "Turn", status: "completed" })));
  await client.request({ type: "SendTurn", sessionId, text: "/compact", references: [referenced] });
  await vi.waitFor(() => expect(driver.turns.at(-1)?.text).toMatch(/^\/compact\n\n<tenon-event kind="references" /));
});

it("不能单独列举的 Runtime 只列同目录已打开会话的命令", async () => {
  const instance = await launch(new FakeRuntime());
  const { client, driver, runtime, create, home } = instance;
  const start = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementation(async input => Object.assign(await start(input), { nativeCommands: native.slice(0, 1) }));
  const { id: projectId } = await client.request({ type: "AddProject", path: join(home, "..") });
  const list = async (id: string) => client.request({ type: "ListCommands", projectId: id, runtimeId: runtime.id });
  expect(await list("work")).toEqual({ type: "CommandList", commands: tenon });
  expect(driver.started).toEqual([]);
  await create();
  expect(await list("work")).toEqual({ type: "CommandList", commands: [...tenon, native[0]] });
  expect(await list(projectId)).toEqual({ type: "CommandList", commands: tenon });
  expect(driver.started).toHaveLength(1);
});

it.each([true, false])("查找项目文件时遵守忽略规则，不越出项目，Git 仓库：%s", async git => {
  const { client, home, runtime, cli } = await setup(async () => []);
  const root = join(home, "app");
  mkdirSync(join(root, "src", "reader"), { recursive: true });
  mkdirSync(join(root, "ignored"));
  const outside = tempHome();
  writeFileSync(join(outside, "read-secret"), "");
  const files = ["README.md", "src/reader/index.ts", "src/thread.ts", "src/中文 说明.md", "ignored/read.ts", ".gitignore"];
  for (const file of files) writeFileSync(join(root, file), file === ".gitignore" ? "ignored\n" : "");
  symlinkSync(join(outside, "read-secret"), join(root, "read-link"));
  symlinkSync(outside, join(root, "read-directory"));
  if (git) execFileSync("git", ["init", "-q"], { cwd: root });
  const { id: projectId } = await client.request({ type: "AddProject", path: root });
  const search = async (query: string, limit = 20) => (await client.request({ type: "SearchFiles", projectId, query, limit })).paths;
  expect(await search("read")).toEqual(["README.md", "src/thread.ts", "src/reader/index.ts"]);
  expect(await search("READ", 1)).toEqual(["README.md"]);
  expect(await search("srcidx")).toEqual(["src/reader/index.ts"]);
  expect(await search("说明")).toEqual(["src/中文 说明.md"]);
  expect(await search("")).toHaveLength(5);
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId, runtimeId: runtime.id });
  expect(await cli("session", "files", sessionId, "srcidx")).toEqual({ type: "FileMatches", paths: ["src/reader/index.ts"] });
  for (const target of [{}, { projectId: "missing" }, { sessionId: "missing" }]) {
    await expect(client.request({ type: "SearchFiles", ...target, query: "", limit: 1 }))
      .rejects.toMatchObject({ detail: { code: "NotFound" } });
  }
  const controller = new AbortController();
  const cancelled = client.request({ type: "SearchFiles", projectId, query: "read", limit: 1 }, undefined, controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
});
