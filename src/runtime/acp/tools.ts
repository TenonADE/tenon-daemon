import { diffLines } from "diff";
import type { DiffContent, ItemStatus, ToolKind } from "@tenonade/protocol";
import { fileDiff } from "../diff.js";
import { blocks, tool } from "../items.js";
import type { RuntimeTool } from "../driver.js";
import { object, string, type Fields } from "../stdio.js";

const kinds = new Set<ToolKind>([
  "read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other",
]);

export function status(value: unknown, fallback: ItemStatus): ItemStatus {
  if (value === "in_progress") return "running";
  if (value === "pending" || value === "completed" || value === "failed" || value === "cancelled") return value;
  return fallback;
}

// ACP diff 是整份文件，只有变更行参与计数。超大编辑限制比较量，避免占满 daemon 事件循环。
function diff(path: string, oldText: string, newText: string): DiffContent {
  if (!oldText || !newText) return fileDiff(path, oldText, newText);
  const content: DiffContent = { type: "diff", path, oldText, newText, additions: 0, deletions: 0, hunks: [], truncated: false };
  const changes = diffLines(oldText, newText, { maxEditLength: 4096, timeout: 100 });
  if (!changes) return { ...content, truncated: true };
  let oldStart = 1, newStart = 1;
  let hunk: DiffContent["hunks"][number] | undefined;
  for (const part of changes) {
    if (!part.added && !part.removed) {
      oldStart += part.count;
      newStart += part.count;
      hunk = undefined;
      continue;
    }
    if (!hunk) {
      hunk = { oldStart, newStart, oldText: "", newText: "" };
      content.hunks.push(hunk);
    }
    if (part.added) {
      hunk.newText += part.value;
      content.additions += part.count;
      newStart += part.count;
    } else {
      hunk.oldText += part.value;
      content.deletions += part.count;
      oldStart += part.count;
    }
  }
  return content;
}

function text(value: unknown) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return;
  // Grok 的 Bash 返回整个输出的 UTF-8 字节数组，不能把每个字节当作独立的字符串。
  if (value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return Buffer.from(value).toString("utf8");
  if (value.every(row => typeof row === "string" || typeof row?.text === "string")) {
    return value.map(row => typeof row === "string" ? row : row.text).join("");
  }
}

export function acpTool(id: string, update: Fields, before?: RuntimeTool): RuntimeTool {
  const meta = object(object(update._meta)["x.ai/tool"]);
  const input = update.rawInput === undefined ? before?.rawInput : update.rawInput;
  const args = object(input);
  const result = object(update.rawOutput);
  const content = Array.isArray(update.content) ? update.content : undefined;
  const terminal = content?.find(block => block?.type === "terminal");
  const kind = (update.kind ?? meta.kind ?? (terminal ? "execute" : before?.kind)) as ToolKind;
  const title = string(update.title) ?? before?.title ?? string(update.name) ?? string(meta.name) ?? id;
  const item = tool(id, kinds.has(kind) ? kind : "other", title, input,
    status(update.status, before?.status ?? "pending"));
  item.locations = Array.isArray(update.locations) ? update.locations.flatMap(location => {
    const path = string(location?.path);
    const line = location?.line;
    return path ? [{ path, ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}) }] : [];
  }) : before?.locations ?? [];
  if (!content) item.content = before?.content ?? [];
  const output: string[] = [];
  for (const block of content ?? []) {
    if (block?.type === "diff" && string(block.path) && typeof block.newText === "string") {
      item.content.push(diff(block.path, string(block.oldText) ?? "", block.newText));
    } else if (block?.type === "terminal") {
      const chunk = text(block.output ?? block.text);
      if (chunk !== undefined) output.push(chunk);
    } else if (block?.type === "content") {
      const data = block.content;
      if (item.kind === "execute" && data?.type === "text" && typeof data.text === "string") output.push(data.text);
      else item.content.push(...blocks([data]));
    }
  }
  if (item.kind === "execute") {
    const command = args.command ?? args.CommandLine ?? result.command ?? terminal?.command;
    item.command = string(Array.isArray(command) ? command.join(" ") : command) ?? string(input) ?? before?.command ?? title;
    item.cwd = string(args.cwd ?? args.Cwd ?? result.current_dir ?? terminal?.cwd) ?? before?.cwd;
    const code = result.exitCode ?? result.exit_code ?? terminal?.exitCode ?? before?.exitCode;
    if (Number.isSafeInteger(code)) item.exitCode = code;
    const raw = text(update.rawOutput) ?? text(result.output) ?? text(result.stdout);
    item.output = raw !== undefined ? raw + (text(result.stderr) ?? "") : output.length ? output.join("") : before?.output ?? "";
  } else if (!content && typeof update.rawOutput === "string") {
    item.content = blocks(update.rawOutput);
  }
  return item;
}
