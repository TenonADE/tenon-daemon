import type { ItemStatus, JsonValue, QuestionAnswer, QuestionOption, ToolContent, ToolKind } from "@tenonade/protocol";
import type { RuntimeEvent, RuntimeItem, RuntimeTool } from "./driver.js";

// 每个原生会话各持有一份。终稿可以更正增量，不能再次创建条目。
export class Items {
  readonly items = new Map<string, RuntimeItem>();
  constructor(readonly route?: string) {}

  put(item: RuntimeItem): RuntimeEvent {
    const type = this.items.has(item.id) ? "ItemUpdated" : "ItemAdded";
    this.items.set(item.id, item);
    return { type, item, route: this.route };
  }

  private readonly retries = new Set<string>();

  *retry(reason: string, attempt?: unknown, delayMs?: unknown): Generator<RuntimeEvent> {
    const numbered = Number.isSafeInteger(attempt) && Number(attempt) > 0;
    const key = numbered ? "attempt:" + attempt : reason;
    if (this.retries.has(key)) return;
    this.retries.add(key);
    const wait = typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs >= 0 ? delayMs + " 毫秒后" : "";
    const count = numbered ? "第 " + attempt + " 次" : "";
    const text = "原生端将" + wait + count + "重试。" + reason.slice(0, 1000);
    yield this.put({ type: "notice", id: "retry:" + this.retries.size, status: "completed", text });
  }

  *text(id: string, type: "agentMessage" | "reasoning" | "plan", delta: string): Generator<RuntimeEvent> {
    if (!delta) return;
    const current = this.items.get(id);
    const item: RuntimeItem = current ?? (type === "plan"
      ? { type, id, text: "", status: "running", steps: [] }
      : { type, id, text: "", status: "running" });
    if (!current) yield this.put(item);
    if (item.status !== "running" || item.type !== type || !("text" in item)) return;
    this.items.set(id, { ...item, text: (item.text ?? "") + delta });
    yield { type: "ItemDelta", itemId: id, field: "text", delta, route: this.route };
  }

  *output(tool: RuntimeTool, delta: string): Generator<RuntimeEvent> {
    if (!delta || tool.kind !== "execute") return;
    if (tool.status === "pending") yield this.put({ ...tool, status: "running" });
    else if (tool.status !== "running") return;
    this.items.set(tool.id, { ...tool, status: "running", output: (tool.output ?? "") + delta });
    yield { type: "ItemDelta", itemId: tool.id, field: "output", delta, route: this.route };
  }

  *finish(status: "completed" | "cancelled" | "failed"): Generator<RuntimeEvent> {
    for (const item of this.items.values()) {
      if (item.status !== "running" && item.status !== "pending") continue;
      if (item.type === "agentMessage" || item.type === "plan" || item.type === "reasoning") yield this.put({ ...item, status });
      else if (item.type === "tool" || item.type === "compaction") yield this.put({ ...item, status: "cancelled" });
    }
  }
}

export function tool(id: string, kind: ToolKind, title: string, rawInput: unknown, status: ItemStatus = "running"): RuntimeTool {
  return { type: "tool", id, kind, title, status, rawInput: (rawInput ?? null) as JsonValue, locations: [], content: [] };
}

export function toolKind(name: string): ToolKind {
  const normalized = name.split("__").at(-1)!.toLowerCase().replace(/[-\s]/g, "_");
  if (/^(read|read_file|readfile|read_resource|list_directory|ls|view_image)$/.test(normalized)) return "read";
  if (/^(edit|edit_file|write|write_file|apply_patch|multiedit|notebookedit)$/.test(normalized)) return "edit";
  if (/^(delete|delete_file|remove_file)$/.test(normalized)) return "delete";
  if (/^(move|move_file|rename|rename_file)$/.test(normalized)) return "move";
  if (/^(grep|glob|search|search_files|websearch|web_search|toolsearch)$/.test(normalized)) return "search";
  if (/^(webfetch|web_fetch|fetch|fetch_url)$/.test(normalized)) return "fetch";
  if (/^(think|sequentialthinking)$/.test(normalized)) return "think";
  if (/^(enterplanmode|exitplanmode|switch_mode)$/.test(normalized)) return "switch_mode";
  return "other";
}

export function resource(uri: unknown, mimeType?: unknown, title?: unknown): ToolContent[] {
  if (typeof uri !== "string" || !/^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]+$/.test(uri)) return [];
  return [{ type: "ref", uri, mimeType: String(mimeType || "application/octet-stream"), title: String(title || uri) }];
}

export function blocks(content: unknown): ToolContent[] {
  if (typeof content === "string") return content ? [{ type: "markdown", text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): ToolContent[] => {
    if (typeof block?.text === "string") return [{ type: "markdown", text: block.text }];
    const data = block?.resource ?? block?.source ?? block;
    if (data?.type === "base64" && data.data && data.media_type) {
      return resource(`data:${data.media_type};base64,${data.data}`, data.media_type, block.type);
    }
    if (block?.type === "image" && data?.data && data?.mimeType) {
      return resource(`data:${data.mimeType};base64,${data.data}`, data.mimeType, "image");
    }
    return resource(data?.uri ?? data?.url, data?.mimeType, data?.title ?? data?.name);
  });
}

export function choices(input: unknown): QuestionOption[] {
  if (!Array.isArray(input)) return [];
  return input.map((option, index) => ({
    id: String(option.id || index + 1), label: typeof option === "string" ? option : String(option.label),
    ...(option.description ? { description: String(option.description) } : {}),
  }));
}

export function response(options: QuestionOption[], answer: QuestionAnswer) {
  const values = answer.selected.map(id => options.find(option => option.id === id)!.label);
  if (answer.text) values.push(answer.text);
  return values;
}
