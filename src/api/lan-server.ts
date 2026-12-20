import { once } from "node:events";
import { Writable } from "node:stream";
import {
  ConnectionRejected, MAX_FRAME_BYTES, protectedRecordByteLength, SecureChannel,
} from "@tenonade/protocol/connection";
import Bonjour from "bonjour-service";
import type { Logger } from "pino";
import { WebSocketServer, type WebSocket } from "ws";
import type { Core } from "../core/core.js";
import { device } from "../paths.js";
import { encodeFrame } from "../wire.js";
import { serveConnection } from "./connection.js";
import { decodeFrame } from "./frames.js";
import type { PeerManager } from "../peers/manager.js";

function accept(ws: WebSocket, peers: PeerManager, core: Core, logger: Logger) {
  const access = peers.lan;
  // ws.send 的回调在密文写出后才完成。订阅与本机 socket 共用 Writable 的背压和 drain。
  const output = new Writable({
    write(bytes: Buffer, _, done) { ws.send(bytes, done); },
  });
  const timeout = setTimeout(() => ws.terminate(), 10_000);
  let handler: ReturnType<typeof serveConnection>;
  const channel = new SecureChannel({
    send(bytes) { output.write(bytes); },
    onMessage(receive) {
      function message(data: Buffer, binary: boolean) {
        if (!binary) return ws.terminate();
        receive(data);
      }
      ws.on("message", message);
      return () => ws.off("message", message);
    },
  }, {
    role: "host", deviceId: device.id, name: device.name, staticSecretKey: access.secretKey,
    pairing: access.pairing,
    isTrusted: peer => !!access.authenticate(peer),
    onReady(peer) {
      const caller = access.authenticate(peer);
      if (!caller) return ws.terminate();
      const untrack = access.track(caller, () => {
        channel.close();
        output.destroy();
        ws.terminate();
      });
      ws.once("close", untrack);
      handler = serveConnection({
        output,
        send(message) {
          channel.sendFrame(Buffer.from(encodeFrame(message)));
          return !output.writableNeedDrain;
        },
      }, core, logger, peers, caller);
    },
    onFrame(frame) {
      // 首个受保护帧必须是 Hello，单独重放 IK 首包不会取消超时。
      clearTimeout(timeout);
      let message;
      try {
        message = decodeFrame(frame);
      } catch {
        handler.invalid();
        return;
      }
      handler.receive(message);
    },
    onError(error) {
      // 拒绝原因已经加密入队，等它发完再关连接。
      if (error instanceof ConnectionRejected) output.end();
      else output.destroy();
    },
  });
  output.on("error", () => ws.terminate());
  output.once("close", () => {
    channel.close();
    if (output.writableFinished) ws.close();
    else ws.terminate();
  });
  ws.on("error", () => ws.terminate());
  ws.once("close", () => {
    clearTimeout(timeout);
    channel.close();
    output.destroy();
  });
  channel.start();
}

export type LanBind = { host: string; port: number };

export async function listenLan(peers: PeerManager, core: Core, logger: Logger, bind?: LanBind) {
  const access = peers.lan;
  if (!access.config.enabled) return;
  const pk = access.identity.peerId;
  const server = new WebSocketServer({
    host: bind?.host, port: bind?.port ?? access.config.port,
    maxPayload: protectedRecordByteLength(MAX_FRAME_BYTES), perMessageDeflate: false,
  });
  server.on("connection", ws => accept(ws, peers, core, logger));
  await once(server, "listening");
  server.on("error", err => logger.error({ err }, "LAN listener failed"));
  // 让实际监听器直接申请临时端口，状态、配对邀请和广播使用同一个端口。
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing LAN address");
  const { port } = address;
  access.config.port = port;
  const bonjour = new Bonjour({}, () => logger.warn("mDNS unavailable"));
  bonjour.publish({
    name: `Tenon-${pk.slice(0, 12)}`, type: "tenon", protocol: "tcp", port, disableIPv6: true,
    txt: { v: "1", id: device.id, name: device.name, pk },
  });
  logger.info({ port }, "Encrypted LAN listener ready");
  return async () => {
    const closed = once(server, "close");
    server.close();
    for (const ws of server.clients) ws.terminate();
    await Promise.all([closed, new Promise<void>(resolve => {
      bonjour.unpublishAll(() => bonjour.destroy(resolve));
    })]);
  };
}
