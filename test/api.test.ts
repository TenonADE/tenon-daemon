import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { decodeMessage, PROTOCOL_VERSIONS } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { maxFrameBytes } from "../src/wire.js";
import { startDaemon } from "../src/api/server.js";
import { status, stop } from "../src/cli/daemon.js";
import { paths } from "../src/paths.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";
import { launch } from "./socket.js";

async function raw(path: string) {
  const socket = connect(path);
  onTestFinished(() => { socket.destroy(); });
  await once(socket, "connect");
  return socket;
}

it("握手前拒绝业务消息和不兼容版本，不能偷跑后续命令", async () => {
  const { files, runtime, driver } = await launch();
  const command = { type: "CreateSession", runtimeId: runtime.id, projectId: "work" };
  const request = JSON.stringify({ type: "Request", requestId: "early", command }) + "\n";
  for (const message of [
    request,
    '{"type":"Hello","versions":{"min":3,"max":3}}\n',
    '{"type":"Hello","versions":{"min":1,"max":1}}\n',
    '{"type":"Hello","versions":{"min":3,"max":1}}\n',
  ]) {
    const socket = await raw(files.socket);
    const closed = once(socket, "close");
    socket.write(message + request);
    const [data] = await once(socket, "data");
    const result = decodeMessage(JSON.parse(data.toString()));
    expect(result).toMatchObject({ type: "Reject", versions: PROTOCOL_VERSIONS });
    await closed;
  }
  expect(driver.started).toHaveLength(0);
});

it("按 UTF-8 字节限帧，允许 1 MiB 及跨块字符，超长无换行也立即断开", async () => {
  const { files, client } = await launch();
  const hello = { type: "Hello", versions: { min: 1, max: 4 }, extra: "🦊" };
  const line = Buffer.from(JSON.stringify(hello));
  const socket = await raw(files.socket);
  const split = line.indexOf("🦊") + 1;
  socket.write(line.subarray(0, split));
  socket.write(Buffer.concat([line.subarray(split), Buffer.alloc(maxFrameBytes - line.length, 32)]));
  socket.write("\n");
  const [data] = await once(socket, "data");
  expect(decodeMessage(JSON.parse(data.toString()))).toMatchObject({ type: "Welcome", version: 4 });
  const ended = once(socket, "close");
  socket.write("汉".repeat(Math.floor(maxFrameBytes / 3) + 1));
  await ended;
  expect((await client.request({ type: "ListSessions" })).sessions).toEqual([]);
});

it.each(["opened", "aborted"])("Cancel 终止在途打开操作，驱动 %s 后连接仍可使用", async mode => {
  const driver = new FakeRuntime();
  const started = Promise.withResolvers<void>();
  const open = driver.startSession.bind(driver);
  const closed = vi.fn();
  vi.spyOn(driver, "startSession").mockImplementation(async input => {
    started.resolve();
    await once(input.signal, "abort");
    if (mode === "aborted") input.signal.throwIfAborted();
    return Object.assign(await open(input), { close: closed });
  });
  const { client, runtime } = await launch(driver);
  const result = client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id }, "cancel");
  await started.promise;
  client.cancel("cancel");
  await expect(result).rejects.toMatchObject({ detail: { type: "CommandError", code: "Cancelled" } });
  expect(closed).toHaveBeenCalledTimes(mode === "opened" ? 1 : 0);
  expect((await client.request({ type: "ListSessions" })).sessions).toEqual([]);
});

it("拒绝第二个实例且不对原进程执行异常恢复", async () => {
  const { home, client, create } = await launch();
  const { id: sessionId } = await create();
  await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await expect(startDaemon({ home })).rejects.toThrow("already running");
  vi.stubEnv("TENON_HOME", home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(await status()).toEqual({ running: true, pid: process.pid, version: "0.1.0", busy: true });
  const snapshot = await client.request({ type: "GetSnapshot", sessionId });
  expect(snapshot.entities.at(-1)).toMatchObject({ type: "Turn", status: "running" });
});

it("空闲停止由 daemon 判断，正在打开 Agent 或有轮次在进行时不停", async () => {
  const driver = new FakeRuntime();
  const opening = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const open = driver.startSession.bind(driver);
  vi.spyOn(driver, "startSession").mockImplementationOnce(async input => {
    opening.resolve();
    await proceed.promise;
    return open(input);
  });
  const { home, client, create } = await launch(driver);
  vi.stubEnv("TENON_HOME", home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const busy = { running: true, pid: process.pid, version: "0.1.0", busy: true };
  const refused = async () => {
    expect(await stop({ force: true, expectedPid: process.pid + 1 })).toEqual(busy);
    await expect(client.request({ type: "StopDaemon", forcePid: process.pid + 1 })).rejects.toMatchObject({ detail: { code: "InvalidArguments" } });
    expect(await stop({ idle: true })).toEqual(busy);
    await expect(client.request({ type: "StopDaemon" })).rejects.toMatchObject({ detail: { code: "DaemonBusy" } });
  };
  const created = create();
  await opening.promise;
  await refused();
  proceed.resolve();
  const { id: sessionId } = await created;
  expect(await status()).toEqual({ ...busy, busy: false });
  const turn = await client.request({ type: "SendTurn", sessionId, text: "wait" });
  await refused();
  await client.request({ type: "CancelTurn", sessionId, turnId: turn.id });
  await vi.waitFor(async () => expect(await status()).toMatchObject({ busy: false }));
  expect(await stop({ idle: true })).toEqual({ running: false });
  await expect(client.request({ type: "ListSessions" })).rejects.toThrow("disconnected");
});

it("stop 等待慢速驱动关闭，不在关闭期间重新握手", async () => {
  const driver = new FakeRuntime();
  const open = driver.startSession.bind(driver);
  const closed = vi.fn();
  vi.spyOn(driver, "startSession").mockImplementation(async input =>
    Object.assign(await open(input), { close: async () => { await delay(120); closed(); } }));
  const { daemon, create, home } = await launch(driver);
  await create();
  vi.stubEnv("TENON_HOME", home);
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    void daemon.close();
    return true;
  });
  try {
    expect(await stop()).toEqual({ running: false });
    expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, "SIGTERM");
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    kill.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("没有注入驱动时列表为空，不覆盖 socket 路径上的普通文件", async () => {
  const home = tempHome();
  const files = paths(home);
  const daemon = await startDaemon({ home });
  onTestFinished(() => daemon.close());
  const socket = await raw(files.socket);
  socket.write(JSON.stringify({ type: "Hello", versions: PROTOCOL_VERSIONS }) + "\n");
  await once(socket, "data");
  socket.write('{"type":"Request","requestId":"list","command":{"type":"ListRuntimes"}}\n');
  const [data] = await once(socket, "data");
  expect(decodeMessage(JSON.parse(data.toString()))).toMatchObject({
    type: "Response", result: { type: "ListRuntimesResult", runtimes: [] },
  });
  await daemon.close();
  writeFileSync(files.socket, "user data");
  await expect(startDaemon({ home })).rejects.toThrow("Refusing");
  expect(readFileSync(files.socket, "utf8")).toBe("user data");
});
