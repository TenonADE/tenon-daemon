import { setImmediate } from "node:timers/promises";
import { fail, RequestError } from "../../core/errors.js";
import type { RuntimeImage, RuntimeTurn } from "../driver.js";
import { encodeImages } from "../images.js";
import { object, untilAbort, type Fields, type Stdio, type TurnInbox } from "../stdio.js";

interface Receipt {
  text: string;
  ack: PromiseWithResolvers<void>;
  echo?: boolean;
  log?: boolean;
}

class RejectedPrompt {
  constructor(readonly receipt: Receipt | undefined, readonly error: Error) {}
}

// 返回首条输入是否已记入原生记录，后续插话逐条交给 confirm。
export type ReadInputs = (confirm: (text: string) => void) => Promise<boolean>;
export type EncodedImage = { mimeType: string; data: string };
export type LoadImages = (images: RuntimeImage[]) => Promise<EncodedImage[]>;

// 并发 prompt 的 end_turn 可能先于插话回执返回。按轮合并原生请求，独立确认每次插话。
export class AcpPrompts {
  private outstanding = 0;
  private failure?: Error;
  private readonly receipts = new Set<Receipt>();
  private get waiting() {
    for (const r of this.receipts) if (!r.echo && !r.log) return true;
    return false;
  }
  private timer?: NodeJS.Timeout;
  private awaitingEcho = true;
  private readonly input: string;

  constructor(private rpc: Stdio, private sessionId: string, private active: TurnInbox,
    { text, images }: RuntimeTurn, private readInputs?: ReadInputs,
    encoded?: EncodedImage[], private loadImages?: LoadImages) {
    this.input = text;
    this.submit(text, encoded ?? encodeImages(images));
  }

  private submit(text: string, images: EncodedImage[], receipt?: Receipt) {
    this.outstanding++;
    void this.rpc.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text },
      ...images.map(image => ({ type: "image", ...image }))] }, 0)
      .then(result => this.active.push({ result }), error => {
        if (!this.rpc.alive) return this.active.push(error);
        // 同一批数据里的用户回显还可能在队列中，按接收顺序核对送达情况。
        this.active.push({ rejected: new RejectedPrompt(receipt, error) });
      });
  }

  async steer(text: string, signal: AbortSignal, images?: RuntimeImage[]) {
    signal.throwIfAborted();
    const encoded = images?.length
      ? (this.loadImages ? await untilAbort(this.loadImages(images), signal) : encodeImages(images))
      : [];
    if (!this.outstanding || this.active.cancelled) fail("TurnNotActive", "ACP turn has ended");
    const receipt = { text, ack: Promise.withResolvers<void>() };
    this.receipts.add(receipt);
    this.submit(text, encoded, receipt);
    this.timer ??= setInterval(() => this.active.push({ checkDelivery: true }), 150);
    try {
      await untilAbort(receipt.ack.promise, signal);
    } finally {
      if (!this.waiting) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    }
  }

  // 同一条输入可能同时有 ACP 回显和 transcript 记录。各自按顺序匹配，不能代替下一句同名插话。
  private confirm(text: string, source: "echo" | "log") {
    if (this.active.cancelled) return;
    for (const receipt of this.receipts) {
      if (text !== receipt.text || receipt[source]) continue;
      receipt[source] = true;
      receipt.ack.resolve();
      return;
    }
  }

  echoInput(update: Fields) {
    const { text } = object(update.content);
    if (typeof text !== "string") return;
    if (!this.awaitingEcho || text !== this.input) this.confirm(text, "echo");
    this.awaitingEcho = false;
  }

  async checkDelivery(initial = false) {
    if (initial || this.waiting) return this.readInputs?.(text => this.confirm(text, "log"));
  }

  async settled(rejected: unknown, inputAccepted?: (accepted: boolean) => void) {
    if (rejected instanceof RejectedPrompt) {
      const { receipt, error } = rejected;
      if (!receipt) {
        // session/prompt 覆盖整轮。只认请求、方法或参数校验失败，已收到用户回显时也不重发。
        const code = error.cause instanceof Error && object(error.cause.cause).code;
        if (this.awaitingEcho && (code === -32600 || code === -32601 || code === -32602) &&
            !await this.checkDelivery(true)) inputAccepted?.(false);
        throw error;
      }
      if (!receipt.echo && !receipt.log) await this.checkDelivery();
      if (receipt.echo || receipt.log) this.failure ??= error;
      else {
        this.receipts.delete(receipt);
        receipt.ack.reject(new RequestError({ type: "CommandError", code: "SessionBusy", message: error.message }));
      }
    }
    if (--this.outstanding > 0) return false;
    if (this.waiting) await this.checkDelivery();
    // 先提交已送达的 userMessage，再按原生错误结算整轮，避免旧 prompt 的 end_turn 覆盖失败。
    if (this.receipts.size) await setImmediate();
    if (this.failure) throw this.failure;
    return true;
  }

  close() {
    clearInterval(this.timer);
    for (const receipt of this.receipts) {
      receipt.ack.reject(new Error("Input delivery not confirmed"));
    }
    this.receipts.clear();
  }
}
