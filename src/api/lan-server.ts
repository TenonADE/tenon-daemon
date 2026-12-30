import { once } from "node:events";
import { Writable } from "node:stream";
import type { LanStatus, RelayTier, SetLanEnabled } from "@tenonade/protocol";
import {
  ConnectionRejected, MAX_FRAME_BYTES, protectedRecordByteLength, SecureChannel,
} from "@tenonade/protocol/connection";
import Bonjour from "bonjour-service";
import type { Logs } from "../logging/index.js";
import { WebSocketServer } from "ws";
import type { Core } from "../core/core.js";
import { fail } from "../core/errors.js";
import { encodeFrame } from "../wire.js";
import { serveConnection } from "./connection.js";
import type { DirectChannels } from "./direct.js";
import { privateAddress } from "./network.js";
import { decodeFrame } from "./frames.js";
import type { PeerManager } from "../peers/manager.js";
import type { Updates } from "../update/index.js";

/** 加密通道需要的收发接口，每次收发一条完整消息。WebSocket 直接满足，DataChannel 由 DirectSocket 包装。 */
export interface MessageSocket {
  /** 写出后才回调，据此限流。 */
  send(bytes: Uint8Array, done?: (error?: Error) => void): void;
  close(): void;
  terminate(): void;
  on(event: "message", listener: (data: Buffer, binary: boolean) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "message", listener: (data: Buffer, binary: boolean) => void): unknown;
  once(event: "close", listener: () => void): unknown;
}

/** 局域网、relay 和 WebRTC 直连共用。ws 已打开，调用前不能让出执行，否则会漏掉首包。 */
export function accept(ws: MessageSocket, peers: PeerManager, core: Core, logs: Logs, updates: Updates, direct: DirectChannels,
  { user, path, pinnedKey, privateNetwork = false }: { user?: string; path?: RelayTier | "signal"; pinnedKey?: string; privateNetwork?: boolean }) {
  const access = peers.lan;
  // ws.send 的回调在密文写出后才完成。订阅与本机 socket 共用 Writable 的背压和 drain。
  const output = new Writable({
    write(bytes: Buffer, _, done) { ws.send(bytes, done); },
  });
  const timeout = setTimeout(() => ws.terminate(), 10_000);
  let handler: ReturnType<typeof serveConnection>;
  let signalPeer: string | undefined;
  let received = false;
  const pending = new AbortController();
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
    role: "host", deviceId: access.device.id, name: access.device.name, staticSecretKey: access.secretKey,
    // DataChannel 只允许发起协商的那台已配对设备，不能借它提交新邀请。
    pairing: user === undefined ? access.pairing(privateNetwork) : undefined,
    isTrusted: peer => pinnedKey !== undefined
      ? Buffer.from(peer.publicKey).toString("base64url") === pinnedKey && !!access.authenticate(peer)
      : user === undefined ? !!access.authenticate(peer) : access.matchesUser(peer, user),
    onReady(peer) {
      const caller = access.authenticate(peer);
      if (!caller) return ws.terminate();
      const untrack = access.track(caller, () => {
        channel.close();
        output.destroy();
        ws.terminate();
      });
      ws.once("close", untrack);
      if (path === "signal") {
        signalPeer = Buffer.from(peer.publicKey).toString("base64url");
        return;
      }
      handler = serveConnection({
        output,
        send(message) {
          channel.sendFrame(Buffer.from(encodeFrame(message)));
          return !output.writableNeedDrain;
        },
      }, core, logs, peers, updates, "clientId" in caller ? { ...caller, direct } : caller, path);
    },
    onFrame(frame) {
      // 首个受保护帧必须是 Hello，单独重放 IK 首包不会取消超时。
      clearTimeout(timeout);
      let message;
      try {
        message = decodeFrame(frame);
      } catch {
        if (path === "signal") ws.terminate(); else handler.invalid();
        return;
      }
      if (path === "signal") {
        if (received || !signalPeer || message?.type !== "Request" || message.command.type !== "OpenDirectChannel") return ws.terminate();
        received = true;
        // 邀请在首包认证时已被消费。DataChannel 必须重新核验同一把已配对公钥。
        void direct.open(signalPeer, message.command.offer, undefined, pending.signal, undefined, signalPeer)
          .then(result => {
            if (output.destroyed) return;
            channel.sendFrame(Buffer.from(encodeFrame({ type: "Response", requestId: message.requestId, result })));
            output.end();
          }).catch(() => ws.terminate());
        return;
      }
      handler.receive(message);
    },
    onError(error) {
      logs.logger.warn({ err: error }, "Encrypted connection failed");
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
    if (!output.writableFinished) pending.abort();
    channel.close();
    output.destroy();
  });
  channel.start();
}

