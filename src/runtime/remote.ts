import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import {
  type DelegationPermissionMode, type OpenRemoteRun, type PeerStreamData, type PermissionMode, type RemoteCallback, type RemoteCallbackCancelled, type RemoteRun,
  type RemoteRunEvent, type RemoteRunInput, type RemoteRuntime, type ResolveRemoteCallback,
  type SessionConfig, type StreamEnd,
} from "@tenonade/protocol";
import type { WorkspacePrepareResult } from "@tenonade/protocol/plugin-rpc";
import { activity } from "../core/plugin-sessions.js";
import type { Store } from "../storage/store.js";
import { Client } from "../api/client.js";
import { checkCancelled, fail, RequestError } from "../core/errors.js";
import { HostExecutor } from "../peers/host-executor.js";
import { requireMode } from "../peers/authorization.js";
import type { PeerManager } from "../peers/manager.js";
import { questionLimits } from "../mcp/tools.js";
import { validateTool } from "../plugins/tools.js";
import type { PluginHost } from "../plugins/host.js";
import type { HostProgram, OpenSession, RuntimeDriver, RuntimeEvent, RuntimeImage, RuntimeSession, RuntimeTurn, TurnCallbacks } from "./driver.js";

export class RemoteDriver implements RuntimeDriver {
  readonly harness;
  readonly accountId;
  readonly capabilities;

  constructor(private readonly store: Store, private readonly target: RemoteRuntime, private readonly peers: PeerManager,
    private readonly plugins: PluginHost, private readonly socket: string,
    private readonly runId: string, private readonly tools: OpenRemoteRun["tools"],
    private readonly resumeRunId?: string, private readonly ceiling: DelegationPermissionMode = "full-access",
    private readonly deferCreation = false, private readonly program?: HostProgram) {
    const { runtime } = target;
    this.harness = runtime.harness;
    this.accountId = runtime.accountId;
    this.capabilities = runtime.capabilities;
  }

  startSession(input: OpenSession) { return this.open(input); }
  resumeSession(input: OpenSession) { return this.open(input, this.resumeRunId); }

  private async open({ session, project, signal, attachments }: OpenSession, resumeRunId?: string) {
    const { peerId, workspaceProvider } = session.remote!;
    const { id: sessionId, runtimeId, config, unattended = false } = session;
    const { runId, tools, target: { access, runtime } } = this;
    requireMode(access, this.ceiling, config.permissionMode, unattended, runtime);
    this.peers.online(peerId);
    let workspaceKey: string | undefined;
    if (workspaceProvider) {
      const { rpc } = this.plugins.running(workspaceProvider);
      // 交接在打开后一次提交两边的条目，准备期间不能提前发布新会话。
      if (!this.deferCreation && !this.store.highWater(sessionId)) this.store.commit(sessionId, [{ type: "SessionCreated", session }]);
      const prepare = (progress?: (message: string) => void) => rpc.request({ method: "workspace.prepare",
        params: { sessionId, projectRoot: project.path, peerId, resume: !!resumeRunId } }, signal, progress);
      const prepared = await (this.deferCreation ? prepare() : activity(this.store, sessionId, workspaceProvider, "prepare", signal, prepare))
        .catch(error => {
          checkCancelled(signal);
          fail("PluginError", (error as Error).message);
        }) as WorkspacePrepareResult;
      workspaceKey = prepared.workspaceKey;
      if (this.plugins.running(workspaceProvider).rpc !== rpc) fail("PluginUnavailable", "Provider changed");
    }
    const command: OpenRemoteRun = { type: "OpenRemoteRun", sessionId, runtimeId, config, unattended,
      workspaceKey, workspaceProvider, runId, resumeRunId, tools,
      attachments: workspaceProvider ? undefined : attachments };
    // 准备期间可能换了途径。对方把 Run 绑定在打开它的连接上，之后一直用这一条。
    const client = this.peers.online(peerId);
    const release = client.hold();
    const host = workspaceProvider ? undefined : new HostExecutor(client, runId, project.path, this.program, attachments);
    const dispose = () => {
      host?.close();
      release();
    };
    try {
      const opened = await client.request(command, undefined, signal);
      if (opened.runId !== runId) fail("InvalidRuntime", "Unexpected Run");
      requireMode(access, this.ceiling, opened.permissionMode, unattended, runtime);
      const { streamId } = await client.request({ type: "WatchRemoteRun", runId }, undefined, signal);
      checkCancelled(signal);
      if (host) host.ready = true;
      return new RemoteSession(client, dispose, streamId, command, opened, this.socket, host);
    } catch (error) {
      host?.close();
      await client.request({ type: "RemoteRunInput", runId, input: { type: "close" } }).catch(() => {});
      release();
      throw error;
    }
  }
}

