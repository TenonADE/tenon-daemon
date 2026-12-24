import { once } from "node:events";
import { Writable } from "node:stream";
import { PROTOCOL_VERSIONS, type Message, type PeerFeatures } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { serveConnection } from "../src/api/connection.js";
import { startDirect } from "../src/api/direct.js";
import { Logs } from "../src/logging/index.js";
import { paths } from "../src/paths.js";
import { clientFeatures } from "../src/peers/features.js";
import { PeerManager } from "../src/peers/manager.js";
import { Updates } from "../src/update/index.js";
import { FakeRuntime } from "./fake-runtime.js";
import { logRecords, request, tempHome, testCore } from "./helpers.js";
import { launch, phone } from "./socket.js";

const ping: Message = { type: "Ping" };
const pong: Message = { type: "Pong" };

/** 已配对用户的连接。stall 后写出的内容一直停在缓冲里，直到 resume。 */
async function user(features: PeerFeatures) {
  const home = tempHome();
  const { core, store } = testCore(new FakeRuntime());
  const logs = await new Logs(home).start();
  await logs.status(true);
  onTestFinished(() => logs.close());
  const peers = new PeerManager(paths(home), { type: "Device", id: "test", name: "Test" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });

  const frames: Message[] = [];
  let stalled = false;
  let flush: (() => void) | undefined;
  const output = new Writable({
    write(chunk: Buffer, _, done) {
      frames.push(JSON.parse(chunk.toString()));
      if (stalled) flush = done;
      else done();
    },
  });
  onTestFinished(() => { output.destroy(); });
  const { receive } = serveConnection({
    output, send: message => output.write(JSON.stringify(message)),
  }, core, logs, peers, new Updates(home, { version: "test" }, () => false, logs.logger), { clientId: "phone", direct: startDirect(peers, () => {}, logs) });
  receive({ type: "Hello", versions: PROTOCOL_VERSIONS, features });
  receive(request({ type: "ListSessions", subscribe: true }));
  await vi.waitUntil(() => frames.length === 2, { interval: 0 });
  expect(store.lists.listenerCount("changed")).toBe(1);
  return {
    home, logs, frames, output, receive, store,
    stall() {
      stalled = true;
      output.write(JSON.stringify({ type: "StreamEnd", streamId: "x".repeat(output.writableHighWaterMark) }));
      expect(output.writableNeedDrain).toBe(true);
    },
    async resume() {
      stalled = false;
      flush!();
      await vi.waitUntil(() => !output.writableNeedDrain, { interval: 0 });
    },
  };
}

it("Ping 得到 Pong，两者不写日志", async () => {
  const { home, logs, frames, receive } = await user({ ...clientFeatures, heartbeat: true });
  expect(frames[0]).toMatchObject({ type: "Welcome", features: { heartbeat: true } });
  receive(ping);
  expect(frames.at(-1)).toEqual(pong);
  await logs.close();
  const types = logRecords(home, "test").filter(row => row.msg === "Protocol").map(row => row.type);
  expect(types).toEqual(["Hello", "Welcome", "Request", "Response"]);
});

it("60 秒没有任何消息时关闭连接并释放订阅，其他消息和读不懂的消息都重新计时", async () => {
  const { output, receive, store } = await user({ ...clientFeatures, heartbeat: true });
  for (const message of [ping, { type: "Credit", streamId: "gone", credit: 1 }, undefined] satisfies (Message | undefined)[]) {
    vi.advanceTimersByTime(59_999);
    receive(message);
  }
  vi.advanceTimersByTime(59_999);
  expect(output.destroyed).toBe(false);
  vi.advanceTimersByTime(1);
  expect(output.destroyed).toBe(true);
  await once(output, "close");
  expect(store.lists.listenerCount("changed")).toBe(0);
});

it("发送积压时不回 Pong 也不误关，排完后照常回应，积压中断网同样到期释放", async () => {
  const { frames, output, receive, store, stall, resume } = await user({ ...clientFeatures, heartbeat: true });
  stall();
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(15_000);
    receive(ping);
  }
  expect(output.destroyed).toBe(false);
  await resume();
  expect(frames).not.toContainEqual(pong);
  receive(ping);
  expect(frames.at(-1)).toEqual(pong);

  stall();
  vi.advanceTimersByTime(60_000);
  await once(output, "close");
  expect(store.lists.listenerCount("changed")).toBe(0);
});

it("未协商时不回应也不计时", async () => {
  const { frames, output, receive } = await user(clientFeatures);
  expect(frames[0]).toMatchObject({ type: "Welcome", features: { heartbeat: false } });
  receive(ping);
  vi.advanceTimersByTime(600_000);
  expect(output.destroyed).toBe(false);
  expect(frames).toHaveLength(2);
});

it("本机 socket 和 MCP 连接不开放心跳", async () => {
  const { files, create } = await launch();
  const { id: sessionId } = await create();
  const features = { ...clientFeatures, heartbeat: true };
  for (const mcp of [undefined, { sessionId }]) {
    expect((await phone(files.socket, features, mcp)).features.heartbeat).toBe(false);
  }
});
