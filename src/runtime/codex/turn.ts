// 原生用户消息回执参考 t3code CodexAdapter.ts、CodexSteerReceipts.ts，按 Tenon 契约重写。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { randomUUID } from "node:crypto";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { skippedQuestion } from "../../core/history.js";
import { fail, notDelivered, RequestError } from "../../core/errors.js";
import type { RemoteHost, RuntimeEvent, RuntimeImage, RuntimeTurn, TurnCallbacks } from "../driver.js";
import { CancelDeadline } from "../cancel.js";
import { elicit } from "../elicitation.js";
import { turnError } from "../failure.js";
import { tool } from "../items.js";
import { object } from "../stdio.js";
import { Children, type BackgroundChildren } from "./children.js";
import { agentName, duration } from "./history.js";
import type { Commands } from "./commands.js";
import { asksAsync, CodexItems, CodexTiming, turnEnded } from "./events.js";
import { approve, ask, requestPermissions } from "./permissions.js";
import { fields, idOf, untilAbort, type AppServer, type Fields, type Incoming } from "./rpc.js";

async function input(text: string, images: RuntimeImage[] = [], host?: RemoteHost) {
  const attachments = await Promise.all(images.map(async ({ path, mimeType }) => host
    ? { type: "image", url: "data:" + mimeType + ";base64," + (await host.readBinary(path)).toString("base64") }
    : { type: "localImage", path }));
  return [{ type: "text", text, text_elements: [] }, ...attachments];
}

// 只认 app-server 明确未提交的响应。入队后也可能丢失内部回执，不能把任意 RPC 错误都转成排队。
function steerError(error: unknown): never {
  if (!(error instanceof Error && error.cause instanceof Error)) throw error;
  const { code, message, data } = object(error.cause.cause);
  if (typeof message !== "string") throw error;
  if (code === -32601 || code === -32602) fail("SessionBusy", message);
  if (code !== -32600) throw error;
  if (message === "no active turn to steer" || message.startsWith("thread not found: ") ||
      /^expected active turn id `[^`]+` but found `[^`]+`$/.test(message)) fail("TurnNotActive", message);
  if (object(data).reason === "serverShuttingDown" || [
    "cannot steer a review turn", "cannot steer a compact turn", "input must not be empty", "active turn uses a different output schema",
  ].includes(message)) fail("SessionBusy", message);
  throw error;
}

export class CodexTurn {
  private readonly started: Promise<string>;
  private readonly reviewing: boolean;
  private compactStart?: PromiseWithResolvers<Fields>;
  private readonly receipts = new Map<string, PromiseWithResolvers<boolean> & { threadId: string }>();
  private readonly answers = new Map<string, { lane: CodexItems; delivery: Promise<RuntimeEvent> }>();
  private readonly root = new CodexItems();
  private readonly timing = new CodexTiming();
  private readonly children: Children;
  private readonly requests = new Map<string | number, AbortController>();
  private controller!: ReadableStreamDefaultController<Incoming | Error>;
  private readonly inbox = new ReadableStream<Incoming | Error>({
    start: controller => { this.controller = controller; },
  });
  readonly late: (Incoming | Error)[] = [];
  private readonly terminals = new Set<string>();
  private ended = false;
  /** 父轮正常结束，还没结束的子线程转入后台。 */
  private keepsChildren = false;
  private readonly deadline = new CancelDeadline();
  private cancelling?: Promise<void>;

  constructor(
    private server: AppServer,
    private threadId: string,
    readonly turn: Readonly<RuntimeTurn>,
    private callbacks: TurnCallbacks,
    options: Fields,
    private commands: Commands,
    private retire: () => void,
    private background: BackgroundChildren,
    continuation?: string,
    private host?: RemoteHost,
  ) {
    this.children = new Children(server, threadId);
    // review/start 不能指定远程执行环境。
    this.reviewing = !continuation && !host && /^\/review(?:\s|$)/.test(turn.text);
    this.started = continuation ? Promise.resolve(continuation) : untilAbort(this.start(options), this.deadline.signal);
  }