class Inbox<T> {
  private closed = false;
  private queue!: ReadableStreamDefaultController<T>;
  readonly stream = new ReadableStream<T>({
    start: c => { this.queue = c; },
    cancel: () => { this.closed = true; },
  });
  push(value: T) { if (!this.closed) this.queue.enqueue(value); }
  close() {
    if (!this.closed) this.queue.close();
    this.closed = true;
  }
}

type ChildEvent = RuntimeEvent | RemoteCallback | RemoteCallbackCancelled;

class RemoteSession implements RuntimeSession {
  readonly nativeSessionId;
  permissionMode?: PermissionMode;
  alive = true;
  private active?: { id: string; inbox: Inbox<RemoteRunEvent> };
  private readonly children = new Map<string, Inbox<ChildEvent>>();
  private readonly callbacks = new Map<string, AbortController>();
  private readonly received = new Set<string>();

  constructor(private readonly client: Client, private readonly release: () => void, private readonly streamId: string, private readonly command: OpenRemoteRun,
    opened: RemoteRun, private readonly socket: string, private readonly host?: HostExecutor) {
    this.nativeSessionId = opened.nativeSessionId;
    this.permissionMode = opened.permissionMode === "runtime-default" ? undefined : opened.permissionMode;
    client.on("peerStream", this.receive);
    client.once("close", this.lost);
    client.credit(streamId, 32);
  }

  private lost = () => {
    if (!this.alive) return;
    this.alive = false;
    this.client.off("peerStream", this.receive);
    this.client.off("close", this.lost);
    this.active?.inbox.close();
    for (const child of this.children.values()) child.close();
    this.children.clear();
    for (const controller of this.callbacks.values()) controller.abort();
    this.release();
  };

  private receive = (frame: PeerStreamData | StreamEnd) => {
    if (frame.streamId !== this.streamId) return;
    if (frame.type === "StreamEnd") return this.lost();
    const { event } = frame;
    if (event.type !== "RemoteRunEvent" || event.runId !== this.command.runId) return void this.close();
    const { data, route, turnId } = event;
    const id = data.type === "ChildEnded" ? data.id : route;
    const key = JSON.stringify([turnId, id]);
    const child = this.children.get(key);
    if (data.type === "Callback" && data.request.type === "toolCall") {
      this.callback(data, route);
    } else if (child) {
      if (data.type === "TurnEnded" || data.type === "ChildStarted" || data.type === "InputAccepted" || data.type === "PlanModeExited") return void this.close();
      child.push(data.type === "Callback" || data.type === "CallbackCancelled" ? data : { ...data, route });
      if (data.type === "ChildEnded") child.close();
    } else {
      if (data.type === "CallbackCancelled") this.callbacks.get(data.callbackId)?.abort();
      if (this.active?.id !== turnId) {
        if (data.type !== "CallbackCancelled") return void this.close();
        return this.client.credit(this.streamId, 1);
      }
      if (data.type === "ChildStarted" && data.watch) this.children.set(JSON.stringify([turnId, data.id]), new Inbox());
      this.active.inbox.push(event);
    }
    this.client.credit(this.streamId, 1);
  };

  private input(input: RemoteRunInput["input"], signal?: AbortSignal) {
    return this.client.request({ type: "RemoteRunInput", runId: this.command.runId, input }, undefined, signal);
  }

  async configure(config: SessionConfig, signal: AbortSignal, unattended = this.command.unattended) {
    await this.input({ type: "configure", config, unattended }, signal);
    this.command.unattended = unattended;
    if (config.permissionMode || (!config.planMode && this.command.config.permissionMode)) this.permissionMode = config.permissionMode;
    this.command.config = config;
  }

  async steerTurn(turnId: string, text: string, signal: AbortSignal, images?: RuntimeImage[]) {
    await this.input({ type: "steer", turnId, text, images }, signal);
  }

  async cancelTurn(turnId: string, signal: AbortSignal) {
    try { await this.input({ type: "cancel", turnId }, signal); }
    finally { this.host?.interrupt(); }
  }