export type LanBind = { host: string; port: number };

async function listen(peers: PeerManager, serve: (ws: MessageSocket, privateNetwork: boolean) => void, logs: Logs, port: number, host?: string) {
  const { peerId: pk, deviceId } = peers.lan.identity;
  const server = new WebSocketServer({
    host, port,
    maxPayload: protectedRecordByteLength(MAX_FRAME_BYTES), perMessageDeflate: false,
  });
  server.on("connection", (ws, { socket }) => serve(ws, privateAddress(socket.remoteAddress) && privateAddress(socket.localAddress)));
  await once(server, "listening");
  server.on("error", err => logs.logger.error({ err }, "LAN listener failed"));
  // 让实际监听器直接申请临时端口，状态、配对邀请和广播使用同一个端口。
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing LAN address");
  port = address.port;
  const bonjour = new Bonjour({}, () => logs.logger.warn("mDNS unavailable"));
  function publish() {
    // TXT 单项限 255 字节，扣除 name=，只截取完整的 UTF-8 字符。
    const bytes = Buffer.alloc(250);
    const { written } = new TextEncoder().encodeInto(peers.lan.device.name, bytes);
    return bonjour.publish({
      name: `Tenon-${pk.slice(0, 12)}`, type: "tenon", protocol: "tcp", port, disableIPv6: true, probe: false,
      txt: { v: "1", id: deviceId, name: bytes.toString("utf8", 0, written), pk },
    });
  }
  let name = peers.lan.device.name;
  let service = publish();
  function refresh() {
    if (name === peers.lan.device.name) return;
    name = peers.lan.device.name;
    service.destroyed = true;
    service.stop();
    service = publish();
  }
  peers.on("device", refresh);
  logs.logger.info({ port }, "Encrypted LAN listener ready");
  async function close() {
    peers.off("device", refresh);
    const closed = once(server, "close");
    server.close();
    for (const ws of server.clients) ws.terminate();
    await Promise.all([closed, new Promise<void>(resolve => {
      bonjour.unpublishAll(() => bonjour.destroy(resolve));
    })]);
  }
  return { port, close };
}

export async function startLan(peers: PeerManager, serve: (ws: MessageSocket, privateNetwork: boolean) => void, logs: Logs, bind?: LanBind) {
  const access = peers.lan;
  let listener: Awaited<ReturnType<typeof listen>> | undefined;
  let initialPort = bind?.port;

  async function change({ enabled, port }: SetLanEnabled): Promise<LanStatus> {
    const current = access.config;
    if (enabled === !!listener && (port === undefined || port === current.port)) return { type: "LanStatus", ...current };
    // 一起推送网卡和所属信息，避免刚开监听时先发一份缺少标记的地址。
    if (enabled) await access.refreshTailscale();
    // 先占新端口，再原子写配置。两步都成功才替换旧监听，不碰出站连接。
    const number = port ?? initialPort ?? current.port;
    const next = enabled ? await listen(peers, serve, logs, number, bind?.host).catch(error => {
      fail("LanListenFailed", `Cannot listen on LAN port ${number}: ${error.message}`);
    }) : undefined;
    const actual = next?.port ?? port ?? current.port;
    try {
      if (current.enabled !== enabled || current.port !== actual) access.configure(enabled, actual);
    } catch (error) {
      await next?.close();
      fail("LanConfigFailed", "Cannot save LAN configuration: " + (error as Error).message);
    }
    // 旧监听关闭前先发出新地址，直连的设备才知道换到哪里。
    peers.emit("routes");
    const old = listener;
    listener = next;
    initialPort = undefined;
    await old?.close();
    return { type: "LanStatus", ...access.config };
  }

  if (access.config.enabled) {
    try {
      await change({ type: "SetLanEnabled", enabled: true });
    } catch (err) {
      // 开机时原端口可能已被其他程序占用，保留本机管理入口。
      logs.logger.error({ err }, "LAN disabled during startup");
      access.configure(false, access.config.port);
    }
  }

  // 不同 socket 可能同时发来开关请求，关闭 daemon 也要等在途的绑定完成。
  let pending = Promise.resolve();
  return {
    setLan(command: SetLanEnabled) {
      const result = pending.then(() => change(command));
      pending = result.then(() => {}, () => {});
      return result;
    },
    async close() {
      await pending;
      await listener?.close();
    },
  };
}
