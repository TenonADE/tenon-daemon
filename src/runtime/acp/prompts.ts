import { setImmediate } from "node:timers/promises";
import { fail, RequestError } from "../../core/errors.js";
import type { RuntimeImage, RuntimeTurn } from "../driver.js";
import { encodeImages } from "../images.js";
import { object, untilAbort, type Fields, type Stdio, type TurnInbox } from "../stdio.js";
import { AgyReader } from "./agy-log.js";

interface Receipt {
  text: string;
  ack: PromiseWithResolvers<void>;
  echo?: boolean;
  log?: boolean;
}

class RejectedPrompt {
  constructor(readonly receipt: Receipt, readonly error: Error) {}
}

// agy 接收并发 prompt 时，上一条的 end_turn 会先返回。按轮合并原生请求，独立确认每次插话。
export class AcpPrompts {
  private outstanding = 0;
  private failure?: Error;
  private readonly receipts = new Set<Receipt>();
  private get waiting() {
    for (const r of this.receipts) if (!r.echo && !r.log) return true;
    return false;
  }
  private timer?: NodeJS.Timeout;
  private readonly reader?: AgyReader;
  private initial = true;
  private echo = true;
  private readonly input: string;

  constructor(private rpc: Stdio, private sessionId: string, private active: TurnInbox,
    { text, images }: RuntimeTurn, offset?: number) {
    this.input = text;
    if (offset !== undefined) this.reader = new AgyReader(sessionId, offset);
    this.submit(text, images);
  }

  private submit(text: string, images?: RuntimeImage[], receipt?: Receipt) {
    this.outstanding++;
    void this.rpc.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text },
      ...encodeImages(images).map(image => ({ type: "image", ...image }))] }, 0)
      .then(result => this.active.push({ result }), error => {
        if (!receipt || !this.rpc.alive) return this.active.push(error);
        // 同一批数据里的用户回显还可能在队列中，按接收顺序核对送达情况。
        this.active.push({ rejected: new RejectedPrompt(receipt, error) });
      });
  }

  async steer(text: string, signal: AbortSignal, images?: RuntimeImage[]) {
    signal.throwIfAborted();
    if (!this.outstanding || this.active.cancelled) fail("TurnNotActive", "ACP turn has ended");
    const receipt = { text, ack: Promise.withResolvers<void>() };
    this.receipts.add(receipt);
    this.submit(text, images, receipt);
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
    if (!this.echo || text !== this.input) this.confirm(text, "echo");
    this.echo = false;
  }

  async checkDelivery() {
    if (!this.waiting || !this.reader) return;
    await this.reader.read(row => {
      if (row.type !== "USER_INPUT" || row.source !== "USER_EXPLICIT" || typeof row.content !== "string") return;
      const text = /^<USER_REQUEST>\n([\s\S]*)\n<\/USER_REQUEST>(?:\n|$)/.exec(row.content)?.[1];
      if (text === undefined) return;
      if (this.initial) {
        if (text === this.input) this.initial = false;
      } else this.confirm(text, "log");
    });
  }

  async settled(rejected: unknown) {
    if (rejected instanceof RejectedPrompt) {
      const { receipt, error } = rejected;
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
      receipt.ack.reject(new RequestError({ type: "CommandError", code: "TurnNotActive", message: "Input delivery not confirmed" }));
    }
    this.receipts.clear();
  }
}
