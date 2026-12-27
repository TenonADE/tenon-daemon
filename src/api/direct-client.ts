import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { ConnectionRejected, SecureChannel, type DialDirect, type DirectTransport } from "@tenonade/protocol/connection";
import WebSocket from "ws";
import { encodeFrame } from "../wire.js";
import { decodeFrame } from "./frames.js";
import { bindAddress, resolvesToProxy } from "./network.js";
import { DirectSocket } from "./direct-socket.js";

/** 信令连接只承载身份验证和一对 SDP。无论打洞结果，已验证的邀请都不能再用。 */
export const dialDirect: DialDirect = async (relay, identity, target, paired, signal) => {
  signal.throwIfAborted();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  const ws = new WebSocket(relay.url + "/signal", ["tenon-relay.v1", relay.routeId], {
    perMessageDeflate: false, handshakeTimeout: 5000, maxPayload: 32 * 1024,
  });
  const answer = Promise.withResolvers<string | undefined>();
  const opened = Promise.withResolvers<DirectTransport | undefined>();
  const closed = Promise.withResolvers<number>();
  let connection: import("node-datachannel").PeerConnection | undefined;
  let socket: DirectSocket | undefined;
  let stopped = false;

  function close() {
    if (stopped) return;
    stopped = true;
    ws.terminate();
    connection?.close();
    socket?.emit("close");
    opened.resolve(undefined);
    closed.resolve(4411);
  }
  let limited = false;
  ws.on("unexpected-response", (_, response) => {
    limited = response.statusCode === 429;
    ws.terminate();
  });
  ws.on("error", () => ws.terminate());
  ws.once("close", () => answer.resolve(undefined));
  timeout.addEventListener("abort", close, { once: true });
  let kept = false;
  let channel: SecureChannel | undefined;
  try {
    const connected = new Promise<boolean>(resolve => {
      ws.once("open", () => resolve(true));
      ws.once("close", () => resolve(false));
    });
    if (!await connected || stopped) {
      if (limited) throw new Error("RelayLimited");
      return;
    }
    const hostname = relay.stunAddress ?? new URL(relay.url).hostname.replace(/^\[|\]$/g, "");
    const [{ PeerConnection }, address, fake] = await Promise.all([
      import("node-datachannel"), bindAddress(), resolvesToProxy(hostname),
    ]);
    if (stopped || ws.readyState !== WebSocket.OPEN) return;
    const iceServers = fake || ["127.0.0.1", "localhost", "::1"].includes(hostname) ? [] : [{ hostname, port: 3478 }];
    connection = new PeerConnection("tenon", { iceServers, ...(address && { bindAddress: address }) });
    const gathered = Promise.withResolvers<void>();
    connection.onGatheringStateChange(state => { if (state === "complete") gathered.resolve(); });
    connection.onStateChange(state => { if (state === "failed" || state === "closed") close(); });
    const data = connection.createDataChannel("tenon");
    data.onClosed(close);
    data.onOpen(() => {
      if (stopped) return;
      const direct = socket = new DirectSocket(data, close);
      // 每条密文要连续分完片。背压期间把后续帧排在同一个 Writable 上。
      const out = new Writable({ write(bytes, _, done) { direct.send(bytes, done); } });
      out.on("error", close);
      direct.once("close", () => out.destroy());
      opened.resolve({
        get readyState() { return stopped ? WebSocket.CLOSED : WebSocket.OPEN; },
        send(bytes) { out.write(bytes); },
        onMessage(receive) {
          direct.on("message", receive);
          return () => direct.off("message", receive);
        },
        closed: closed.promise, terminate: close,
      });
    });
    await Promise.race([gathered.promise, closed.promise, answer.promise, delay(3000, undefined, { ref: false })]);
    if (stopped || ws.readyState !== WebSocket.OPEN) return;
    const offer = connection.localDescription()?.sdp;
    if (!offer) return;
    const requestId = crypto.randomUUID();
    channel = new SecureChannel({
      send: bytes => ws.send(bytes),
      onMessage(receive) {
        const message = (data: Buffer, binary: boolean) => binary ? receive(data) : close();
        ws.on("message", message);
        return () => ws.off("message", message);
      },
    }, {
      role: "client", ...identity, ...target,
      onReady(host) {
        paired(host);
        channel!.sendFrame(Buffer.from(encodeFrame({ type: "Request", requestId, command: { type: "OpenDirectChannel", offer } })));
      },
      onFrame(frame) {
        const reply = decodeFrame(frame);
        answer.resolve(reply?.type === "Response" && reply.requestId === requestId &&
          reply.result.type === "DirectChannelAnswer" ? reply.result.answer : undefined);
      },
      onError(error) { answer.reject(error); },
    });
    channel.start();
    const sdp = await answer.promise;
    if (!sdp || stopped) return;
    connection.setRemoteDescription(sdp, "answer");
    const result = await opened.promise;
    if (stopped || !result) return;
    kept = true;
    return result;
  } catch (error) {
    if (limited || error instanceof ConnectionRejected) throw error;
    // 原生库异常可能包含候选地址，不能传到日志或界面。
    return;
  } finally {
    timeout.removeEventListener("abort", close);
    channel?.close();
    ws.terminate();
    if (!kept) close();
  }
};
