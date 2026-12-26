import { on, once } from "node:events";
import { connect, createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { expect, onTestFinished, vi } from "vitest";
import {
  PROTOCOL_VERSIONS, type Command, type McpContext, type Message, type PeerFeatures, type StreamData, type StreamEnd,
} from "@tenonade/protocol";
import { Client } from "../src/api/client.js";
import { readFrames } from "../src/api/frames.js";
import { startDaemon } from "../src/api/server.js";
import { paths } from "../src/paths.js";
import { encode } from "../src/wire.js";
import { FakeRuntime } from "./fake-runtime.js";
import { request, tempHome } from "./helpers.js";

export async function sparePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (!address || typeof address === "string") throw new Error("Missing port");
  return address.port;
}

export async function launch(driver = new FakeRuntime(), ...others: FakeRuntime[]) {
  const home = tempHome();
  const files = paths(home);
  writeFileSync(files.config, JSON.stringify({ projects: [{ id: "work", path: home }], instructions: { base: false } }));
  const daemon = await startDaemon({ home, drivers: [driver, ...others] });
  onTestFinished(() => daemon.close());
  async function connect() {
    const client = await Client.connect(files.socket);
    onTestFinished(() => client.close());
    return client;
  }
  const client = await connect();
  const { runtimes } = await client.request({ type: "ListRuntimes" });
  const runtime = runtimes[0]!;
  const create = () => client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id });
  return { home, files, client, driver, daemon, runtime, create, connect };
}

export async function subscribe(client: Client, sessionId: string, cursor: number) {
  const { streamId } = await client.request({ type: "Subscribe", sessionId, cursor });
  const messages = on(client, "stream", { close: ["close"] });
  const next = async (): Promise<StreamData | StreamEnd> => {
    const { value, done } = await messages.next();
    if (done) throw new Error("Unexpected disconnect");
    const message = value[0];
    expect(message.streamId).toBe(streamId);
    return message;
  };
  async function event() {
    const message = await next();
    if (message.type !== "StreamData") throw new Error("Expected StreamData");
    return message.event;
  }
  return { streamId, next, event, credit: (amount: number) => client.credit(streamId, amount) };
}

/** 逐帧记录收到的消息，和手机端一样只用协议。 */
export async function phone(path: string, features: PeerFeatures, mcp?: McpContext) {
  const socket = connect(path);
  onTestFinished(() => { socket.destroy(); });
  const frames: Message[] = [];
  readFrames(socket, message => { if (message) frames.push(message); }, () => socket.destroy());
  const send = (message: Message) => socket.write(encode(message));
  send({ type: "Hello", versions: PROTOCOL_VERSIONS, features, mcp });
  const welcome = await vi.waitFor(() => {
    const [first] = frames;
    if (first?.type !== "Welcome") throw new Error("Expected Welcome");
    return first;
  }, 4000);
  async function call(command: Command) {
    const { requestId } = request(command);
    send({ type: "Request", requestId, command });
    const reply = await vi.waitFor(() => {
      const found = frames.find(frame => (frame.type === "Response" || frame.type === "Error") && frame.requestId === requestId);
      if (!found) throw new Error("No response");
      return found;
    }, 4000);
    if (reply.type !== "Response") throw new Error("Rejected: " + JSON.stringify(reply));
    return reply.result;
  }
  return { frames, features: welcome.features!, send, call };
}
