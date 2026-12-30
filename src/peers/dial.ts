import { logging } from "../logging/index.js";
import { supportsRemoteDelegation, type RegisterPeerTarget } from "@tenonade/protocol";
import {
  ConnectionRejected, MAX_FRAME_BYTES, protectedRecordByteLength, SecureChannel, parsePairingLink, type DirectTransport, type HostPeer,
} from "@tenonade/protocol/connection";
import WebSocket from "ws";
import { dialDirect } from "../api/direct-client.js";
import { Client } from "../api/client.js";
import { decodeFrame } from "../api/frames.js";
import { checkCancelled, fail, RequestError } from "../core/errors.js";
import { encodeFrame } from "../wire.js";
import { keyId } from "./keys.js";

type Target = { pairingLink: string } | { trustedHost: { publicKey: Uint8Array; deviceId?: string } };
export type Routes = Pick<RegisterPeerTarget, "addresses" | "relay">;
/** 经 relay 连接时没有 address。 */
export type Connection = { host: HostPeer; client: Client; address?: string; webrtc?: boolean };

function failure(code: string) {
  return new RequestError({ type: "CommandError", code, message: code });
}

/** 这条途径没连上，其他途径仍可能成功。对方用固定公钥证明身份后的拒绝不属于此类。 */
export class DialError extends RequestError {
  /** relayPause 是 relay 要求的等待毫秒数，不支持协议版本时为 Infinity。 */
  constructor(readonly code: string, readonly relayPause = 0) {
    super({ type: "CommandError", code, message: code });
  }
}

/** 开始连接。code 在关闭后给出关闭码，被限流时给出 HTTP 状态。 */
function open(url: string, handshakeTimeout: number, address?: string, protocols: string[] = []) {
  const ws = new WebSocket(url, protocols, {
    perMessageDeflate: false, maxPayload: protectedRecordByteLength(MAX_FRAME_BYTES), handshakeTimeout,
  });
  let httpStatus: number | undefined;
  ws.on("unexpected-response", (_, { statusCode }) => {
    httpStatus = statusCode;
    ws.terminate();
  });
  ws.on("error", () => ws.terminate());
  const closed = new Promise<number>(resolve => ws.once("close", code => resolve(httpStatus ?? code)));
  const opened = new Promise<boolean>(resolve => {
    ws.once("open", () => resolve(true));
    void closed.then(() => resolve(false));
  });
  return { ws, address, opened, closed };
}

type Candidate = { ws: WebSocket | DirectTransport; address?: string; closed: Promise<number> };

function rejected(cause: ConnectionRejected) {
  const codes = { unknown_client: "PeerIdentityMismatch", version: "PeerUnsupported",
    pairing_expired: "PairingExpired", pairing_used: "PairingUsed" };
  return failure(codes[cause.reason]);
}

/** 在已打开的连接上完成加密握手和能力协商。 */
async function handshake({ ws, address, closed }: Candidate, secretKey: Uint8Array, name: string, target: Target, pairing: boolean, attach?: (client: Client) => void) {
  const logs = logging.getStore();
  const connectionId = logs?.nextConnection();
  const ready = Promise.withResolvers<{ host: HostPeer; client: Client }>();
  const terminate = () => ws.terminate();
  // 对方只给已打开的连接 10 秒，等太久会耽误排在后面的。
  const timeout = setTimeout(terminate, 5000);
  let client: Client | undefined;
  let ping: NodeJS.Timeout | undefined;
  let silence: NodeJS.Timeout | undefined;
  let proving = false;
  const channel = new SecureChannel(ws instanceof WebSocket ? {
    send: bytes => ws.send(bytes),
    onMessage(receive) {
      function message(data: Buffer, binary: boolean) {
        if (!binary) return terminate();
        receive(data);
      }
      ws.on("message", message);
      return () => ws.off("message", message);
    },
  } : ws, {
    role: "client", staticSecretKey: secretKey, name, clientId: keyId(secretKey), ...target,
    onReady(host) {
      proving = false;
      const link = new Client(message => {
        logs?.protocol("send", message, connectionId!);
        channel.sendFrame(Buffer.from(encodeFrame(message)));
      }, terminate);
      client = link;
      attach?.(link);
      link.hello().then(() => ready.resolve({ host, client: link }), ready.reject);
    },
    onFrame(frame) {
      // 读不懂的消息也证明对方还在。
      silence?.refresh();
      const message = decodeFrame(frame);
      if (message && message.type !== "Pong") logs?.protocol("receive", message, connectionId!);
      client!.receive(message);
    },
    onError(cause) {
      if (cause instanceof ConnectionRejected) ready.reject(rejected(cause));
      terminate();
    },
  });
  void closed.then(code => {
    clearInterval(ping);
    clearTimeout(silence);
    channel.close();
    // IK 认证失败时对方直接断开，不使用未经验证的地址或发现记录更换公钥。relay 用 4411 表示对方断开，其他关闭码是没接通。
    const error = new DialError(proving && (address || code === 4411) ? "PeerIdentityMismatch" : "TargetOffline");
    ready.reject(error);
    client?.disconnected(error);
  });
  try {
    if (ws.readyState === WebSocket.OPEN) {
      proving = true;
      try { channel.start(); } catch { terminate(); }
    }
    const result = await ready.promise;
    if (ws.readyState !== WebSocket.OPEN) throw new DialError("TargetOffline");
    const { features } = result.client;
    if (pairing ? !features.peerBinding : !supportsRemoteDelegation(features) && !features.remoteRun && !features.resourceAccess && !features.remoteProjects) {
      fail("PeerUnsupported", "Upgrade the peer daemon to support remote delegation");
    }
    if (features.heartbeat) {
      // 时限由协议规定，见 ../protocol/docs/compatibility.md 的“心跳”。心跳不写日志，所以不经过 Client。
      ping = setInterval(() => channel.sendFrame(Buffer.from(encodeFrame({ type: "Ping" }))), 15_000);
      silence = setTimeout(terminate, 45_000);
    } else if (ws instanceof WebSocket) {
      let alive = true;
      ws.on("pong", () => { alive = true; });
      ping = setInterval(() => {
        if (!alive) return terminate();
        alive = false;
        ws.ping();
      }, 15_000);
    }
    return result;
  } catch (cause) {
    terminate();
    throw cause;
  } finally {
    clearTimeout(timeout);
  }
}

