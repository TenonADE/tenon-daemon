import type { UsageRequest } from "@tenonade/protocol";

export class RequestTiming {
  private first?: number;

  constructor(private start = Date.now()) {}

  restartBeforeOutput() {
    if (this.first === undefined) this.start = Date.now();
  }

  output() {
    this.first ??= Date.now();
  }

  finish(end = Date.now()): Pick<UsageRequest, "durationMs" | "firstTokenMs"> {
    if (end <= this.start) return {};
    return { durationMs: end - this.start,
      ...(this.first !== undefined && this.first > this.start && this.first <= end && { firstTokenMs: this.first - this.start }) };
  }
}
