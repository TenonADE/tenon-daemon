import type { ApprovalItem, AttentionRef, Delegation, QuestionAnswer, QuestionItem } from "@tenonade/protocol";
import type { RuntimeEvent } from "../runtime/driver.js";
import type { Store } from "../storage/store.js";
import type { Timeline } from "./timeline.js";

type Dialog = { sessionId: string; item: ApprovalItem | QuestionItem };

// 一个受托轮次及其原生子任务共享一条入边。回调和原文始终留在 B。
export class Attention {
  private readonly blocked = new Map<string, { route?: string; ref: AttentionRef }>();
  private readonly dialogTools = new Set<string>();
  private readonly privateText = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly timeline: Timeline,
    private readonly edge: Delegation,
    private readonly dialogs: ReadonlyMap<string, Dialog>,
  ) {}

  private ref(sessionId: string, itemId: string, turnId: string, kind: string): AttentionRef {
    const { deviceId, id: delegationId, rootSessionId } = this.edge;
    return { deviceId, sessionId, itemId, turnId, kind, status: "pending", delegationId, rootSessionId };
  }

  observe(event: Exclude<RuntimeEvent, { type: "TurnEnded" }>) {
    if (event.type === "ChildEnded") {
      for (const [id, { route }] of this.blocked) if (route === event.id) this.blocked.delete(id);
    } else if ((event.type === "ItemAdded" || event.type === "ItemUpdated") && event.item.type === "tool") {
      const { route, item } = event;
      const id = this.timeline.itemId(route, item.id);
      // 只有未挂接对话的 pending 工具才单列阻塞，回调可能先于原生工具事件到达。
      if (item.status === "pending" && !this.dialogTools.has(id)) {
        const { sessionId, turnId } = this.timeline.target(route);
        this.blocked.set(id, { route, ref: this.ref(sessionId, id, turnId, "blocked") });
      } else if (!this.blocked.delete(id)) return;
    } else return;
    this.sync();
  }

  ask(item: Dialog["item"]) {
    this.blocked.delete(item.parentItemId);
    this.dialogTools.add(item.parentItemId);
    this.store.remote.filterReceipt(this.timeline.target().turnId, text => this.redact(text));
    this.protect(item.prompt);
    if (item.type === "question" && item.elicitation?.type === "url") this.protect(item.elicitation.url);
  }

  sync() {
    const { sessionId } = this.timeline.target();
    const pending = Array.from(this.dialogs.values(), ({ sessionId, item }) =>
      this.ref(sessionId, item.id, item.turnId, item.type));
    for (const { ref } of this.blocked.values()) pending.push(ref);
    const current = this.store.remote.byChild(sessionId)!;
    // TurnEnded（含崩溃恢复）已在回执事务中清空待办，关闭旧回调不能重新挂回去。
    if (!["running", "awaiting_input"].includes(current.delegation.state) ||
        JSON.stringify(current.pending) === JSON.stringify(pending)) return;
    this.store.remote.change(sessionId, { pending, state: pending.length ? "awaiting_input" : "running" });
  }

  close() {
    this.blocked.clear();
    this.sync();
  }

  // Runtime 可能在终稿或失败原因中直接回显对话。仅本轮保留匹配值，不写入引用。
  private protect(value: string) {
    if (!value) return;
    this.privateText.add(value);
    this.privateText.add(JSON.stringify(value).slice(1, -1));
  }

  answer(item: QuestionItem, answer: QuestionAnswer, native?: QuestionAnswer["mcpContent"]) {
    if (item.secret) {
      this.protect(answer.text);
      for (const option of item.options) if (answer.selected.includes(option.id)) this.protect(option.label);
    }
    for (const value of Object.values(native ?? answer.mcpContent ?? {})) {
      for (const field of Array.isArray(value) ? value : [value]) this.protect(String(field));
    }
  }

  private redact(text: string) {
    for (const value of this.privateText) text = text.replaceAll(value, "[redacted]");
    return text;
  }
}