/** 已知地址可并发打开，邀请握手必须串行。信令和数据连接都等前一条路径失败。 */
export async function connectPeer({ addresses, relay }: Routes, secretKey: Uint8Array, name: string, target: Target,
  signal: AbortSignal, attach?: (client: Client) => void): Promise<Connection> {
  checkCancelled(signal);
  const pairing = "pairingLink" in target;
  const candidates = [...new Set(addresses)].map(address => open("ws://" + address, 3000, address));
  let code = "TargetOffline";
  let winner: Candidate["ws"] | undefined;
  let current: Candidate["ws"] | undefined;
  function terminate() {
    for (const { ws } of candidates) if (ws !== winner) ws.terminate();
    if (current && current !== winner) current.terminate();
  }
  signal.addEventListener("abort", terminate, { once: true });
  try {
    const waiting = new Set(candidates);
    while (waiting.size) {
      const candidate = await Promise.race([...waiting].map(async c => ({ c, ok: await c.opened })));
      const { c, ok } = candidate;
      waiting.delete(c);
      if (!ok) continue;
      try {
        const connected = await handshake(c, secretKey, name, target, pairing, attach);
        winner = c.ws;
        return { ...connected, address: c.address };
      } catch (error) {
        if (!(error instanceof DialError)) throw error;
        if (error.code === "PeerIdentityMismatch") code = error.code;
      }
    }
    if (!relay) throw new DialError(code);
    checkCancelled(signal);
    const rtc = await dialDirect(relay, { staticSecretKey: secretKey, name, clientId: keyId(secretKey) }, target,
      host => { target = { trustedHost: host }; }, signal).catch(error => {
        if (error instanceof ConnectionRejected) throw rejected(error);
        if (error instanceof Error && error.message === "RelayLimited") throw new DialError("TargetOffline", 60_000);
        throw error;
      });
    if (rtc) {
      current = rtc;
      checkCancelled(signal);
      try {
        const connected = await handshake({ ws: rtc, closed: rtc.closed }, secretKey, name, target, pairing, attach);
        winner = rtc;
        return { ...connected, webrtc: true };
      } catch (error) {
        if (!(error instanceof DialError)) throw error;
      }
    }

    const fallback = async (identity: Target) => {
      checkCancelled(signal);
      const c = open(relay.url + "/client", 15_000, undefined, ["tenon-relay.v1", relay.routeId]);
      current = c.ws;
      try {
        if (!await c.opened) throw new DialError(code);
        const connected = await handshake(c, secretKey, name, identity, pairing, attach);
        winner = c.ws;
        return connected;
      } catch (error) {
        if (!(error instanceof DialError)) throw error;
        const status = await c.closed;
        throw new DialError(error.code, status === 429 ? 60_000 : status === 4406 ? Infinity : 0);
      }
    };
    try {
      return await fallback(target);
    } catch (error) {
      // 主机可能已记住配对，但信令回复在途中丢失。只准用原身份核对，不能给新设备重放邀请。
      if ("pairingLink" in target && error instanceof RequestError &&
        error.detail.type === "CommandError" && error.detail.code === "PairingUsed") {
        const { deviceId, publicKey } = parsePairingLink(target.pairingLink);
        try { return await fallback({ trustedHost: { deviceId, publicKey } }); } catch { /* 保留原来的明确拒绝。 */ }
      }
      throw error;
    }
  } finally {
    signal.removeEventListener("abort", terminate);
    if (signal.aborted) winner = undefined;
    terminate();
    checkCancelled(signal);
  }
}
