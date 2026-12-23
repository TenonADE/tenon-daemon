import { isDeepStrictEqual } from "node:util";
import type { ItemDelta, SessionItem, ToolItem } from "@tenonade/protocol";
import { maxEventBytes } from "../wire.js";
import { fail } from "../core/errors.js";
import { compactDiff } from "../runtime/diff.js";
import type { NewEvent } from "./store.js";

type Delta = Omit<ItemDelta, "sessionId" | "seq">;

// 用可能的最长序号和真实 StreamData 信封留出空间。按码点分割，JSON 转义也计入字节。
export function fits(sessionId: string, event: NewEvent) {
  return Buffer.byteLength(JSON.stringify({ ...event, sessionId, seq: Number.MAX_SAFE_INTEGER })) <= maxEventBytes;
}

function* split(sessionId: string, event: Delta): Generator<NewEvent> {
  const { delta, endStatus, exitCode, endedAt, ...base } = event;
  let start = 0;
  while (start < delta.length) {
    // 一个 UTF-16 码元最多编码为六个字节，二分找能容纳的最大前缀。
    let lo = start, hi = Math.min(start + maxEventBytes, delta.length);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(sessionId, { ...event, delta: delta.slice(start, mid) })) lo = mid;
      else hi = mid - 1;
    }
    if (lo < delta.length && delta.codePointAt(lo - 1)! > 0xffff) lo--;
    if (lo <= start) fail("FrameTooLarge", "Item metadata exceeds 1 MiB");
    yield { ...(lo === delta.length ? event : base), delta: delta.slice(start, lo) };
    start = lo;
  }
  if (!delta && endStatus) yield { ...base, delta, endStatus, exitCode, endedAt };
}

// diff 只有展示截断标记，没有增量协议。尽可能保留路径、计数和原生输入。
function compactTool(item: ToolItem, canFit: (tool: ToolItem) => boolean): ToolItem {
  if (canFit(item)) return item;
  const content = item.content.map(block => block.type === "diff" ? compactDiff(block) : block);
  const compact = { ...item, content };
  if (canFit(compact)) return compact;
  compact.content = content.filter(block => block.type === "diff");
  compact.content.push({ type: "markdown", text: "Tool details exceeded the frame limit. Oversized content omitted." });
  if (!canFit(compact)) compact.rawInput = null;
  if (!canFit(compact)) compact.locations = [];
  if (!canFit(compact)) compact.content = compact.content.slice(-1);
  return compact;
}

function tail(text: string, length: number) {
  let start = text.length - length;
  if (text.codePointAt(start - 1)! > 0xffff) start++;
  return text.slice(start);
}

/** 分页快照里放不下的条目。去掉 diff 正文，再逐步缩短长文字，只留末尾，后续增量仍能接上。 */
export function shorten(item: SessionItem, max: number): SessionItem {
  const canFit = (value: SessionItem) => Buffer.byteLength(JSON.stringify(value)) <= max;
  let short = item;
  if (item.type === "tool") short = { ...item, content: item.content.map(block => block.type === "diff" ? compactDiff(block) : block) };
  if (item.type === "approval") short = { ...item, diffs: item.diffs?.map(compactDiff) };
  for (let keep = max; keep >= 1024 && !canFit(short); keep = Math.floor(keep / 2)) {
    short = JSON.parse(JSON.stringify(short), (key, value) =>
      typeof value === "string" && value.length > keep && key !== "url" ? tail(value, keep) : value);
  }
  // 省略 diff 后从原条目重新截短，说明文字能完整放下就不截。
  if (item.type === "approval" && item.diffs && !canFit(short)) return shorten({ ...item, diffs: undefined }, max);
  return short.type === "tool" ? compactTool(short, canFit) : short;
}

export function* segments(
  sessionId: string, event: NewEvent, current: (id: string) => SessionItem | undefined,
): Generator<NewEvent> {
  if (fits(sessionId, event)) {
    yield event;
    return;
  }
  if (event.type === "ItemDelta") return yield* split(sessionId, event);
  if (event.type !== "ItemAdded" && event.type !== "ItemUpdated") fail("FrameTooLarge", "Event exceeds 1 MiB");
  const { type, item } = event;
  const previous = type === "ItemUpdated" ? current(item.id) : undefined;
  const { status, id: itemId, endedAt } = item;
  const endStatus = status === "completed" || status === "failed" || status === "cancelled" ? status : undefined;
  const changes: Delta[] = [];
  function append(field: Delta["field"], delta: string, finish = true, exitCode?: number) {
    if (delta || (finish && endStatus)) changes.push({
      type: "ItemDelta", itemId, field, delta, exitCode,
      ...(finish && endStatus && { endStatus, endedAt }),
    });
  }
  let base: SessionItem;
  switch (item.type) {
    case "delegation": {
      if (!item.receipt) fail("FrameTooLarge", "Delegation exceeds 1 MiB");
      const { text, status } = item.receipt;
      const header = { ...item, receipt: { ...item.receipt, text: "", partial: true as const } };
      if (!fits(sessionId, { type, item: header })) fail("FrameTooLarge", "Receipt metadata exceeds 1 MiB");
      yield { type, item: header };
      return yield* split(sessionId, { type: "ItemDelta", itemId, field: "result", delta: text, endStatus: status });
    }
    case "agentMessage":
    case "plan":
    case "reasoning":
      base = { ...item, status: "running", endedAt: undefined, text: "" };
      append("text", item.text ?? "");
      break;
    case "tool": {
      const executable = item.kind === "execute";
      base = compactTool(executable ? { ...item, status: "running", endedAt: undefined, output: "", exitCode: undefined } : item,
        tool => fits(sessionId, { type, item: tool }));
      if (executable) append("output", item.output ?? "", true, item.exitCode);
      break;
    }
    case "approval":
      base = { ...item, diffs: item.diffs?.map(compactDiff) };
      break;
    case "subagent": {
      const first = String.fromCodePoint(item.task.codePointAt(0)!);
      base = { ...item, status: "running", endedAt: undefined, task: first, result: undefined };
      append("task", item.task.slice(first.length), item.result === undefined);
      if (item.result !== undefined) append("result", item.result);
      break;
    }
    default: fail("FrameTooLarge", "Item exceeds 1 MiB");
  }

  // 原生终稿没有修正前缀时只补最后一段，避免再传一次超长正文。
  if (previous?.status === "running" && changes.length) {
    const last = changes.at(-1)!;
    const prefix = String(Reflect.get(previous, last.field) ?? "");
    const full = String(Reflect.get(item, last.field) ?? "");
    if (full.startsWith(prefix) && isDeepStrictEqual(
      JSON.parse(JSON.stringify({ ...previous, ...(last.exitCode === undefined ? {} : { exitCode: last.exitCode }),
        status, endedAt, [last.field]: full })), JSON.parse(JSON.stringify(item)),
    )) {
      yield* split(sessionId, { ...last, delta: full.slice(prefix.length) });
      return;
    }
  }
  yield { type, item: base };
  for (const change of changes) yield* split(sessionId, change);
}
