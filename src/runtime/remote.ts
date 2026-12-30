import { randomUUID } from "node:crypto";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import {
  decodeMessage, type BackgroundTask, type OpenRemoteRun, type PeerStreamData, type PermissionMode, type RemoteCallback, type RemoteCallbackCancelled, type RemoteRun,
  type RemoteRunData, type RemoteRunEvent, type RemoteRunInput, type RemoteRuntime, type ResolveRemoteCallback,
  type SessionConfig, type StreamEnd,
} from "@tenonade/protocol";
import { isRunOutput } from "../wire.js";
import { Client } from "../api/client.js";
import { checkCancelled, fail, RequestError } from "../core/errors.js";
import { HostExecutor } from "../peers/host-executor.js";
import type { PeerManager } from "../peers/manager.js";
import { questionLimits } from "../mcp/tools.js";
import { argumentError } from "../plugins/tools.js";
import type { HostProgram, OpenSession, RuntimeDriver, RuntimeEvent, RuntimeImage, RuntimeSession, RuntimeTool, RuntimeTurn, TurnCallbacks } from "./driver.js";

export class RemoteDriver implements RuntimeDriver {
  readonly harness;
  readonly accountId;
  readonly capabilities;

  constructor({ runtime }: RemoteRuntime, private readonly peers: PeerManager,
    private readonly socket: string,
    private readonly runId: string, private readonly tools: OpenRemoteRun["tools"], private readonly builtinPluginTools: string[],
    private readonly resumeRunId?: string, private readonly program?: HostProgram) {
    this.harness = runtime.harness;
    this.accountId = runtime.accountId;
    this.capabilities = runtime.capabilities;
  }

  startSession(input: OpenSession) { return this.open(input); }
  resumeSession(input: OpenSession) { return this.open(input, this.resumeRunId); }