  async close() {
    if (!this.alive) return;
    // 先发出再释放，已换下的连接会等到对方答复才关闭。
    const closed = this.input({ type: "close" }).catch(() => {});
    this.lost();
    await closed;
  }

  // 回到 A 的本机门面，Hello 固定本会话与本轮 Run，参数和权限由 authorizeMcp 再核验。
  private async answer({ request, tool, plan, synthetic, answerDelivery }: RemoteCallback, route: string | undefined,
    callbacks: TurnCallbacks | undefined, signal: AbortSignal): Promise<ResolveRemoteCallback["result"]> {
    if (request.type === "approval") {
      const decision = await callbacks!.requestPermission({ ...request, route, signal, tool: tool!, plan, synthetic });
      return { type: "approval", decision };
    }
    if (request.type === "question") {
      const answer = await callbacks!.askQuestion({ ...request, route, signal, tool: tool!, synthetic, answerDelivery });
      return { type: "question", answer };
    }
    const { sessionId, runId, tools } = this.command;
    try {
      const definition = tools.find(tool => tool.name === request.name);
      if (!definition) fail("PermissionDenied", "Tool not granted to this Run");
      if (!validateTool(definition)(request.arguments)) fail("InvalidArguments", request.name === "ask_questions" ? questionLimits : "Unexpected tool arguments");
      const { call } = await import("../mcp/server.js");
      checkCancelled(signal);
      const local = await Client.connect(this.socket, { sessionId, runId });
      const close = () => local.close();
      signal.addEventListener("abort", close, { once: true });
      try {
        checkCancelled(signal);
        const result = await call(local, sessionId, request.name, request.arguments);
        return { type: "toolCall", text: JSON.stringify(result) };
      } finally {
        signal.removeEventListener("abort", close);
        close();
      }
    } catch (error) {
      return { type: "toolCall", text: error instanceof RequestError ? JSON.stringify(error.detail) : "Tool call failed", isError: true };
    }
  }

  private callback(data: RemoteCallback, route: string | undefined, callbacks?: TurnCallbacks) {
    const callbackId = data.request.id;
    if (this.received.has(callbackId)) fail("InvalidCallback", "Duplicate callback");
    this.received.add(callbackId);
    const controller = new AbortController();
    this.callbacks.set(callbackId, controller);
    const signal = callbacks ? AbortSignal.any([controller.signal, callbacks.signal]) : controller.signal;
    void this.answer(data, route, callbacks, signal).then(async result => {
      if (!signal.aborted) await this.client.request({ type: "ResolveRemoteCallback", runId: this.command.runId, callbackId, result });
    }).catch(() => {
      if (!signal.aborted) void this.close();
    }).finally(() => this.callbacks.delete(callbackId));
  }

  private async *watch(child: Inbox<ChildEvent>, route: string, callbacks: TurnCallbacks) {
    for await (const value of child.stream) {
      if (!this.alive) return;
      if (value.type === "Callback") this.callback(value, route, callbacks);
      else if (value.type === "CallbackCancelled") this.callbacks.get(value.callbackId)?.abort();
      else yield value;
    }
  }

  async *sendTurn({ images, ...turn }: RuntimeTurn, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
    if (!this.alive) throw new Error("Remote Run disconnected");
    const inbox = new Inbox<RemoteRunEvent>();
    this.active = { id: turn.id, inbox };
    try {
      await this.input({ type: "send", turn, images });
      for await (const { data, route, turnId } of inbox.stream) {
        switch (data.type) {
          case "Callback": this.callback(data, route, callbacks); break;
          case "CallbackCancelled": this.callbacks.get(data.callbackId)?.abort(); break;
          case "InputAccepted": callbacks.inputAccepted?.(data.accepted); break;
          case "PlanModeExited":
            if (!turn.config.planMode || (data.permissionMode && data.permissionMode !== this.permissionMode)) {
              fail("PermissionDenied", "Invalid permission after plan");
            }
            callbacks.planModeExited?.(data.permissionMode);
            break;
          case "TurnEnded": yield data; return;
          case "ChildStarted": {
            const key = JSON.stringify([turnId, data.id]);
            const child = this.children.get(key);
            yield { ...data, route, watch: child && (signal => {
              signal.addEventListener("abort", () => {
                if (this.children.delete(key)) child.close();
              }, { once: true });
              return this.watch(child, data.id, callbacks);
            }) };
            break;
          }
          default: yield { ...data, route };
        }
      }
    } finally {
      this.active = undefined;
    }
  }
}
