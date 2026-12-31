import { randomUUID } from "node:crypto";
import {
  commandResultTypes, decodeMessage, type PeerFeatures, type PeerCall, type PeerReply, type SharedCommand,
} from "@tenonade/protocol";
import type { Client, Result } from "../api/client.js";
import type { FrameSink } from "../api/frames.js";
import { checkCancelled, fail, isFrameTooLarge, RequestError } from "../core/errors.js";
import type { ResourceAccess } from "../core/resource-access.js";
import { untilAbort } from "../runtime/stdio.js";
import { DialError } from "./dial.js";
import type { PeerManager } from "./manager.js";

const timeout = 60_000;
const uncertain = "Resource connection lost or timed out. The outcome is unknown. Check the result before retrying.";

type Reply = PeerReply["result"];

type Inbound = {
  peerId: string;
  features: PeerFeatures;
  sink: FrameSink;
  closed: AbortController;
  pending: Map<string, PromiseWithResolvers<Reply>>;
};

export class ResourceChannel {
  private readonly connections = new Map<FrameSink, Inbound>();

  constructor(private readonly peers: PeerManager, readonly access: ResourceAccess) {}

  private inbound(peerId: string) {
    return [...this.connections.values()].findLast(c => c.peerId === peerId && c.sink.output.writable);
  }

  linked(workbench = false) {
    return this.peers.list().filter(p => {
      const link = this.peers.client(p.peerId) ?? this.inbound(p.peerId);
      return link && (!workbench || link.features.resourceAccess && link.features.unifiedWorkbench);
    });
  }

  sessionPeer(peerId: string) {
    const client = this.peers.client(peerId);
    const inbound = !client && this.inbound(peerId);
    const peer = this.peers.list().find(p => p.peerId === peerId);
    if (!peer || !client && !inbound) fail(peer?.error ?? "TargetOffline", "This computer is not connected");
    if (!client?.features.remoteProjects && !(inbound && inbound.features.resourceAccess)) {
      fail("PeerUnsupported", "Update Tenon on " + peer.name + " to read its sessions");
    }
    return peer;
  }

  resolve(computer: string, includeSelf = false) {
    const linked = this.linked();
    const candidates = includeSelf ? [this.peers.lan.identity, ...linked] : linked;
    const byId = (p: { peerId: string; deviceId: string }) => p.deviceId === computer || p.peerId === computer;
    const id = candidates.find(byId);
    if (id) return id;
    const named = candidates.filter(p => p.name === computer);
    if (named.length > 1) fail("InvalidArguments", "Choose a computer by ID: " + named.map(p => p.deviceId).join(", "));
    if (named.length) return named[0]!;
    const known = this.peers.list().some(p => byId(p) || p.name === computer);
    fail(known ? "TargetOffline" : "PeerNotLinked",
      computer + (known ? " is offline" : " is not linked") + ". Connected: " + (linked.map(p => p.name).join(", ") || "none"));
  }

  accept(peerId: string, sink: FrameSink, features: PeerFeatures) {
    const link: Inbound = { peerId, features, sink, closed: new AbortController(), pending: new Map() };
    this.connections.set(sink, link);
    sink.output.once("close", () => {
      this.connections.delete(sink);
      link.closed.abort();
      for (const call of link.pending.values()) call.reject(new Error(uncertain));
      link.pending.clear();
    });
  }

  async receive(peerId: string, sink: FrameSink, command: SharedCommand | PeerReply, signal: AbortSignal) {
    const link = this.connections.get(sink);
    if (!link || link.peerId !== peerId) fail("PermissionDenied", "Unexpected resource connection");
    if (command.type !== "PeerReply") {
      return this.access.execute(peerId, link.closed.signal, command, signal);
    }
    const call = link.pending.get(command.callId);
    if (!call) fail("PermissionDenied", "Unexpected resource reply");
    link.pending.delete(command.callId);
    call.resolve(command.result);
    return { type: "Ok" } as const;
  }

  // 先挂监听再发 Hello，避免 Welcome 后紧跟的反向调用丢失。
  attach(peerId: string, client: Client) {
    const closed = new AbortController();
    client.once("close", () => closed.abort());
    client.on("peerCall", call => {
      // 换到直连时旧连接仍要等执行和答复都完成，不能把答复发到新连接。
      const release = client.hold();
      void this.reply(client, peerId, closed.signal, call).catch(() => client.close()).finally(release);
    });
  }

  private async reply(client: Client, peerId: string, signal: AbortSignal, { callId, command }: PeerCall) {
    let data: Reply;
    try {
      data = await this.access.execute(peerId, signal, command, signal);
    } catch (error) {
      data = error instanceof RequestError && error.detail.type === "CommandError" ? error.detail :
        { type: "CommandError", code: "InternalError", message: "Resource request failed" };
    }
    if (signal.aborted) return;
    const send = (result: Reply) => client.request({ type: "PeerReply", callId, result }, undefined, AbortSignal.timeout(timeout));
    try {
      await send(data);
    } catch (error) {
      if (isFrameTooLarge(error)) await send({ type: "CommandError", code: "FrameTooLarge", message: "Resource reply exceeds 1 MiB" });
      // 取消或超时后，对方不再等这个 callId。
      else if (!(error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "PermissionDenied")) throw error;
    }
  }

  private async reverse(peerId: string, command: SharedCommand, signal: AbortSignal) {
    const link = this.inbound(peerId) ?? fail("TargetOffline", "Resource computer is offline");
    if (!link.features.resourceAccess || command.type !== "ReadPeerSession" && !link.features.unifiedWorkbench) {
      fail("PeerUnsupported", "Upgrade Tenon on the other computer");
    }
    const callId = randomUUID();
    const frame: PeerCall = { type: "PeerCall", callId, command };
    if (!decodeMessage(frame)) fail("InvalidArguments", "Invalid peer call");
    const call = Promise.withResolvers<Reply>();
    link.pending.set(callId, call);
    try {
      link.sink.send(frame);
      const result = await untilAbort(call.promise, signal);
      if (result.type === "CommandError") throw new RequestError(result);
      if (result.type !== commandResultTypes[command.type]) fail("InvalidResponse", "Unexpected peer result");
      return result;
    } finally {
      link.pending.delete(callId);
    }
  }

  async call<C extends SharedCommand>(peerId: string, command: C, signal: AbortSignal): Promise<Result<C>> {
    checkCancelled(signal);
    const client = this.peers.client(peerId);
    const operation = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    try {
      if (client) return await client.request(command, undefined, operation);
      return await this.reverse(peerId, command, operation) as Result<C>;
    } catch (error) {
      checkCancelled(signal);
      if (error instanceof RequestError && !(error instanceof DialError)) throw error;
      if (error instanceof TypeError) fail("InvalidArguments", "Invalid resource command");
      fail("TargetOffline", uncertain);
    }
  }
}
