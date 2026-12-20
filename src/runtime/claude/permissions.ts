import type { CanUseTool, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalDecision } from "@tenonade/protocol";
import type { TurnCallbacks } from "../driver.js";
import { choices, response } from "../items.js";
import { claudeTool, exitPlan } from "./tools.js";

export async function withSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([run(), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function grant(options: Parameters<CanUseTool>[2]): PermissionUpdate[] | undefined {
  const updates = options.suggestions;
  if (!updates?.length || options.suppressAlwaysAllowRule || options.autoModeUnchecked) return;
  if (updates.every(update => update.destination === "session" && (
    (update.type === "addRules" && update.behavior === "allow" && update.rules.length) ||
    (update.type === "addDirectories" && update.directories.length) ||
    (update.type === "setMode" && update.mode === "acceptEdits")
  ))) return updates;
  const [update] = updates;
  if (updates.length === 1 && update?.type === "addRules" && update.behavior === "allow" &&
      update.rules.length === 1 && update.rules[0]?.toolName &&
      ["localSettings", "projectSettings", "userSettings"].includes(update.destination)) return updates;
}

export async function requestTool(
  callbacks: TurnCallbacks, signal: AbortSignal, [name, input, options]: Parameters<CanUseTool>,
  cwd: string, route?: string,
): Promise<PermissionResult> {
  const { toolUseID } = options;
  const tool = claudeTool(toolUseID, name, input, cwd);
  if (name === "AskUserQuestion") {
    const { questions } = input;
    if (!Array.isArray(questions) || !questions.length) throw new Error("Missing Claude questions");
    const answers = new Map<string, string>();
    for (const item of questions) {
      if (!item?.question || typeof item.question !== "string" || answers.has(item.question)) {
        throw new Error("Invalid Claude question");
      }
      const options = choices(item.options);
      const reply = await withSignal(signal, () => callbacks.askQuestion({
        tool, route, signal, prompt: item.question, options, multiSelect: Boolean(item.multiSelect),
        allowFreeText: !options.length || (item.allowFreeText ?? item.isOther ?? true),
        secret: Boolean(item.secret ?? item.isSecret),
      }));
      answers.set(item.question, response(options, reply).join(", "));
    }
    return { behavior: "allow", toolUseID, updatedInput: { ...input, answers: Object.fromEntries(answers) } };
  }

  // 批准计划不表示接受 CLI 建议的编辑权限或其他持久授权。
  const updates = name === "ExitPlanMode" ? undefined : grant(options);
  const scope = updates?.[0]?.destination;
  const extended = scope === "session" ? "allowSession" : "allowAlways";
  const decisions: [ApprovalDecision, ...ApprovalDecision[]] = ["allowOnce"];
  if (updates) decisions.push(extended);
  decisions.push("deny", "cancel");
  const prompt = [options.title, options.description, name, JSON.stringify(input),
    updates && `${extended} (${scope}): ${JSON.stringify(updates)}`].filter(Boolean).join("\n");
  const decision = await withSignal(signal, () => callbacks.requestPermission({
    tool, route, signal, prompt, mcpServerName: /^mcp__([^/]+?)__/.exec(name)?.[1], options: decisions, plan: exitPlan(tool),
  }));
  if (decision === "allowOnce") return { behavior: "allow", toolUseID, updatedInput: input };
  if (updates && decision === extended) {
    return { behavior: "allow", toolUseID, updatedInput: input, updatedPermissions: updates };
  }
  return { behavior: "deny", toolUseID, message: "User denied permission", ...(decision === "cancel" ? { interrupt: true } : {}) };
}
