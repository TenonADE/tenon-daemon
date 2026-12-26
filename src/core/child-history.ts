import type { Message, SessionItem } from "@tenonade/protocol";
import type { Core } from "./core.js";
import { maxFrameBytes } from "../wire.js";

/** 老版本的终态卡片没有统计。快照和事件回放都只补展示字段，不写回原事件。 */
export function childHistory(frame: Message, { store, registry }: Pick<Core, "store" | "registry">): Message {
  function fill(sessionId: string, item: SessionItem): SessionItem {
    if (item.type !== "subagent" || item.toolCount !== undefined || item.status === "running" || item.status === "pending") return item;
    const run = store.childRun(sessionId, item.id, item.childSessionId);
    if (!run) return item;
    const native = !run.peerId && item.id === item.turnId + ":child:" + run.nativeSessionId
      ? registry.childHistory(run.runtimeId, run.nativeSessionId, item.result ?? "") : undefined;
    return { ...native, ...item, toolCount: store.toolCount(item.childSessionId) };
  }

  let updated: Message;
  if (frame.type === "StreamData" && (frame.event.type === "ItemAdded" || frame.event.type === "ItemUpdated")) {
    const item = fill(frame.event.sessionId, frame.event.item);
    if (item === frame.event.item) return frame;
    updated = { ...frame, event: { ...frame.event, item } };
  } else if (frame.type === "Response" && frame.result.type === "Snapshot") {
    const { sessionId, items } = frame.result;
    if (!items.some(item => item.type === "subagent" && item.toolCount === undefined)) return frame;
    updated = { ...frame, result: { ...frame.result, items: items.map(item => fill(sessionId, item)) } };
  } else return frame;
  // 快照和事件已经按旧内容分好段，补充信息不能导致它们超出帧上限。
  return Buffer.byteLength(JSON.stringify(updated)) <= maxFrameBytes ? updated : frame;
}
