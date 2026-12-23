import { logging } from "../logging/index.js";
import { supportsRemoteDelegation } from "@tenonade/protocol";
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

function failure(code: string) {
  return new RequestError({ type: "CommandError", code, message: code });
}

async function dial(address: string, secretKey: Uint8Array, name: string, target: Target, signal: AbortSignal) {
  const logs = logging.getStore();
  const connectionId = logs?.nextConnection();
  const ws = new WebSocket("ws://" + address, {
    perMessageDeflate: false, maxPayload: protectedRecordByteLength(MAX_FRAME_BYTES), handshakeTimeout: 3000,
  });
  const ready = Promise.withResolvers<{ host: HostPeer; client: Client }>();
  const terminate = () => ws.terminate();
  const timeout = setTimeout(terminate, 10_000);
  signal.addEventListener("abort", terminate, { once: true });
  let client: Client | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let error = failure("TargetOffline");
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
      error = failure("TargetOffline");
      const link = new Client(message => {
        logs?.protocol("send", message, connectionId!);
        channel.sendFrame(Buffer.from(encodeFrame(message)));
      }, terminate);
      client = link;
      link.hello().then(() => ready.resolve({ host, client: link }), ready.reject);
    },
    onFrame(frame) {
      if (signal.aborted) return;
      const message = decodeFrame(frame);
      if (message) logs?.protocol("receive", message, connectionId!);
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
  ws.on("error", terminate);
  ws.once("open", () => {
    // IK 认证失败可能直接断开，不使用未经验证的地址或发现记录更换公钥。
    error = failure("PeerIdentityMismatch");
    try { channel.start(); } catch { terminate(); }
  });
  ws.once("close", () => {
    clearInterval(heartbeat);
    channel.close();
    ready.reject(error);
    client?.disconnected(error);
  });
  try {
    const result = await ready.promise;
    checkCancelled(signal);
    if (ws.readyState !== WebSocket.OPEN) throw error;
    const features = result.client.features;
    if ("pairingLink" in target ? !features.peerBinding : !supportsRemoteDelegation(features) && !features.remoteRun && !features.pluginPeer) {
      fail("PeerUnsupported", "Upgrade the peer daemon to support remote delegation");
    }
    let alive = true;
    ws.on("pong", () => { alive = true; });
    heartbeat = setInterval(() => {
      if (!alive) return terminate();
      alive = false;
      ws.ping();
    }, 15_000);
    return result;
  } catch (cause) {
    terminate();
    throw cause;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", terminate);
  }
}

export async function connectPeer(addresses: string[], secretKey: Uint8Array, name: string, target: Target, signal: AbortSignal) {
  let last: unknown;
  for (const address of addresses) {
    checkCancelled(signal);
    try {
      return await dial(address, secretKey, name, target, signal);
    } catch (cause) {
      checkCancelled(signal);
      if (!(cause instanceof RequestError && cause.detail.type === "CommandError" &&
          ["TargetOffline", "PeerIdentityMismatch"].includes(cause.detail.code))) throw cause;
      last = cause;
    }
  }
  throw last;
}