  private async start(options: Fields) {
    await this.commands.drain();
    const { text, images } = this.turn;
    const compact = /^\/compact(?:\s|$)/.test(text);
    if (compact && (text.trimEnd() !== "/compact" || images?.length)) {
      throw new Error("Codex /compact does not accept instructions or attachments. Send /compact on its own.");
    }
    if (this.reviewing && images?.length) throw new Error("Codex /review does not accept images.");
    const content = compact || this.reviewing ? undefined : await input(text, images, this.host);
    if (this.deadline.requested) throw new Error("Codex turn cancelled before start");
    this.timing.start();
    const threadId = this.threadId;
    try {
      let result: Fields;
      if (compact) {
        // 压缩的应答只有 {}。启动通知可能先于应答到达，两者都收到才确认原生轮次。
        this.compactStart = Promise.withResolvers<Fields>();
        [result] = await Promise.all([
          untilAbort(this.compactStart.promise, AbortSignal.timeout(30_000)),
          this.server.request("thread/compact/start", { threadId }),
        ]);
      } else if (this.reviewing) {
        const instructions = text.slice("/review".length).trim();
        const target = instructions ? { type: "custom", instructions } : { type: "uncommittedChanges" };
        result = await this.server.request("review/start", { threadId, target, delivery: "inline" });
      } else {
        result = await this.server.request("turn/start", { threadId, clientUserMessageId: this.turn.id, input: content, ...options });
      }
      const turnId = idOf(fields(result.turn).id);
      this.callbacks.inputAccepted?.(true);
      return turnId;
    } catch (error) {
      // 只认 app-server 返回的 RPC 错误。超时或缺少回包不能证明拒收。
      if (error instanceof Error && error.cause instanceof Error && typeof object(error.cause.cause).code === "number") this.callbacks.inputAccepted?.(false);
      else if (compact) this.retire();
      throw error;
    } finally {
      this.compactStart = undefined;
    }
  }

  receive(message: Incoming | Error) {
    if (this.compactStart) {
      if (message instanceof Error) this.compactStart.reject(message);
      else if (message.params.threadId === this.threadId) {
        if (message.method === "turn/started") this.compactStart.resolve(message.params);
        if (message.method === "thread/closed") this.compactStart.reject(new Error("Codex thread closed"));
      }
    }
    if (this.ended) this.late.push(message);
    else this.controller.enqueue(message);
  }

  async steer(text: string, signal: AbortSignal, images?: RuntimeImage[], queued?: () => void) {
    const expectedTurnId = await untilAbort(this.started, signal);
    return this.steerInput(this.threadId, expectedTurnId, text, signal, images, queued);
  }

  // 父轮结束后，转入后台的子线程仍能接收回答。
  private open(threadId: string) {
    return !this.ended || this.keepsChildren && this.children.running(threadId);
  }

  private async steerInput(threadId: string, expectedTurnId: string, text: string, signal: AbortSignal, images?: RuntimeImage[], queued?: () => void) {
    if (!this.open(threadId) || this.deadline.requested) fail("TurnNotActive", "Codex turn ended");
    // 用户消息可能比 RPC 响应先到。只认本次输入的 clientId。
    const clientUserMessageId = randomUUID();
    const receipt = Promise.withResolvers<boolean>();
    let timer: NodeJS.Timeout | undefined;
    this.receipts.set(clientUserMessageId, { ...receipt, threadId });
    try {
      // 轮次可能先结束。回显缺失只在 RPC 成功后才表示送达不明。
      const result = await untilAbort(this.server.request("turn/steer", {
        threadId, expectedTurnId, clientUserMessageId, input: await input(text, images, this.host),
      }).catch(steerError), signal);
      if (result.turnId !== expectedTurnId) throw new Error("Unexpected Codex steer turn ID");
      queued?.();
      // RPC 只表示入队。原生轮次可能一直不再输出，单独限制回显等待，不中断轮次。
      timer = setTimeout(() => receipt.reject(new RequestError({
        type: "CommandError", code: "SteerUnconfirmed", message: "Codex steer echo timed out",
      })), 30_000);
      if (!await untilAbort(receipt.promise, signal)) throw new Error("Codex steer was not delivered");
    } finally {
      clearTimeout(timer);
      this.receipts.delete(clientUserMessageId);
    }
  }

