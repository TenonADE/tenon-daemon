import type { ApprovalDecision } from "@tenonade/protocol";
import type { RuntimeTool, TurnCallbacks } from "../driver.js";
import { object, string, type Fields } from "../stdio.js";

type Choice = { id: string; name: string; kind: string };

export function offered(options: unknown) {
  const choices = new Map<ApprovalDecision, Choice>();
  const ambiguous = new Set<ApprovalDecision>();
  for (const option of Array.isArray(options) ? options : []) {
    const id = string(option?.optionId);
    if (!id) continue;
    const kind = option.kind;
    const name = string(option.name) ?? id;
    let decision: ApprovalDecision;
    if (kind === "allow_once") decision = "allowOnce";
    else if (kind === "allow_always") decision = /\bthis session\b/i.test(name) || /^allow[-_]session$/i.test(id)
      ? "allowSession" : "allowAlways";
    else if (kind === "reject_once" || kind === "reject_always") decision = "deny";
    else continue;
    // v2 只提供一种拒绝。两种同时出现时绝不把本次拒绝升级成持久规则。
    const old = choices.get(decision);
    if (old && old.kind !== kind) {
      if (kind === "reject_always") continue;
    } else if (old && old.id !== id) ambiguous.add(decision);
    choices.set(decision, { id, name, kind });
  }
  for (const decision of ambiguous) choices.delete(decision);
  return choices;
}

export const cancelled = { outcome: { outcome: "cancelled" } };

export async function approve(params: Fields, tool: RuntimeTool, callbacks: TurnCallbacks, signal: AbortSignal) {
  const decisions = offered(params.options);
  const [first, ...rest] = decisions.keys();
  if (!first) return cancelled;
  const prompt = [tool.title === tool.command ? "Run command" : tool.title,
    ...Array.from(decisions, ([decision, option]) =>
      `${decision}  ${option.name}${option.kind === "reject_always" ? " (remember denial)" : ""}`),
  ].filter(Boolean).join("\n");
  const mcpServerName = string(params.serverName ?? object(params.toolCall).serverName);
  const reply = await callbacks.requestPermission({ tool, signal, prompt, mcpServerName, options: [first, ...rest] });
  const selected = decisions.get(reply);
  if (signal.aborted || !selected) return cancelled;
  return { outcome: { outcome: "selected", optionId: selected.id } };
}
