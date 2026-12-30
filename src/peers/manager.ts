import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  decodeCommand, type Command, type CommandResult, type Device, type PeerStreamData, type PeerTarget,
  type RegisterPeerTarget, type Request, type StreamEnd,
} from "@tenonade/protocol";
import { parsePairingLink } from "@tenonade/protocol/connection";
import type { Client } from "../api/client.js";
import type { Subscriptions } from "../api/subscriptions.js";
import type { FrameSink } from "../api/frames.js";
import { LanAccess } from "../api/lan-access.js";
import { logging } from "../logging/index.js";
import { checkCancelled, fail, RequestError } from "../core/errors.js";
import { type paths, writePrivateJson } from "../paths.js";
import { connectPeer, DialError, type Connection, type Routes } from "./dial.js";
import type { ResourceChannel } from "./resources.js";
import { loadKey, readPrivate } from "./keys.js";

type Target = RegisterPeerTarget & { outboundEnabled: boolean };
type Link = {
  controller: AbortController;
  status: PeerTarget;
  /** 正在用的连接。经 relay 时没有 address。 */
  client?: Client;
  address?: string;
  /** 还没关闭的全部连接，包括已换下、等在途请求结束的。 */
  clients: Set<Client>;
  /** 正在试直连时，收到新地址就中止它，马上重试。 */
  moved?: AbortController;
};

/** 经 relay 连上后再试直连的间隔，第一次立即开始。 */
const upgradeDelays = [30_000, 60_000, 120_000, 300_000];

export type PeerHandler = (
  caller: { sourcePeerId: string; agentApproval: boolean; backgroundTasks?: boolean }, request: Request, signal: AbortSignal, sink: FrameSink,
  streams: Subscriptions,
) => Promise<CommandResult>;

function summary({ peerId, deviceId, name, outboundEnabled }: Target): PeerTarget {
  return { type: "PeerTarget", peerId, deviceId, name, outboundRegistered: true, outboundEnabled, state: outboundEnabled ? "connecting" : "disabled" };
}

