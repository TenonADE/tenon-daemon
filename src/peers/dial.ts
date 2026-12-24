import { logging } from "../logging/index.js";
import { supportsRemoteDelegation, type RegisterPeerTarget } from "@tenonade/protocol";
import {
  ConnectionRejected, MAX_FRAME_BYTES, protectedRecordByteLength, SecureChannel, type HostPeer,
} from "@tenonade/protocol/connection";
import WebSocket from "ws";
import { Client } from "../api/client.js";
import { decodeFrame } from "../api/frames.js";
import { checkCancelled, fail, RequestError } from "../core/errors.js";
import { encodeFrame } from "../wire.js";
import { keyId } from "./keys.js";

type Target = { pairingLink: string } | { trustedHost: { publicKey: Uint8Array } };
export type Routes = Pick<RegisterPeerTarget, "addresses" | "relay">;
/** 经 relay 连接时没有 address。 */
export type Connection = { host: HostPeer; client: Client; address?: string };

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

type Candidate = ReturnType<typeof open>;

/** 在已打开的连接上完成加密握手和能力协商。 */
async function handshake({ ws, address, closed }: Candidate, secretKey: Uint8Array, name: string, target: Target) {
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
  const channel = new SecureChannel({
    send: bytes => ws.send(bytes),
    onMessage(receive) {
      function message(data: Buffer, binary: boolean) {
        if (!binary) return terminate();
        receive(data);
      }
      ws.on("message", message);
      return () => ws.off("message", message);
    },
  }, {
    role: "client", staticSecretKey: secretKey, name, clientId: keyId(secretKey), ...target,
    onReady(host) {
      proving = false;
      const link = new Client(message => {
        logs?.protocol("send", message, connectionId!);
        channel.sendFrame(Buffer.from(encodeFrame(message)));
      }, terminate);
      client = link;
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
      if (cause instanceof ConnectionRejected) {
        const codes = { unknown_client: "PeerIdentityMismatch", version: "PeerUnsupported",
          pairing_expired: "PairingExpired", pairing_used: "PairingUsed" };
        ready.reject(failure(codes[cause.reason]));
      }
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
    if ("pairingLink" in target ? !features.peerBinding : !supportsRemoteDelegation(features) && !features.remoteRun && !features.pluginPeer) {
      fail("PeerUnsupported", "Upgrade the peer daemon to support remote delegation");
    }
    if (features.heartbeat) {
      // 时限由协议规定，见 ../protocol/docs/compatibility.md 的“心跳”。心跳不写日志，所以不经过 Client。
      ping = setInterval(() => channel.sendFrame(Buffer.from(encodeFrame({ type: "Ping" }))), 15_000);
      silence = setTimeout(terminate, 45_000);
    } else {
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

/**
 * 同时连接所有地址和 relay，按打开的先后逐个握手，返回第一条完成的连接。
 * 握手不能并行：邀请只能用一次，后到的会被当成重复使用。
 */
export async function connectPeer({ addresses, relay }: Routes, secretKey: Uint8Array, name: string, target: Target,
  signal: AbortSignal): Promise<Connection> {
  checkCancelled(signal);
  const candidates = [...new Set(addresses)].map(address => open("ws://" + address, 3000, address));
  let relayPause = 0;
  if (relay) {
    // relay 最多等对方 10 秒，之后才给出原因。
    const candidate = open(relay.url + "/client", 15_000, undefined, ["tenon-relay.v1", relay.routeId]);
    candidates.push(candidate);
    const { logger } = logging.getStore() ?? {};
    void candidate.closed.then(code => {
      logger?.info({ code }, "Peer relay connection closed");
      if (code === 429) relayPause = 60_000;
      if (code === 4406) relayPause = Infinity;
    });
  }
  const terminate = () => { for (const { ws } of candidates) ws.terminate(); };
  signal.addEventListener("abort", terminate, { once: true });
  const done = Promise.withResolvers<Connection>();
  let settled = false;
  let code = "TargetOffline";
  let turn = Promise.resolve();

  async function attempt(candidate: Candidate) {
    if (settled) return;
    try {
      const connected = await handshake(candidate, secretKey, name, target);
      settled = true;
      candidates.splice(candidates.indexOf(candidate), 1);
      done.resolve({ ...connected, address: candidate.address });
    } catch (cause) {
      if (!(cause instanceof DialError)) {
        settled = true;
        done.reject(cause);
      } else if (cause.code === "PeerIdentityMismatch") code = cause.code;
    }
  }
  void Promise.all(candidates.map(async candidate => {
    if (await candidate.opened) await (turn = turn.then(() => attempt(candidate)));
  })).then(() => done.reject(new DialError(code, relayPause)));

  try {
    const connection = await done.promise;
    if (signal.aborted) connection.client.close();
    return connection;
  } finally {
    signal.removeEventListener("abort", terminate);
    terminate();
    checkCancelled(signal);
  }
}
