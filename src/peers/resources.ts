import { randomUUID } from "node:crypto";
import {
  decodeMessage, resourceCommandTarget, type ResourceCall, type ResourceCommand, type ResourceCommandResult, type ResourceReply,
  type ResourceReplyData, type ResourceResult, type UseResource,
} from "@tenonade/protocol";
import type { Client } from "../api/client.js";
import type { FrameSink } from "../api/frames.js";
import { checkCancelled, fail, isFrameTooLarge, RequestError } from "../core/errors.js";
import type { ResourceAccess } from "../core/resource-access.js";
import { untilAbort } from "../runtime/stdio.js";
import { DialError } from "./dial.js";
import type { PeerManager } from "./manager.js";

const timeout = 60_000;
const uncertain = "Resource connection lost or timed out. The outcome is unknown. Check the result before retrying.";

function matches(command: ResourceCommand, result: ResourceCommandResult) {
  switch (command.type) {
    case "GetTodo": case "UpdateTodo":
      return result.type === "TodoResult" && command.todoId === result.todo.id &&
        (command.type !== "UpdateTodo" || !!result.previousStatus);
    case "GetNote": return result.type === "NoteDetailResult" && command.noteId === result.note.id;
    case "GetArtifact": return result.type === "ArtifactDetailResult" && command.artifactId === result.artifact.id;
    case "PublishArtifactVersion": return result.type === "ArtifactPublished" && command.artifactId === result.artifact.id;
    case "ReadArtifactFile": return result.type === "ArtifactFileData" && result.offset === (command.offset ?? 0) &&
      (command.version === undefined || command.version === result.version);
    default: return result.type === "Ok";
  }
}

type Inbound = {
  peerId: string;
  deviceId: string;
  sink: FrameSink;
  closed: AbortController;
  pending: Map<string, PromiseWithResolvers<ResourceReplyData>>;
};

export class ResourceChannel {
  private readonly connections = new Map<FrameSink, Inbound>();

  constructor(private readonly peers: PeerManager, readonly access: ResourceAccess) {}

  accept(peerId: string, deviceId: string, sink: FrameSink) {
    const link: Inbound = { peerId, deviceId, sink, closed: new AbortController(), pending: new Map() };
    this.connections.set(sink, link);
    sink.output.once("close", () => {
      this.connections.delete(sink);
      link.closed.abort();
      for (const call of link.pending.values()) call.reject(new Error(uncertain));
      link.pending.clear();
    });
  }

  async receive(peerId: string, sink: FrameSink, command: UseResource | ResourceReply, signal: AbortSignal) {
    const link = this.connections.get(sink);
    if (!link || link.peerId !== peerId) fail("PermissionDenied", "Unexpected resource connection");
    if (command.type === "UseResource") {
      return this.access.execute(peerId, link.deviceId, link.closed.signal, command, signal);
    }
    const call = link.pending.get(command.callId);
    if (!call) fail("PermissionDenied", "Unexpected resource reply");
    link.pending.delete(command.callId);
    call.resolve(command.data);
    return { type: "Ok" } as const;
  }

  // 先挂监听再发 Hello，避免 Welcome 后紧跟的反向调用丢失。
  attach(peerId: string, deviceId: string, client: Client) {
    const closed = new AbortController();
    client.once("close", () => closed.abort());
    client.on("resourceCall", call => {
      // 换到直连时旧连接仍要等执行和答复都完成，不能把答复发到新连接。
      const release = client.hold();
      void this.reply(client, peerId, deviceId, closed.signal, call).catch(() => client.close()).finally(release);
    });
  }

  private async reply(client: Client, peerId: string, deviceId: string, signal: AbortSignal, { callId, input }: ResourceCall) {
    let data: ResourceReplyData;
    try {
      data = await this.access.execute(peerId, deviceId, signal, input, signal);
    } catch (error) {
      data = error instanceof RequestError && error.detail.type === "CommandError" ? error.detail :
        { type: "CommandError", code: "InternalError", message: "Resource request failed" };
    }
    if (signal.aborted) return;
    const send = (data: ResourceReplyData) => client.request({ type: "ResourceReply", callId, data }, undefined, AbortSignal.timeout(timeout));
    try {
      await send(data);
    } catch (error) {
      if (isFrameTooLarge(error)) await send({ type: "CommandError", code: "FrameTooLarge", message: "Resource reply exceeds 1 MiB" });
      // 取消或超时后，对方不再等这个 callId。
      else if (!(error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "PermissionDenied")) throw error;
    }
  }

  private async reverse(peerId: string, input: UseResource, signal: AbortSignal): Promise<ResourceResult> {
    const link = [...this.connections.values()].findLast(c => c.peerId === peerId && c.sink.output.writable);
    if (!link) fail("TargetOffline", "Resource computer is offline");
    const callId = randomUUID();
    const frame: ResourceCall = { type: "ResourceCall", callId, input };
    if (!decodeMessage(frame)) fail("InvalidArguments", "Invalid resource call");
    const call = Promise.withResolvers<ResourceReplyData>();
    link.pending.set(callId, call);
    try {
      link.sink.send(frame);
      const data = await untilAbort(call.promise, signal);
      if (data.type === "CommandError") throw new RequestError(data);
      return data;
    } finally {
      link.pending.delete(callId);
    }
  }

  async use(deviceId: string, grant: string, command: ResourceCommand, signal: AbortSignal): Promise<ResourceCommandResult> {
    checkCancelled(signal);
    if (!resourceCommandTarget(command)) fail("PermissionDenied", "Invalid resource target");
    const peerId = this.peers.resourcePeer(deviceId) ?? fail("TargetOffline", "Resource computer is offline");
    const client = this.peers.client(peerId);
    const input: UseResource = { type: "UseResource", grant, command };
    const operation = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    try {
      const { result } = client?.features.resourceAccess ? await client.request(input, undefined, operation) :
        await this.reverse(peerId, input, operation);
      if (!matches(command, result)) fail("InvalidResponse", "Unexpected resource result");
      return result;
    } catch (error) {
      checkCancelled(signal);
      if (error instanceof RequestError && !(error instanceof DialError)) throw error;
      if (error instanceof TypeError) fail("InvalidArguments", "Invalid resource command");
      fail("TargetOffline", uncertain);
    }
  }
}
