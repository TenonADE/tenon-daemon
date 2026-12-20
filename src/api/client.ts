import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { connect, type Socket } from "node:net";
import {
  decodeMessage, negotiateVersion, PROTOCOL_VERSIONS,
  type Command, type CommandResult, type McpContext, type Message, type Runtime, type StreamData, type StreamEnd,
} from "@tenonade/protocol";
import { RequestError } from "../core/errors.js";
import { encode } from "../wire.js";
import { readFrames } from "./frames.js";

const results = {
  GetLanStatus: "LanStatus", CreatePairingOffer: "PairingOfferResult",
  ListTrustedClients: "ListTrustedClientsResult", RevokeTrustedClient: "Ok",
  ListProjects: "ListProjectsResult", ListSessions: "ListSessionsResult",
  ListRuntimes: "ListRuntimesResult", CreateSession: "Session", SendTurn: "Turn",
  SteerTurn: "Ok", CancelTurn: "Ok", DecideApproval: "Ok", AnswerQuestion: "Ok",
  Subscribe: "Subscribed", Unsubscribe: "Ok", GetSnapshot: "Snapshot",
  Handoff: "Ok", ReadHistory: "HistoryPage", Delegate: "Delegation", GetDelegationTree: "DelegationTree",
  CancelSession: "Ok", CancelDelegation: "Ok", SetDelegationTools: "SessionInjections",
  GetSessionInjections: "SessionInjections", GetGlobalDelegationTools: "GlobalDelegationTools",
  SetGlobalDelegationTools: "GlobalDelegationTools", SetUnattended: "Session", ForkSession: "Session",
  RefreshRuntime: "Runtime", RefreshQuota: "Runtime", CheckRuntimeUpdate: "RuntimeUpdateInfo", UpdateRuntime: "Runtime",
} as const satisfies Record<Command["type"], CommandResult["type"]>;

type Result<C extends Command> = Extract<CommandResult, { type: (typeof results)[C["type"]] }>;

export class Client extends EventEmitter<{ runtime: [Runtime]; stream: [StreamData | StreamEnd]; close: [] }> {
  private readonly pending = new Map<string, PromiseWithResolvers<CommandResult>>();
  private readonly welcome = Promise.withResolvers<void>();
  private ready = false;
  private error = new Error("Daemon disconnected");

  static async connect(path: string, mcp?: McpContext) {
    const client = new Client(connect(path), mcp);
    await client.welcome.promise;
    return client;
  }

  private constructor(private readonly socket: Socket, mcp?: McpContext) {
    super();
    socket.setTimeout(5000, () => socket.destroy(new Error("Handshake timed out")));
    socket.on("error", err => { this.error = err; });
    socket.once("close", () => {
      this.welcome.reject(this.error);
      for (const pending of this.pending.values()) pending.reject(this.error);
      this.pending.clear();
      this.emit("close");
    });
    readFrames(socket, message => this.receive(message), () => socket.destroy(new Error("Invalid message")));
    socket.write(encode({ type: "Hello", versions: PROTOCOL_VERSIONS, mcp }));
  }

  private receive(message: Message | undefined) {
    if (!this.ready) {
      if (message?.type !== "Welcome" ||
          negotiateVersion(PROTOCOL_VERSIONS, message.versions) !== message.version) {
        this.socket.destroy(new Error(message?.type === "Reject" ? message.reason : "Invalid Welcome"));
        return;
      }
      this.ready = true;
      this.socket.setTimeout(0);
      this.welcome.resolve();
      return;
    }
    if (!message) return;
    if (message.type === "Response" || message.type === "Error") {
      const pending = this.pending.get(message.requestId);
      if (message.type === "Error") pending?.reject(new RequestError(message.error));
      else pending?.resolve(message.result);
    } else if (message.type === "RuntimeUpdated") {
      this.emit("runtime", message.runtime);
    } else if (message.type === "StreamData" || message.type === "StreamEnd") {
      this.emit("stream", message);
    } else {
      this.socket.destroy(new Error("Unexpected message"));
    }
  }

  async request<C extends Command>(command: C, requestId: string = randomUUID()): Promise<Result<C>> {
    if (this.socket.destroyed) throw this.error;
    if (this.pending.has(requestId)) throw new Error("Duplicate request ID");
    const message = decodeMessage({ type: "Request", command, requestId });
    if (!message) throw new Error("Invalid command");
    const pending = Promise.withResolvers<CommandResult>();
    this.pending.set(requestId, pending);
    try {
      this.socket.write(encode(message));
      const result = await pending.promise;
      if (result.type !== results[command.type]) throw new Error("Unexpected result type");
      return result as Result<C>;
    } finally {
      this.pending.delete(requestId);
    }
  }

  credit(streamId: string, credit: number) {
    this.socket.write(encode({ type: "Credit", streamId, credit }));
  }

  cancel(requestId: string) {
    this.socket.write(encode({ type: "Cancel", requestId }));
  }

  close() {
    this.socket.destroy();
  }
}