  async interrupt(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.ended) return;
    this.deadline.start(() => {
      this.retire();
      this.receive(new Error("Codex interrupt timed out"));
    });
    this.cancelling ??= this.started.then(async turnId => {
      const interrupted = this.server.request("turn/interrupt", { threadId: this.threadId, turnId }, 1500);
      this.commands.interrupt(turnId);
      await interrupted;
    }).catch(() => {
      // 超时前仍以原生 turn/completed 为准，不能因取消 RPC 失败而放弃收尾。
    });
    await untilAbort(this.cancelling, signal);
  }

  // 远端子线程从发起审批时就持有请求，转入后台不改变归属。
  private requestsFor(thread: string) {
    return this.host ? this.children.threads.get(thread)?.requests ?? this.requests : this.requests;
  }

  private *handleRequest(message: Incoming, lane: CodexItems): Generator<RuntimeEvent> {
    const { method, params, id } = message;
    if (id === undefined) return;
    const question = method === "item/tool/requestUserInput";
    const mcp = method === "mcpServer/elicitation/request";
    const permissions = method === "item/permissions/requestApproval";
    if (!mcp && !permissions && !question && method !== "item/fileChange/requestApproval" && method !== "item/commandExecution/requestApproval") {
      this.server.reject(id, "Unsupported Codex request");
      return;
    }
    const requests = this.requestsFor(idOf(params.threadId));
    if (requests.has(id)) return;
    const timing = lane === this.root ? this.timing : undefined;
    const wait = "request:" + id;
    timing?.pause(wait);
    const call = mcp ? tool("elicitation:" + id, "other", "MCP · " + String(params.serverName ?? "Codex"), null, "pending") :
      lane.callbackTool(method, params);
    // 命令或改动可能先要求审批，答复后仍须等工具本身结束。
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") timing?.pause(call.id);
    if (!mcp && !lane.items.has(call.id)) yield lane.put(call);
    const controller = new AbortController();
    requests.set(id, controller);
    const signal = AbortSignal.any([this.callbacks.signal, controller.signal]);
    // 不等待用户回调，保持中断、撤回通知和其他线程可用。
    const work = mcp ? elicit(params, call, this.callbacks, signal, { route: lane.route, synthetic: true }) :
      permissions ? requestPermissions(params, call, this.callbacks, signal, lane.route) :
      question ? ask(params.questions, call, this.callbacks, signal, lane.route) :
      approve(method, params, call, this.callbacks, signal, lane.route, !!this.host);
    void work.then(result => {
      if (signal.aborted) return;
      if (question) this.answered(params);
      this.server.reply(id, result);
    }, () => {
      if (!controller.signal.aborted) this.server.reject(id, "Request cancelled");
    }).finally(() => {
      timing?.resume(wait);
      requests.delete(id);
    });
  }

  private answered(params: Incoming["params"], failed = false) {
    const { threadId, turnId, itemId } = params;
    this.receive({ method: "tenon/questionEnded", params: { threadId, turnId, itemId, failed } });
  }

  // 0.177 的异步问答没有 server request，答案通过该轮原生 steer 交付。
  private *asyncQuestion(message: Incoming, lane: CodexItems): Generator<RuntimeEvent> {
    const { params } = message;
    const item = fields(params.item);
    const itemId = idOf(item.id);
    if (lane.items.has(itemId)) return;
    const call = tool(itemId, "other", "request_user_input_async", { questions: item.questions });
    yield lane.put(call);
    const signal = this.callbacks.signal;
    void ask(item.questions, call, this.callbacks, signal, lane.route, true).then(result => {
      const thread = idOf(params.threadId);
      if (!this.open(thread) || signal.aborted) return;
      // 普通插话已带上本批已答内容，只结算这张卡。单点跳过时通知仍在等输入的原生轮次。
      if (result.skip?.byMessage) return this.answered({ ...params, itemId });
      const lines = Object.values(result.answers).map(answer => answer.answers.join(", "));
      if (result.skip) lines.push(skippedQuestion);
      const text = lines.join("\n");
      const send = () => this.steerInput(thread, idOf(params.turnId), text, signal);
      // 明确拒绝才补发一次。主线程和子线程都要等对应的用户消息回显。
      const delivery = send().catch(error => {
        if (!notDelivered(error) || !this.open(thread) || signal.aborted) throw error;
        return send();
      }).then(() => lane.put({ ...call, status: "completed" }), () => lane.put({ ...call, status: "failed" }));
      const key = JSON.stringify([thread, itemId]);
      this.answers.set(key, { lane, delivery });
      void delivery.then(() => this.ended ? this.report(key) : this.answered({ ...params, itemId }));
    }).catch(() => this.answered({ ...params, itemId }, true));
  }

  // 父轮已结束，结果改从子线程自己的流交付。
  private async report(key: string) {
    const answer = this.answers.get(key);
    if (!answer) return;
    const event = await answer.delivery;
    if (this.answers.delete(key)) this.children.of(answer.lane)?.stream?.enqueue(event);
  }

  private echo(thread: string, item: Fields) {
    if (item.type !== "userMessage" || typeof item.clientId !== "string") return;
    const receipt = this.receipts.get(item.clientId);
    if (receipt?.threadId !== thread) return;
    if (thread === this.threadId) this.timing.inputDelivered();
    receipt.resolve(true);
  }

  // 回显和结束帧可能连续到达，须在子路由关闭之前提交问答结果。
  private async *settle(thread: string, lane: CodexItems): AsyncGenerator<RuntimeEvent> {
    for (const receipt of this.receipts.values()) if (receipt.threadId === thread) receipt.resolve(false);
    for (const [key, answer] of this.answers) {
      if (answer.lane !== lane) continue;
      this.answers.delete(key);
      yield await answer.delivery;
    }
  }

  async *events(): AsyncGenerator<RuntimeEvent> {
    let end: Extract<RuntimeEvent, { type: "TurnEnded" }> = {
      type: "TurnEnded", status: "failed", reason: "Codex disconnected",
    };
    try {
      const turnId = await this.started;
      for await (const message of this.inbox.values({ preventCancel: true })) {
        if (message instanceof Error) throw message;
        const { id, method, params } = message;
        if (method === "serverRequest/resolved") {
          const requestId = params.requestId;
          if (typeof requestId === "number" || typeof requestId === "string") this.requestsFor(String(params.threadId)).get(requestId)?.abort();
          continue;
        }
        if (method === "thread/started") {
          const thread = fields(params.thread);
          const parent = idOf(params.parentThreadId);
          const owner = this.children.threads.get(parent);
          if (parent === this.threadId || owner) {
            yield* this.children.register(idOf(thread.id), owner?.id, undefined, agentName(thread.agentPath));
          }
          continue;
        }
        const thread = idOf(params.threadId);
        let child = this.children.threads.get(thread);
        if (child?.ended && method === "turn/started") {
          const next = idOf(fields(params.turn).id);
          if (next !== child.turnId) {
            yield* this.children.restart(thread, next);
            child = this.children.threads.get(thread);
          }
        }
        if (child?.ended || thread !== this.threadId && !child) {
          if (id !== undefined) this.server.reject(id, "Unknown Codex thread");
          continue;
        }
        if (method === "thread/closed") {
          if (!child) throw new Error("Codex thread closed");
          if (this.host) child.status ??= "failed";
          continue;
        }
        const lane = child?.lane ?? this.root;
        if (method === "turn/started" && child) child.turnId = idOf(fields(params.turn).id);
        if (method === "turn/completed") {
          const turn = fields(params.turn);
          if (child) {
            if (!child.turnId || turn.id === child.turnId) {
              child.status = turnEnded(turn).status;
              child.durationMs = duration(turn.durationMs);
              yield* this.settle(thread, lane);
              yield* this.children.complete(thread, child, child.status);
            }
            continue;
          }
          if (turn.id !== turnId) continue;
          end = turnEnded(turn);
          if (end.status === "completed") this.callbacks.forkPoint?.(turnId);
          break;
        }
        if (child && !child.turnId && typeof params.turnId === "string") child.turnId = params.turnId;
        // MCP 请求的 turnId 可以为空，仍须命中活跃原生线程。
        if (!(method === "mcpServer/elicitation/request" && params.turnId == null) &&
            params.turnId !== (child ? child.turnId : turnId)) {
          if (id !== undefined) this.server.reject(id, "No matching Codex turn");
          continue;
        }
        if (id !== undefined) {
          yield* this.handleRequest(message, lane);
          continue;
        }
        const timing = child ? undefined : this.timing.observe(message);
        if (method === "tenon/questionEnded") {
          const key = JSON.stringify([thread, params.itemId]);
          const delivery = this.answers.get(key)?.delivery;
          if (delivery) {
            this.answers.delete(key);
            yield await delivery;
            continue;
          }
          const question = lane.items.get(idOf(params.itemId));
          if (question?.type === "tool") yield lane.put({ ...question, status: params.failed ? "failed" : "completed" });
          continue;
        }
        if (method === "item/started" || method === "item/completed") {
          const item = fields(params.item);
          // 原生审查可能单独开一条没有终稿的空消息。有正文时由增量或终稿创建条目。
          if (this.reviewing && !child && method === "item/started" && item.type === "agentMessage" && !item.text) continue;
          // 0.179 需审批的命令只发一次 agent 启动通知，没有 processId。完成时仍按条目 ID 配对。
          if (!child && item.type === "commandExecution") {
            if (method === "item/completed") this.terminals.delete(idOf(item.id));
            else if (item.source === "unifiedExecStartup" || item.source === "agent") this.terminals.add(idOf(item.id));
          }
          this.echo(thread, item);
          if (item.type === "subAgentActivity" || item.type === "collabAgentToolCall") {
            yield* this.children.activity(item, lane.route);
            if (item.tool !== "wait") continue;
          }
          if (asksAsync(item)) {
            if (method === "item/completed") yield* this.asyncQuestion(message, lane);
            continue;
          }
        }
        if (method === "error") {
          const error = fields(params.error);
          if (params.willRetry === true) {
            yield* lane.retry(String(error.message ?? ""), params.attempt ?? error.attempt, params.retryDelayMs);
            continue;
          }
          if (child) { child.status = "failed"; continue; }
          end = turnEnded({ status: "failed", error });
          break;
        }
        yield* lane.read(message, timing);
      }
    } catch (error) {
      const reason = (error as Error).message.slice(0, 65_536);
      end = { type: "TurnEnded", status: "failed", reason, error: turnError(reason, (error as Error).cause) };
    } finally {
      this.deadline.stop();
      this.ended = true;
      this.keepsChildren = !this.cancelling && end.status === "completed";
      this.controller.close();
      for (const pending of this.requests.values()) pending.abort();
      this.children.cancelRequests(this.keepsChildren);
      for await (const message of this.inbox) this.late.push(message);
      for (const receipt of this.receipts.values()) if (!this.open(receipt.threadId)) receipt.resolve(false);
    }
    // 回显后可能紧接 turn/completed，先结算已经提交的答案，再关闭提问工具。
    for (const [key, { lane, delivery }] of this.answers) {
      if (lane.route && this.open(this.children.of(lane)!.thread)) void this.report(key);
      else yield await delivery;
    }
    if (this.cancelling) {
      await this.commands.drain();
      end = { type: "TurnEnded", status: "cancelled" };
    }
    if (end.status === "completed" && this.terminals.size) {
      const turnId = await this.started;
      for (const id of this.terminals) {
        const item = this.root.items.get(id);
        if (item?.type !== "tool") continue;
        this.commands.watch(turnId, item, this.callbacks);
        this.root.items.delete(id);
      }
    }
    // 父轮返回后仍由原轮的回调处理远端子线程审批。
    yield* this.children.finish(end.status, this.background, {
      request: this.host ? (message, lane) => this.handleRequest(message, lane) : undefined,
      question: (message, lane) => this.asyncQuestion(message, lane),
      echo: (thread, item) => this.echo(thread, item),
      settle: (thread, lane) => this.settle(thread, lane),
    });
    yield* this.root.finish(end.status);
    yield { ...end, finalText: this.root.final ?? "" };
  }
}
