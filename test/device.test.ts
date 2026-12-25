import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { loadDevice, paths, updateDevice } from "../src/paths.js";
import { tempHome } from "./helpers.js";
import { FakeRuntime } from "./fake-runtime.js";
import { launch } from "./socket.js";

vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), hostname: vi.fn(() => "office.local"), platform: () => "darwin",
}));

const scutil = vi.hoisted(() => vi.fn((_args: unknown) => ({ status: 1, stdout: "" })));
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawnSync: (...args: Parameters<typeof original.spawnSync>) =>
    args[0] === "/usr/sbin/scutil" ? scutil(args[1]) : original.spawnSync(...args) };
});

beforeEach(() => {
  scutil.mockReset();
  vi.mocked(hostname).mockReset();
});

it("macOS 默认显示电脑名称，改名后跳过系统查询，重置后重新读取", () => {
  const home = tempHome();
  const { config } = paths(home);
  vi.mocked(hostname).mockReturnValue("192.168.0.5");
  scutil.mockReturnValueOnce({ status: 0, stdout: "书房 Mac mini\n" });
  const device = loadDevice(home);
  expect(device.name).toBe("书房 Mac mini");
  updateDevice(config, device.id, { type: "UpdateDevice", name: "自定义" });
  expect(loadDevice(home).name).toBe("自定义");
  expect(scutil).toHaveBeenCalledExactlyOnceWith(["--get", "ComputerName"]);
  scutil.mockReturnValueOnce({ status: 0, stdout: "新电脑\n" });
  expect(updateDevice(config, device.id, { type: "UpdateDevice", name: null }).name).toBe("新电脑");
  scutil.mockReturnValueOnce({ status: 0, stdout: "  \n" });
  expect(loadDevice(home).name).toBe("192.168.0.5");
});

it("同名设备按数据目录区分，主机名变成 IP 后重启仍能用原 Runtime 续聊", async () => {
  const driver = Object.assign(new FakeRuntime(), { generateAssist: vi.fn(async () => "Title") });
  const { home, files, daemon, client, runtime, create, connect } = await launch(driver);
  const { id: sessionId } = await create();
  await client.request({ type: "SendTurn", sessionId, text: "first" });
  const title = { mode: "model", runtimeId: runtime.id, model: "demo" } as const;
  await client.request({ type: "SetAssistSettings", title });
  expect(existsSync(files.keys)).toBe(false);
  const before = await client.request({ type: "GetPeerIdentity" });
  expect(before).toMatchObject({ name: "office.local", deviceId: runtime.deviceId });
  await daemon.close();

  vi.mocked(hostname).mockReturnValue("192.168.0.5");
  // 模拟新进程重新加载模块，不能借用上次启动的模块级身份。
  vi.resetModules();
  const { startDaemon } = await import("../src/api/server.js");
  const restarted = await startDaemon({ home, drivers: [driver] });
  onTestFinished(() => restarted.close());
  const next = await connect();
  await next.request({ type: "SendTurn", sessionId, text: "second" });
  expect(await next.request({ type: "GetPeerIdentity" })).toEqual({ ...before, name: "192.168.0.5" });
  expect((await next.request({ type: "ListRuntimes" })).runtimes[0]?.id).toBe(runtime.id);
  expect(await next.request({ type: "GetAssistSettings" })).toMatchObject({ title });
  expect(driver.resumed).toEqual([driver.started[0]]);
  expect(driver.turns.map(turn => turn.text)).toEqual(["first", "second"]);
  const scratch = await next.request({ type: "CreateSession", runtimeId: runtime.id });
  await next.request({ type: "SendTurn", sessionId: scratch.id, text: "new" });
  await vi.waitFor(() => expect(driver.generateAssist).toHaveBeenCalledOnce());
  const { projects } = await next.request({ type: "ListProjects" });
  expect(projects.map(project => project.deviceId)).toEqual([runtime.deviceId, runtime.deviceId]);
  const other = await launch();
  expect(other.runtime.deviceId).not.toBe(runtime.deviceId);
  expect(existsSync(other.files.keys)).toBe(false);
});
