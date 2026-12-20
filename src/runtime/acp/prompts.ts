import { setImmediate } from "node:timers/promises";
import { fail, RequestError } from "../../core/errors.js";
import { object, untilAbort, type Fields, type Stdio, type TurnInbox } from "../stdio.js";
import { AgyReader } from "./agy-log.js";

interface Receipt {
  text: string;
  ack: PromiseWithResolvers<void>;
  echo?: boolean;
  log?: boolean;
}

// agy 接收并发 prompt 时，上一条的 end_turn 会先返回。按轮合并原生请求，独立确认每次插话。
export class AcpPrompts {
  private outstanding = 0;
  private readonly receipts = new Set<Receipt>();
  private get waiting() {
    for (const r of this.receipts) if (!r.echo && !r.log) return true;
    return false;
  }
  private timer?: NodeJS.Timeout;
  private readonly reader?: AgyReader;
  private initial = true;
  private echo = true;

  constructor(private rpc: Stdio, private sessionId: string, private active: TurnInbox,
    private input: string, offset?: number) {
    if (offset !== undefined) this.reader = new AgyReader(sessionId, offset);
    this.submit(input);
  }

  private submit(text: string, receipt?: Receipt) {
    this.outstanding++;
    void this.rpc.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] }, 0)
      .then(result => this.active.push({ result }), error => {
        if (!receipt || !this.rpc.alive) return this.active.push(error);
        this.receipts.delete(receipt);
        receipt.ack.reject(new RequestError({ type: "CommandError", code: "SessionBusy", message: error.message }));
        this.active.push({ rejected: true });
      });
  }

  async steer(text: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.outstanding || this.active.cancelled) fail("TurnNotActive", "ACP turn has ended");
    const receipt = { text, ack: Promise.withResolvers<void>() };
    this.receipts.add(receipt);
    this.submit(text, receipt);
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

  async settled() {
    if (--this.outstanding > 0) return false;
    if (this.waiting) {
      await this.checkDelivery();
      // 让已送达的请求先把 userMessage 提交到同一轮。
      await setImmediate();
    }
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
