import { isDeepStrictEqual } from "node:util";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  decodeCommand, type Command, type CommandResult, type Device, type PeerAccess, type PeerStreamData, type PeerTarget,
  type RegisterPeerTarget, type Request, type StreamEnd,
} from "@tenonade/protocol";
import { parsePairingLink } from "@tenonade/protocol/connection";
import type { Client } from "../api/client.js";
import type { Subscriptions } from "../api/subscriptions.js";
import type { FrameSink } from "../api/frames.js";
import { LanAccess } from "../api/lan-access.js";
import { checkCancelled, fail, RequestError } from "../core/errors.js";
import { type paths, writePrivateJson } from "../paths.js";
import { connectPeer } from "./dial.js";
import { loadKey, readPrivate } from "./keys.js";

type Target = RegisterPeerTarget & { outboundEnabled: boolean };
type Link = { controller: AbortController; status: PeerTarget; client?: Client };

export type PeerHandler = (
  caller: { sourcePeerId: string; access: PeerAccess; agentApproval: boolean }, request: Request, signal: AbortSignal, sink: FrameSink,
  streams: Subscriptions,
) => Promise<CommandResult>;

function summary({ peerId, deviceId, name, outboundEnabled }: Target): PeerTarget {
  return { type: "PeerTarget", peerId, deviceId, name, outboundRegistered: true, outboundEnabled, state: outboundEnabled ? "connecting" : "disabled" };
}

export class PeerManager extends EventEmitter<{
  device: [Device, FrameSink]; routes: []; update: [PeerTarget]; stream: [string, PeerStreamData | StreamEnd];
}> {
  readonly lan: LanAccess;
  handleRequest?: PeerHandler;
  private targets: Target[] = [];
  private readonly links = new Map<string, Link>();
  private readonly shutdown = new AbortController();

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

  status(peerId: string) {
    return this.links.get(peerId)?.status;
  }

  async pair(pairingLink: string, signal: AbortSignal) {
    const { addresses, publicKey } = parsePairingLink(pairingLink);
    // 电脑之间只直连，不使用邀请里的 relay。
    if (!addresses.length) {
      fail("PeerAddressMissing", "This invitation has no direct address. Computers cannot connect through a relay: "
        + "run tenon lan enable on the other computer, then create a new invitation");
    }
    const peerId = Buffer.from(publicKey).toString("base64url");
    const { identity } = this.lan;
    if (peerId === identity.peerId) fail("PeerIdentityMismatch", "Cannot pair with self");
    const operation = AbortSignal.any([this.shutdown.signal, signal, AbortSignal.timeout(30_000)]);
    const key = loadKey(this.files.peerClientKey);
    const { client, host } = await connectPeer(addresses, key, identity.name, { pairingLink }, operation);
    const close = () => client.close();
    operation.addEventListener("abort", close, { once: true });
    try {
      const binding = await client.request({
        type: "BindDelegationPeer", daemonPublicKey: identity.peerId, deviceId: identity.deviceId, name: identity.name,
      });
      checkCancelled(operation);
      if (binding.peerId !== identity.peerId) fail("PeerIdentityMismatch", "Unexpected binding");
      return this.register({ type: "RegisterPeerTarget", peerId, deviceId: host.deviceId, name: host.name,
        addresses: [...new Set(addresses)] as RegisterPeerTarget["addresses"], pairedClientId: binding.pairedClientId });
    } finally {
      operation.removeEventListener("abort", close);
      close();
    }
  }

  register(command: RegisterPeerTarget) {
    if (command.peerId === this.lan.identity.peerId) fail("PeerIdentityMismatch", "Cannot register self");
    const previous = this.targets.find(item => item.peerId === command.peerId);
    // 桌面端刷新显示名时保留正在使用的委派通道。
    if (previous && previous.name !== command.name && previous.deviceId === command.deviceId &&
        previous.pairedClientId === command.pairedClientId && isDeepStrictEqual(previous.addresses, command.addresses)) {
      this.rename(previous, command.name);
      const link = this.links.get(command.peerId)!;
      link.status = { ...link.status, name: command.name };
      this.emit("update", link.status);
      return link.status;
    }
    return this.save({ ...command, outboundEnabled: previous?.outboundEnabled ?? true });
  }

  private rename(target: Target, name: string) {
    writePrivateJson(this.files.peerTargets, this.targets.map(item => item === target ? { ...target, name } : item));
    target.name = name;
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
    link.client?.close();
  }

  private open(target: Target) {
    const link: Link = { controller: new AbortController(), status: summary(target) };
    this.links.set(target.peerId, link);
    this.emit("update", link.status);
    if (target.outboundEnabled) void this.connect(target, link);
    return link.status;
  }

  // 一个目标只有一个拨号循环。离线时不排队，断线只恢复连接，不重发请求。
  private async connect(target: Target, link: Link) {
    const { peerId, addresses } = target;
    const { signal } = link.controller;
    const trustedHost = { publicKey: Buffer.from(peerId, "base64url") };
    const update = (state: PeerTarget["state"], error?: string) => {
      link.status = { ...summary(target), state, error, features: link.client?.features };
      this.emit("update", link.status);
    };
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const { client } = await connectPeer(addresses, this.lan.secretKey, this.lan.device.name, { trustedHost }, signal);
        if (signal.aborted) return client.close();
        const device = client.device;
        if (device && device.id === target.deviceId && device.name !== target.name) {
          try {
            this.rename(target, device.name);
          } catch (error) {
            client.close();
            throw error;
          }
        }
        link.client = client;
        backoff = 1000;
        client.on("peerStream", frame => {
          if (!signal.aborted) this.emit("stream", peerId, frame);
        });
        const closed = once(client, "close");
        update("online");
        await closed;
        link.client = undefined;
        if (signal.aborted) return;
        update("offline", "TargetOffline");
      } catch (cause) {
        if (signal.aborted) return;
        const code = cause instanceof RequestError && cause.detail.type === "CommandError" ? cause.detail.code : "TargetOffline";
        update(code === "TargetOffline" ? "offline" : "error", code);
      }
      await delay(Math.round(backoff * (0.8 + Math.random() * 0.2)), undefined, { signal }).catch(() => {});
      backoff = Math.min(30_000, backoff * 2);
      if (!signal.aborted) update("connecting");
    }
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
