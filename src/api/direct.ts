import { EventEmitter } from "node:events";
import type { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { DirectChannelAnswer } from "@tenonade/protocol";
import { RecordAssembler, splitRecord } from "@tenonade/protocol/connection";
import type { DataChannel } from "node-datachannel";
import { checkCancelled, fail } from "../core/errors.js";
import type { Logs } from "../logging/index.js";
import type { PeerManager } from "../peers/manager.js";
import type { MessageSocket } from "./lan-server.js";
import { startAssist, type AssistEndpoint } from "./direct-assist.js";
import { bindAddress, resolvesToProxy } from "./network.js";

const stunPort = 3478;
/** STUN 没有回应时库要等 20 多秒。到时就用已收集的地址回答。 */
const gatherLimit = 3000;
/** 从收到 offer 算起，含 answer 经 relay 送回和打洞的时间。 */
const openLimit = 30_000;
const highWater = 256 * 1024;
const lowWater = 64 * 1024;

/** 把 DataChannel 包装成与 WebSocket 相同的收发接口，两端通用。 */
export class DirectSocket extends EventEmitter<{ message: [Buffer, boolean]; error: [Error]; close: [] }> implements MessageSocket {
  private readonly assembler = new RecordAssembler();
  private resume?: () => void;

  /** 库在关闭时会先发完手上的少量内容，所以 close 和 terminate 相同。 */
  constructor(private readonly channel: DataChannel, readonly close: () => void, readonly terminate = close) {
    super();
    channel.setBufferedAmountLowThreshold(lowWater);
    channel.onBufferedAmountLow(() => this.resume?.());
    channel.onMessage(data => {
      if (typeof data === "string") return this.terminate();
      let record;
      try {
        record = this.assembler.add(new Uint8Array(data));
      } catch {
        return this.terminate();
      }
      if (record) this.emit("message", Buffer.from(record.buffer), true);
    });
  }

  /** 逐片发送，缓冲到上限就等它降下来。全部交给库之后才回调，由上层的 Writable 继续限流。 */
  send(bytes: Uint8Array, done?: (error?: Error) => void) {
    const fragments = splitRecord(bytes);
    const pump = () => {
      this.resume = undefined;
      try {
        while (this.channel.bufferedAmount() < highWater) {
          const { value, done: finished } = fragments.next();
          if (finished) return done?.();
          this.channel.sendMessageBinary(value);
        }
      } catch (error) {
        return done?.(error as Error);
      }
      this.resume = pump;
    };
    pump();
  }
}

/** 在已加密的连接里协商 WebRTC，DataChannel 打开后交给 serve，与 WebSocket 走同一套握手。 */
export function startDirect(peers: PeerManager, serve: (socket: MessageSocket, user: string) => void, { logger }: Logs, assistUrl?: string) {
  const connections = new Set<() => void>();
  // 每个客户端最多一条还没打开的。
  const pending = new Map<string, () => void>();
  let stopped = false;

  /** 第一次有客户端协商时才加载原生库。 */
  async function load() {
    try {
      return await import("node-datachannel");
    } catch (err) {
      logger.error({ err }, "WebRTC library unavailable");
      fail("DirectChannelUnavailable", "This computer cannot open direct channels");
    }
  }

  async function iceServers(assist?: AssistEndpoint) {
    const { relay } = peers.lan;
    if (!assist && !relay.enabled) return [];
    const url = assist?.url ?? relay.url;
    const stunAddress = assist ? assist.stunAddress : peers.lan.stunAddress;
    if (stunAddress) return [{ hostname: stunAddress, port: stunPort }];
    const hostname = new URL(url!).hostname.replace(/^\[|\]$/g, "");
    if (await resolvesToProxy(hostname)) {
      logger.warn("STUN skipped: the relay host resolves to a proxy Fake-IP");
      return [];
    }
    return [{ hostname, port: stunPort }];
  }

  async function open(clientId: string, offer: string, output: Writable | undefined, signal: AbortSignal, assist?: AssistEndpoint): Promise<DirectChannelAnswer> {
    const [{ PeerConnection }, servers, address] = await Promise.all([load(), iceServers(assist), bindAddress()]);
    checkCancelled(signal);
    if (stopped) fail("DirectChannelUnavailable", "Daemon is stopping");
    // 手机换网络后会重新发起，以新的为准。
    pending.get(clientId)?.();

    const connection = new PeerConnection("tenon", { iceServers: servers, ...(address && { bindAddress: address }) });
    const gathered = Promise.withResolvers<void>();
    let socket: DirectSocket | undefined;
    function settle() {
      clearTimeout(openTimer);
      output?.off("close", close);
      if (pending.get(clientId) === close) pending.delete(clientId);
    }
    function close() {
      if (!connections.delete(close)) return;
      settle();
      signal.removeEventListener("abort", close);
      connection.close();
      gathered.resolve();
      socket?.emit("close");
      logger.info({ opened: !!socket }, "Direct channel closed");
    }
    const openTimer = setTimeout(close, openLimit);
    connections.add(close);
    pending.set(clientId, close);
    output?.once("close", close);
    signal.addEventListener("abort", close, { once: true });
    connection.onStateChange(state => {
      if (state === "failed" || state === "closed") close();
    });
    connection.onGatheringStateChange(state => {
      if (state === "complete") gathered.resolve();
    });
    connection.onDataChannel(channel => {
      if (socket || !connections.has(close)) return channel.close();
      // 接通后不再依赖发起协商的那条连接。
      settle();
      channel.onClosed(close);
      socket = new DirectSocket(channel, close);
      logger.info("Direct channel opened");
      serve(socket, clientId);
    });
    try {
      connection.setRemoteDescription(offer, "offer");
    } catch {
      // 库的报错可能带有 SDP 内容，不转发也不记日志。
      close();
      fail("InvalidDirectOffer", "Cannot use this offer");
    }
    await Promise.race([gathered.promise, delay(gatherLimit, undefined, { ref: false })]);
    checkCancelled(signal);
    const answer = connection.localDescription()?.sdp;
    if (!answer) {
      close();
      fail("DirectChannelClosed", "The negotiation was replaced or closed");
    }
    return { type: "DirectChannelAnswer", answer };
  }

  const assist = startAssist(peers, (id, offer, signal, endpoint) => open(id, offer, undefined, signal, endpoint), assistUrl);
  return {
    open, assist,
    close() {
      stopped = true;
      assist.close();
      for (const close of connections) close();
    },
  };
}

export type DirectChannels = ReturnType<typeof startDirect>;
