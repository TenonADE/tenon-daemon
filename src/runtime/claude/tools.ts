import type { JsonValue, PlanStep, ToolContent } from "@tenonade/protocol";
import { fileDiff, patchDiff, type Patch } from "../diff.js";
import type { Approval, RuntimeTool } from "../driver.js";
import { blocks, resource, tool, toolKind } from "../items.js";

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function claudeTool(id: string, name: string, input: unknown, cwd: string): RuntimeTool {
  const args = object(input);
  const item = tool(id, toolKind(name), name, input);
  const path = args.file_path ?? args.path ?? args.notebook_path;
  if (typeof path === "string" && path) {
    const line = Number(args.offset ?? args.line);
    item.locations = [{ path, ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}) }];
  }
  if ((name === "Bash" || name === "PowerShell") && typeof args.command === "string" && args.command) {
    Object.assign(item, { kind: "execute", command: args.command, cwd: args.cwd || cwd, output: "" });
  }
  if (name === "AskUserQuestion") item.rawInput = { questions: args.questions as JsonValue };
  return item;
}

export function exitPlan(tool: RuntimeTool): Approval["plan"] {
  const { plan } = object(tool.rawInput);
  if (tool.title !== "ExitPlanMode" || typeof plan !== "string" || !plan) return;
  return { type: "plan", id: tool.id + ":plan", parentItemId: tool.id, text: plan, steps: [], status: "completed" };
}

export function todoSteps(input: unknown): PlanStep[] {
  const { todos } = object(input);
  if (!Array.isArray(todos)) return [];
  return todos.filter(todo => todo?.content).map(todo => ({
    text: todo.content, status: todo.status === "in_progress" ? "running" :
      todo.status === "completed" ? "completed" : "pending",
  }));
}

function editContent(call: RuntimeTool, raw: Record<string, unknown>): ToolContent[] {
  const path = String(raw.filePath ?? call.locations[0]?.path ?? "");
  if (raw.diff) return [raw.diff as ToolContent];
  if (!path) return [];
  if (Array.isArray(raw.structuredPatch) && raw.structuredPatch.length) {
    return [patchDiff(path, raw.structuredPatch as Patch[])];
  }
  const input = object(call.rawInput);
  const text = raw.content ?? input.content;
  if (call.title === "Write" && typeof text === "string" && (raw.type === "create" || typeof raw.originalFile === "string")) {
    return [fileDiff(path, String(raw.originalFile ?? ""), text)];
  }
  return [];
}

export function textContent(content: unknown) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts = content.filter(block => block?.type === "text").map(block => block.text);
    if (texts.length) return texts.join("\n");
  }
}

export function finishTool(call: RuntimeTool, content: unknown, rawResult: unknown, failed: boolean): RuntimeTool {
  const raw = object(rawResult);
  const result: RuntimeTool = { ...call, status: failed ? "failed" : "completed" };
  // 交互内容只走 question。SDK 的 tool_result 会包含 answers 的逐字回显。
  if (call.title === "AskUserQuestion") return result;
  if (call.kind === "execute") {
    result.output = typeof raw.stdout === "string" ? raw.stdout + String(raw.stderr ?? "") : textContent(content) ?? "";
    const code = raw.exitCode ?? raw.exit_code;
    if (typeof code === "number" && Number.isSafeInteger(code)) result.exitCode = code;
    if (raw.interrupted) result.status = "cancelled";
    result.content = blocks(content).filter(block => block.type === "ref");
  } else {
    const diff = call.kind === "edit" && !failed ? editContent(call, raw) : [];
    result.content = diff.length ? diff : blocks(content);
    if (diff.length) result.locations = diff.flatMap(block => block.type === "diff"
      ? block.hunks.map(hunk => ({ path: block.path, line: hunk.newStart })) : []);
  }
  if (Array.isArray(raw.resourceLinks)) {
    for (const link of raw.resourceLinks) result.content.push(...resource(link.uri, link.mimeType, link.name));
  }
  return result;
}
