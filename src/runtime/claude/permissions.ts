import type { CanUseTool, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalDecision, ApprovalGrant, ApprovalRule } from "@tenonade/protocol";
import type { TurnCallbacks } from "../driver.js";
import { choices, response } from "../items.js";
import { pendingDiff } from "./pending-diff.js";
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

function suggested(options: Parameters<CanUseTool>[2]): PermissionUpdate[] | undefined {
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

function approvalRule({ toolName, ruleContent }: { toolName: string; ruleContent?: string }): ApprovalRule {
  if (!ruleContent) return { type: "tool", value: toolName };
  if (toolName === "Bash") {
    const prefix = /^([^*]*[^*:\s])(?::| )\*$/.exec(ruleContent)?.[1];
    if (prefix) return { type: "commandPrefix", value: prefix };
    if (!ruleContent.includes("*")) return { type: "command", value: ruleContent };
  }
  const host = toolName === "WebFetch" && /^domain:(.+)$/.exec(ruleContent)?.[1];
  return host ? { type: "host", value: host } : { type: "tool", value: `${toolName}(${ruleContent})` };
}

const scopes: Partial<Record<PermissionUpdate["destination"], ApprovalGrant["scope"]>> = {
  session: "session", localSettings: "project", projectSettings: "project", userSettings: "user",
};

function describeGrant(updates: PermissionUpdate[], decision: ApprovalGrant["decision"]): ApprovalGrant {
  const directories = updates.flatMap(update => update.type === "addDirectories" ? update.directories : []);
  return {
    decision, scope: scopes[updates[0]!.destination],
    rules: updates.flatMap(update => update.type === "addRules" ? update.rules.map(approvalRule) : []),
    ...(directories.length && { directories }),
    ...(updates.some(update => update.type === "setMode") && { acceptEdits: true }),
  };
}

export async function requestTool(
  callbacks: TurnCallbacks, signal: AbortSignal, [name, input, options]: Parameters<CanUseTool>,
  cwd: string, route?: string, preview?: Parameters<typeof pendingDiff>[3],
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
        secret: Boolean(item.secret ?? item.isSecret), canSkip: true,
      }));
      if ("type" in reply) {
        if (answers.size) break;
        return { behavior: "deny", toolUseID, message: "The user skipped this question. No option was selected." };
      }
      answers.set(item.question, response(options, reply).join(", "));
    }
    return { behavior: "allow", toolUseID, updatedInput: { ...input, answers: Object.fromEntries(answers) } };
  }

  // 批准计划不表示接受 CLI 建议的编辑权限或其他持久授权。
  const updates = name === "ExitPlanMode" ? undefined : suggested(options);
  const extended = updates?.[0]?.destination === "session" ? "allowSession" : "allowAlways";
  const decisions: [ApprovalDecision, ...ApprovalDecision[]] = ["allowOnce"];
  if (updates) decisions.push(extended);
  decisions.push("deny");
  const diff = await withSignal(signal, () => pendingDiff(name, input, cwd, preview));
  const plan = exitPlan(tool);
  const description = typeof input.description === "string" && input.description.trim().split("\n")[0];
  const summary = description || options.description?.trim() || options.displayName || (tool.command ? "Run command" : name);
  // 命令、文件位置、改动和计划单独展示。没有对应展示的参数仍须让用户看到。
  const details = { ...input };
  for (const key of ["file_path", "path", "notebook_path"]) {
    if (details[key] === tool.locations[0]?.path) delete details[key];
  }
  const prompt = [summary, tool.command && input.dangerouslyDisableSandbox && "Run outside the sandbox",
    !tool.command && !diff && !plan && Object.keys(details).length && JSON.stringify(details)].filter(Boolean).join("\n");
  const decision = await withSignal(signal, () => callbacks.requestPermission({
    tool, route, signal, prompt, mcpServerName: /^mcp__([^/]+?)__/.exec(name)?.[1], options: decisions, plan,
    diffs: diff && [diff], grant: updates && describeGrant(updates, extended),
  }));
  if (decision === "allowOnce") return { behavior: "allow", toolUseID, updatedInput: input };
  if (updates && decision === extended) {
    return { behavior: "allow", toolUseID, updatedInput: input, updatedPermissions: updates };
  }
  return { behavior: "deny", toolUseID, message: "User denied permission" };
}
