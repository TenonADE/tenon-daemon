import { on, once } from "node:events";
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { expect, onTestFinished } from "vitest";
import type { StreamData, StreamEnd } from "@tenonade/protocol";
import { Client } from "../src/api/client.js";
import { startDaemon } from "../src/api/server.js";
import { paths } from "../src/paths.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome } from "./helpers.js";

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
