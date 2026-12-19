// 原生用户消息回执参考 t3code CodexAdapter.ts、CodexSteerReceipts.ts，按 Tenon 契约重写。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { randomUUID } from "node:crypto";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import type { Turn } from "@tenonade/protocol";
import type { RuntimeEvent, TurnCallbacks } from "../driver.js";
import { answer, itemEvent, preview, turnEnded, usageEvent } from "./events.js";
import { fields, idOf, untilAbort, type AppServer, type Incoming } from "./rpc.js";

function input(text: string) {
  return [{ type: "text", text, text_elements: [] }];
}

export class CodexTurn {
  private readonly started: Promise<string>;
  private readonly receipts = new Map<string, PromiseWithResolvers<void>>();
  private readonly tools = new Map<string, string | undefined>();
  private controller!: ReadableStreamDefaultController<Incoming | Error>;
  private readonly inbox = new ReadableStream<Incoming | Error>({
    start: controller => { this.controller = controller; },
  });
  private ended = false;

  constructor(
    private server: AppServer,
    private threadId: string,
    readonly turn: Readonly<Turn>,
    private callbacks: TurnCallbacks,
  ) {
    this.started = server.request("turn/start", {
      threadId, clientUserMessageId: turn.id, input: input(turn.text),
    }).then(result => idOf(fields(result.turn).id));
  }

  receive(message: Incoming | Error) {
    if (!this.ended) this.controller.enqueue(message);
  }

  async steer(text: string, signal: AbortSignal) {
    const expectedTurnId = await untilAbort(this.started, signal);
    if (this.ended) throw new Error("Codex turn ended");
    // 用户消息可能比 RPC 响应先到。只认本次输入的 clientId。
    const clientUserMessageId = randomUUID();
    const receipt = Promise.withResolvers<void>();
    this.receipts.set(clientUserMessageId, receipt);
    try {
      const accepted = this.server.request("turn/steer", {
        threadId: this.threadId, expectedTurnId, clientUserMessageId, input: input(text),
      }).then(result => {
        if (result.turnId !== expectedTurnId) throw new Error("Unexpected Codex steer turn ID");
      });
      await untilAbort(Promise.all([accepted, receipt.promise]), signal);
    } finally {
      this.receipts.delete(clientUserMessageId);
    }
  }

  async interrupt(signal: AbortSignal) {
    const turnId = await untilAbort(this.started, signal);
    if (this.ended) throw new Error("Codex turn ended");
    await untilAbort(this.server.request("turn/interrupt", { threadId: this.threadId, turnId }), signal);
  }

  private handleRequest(id: string | number, { method, params }: Incoming) {
    const changes = this.tools.get(String(params.itemId));
    // 不能堵住通知队列，否则等待审批时无法中断。
    void answer(method, params, this.callbacks, changes).then(result => {
      if (!this.ended && !this.callbacks.signal.aborted) this.server.reply(id, result);
    }, error => {
      if (!this.ended) this.server.reject(id, String(error));
    });
  }

  async *events(): AsyncGenerator<RuntimeEvent> {
    let end: Extract<RuntimeEvent, { type: "TurnEnded" }>;
    try {
      // 先缓存可能早于 turn/start 响应的通知，再按原生 turn ID 过滤。
      const turnId = await this.started;
      for await (const message of this.inbox) {
        if (message instanceof Error) throw message;
        const { id, method, params } = message;
        if (method === "thread/closed") throw new Error("Codex thread closed");
        if (method === "turn/completed") {
          const turn = fields(params.turn);
          if (turn.id !== turnId) continue;
          end = turnEnded(turn);
          break;
        }
        if (params.turnId !== turnId) {
          if (id !== undefined) this.server.reject(id, "No matching Codex turn");
          continue;
        }
        if (id !== undefined) {
          this.handleRequest(id, message);
        } else if (method === "item/agentMessage/delta" && typeof params.delta === "string" && params.delta) {
          yield { type: "TextDelta", messageId: idOf(params.itemId), delta: params.delta };
        } else if (method === "item/started" || method === "item/completed") {
          const item = fields(params.item);
          if (item.type === "userMessage" && typeof item.clientId === "string") {
            this.receipts.get(item.clientId)?.resolve();
          }
          const event = itemEvent(item, method === "item/started");
          if (event?.type === "ToolStarted") {
            this.tools.set(event.toolCallId, item.type === "fileChange" ? event.input : undefined);
          }
          if (event?.type === "ToolFinished") this.tools.delete(event.toolCallId);
          if (event) yield event;
        } else if (method === "item/fileChange/patchUpdated") {
          this.tools.set(idOf(params.itemId), preview(params.changes));
        } else if (method === "thread/tokenUsage/updated") {
          yield usageEvent(params);
        } else if (method === "error" && params.willRetry === false) {
          throw new Error(String(fields(params.error).message));
        }
      }
    } catch (error) {
      end = { type: "TurnEnded", status: "failed", reason: (error as Error).message };
    } finally {
      this.ended = true;
      for (const receipt of this.receipts.values()) receipt.reject(new Error("Codex steer was not delivered"));
    }
    // 中断和进程退出时原生端可能不再逐个发送 item/completed。
    for (const toolCallId of this.tools.keys()) {
      yield { type: "ToolFinished", toolCallId, success: false };
    }
    yield end!;
  }
}