  private async open({ session, project, signal, attachments }: OpenSession, resumeRunId?: string) {
    const { peerId } = session.remote!;
    const { id: sessionId, runtimeId, config, unattended = false } = session;
    const { runId, tools } = this;
    const command: OpenRemoteRun = { type: "OpenRemoteRun", sessionId, runtimeId, config, unattended,
      runId, resumeRunId, tools, attachments, ...(this.builtinPluginTools.length && { builtinPluginTools: this.builtinPluginTools }) };
    // 对方把 Run 绑定在打开它的连接上，之后一直用这一条。
    const client = this.peers.online(peerId);
    const release = client.hold();
    const host = new HostExecutor(client, runId, project.path, this.program, attachments);
    const dispose = () => {
      host.close();
      release();
    };
    try {
      const opened = await client.request(command, undefined, signal);
      if (opened.runId !== runId) fail("InvalidRuntime", "Unexpected Run");
      const { streamId } = await client.request({ type: "WatchRemoteRun", runId }, undefined, signal);
      checkCancelled(signal);
      host.ready = true;
      return new RemoteSession(client, dispose, streamId, command, opened, this.socket, host);
    } catch (error) {
      host.close();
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

type RunEvent = RemoteRunEvent & { data: Exclude<RemoteRunData, { type: "OutputChunk" }> };
type ChildEvent = RuntimeEvent | RemoteCallback | RemoteCallbackCancelled;
type BackgroundData = Extract<RemoteRunData, { type: "BackgroundTool" | "BackgroundChanged" | "Continued" }>;

function isBackground(data: RemoteRunData): data is BackgroundData {
  return data.type === "BackgroundTool" || data.type === "BackgroundChanged" || data.type === "Continued";
}

class RemoteSession implements RuntimeSession {
  readonly nativeSessionId;
  permissionMode?: PermissionMode;
  alive = true;
  background = false;
  backgroundTasks?: BackgroundTask[];
  readonly stoppableBackground;
  onBackgroundChange?: () => void;
  private partial?: { turnId: string; route?: string; text: string };
  /** late 是 TurnEnded 之后、本轮读完之前到达的事件。 */
  private active?: { id: string; inbox: Inbox<RunEvent>; late?: RunEvent[] };
  private next = Promise.withResolvers<string | undefined>();
  private readonly jobs = new Map<string, { item: RuntimeTool; finish: (item: RuntimeTool) => void }>();
  private readonly children = new Map<string, Inbox<ChildEvent>>();
  private readonly callbacks = new Map<string, AbortController>();
  private readonly received = new Set<string>();
  private readonly queuedSteers = new Map<string, () => void>();

  constructor(private readonly client: Client, private readonly release: () => void, private readonly streamId: string, private readonly command: OpenRemoteRun,
    opened: RemoteRun, private readonly socket: string, private readonly host: HostExecutor) {
    this.nativeSessionId = opened.nativeSessionId;
    this.permissionMode = opened.permissionMode === "runtime-default" ? undefined : opened.permissionMode;
    this.stoppableBackground = opened.stoppableBackground;
    client.on("peerStream", this.receive);
    client.once("close", this.lost);
    client.credit(streamId, 32);
  }

  private lost = () => {
    if (!this.alive) return;
    this.alive = false;
    this.partial = undefined;
    this.client.off("peerStream", this.receive);
    this.client.off("close", this.lost);
    this.active?.inbox.close();
    for (const child of this.children.values()) child.close();
    this.children.clear();
    for (const controller of this.callbacks.values()) controller.abort();
    this.clear();
    this.release();
  };

  continued() { return this.next.promise; }

  async stopBackgroundTask(taskId: string, signal: AbortSignal) {
    await this.input({ type: "stopBackgroundTask", taskId }, signal);
  }

  private setBackground(value: boolean, tasks?: BackgroundTask[]) {
    if (!value && !this.background) return;
    this.backgroundTasks = value && this.client.features.backgroundTasks ? tasks : undefined;
    this.background = value;
    this.onBackgroundChange?.();
  }

  // 断开后 B 会停掉这些命令，不再有结果。
  private clear() {
    for (const { item, finish } of this.jobs.values()) finish({ ...item, status: "cancelled" });
    this.jobs.clear();
    this.setBackground(false);
    this.next.resolve(undefined);
  }

  private update(turnId: string, data: BackgroundData, callbacks?: TurnCallbacks) {
    if (data.type === "BackgroundChanged") return this.setBackground(data.running, data.tasks);
    if (data.type === "Continued") {
      // 用户已先开始一轮，这次续写由 B 在那一轮之后再报告。
      if (!this.active) this.next.resolve(data.text);
      return;
    }
    const { item } = data;
    const key = JSON.stringify([turnId, item.id]);
    const job = this.jobs.get(key);
    if (job) {
      this.jobs.delete(key);
      job.finish(item);
    } else if (callbacks) this.jobs.set(key, { item, finish: callbacks.backgroundTool!(item) });
  }

  private receive = (frame: PeerStreamData | StreamEnd) => {
    if (frame.streamId !== this.streamId) return;
    if (frame.type === "StreamEnd") return this.lost();
    const { event } = frame;
    if (event.type !== "RemoteRunEvent" || event.runId !== this.command.runId) return void this.close();
    const { turnId, route } = event;
    let { data } = event;
    const part = this.partial;
    if (part && (part.turnId !== turnId || part.route !== route || data.type !== "OutputChunk")) return void this.close();
    if (data.type === "OutputChunk") {
      const text = (part?.text ?? "") + data.text;
      if (!data.last) {
        this.partial = { turnId, route, text };
        return this.client.credit(this.streamId, 1);
      }
      this.partial = undefined;
      // 收齐后按原事件校验，再由本机统一脱敏、分段和入库。
      try {
        const full = decodeMessage({ ...frame, event: { ...event, data: JSON.parse(text) } });
        if (full?.type !== "PeerStreamData" || full.event.type !== "RemoteRunEvent" || !isRunOutput(full.event.data)) {
          return void this.close();
        }
        data = full.event.data;
      } catch { return void this.close(); }
    }
    this.dispatch({ ...event, data });
    this.client.credit(this.streamId, 1);
  };

  private dispatch(event: RunEvent) {
    const { data, route, turnId } = event;
    const id = data.type === "ChildEnded" ? data.id : route;
    const key = JSON.stringify([turnId, id]);
    const child = this.children.get(key);
    if (data.type === "Callback" && data.request.type === "toolCall") {
      this.callback(data, route);
    } else if (child) {
      if (data.type === "TurnEnded" || data.type === "ChildStarted" || data.type === "InputAccepted" || data.type === "PlanModeExited" ||
          isBackground(data)) return void this.close();
      child.push(data.type === "Callback" || data.type === "CallbackCancelled" ? data : { ...data, route });
      if (data.type === "ChildEnded") child.close();
    } else {
      if (data.type === "CallbackCancelled") this.callbacks.get(data.callbackId)?.abort();
      const { active } = this;
      if (active?.id !== turnId) {
        if (isBackground(data)) this.update(turnId, data);
        else if (data.type !== "CallbackCancelled") void this.close();
        return;
      }
      if (active.late) return void active.late.push(event);
      if (data.type === "ChildStarted" && data.watch) this.children.set(JSON.stringify([turnId, data.id]), new Inbox());
      active.inbox.push(event);
      if (data.type === "TurnEnded") active.late = [];
    }
  }

  private input(input: RemoteRunInput["input"], signal?: AbortSignal) {
    return this.client.request({ type: "RemoteRunInput", runId: this.command.runId, input }, undefined, signal);
  }

  async configure(config: SessionConfig, signal: AbortSignal, unattended = this.command.unattended) {
    await this.input({ type: "configure", config, unattended }, signal);
    this.command.unattended = unattended;
    if (config.permissionMode || (!config.planMode && this.command.config.permissionMode)) this.permissionMode = config.permissionMode;
    this.command.config = config;
  }

  async steerTurn(turnId: string, text: string, signal: AbortSignal, images?: RuntimeImage[], queued?: () => void) {
    const steerId = queued && randomUUID();
    if (steerId) this.queuedSteers.set(steerId, queued!);
    try {
      await this.input({ type: "steer", turnId, text, images, steerId }, signal);
    } finally {
      if (steerId) this.queuedSteers.delete(steerId);
    }
  }

  async cancelTurn(turnId: string, signal: AbortSignal) {
    try { await this.input({ type: "cancel", turnId }, signal); }
    finally { this.host.interrupt(); }
  }

  async close() {
    if (!this.alive) return;
    for (const [key, child] of this.children) child.push({ type: "ChildEnded", id: JSON.parse(key)[1], status: "cancelled" });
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
      return "type" in answer ? answer : { type: "question", answer };
    }
    const { sessionId, runId, tools } = this.command;
    try {
      const definition = tools.find(tool => tool.name === request.name);
      if (!definition) fail("PermissionDenied", "Tool not granted to this Run");
      const wrong = argumentError(definition, request.arguments);
      if (wrong) fail("InvalidArguments", request.name === "ask_questions" ? questionLimits : wrong);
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
      // 断开后不再发起审批，已收到的内容和终态照常交付。
      if (value.type === "Callback") {
        if (this.alive) this.callback(value, route, callbacks);
      } else if (value.type === "CallbackCancelled") this.callbacks.get(value.callbackId)?.abort();
      else yield value;
    }
  }

  async *sendTurn({ images, continues, ...turn }: RuntimeTurn, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
    if (!this.alive) throw new Error("Remote Run disconnected");
    const inbox = new Inbox<RunEvent>();
    const active: NonNullable<typeof this.active> = this.active = { id: turn.id, inbox };
    this.next.resolve(undefined);
    this.next = Promise.withResolvers();
    this.host.keep(this.background);
    try {
      // 工作台引用已在本机转为本轮提示，远端驱动无需再接收结构化引用。
      if (turn.resourceReferences) {
        const [first, ...rest] = turn.resourceReferences.filter(ref => ref.pluginId !== "workbench");
        if (first) turn.resourceReferences = [first, ...rest];
        else delete turn.resourceReferences;
      }
      await this.input({ type: "send", turn, continues, images });
      for await (const { data, route, turnId } of inbox.stream) {
        if (isBackground(data)) {
          this.update(turnId, data, callbacks);
          continue;
        }
        switch (data.type) {
          case "Callback": this.callback(data, route, callbacks); break;
          case "CallbackCancelled": this.callbacks.get(data.callbackId)?.abort(); break;
          case "InputAccepted":
            if (data.steerId) this.queuedSteers.get(data.steerId)?.();
            else callbacks.inputAccepted?.(data.accepted);
            break;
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
      for (const event of active.late ?? []) this.dispatch(event);
      if (!this.alive) this.clear();
    }
  }
}
