import type { QuestionAnswer, QuestionItem } from "@tenonade/protocol";
import type { Store } from "../storage/store.js";

export class ReceiptFilter {
  private readonly privateText = new Set<string>();

  constructor(private readonly store: Store, private readonly turnId: string) {}

  // Runtime 可能在终稿或失败原因中直接回显密文。仅本轮保留匹配值。
  private protect(value: string) {
    if (!value) return;
    this.privateText.add(value);
    this.privateText.add(JSON.stringify(value).slice(1, -1));
  }

  protectAnswer(item: QuestionItem, answer: QuestionAnswer, native?: QuestionAnswer["mcpContent"]) {
    this.protect(answer.text);
    // MCP 外层选项是确认、拒绝、取消，密文由表单内容提供。
    if (!item.elicitation) {
      for (const option of item.options) if (answer.selected.includes(option.id)) this.protect(option.label);
    }
    for (const value of Object.values(native ?? answer.mcpContent ?? {})) {
      for (const field of Array.isArray(value) ? value : [value]) this.protect(String(field));
    }
    if (this.privateText.size) this.store.remote.filterReceipt(this.turnId, text => this.redact(text));
  }

  sensitive(values: unknown[]) {
    const text = JSON.stringify(values);
    return [...this.privateText].some(value => text.includes(value));
  }

  private redact(text: string) {
    for (const value of this.privateText) text = text.replaceAll(value, "[redacted]");
    return text;
  }
}
