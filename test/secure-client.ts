import { EventEmitter, on, once } from "node:events";
import { PROTOCOL_VERSIONS, type Command, type Device, type Message, type PeerFeatures } from "@tenonade/protocol";
import { SecureChannel } from "@tenonade/protocol/connection";
import { expect } from "vitest";
import type WebSocket from "ws";
import { decodeFrame } from "../src/api/frames.js";
import { request } from "./helpers.js";

type Target = { pairingLink: string } | { trustedHost: { deviceId: string; publicKey: Uint8Array } };

/** 已配对客户端的一侧，在打开的 WebSocket 上完成握手。直连和 relay 共用。 */
export async function secureClient(ws: WebSocket, device: Device, target: Target, key: Uint8Array) {
  const closed = once(ws, "close");
  const ready = Promise.withResolvers<void>();
  const frames = new EventEmitter<{ frame: [Message]; end: [] }>();
  const queue = on(frames, "frame", { close: ["end"] });
  const channel = new SecureChannel({
    send: bytes => ws.send(bytes),
    onMessage(receive) {
      ws.on("message", receive);
      return () => ws.off("message", receive);
    },
  }, {
    role: "client", clientId: "desktop", name: "Workstation", staticSecretKey: key, ...target,
    onReady: () => ready.resolve(),
    onError: error => { ready.reject(error); ws.close(); },
    onFrame: bytes => frames.emit("frame", decodeFrame(bytes)!),
  });
  ws.once("close", () => {
    channel.close();
    ready.reject(new Error("Disconnected"));
    frames.emit("end");
  });
  channel.start();
  await ready.promise;
  const send = (message: Message) => channel.sendFrame(Buffer.from(JSON.stringify(message)));
  async function next(): Promise<Message> {
    const item = await queue.next();
    if (item.done) throw new Error("Unexpected disconnect");
    return item.value[0];
  }
  async function hello(features?: PeerFeatures) {
    send({ type: "Hello", versions: PROTOCOL_VERSIONS, features });
    expect(await next()).toMatchObject({ type: "Welcome", device, version: 4 });
  }
  async function call(command: Command) {
    send(request(command));
    return next();
  }
  return { hello, call, next, send, closed, close: () => ws.close() };
}
