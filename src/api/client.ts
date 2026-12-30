import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { connect } from "node:net";
import {
  commandResultTypes, decodeMessage, negotiatePeerFeatures, negotiateVersion, PROTOCOL_VERSIONS,
  type Command, type Device, type CommandResult, type HostRoutes, type McpContext, type Message, type PeerStreamData, type PeerTarget, type RemoteHostCall, type PeerCall,
  type ListChanged, type PluginPanelData, type ArtifactUpdated, type TodoUpdated, type NoteUpdated, type PluginUpdated, type PluginViewChanged, type Runtime, type StreamData, type StreamEnd, type Partner,
} from "@tenonade/protocol";
import { checkCancelled, RequestError } from "../core/errors.js";
import { clientFeatures, peerFeatures, requireFeatures } from "../peers/features.js";
import { encode } from "../wire.js";
import { connectWindowsPipe } from "../windows.js";
import { readFrames } from "./frames.js";

export type Result<C extends Command> = Extract<CommandResult, { type: (typeof commandResultTypes)[C["type"]] }>;

export class Client extends EventEmitter<{
  peerCall: [PeerCall]; hostCall: [RemoteHostCall]; artifact: [ArtifactUpdated]; todo: [TodoUpdated]; note: [NoteUpdated]; plugin: [PluginUpdated]; pluginView: [PluginViewChanged]; list: [ListChanged["list"]]; deleted: [string[]];
  device: [Device]; partners: [Partner[]]; runtime: [Runtime]; peer: [PeerTarget]; peerStream: [PeerStreamData | StreamEnd];
  stream: [StreamData | StreamEnd]; panel: [PluginPanelData | StreamEnd]; routes: []; close: [];
}> {
  private readonly pending = new Map<string, PromiseWithResolvers<CommandResult>>();
  private readonly welcome = Promise.withResolvers<void>();
  device?: Device;
  /** 对方最近推送的地址。可能紧跟 Welcome 到达，早于使用方挂上监听。 */
  routes?: HostRoutes;
  private ready = false;
  private holds = 0;
  private retired = false;
  private error?: Error;
  features = negotiatePeerFeatures();

  static async connect(path: string, mcp?: McpContext) {
    const socket = process.platform === "win32" ? await connectWindowsPipe(path) : connect(path);
    const client = new Client(message => socket.write(encode(message)), () => socket.destroy(), clientFeatures);
    socket.setTimeout(5000, () => socket.destroy(new Error("Handshake timed out")));
    socket.on("error", err => client.disconnected(err));
    socket.once("close", () => client.disconnected());
    readFrames(socket, message => client.receive(message), () => socket.destroy(new Error("Invalid message")));
    await client.hello(mcp);
    socket.setTimeout(0);
    return client;
  }

  constructor(private readonly send: (message: Message) => void, private readonly destroy: () => void,
    private readonly offered = peerFeatures) {
    super();
  }

  hello(mcp?: McpContext) {
    this.send({ type: "Hello", versions: PROTOCOL_VERSIONS, features: this.offered, mcp });
    return this.welcome.promise;
  }

  disconnected(error = new Error("Daemon disconnected")) {
    if (this.error) return;
    this.error = error;
    if (!this.ready) this.welcome.reject(error);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.emit("close");
  }

  receive(message: Message | undefined) {
    if (!this.ready) {
      if (message?.type !== "Welcome" ||
          negotiateVersion(PROTOCOL_VERSIONS, message.versions) !== message.version) {
        const code = message?.type === "Reject" && message.reason === "RemoteDelegationDisabled"
          ? message.reason : "PeerUnsupported";
        this.disconnected(new RequestError({ type: "CommandError", code,
          message: message?.type === "Reject" ? message.reason : "Invalid Welcome" }));
        this.destroy();
        return;
      }
      this.features = negotiatePeerFeatures(this.offered, message.features);
      this.device = message.device;
      this.ready = true;
      this.welcome.resolve();
      return;
    }
    if (!message) return;
    if (message.type === "Response" || message.type === "Error") {
      const pending = this.pending.get(message.requestId);
      if (message.type === "Error") pending?.reject(new RequestError(message.error));
      else if (pending) {
        if (message.result.type === "Device") this.device = message.result;
        pending.resolve(message.result);
      }
    } else if (message.type === "TodoUpdated" && this.features.workbench) {
      this.emit("todo", message);
    } else if (message.type === "NoteUpdated" && this.features.workbench) {
      this.emit("note", message);
    } else if (message.type === "ArtifactUpdated" && this.features.artifacts) {
      this.emit("artifact", message);
    } else if (message.type === "PluginUpdated" && this.features.plugins) {
      this.emit("plugin", message);
    } else if (message.type === "PluginViewChanged" && this.features.plugins) {
      this.emit("pluginView", message);
    } else if (message.type === "PluginPanelData") {
      this.emit("panel", message);
    } else if (message.type === "ListChanged") {
      this.emit("list", message.list);
    } else if (message.type === "SessionsDeleted" && this.features.sessionDeletion) {
      this.emit("deleted", message.sessionIds);
    } else if (message.type === "RuntimeUpdated") {
      this.emit("runtime", message.runtime);
    } else if (message.type === "DeviceUpdated" && this.features.displaySettings) {
      this.device = message.device;
      this.emit("device", this.device);
    } else if (message.type === "PartnersUpdated") {
      this.emit("partners", message.partners);
    } else if (message.type === "HostRoutes" && this.features.hostRoutes) {
      this.routes = message;
      this.emit("routes");
    } else if (message.type === "PeerUpdated") {
      this.emit("peer", message.peer);
    } else if (message.type === "PeerCall" && this.features.resourceAccess) {
      this.emit("peerCall", message);
    } else if (message.type === "RemoteHostCall" && this.features.remoteRun) {
      this.emit("hostCall", message);
    } else if (message.type === "PeerStreamData") {
      this.emit("peerStream", message);
    } else if (message.type === "StreamData" || message.type === "StreamEnd") {
      this.emit("stream", message);
      if (message.type === "StreamEnd") {
        this.emit("peerStream", message);
        this.emit("panel", message);
      }
    } else if (message.type !== "Pong" || !this.features.heartbeat) {
      this.close();
    }
  }

  async request<C extends Command>(command: C, requestId: string = randomUUID(), signal?: AbortSignal): Promise<Result<C>> {
    if (signal) checkCancelled(signal);
    if (this.error) throw this.error;
    if (!this.ready) throw new Error("Handshake incomplete");
    requireFeatures(command, this.features, this.device?.id, this.offered === peerFeatures);
    if (this.pending.has(requestId)) throw new Error("Duplicate request ID");
    const message = decodeMessage({ type: "Request", command, requestId });
    if (!message) throw new Error("Invalid command");
    const pending = Promise.withResolvers<CommandResult>();
    const abort = () => {
      try { this.cancel(requestId); } catch { /* 连接已关闭 */ }
      pending.reject(signal!.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.pending.set(requestId, pending);
    try {
      this.send(message);
      const result = await pending.promise;
      if (result.type !== commandResultTypes[command.type]) throw new Error("Unexpected result type");
      return result as Result<C>;
    } finally {
      signal?.removeEventListener("abort", abort);
      this.pending.delete(requestId);
      this.closeIfDone();
    }
  }

  /** 状态绑定在这条连接上的使用方先占住它，用完再调用返回的函数。 */
  hold() {
    this.holds++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.holds--;
      this.closeIfDone();
    };
  }

  /** 已换用别的连接。等在途请求和占用结束后关闭。 */
  retire() {
    this.retired = true;
    this.closeIfDone();
  }

  private closeIfDone() {
    if (this.retired && !this.holds && !this.pending.size) this.close();
  }

  credit(streamId: string, credit: number) {
    this.send({ type: "Credit", streamId, credit });
  }

  cancel(requestId: string) {
    this.send({ type: "Cancel", requestId });
  }

  close() {
    this.destroy();
  }
}