export class PeerManager extends EventEmitter<{
  device: [Device, FrameSink]; routes: []; update: [PeerTarget]; stream: [string, PeerStreamData | StreamEnd];
  /** 本机改变给来源电脑的授权，或出站目标通知本机重读目录。 */
  grant: [string]; remoteRuntimes: [];
  /** 没有断线，换用了另一条连接。订阅要在新连接上重建。 */
  switched: [string];
}> {
  readonly lan: LanAccess;
  handleRequest?: PeerHandler;
  resources?: ResourceChannel;
  private targets: Target[] = [];
  private readonly links = new Map<string, Link>();
  private readonly shutdown = new AbortController();
  // 登记命令来自本机 socket，那里没有日志上下文。
  private readonly inContext = AsyncLocalStorage.snapshot();

  constructor(private readonly files: ReturnType<typeof paths>, device: Device) {
    super();
    this.setMaxListeners(0); // 每个用户连接按协商的能力各有几个监听器。
    this.lan = new LanAccess(files, device, peer => this.emit("update", this.links.get(peer.peerId)?.status ?? peer));
    const saved = readPrivate(files.peerTargets);
    if (saved) {
      const entries: Target[] = JSON.parse(saved.toString("utf8"));
      for (const entry of entries) {
        const command = decodeCommand(entry);
        if (command?.type !== "RegisterPeerTarget" || typeof entry.outboundEnabled !== "boolean") {
          throw new Error("Invalid peer target");
        }
        this.targets.push({ ...command, outboundEnabled: entry.outboundEnabled });
      }
    }
  }

  start() {
    for (const target of this.targets) this.open(target);
  }

  close() {
    this.shutdown.abort();
    for (const peerId of this.links.keys()) this.stop(peerId);
  }

  list() {
    const peers = new Map(this.lan.sources().map(peer => [peer.peerId, peer]));
    for (const [id, link] of this.links) peers.set(id, link.status);
    return [...peers.values()];
  }

  resourcePeer(deviceId: string) {
    const ids = new Set([...this.targets, ...this.lan.sources()].filter(p => p.deviceId === deviceId).map(p => p.peerId));
    if (ids.size > 1) fail("PeerIdentityMismatch", "Conflicting daemon identities for this computer");
    return ids.values().next().value;
  }

  status(peerId: string) {
    return this.links.get(peerId)?.status;
  }

  async pair(pairingLink: string, signal: AbortSignal) {
    const { addresses, relay, publicKey } = parsePairingLink(pairingLink);
    const peerId = Buffer.from(publicKey).toString("base64url");
    const { identity } = this.lan;
    if (peerId === identity.peerId) fail("PeerIdentityMismatch", "Cannot pair with self");
    const operation = AbortSignal.any([this.shutdown.signal, signal, AbortSignal.timeout(30_000)]);
    const key = loadKey(this.files.peerClientKey);
    const { client, host } = await connectPeer({ addresses, relay }, key, identity.name, { pairingLink }, operation);
    const close = () => client.close();
    operation.addEventListener("abort", close, { once: true });
    try {
      const binding = await client.request({
        type: "BindDelegationPeer", daemonPublicKey: identity.peerId, deviceId: identity.deviceId, name: identity.name,
      });
      checkCancelled(operation);
      if (binding.peerId !== identity.peerId) fail("PeerIdentityMismatch", "Unexpected binding");
      return this.register({ type: "RegisterPeerTarget", peerId, deviceId: host.deviceId, name: host.name,
        addresses: [...new Set(addresses)], relay, pairedClientId: binding.pairedClientId });
    } finally {
      operation.removeEventListener("abort", close);
      close();
    }
  }

  /** 发送方不认识 relay 时，省略它不代表对方没开，保留已存的。 */
  register(command: RegisterPeerTarget, knowsRelay = true) {
    const { peerId, deviceId, pairedClientId, name, addresses } = command;
    if (peerId === this.lan.identity.peerId) fail("PeerIdentityMismatch", "Cannot register self");
    const previous = this.targets.find(item => item.peerId === peerId);
    const relay = knowsRelay ? command.relay : previous?.relay;
    const link = this.links.get(peerId);
    // 已经连上时只更新名称和途径，不打断正在进行的委派。
    if (previous && link?.client && previous.deviceId === deviceId && previous.pairedClientId === pairedClientId) {
      this.change(previous, link, { name, addresses, relay });
      if (link.status.name !== name) {
        link.status = { ...link.status, name };
        this.emit("update", link.status);
      }
      return link.status;
    }
    return this.save({ ...command, relay, outboundEnabled: previous?.outboundEnabled ?? true });
  }

  private change(target: Target, link: Link, change: Partial<Pick<Target, "name" | "addresses" | "relay">>) {
    const next = { ...target, ...change };
    if (JSON.stringify(next) === JSON.stringify(target)) return;
    writePrivateJson(this.files.peerTargets, this.targets.map(item => item === target ? next : item));
    const moved = next.addresses.some(address => !target.addresses.includes(address));
    Object.assign(target, change);
    if (moved) link.moved?.abort();
  }

  /** 按对方推送的内容更新途径，规则见 ../protocol/docs/connection.md 的“更新主机地址”。 */
  private follow(target: Target, link: Link) {
    const { addresses, relay } = link.client!.routes!;
    if (!addresses.length && !relay) return;
    try {
      // 正在用的地址对方不一定知道，例如经过端口转发。
      const command = decodeCommand({ ...target, relay,
        addresses: [...new Set(link.address ? [link.address, ...addresses] : addresses)] });
      if (command?.type === "RegisterPeerTarget") this.change(target, link, { addresses: command.addresses, relay: command.relay });
    } catch (err) {
      logging.getStore()?.logger.warn({ err }, "Could not update peer routes");
    }
  }

  enable(peerId: string, enabled: boolean) {
    const target = this.targets.find(item => item.peerId === peerId);
    if (!target) fail("NotFound", "Unknown peer target");
    if (enabled === target.outboundEnabled && this.status(peerId)?.state === "online") return this.status(peerId)!;
    return this.save({ ...target, outboundEnabled: enabled });
  }

  private save(target: Target) {
    const next = this.targets.filter(item => item.peerId !== target.peerId);
    next.push(target);
    writePrivateJson(this.files.peerTargets, next);
    this.targets = next;
    this.stop(target.peerId);
    return this.open(target);
  }

  forget(peerId: string) {
    const previous = this.status(peerId);
    if (previous) {
      const next = this.targets.filter(item => item.peerId !== peerId);
      writePrivateJson(this.files.peerTargets, next);
      this.targets = next;
      this.stop(peerId);
    }
    if (!this.lan.forget(peerId)) {
      if (!previous) fail("NotFound", "Unknown peer");
      this.emit("update", { ...previous, state: "disabled", outboundRegistered: false, outboundEnabled: false, features: undefined, error: undefined });
    }
  }

  private stop(peerId: string) {
    const link = this.links.get(peerId);
    if (!link) return;
    this.links.delete(peerId);
    link.controller.abort();
    for (const client of link.clients) client.close();
  }

  private open(target: Target) {
    const link: Link = { controller: new AbortController(), status: summary(target), clients: new Set() };
    this.links.set(target.peerId, link);
    this.emit("update", link.status);
    if (target.outboundEnabled) void this.inContext(() => this.connect(target, link));
    return link.status;
  }

  // 一个目标只有一个拨号循环。离线时不排队，断线只恢复连接，不重发请求。
  private async connect(target: Target, link: Link) {
    const { signal } = link.controller;
    const update = (state: PeerTarget["state"], error?: string) => {
      link.status = { ...summary(target), state, error, features: link.client?.features };
      this.emit("update", link.status);
    };
    let backoff = 1000;
    let relayFrom = 0;
    while (!signal.aborted) {
      try {
        const relay = performance.now() < relayFrom ? undefined : target.relay;
        const first = await this.dial(target, { addresses: target.addresses, relay }, signal);
        const { client: { device }, client } = first;
        if (device && device.id === target.deviceId) {
          try {
            this.change(target, link, { name: device.name });
          } catch (error) {
            client.close();
            throw error;
          }
        }
        backoff = 1000;
        relayFrom = 0;
        this.use(target, link, first);
        update("online");
        for (let current: Connection | undefined = first; current;) {
          const closed = once(current.client, "close");
          const direct: Connection | undefined = current.address ? undefined : await this.upgrade(target, link, current.client);
          if (direct) this.use(target, link, direct);
          else await closed;
          current = direct;
        }
        link.client = undefined;
        if (signal.aborted) return;
        update("offline", "TargetOffline");
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof DialError && cause.relayPause) relayFrom = performance.now() + cause.relayPause;
        const code = cause instanceof RequestError && cause.detail.type === "CommandError" ? cause.detail.code : "TargetOffline";
        update(code === "TargetOffline" ? "offline" : "error", code);
      }
      await delay(Math.round(backoff * (0.8 + Math.random() * 0.2)), undefined, { signal }).catch(() => {});
      backoff = Math.min(30_000, backoff * 2);
      if (!signal.aborted) update("connecting");
    }
  }

  private dial({ peerId, deviceId }: Target, routes: Routes, signal: AbortSignal) {
    const trustedHost = { publicKey: Buffer.from(peerId, "base64url") };
    return connectPeer(routes, this.lan.secretKey, this.lan.device.name, { trustedHost }, signal,
      client => this.resources?.attach(peerId, deviceId, client));
  }

  /** 经 relay 连着时继续试直连，成功后返回新连接，原连接断开后返回 undefined。 */
  private async upgrade(target: Target, link: Link, client: Client) {
    const closed = new AbortController();
    client.once("close", () => closed.abort());
    for (let attempt = 0; !closed.signal.aborted; attempt++) {
      const moved = link.moved = new AbortController();
      const signal = AbortSignal.any([closed.signal, moved.signal]);
      try {
        if (target.addresses.length) return await this.dial(target, { addresses: target.addresses }, signal);
      } catch { /* 直连不通时继续用 relay。 */ }
      await delay(upgradeDelays[Math.min(attempt, upgradeDelays.length - 1)], undefined, { signal }).catch(() => {});
      if (moved.signal.aborted) attempt = -1;
    }
  }

  /** 换用 next。新请求立即走它，换下的连接等在途请求和 Run 结束后关闭，因此不丢也不重发。 */
  private use(target: Target, link: Link, { client, address, webrtc }: Connection) {
    const { signal } = link.controller;
    const { peerId, deviceId } = target;
    const old = link.client;
    link.client = client;
    link.address = address;
    link.clients.add(client);
    client.once("close", () => link.clients.delete(client));
    client.on("peerStream", frame => {
      if (!signal.aborted && link.client === client) this.emit("stream", peerId, frame);
    });
    client.on("list", list => {
      if (list === "remoteRuntimes" && client.features.remoteRun && !signal.aborted && link.client === client) {
        this.emit("remoteRuntimes");
      }
    });
    client.on("routes", () => {
      if (!signal.aborted && link.client === client) this.follow(target, link);
    });
    logging.getStore()?.logger.info({ deviceId, relay: !address && !webrtc, webrtc, switched: !!old }, "Peer connected");
    if (old) {
      this.emit("switched", peerId);
      old.retire();
    }
    if (client.routes) this.follow(target, link);
  }

  client(peerId: string) {
    return this.links.get(peerId)?.client;
  }

  online(peerId: string) {
    const link = this.links.get(peerId);
    if (!link?.status.outboundEnabled) fail("RemoteDelegationDisabled", "Outbound delegation disabled");
    if (!link.client) fail(link.status.error ?? "TargetOffline", "Peer is not connected");
    return link.client;
  }

  async request<C extends Command>(peerId: string, command: C, requestId?: string) {
    return this.online(peerId).request(command, requestId);
  }

  credit(peerId: string, streamId: string, credit: number) {
    this.online(peerId).credit(streamId, credit);
  }

  cancel(peerId: string, requestId: string) {
    this.online(peerId).cancel(requestId);
  }
}
