import type { ApprovalDecision, QuestionOption } from "@tenonade/protocol";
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
  const prompt = [tool.title, tool.command, tool.cwd,
    ...Array.from(decisions, ([decision, option]) =>
      `${decision}  ${option.name}${option.kind === "reject_always" ? "（记住拒绝）" : ""}`),
  ].filter(Boolean).join("\n");
  const reply = await callbacks.requestPermission({ tool, signal, prompt, options: [first, ...rest] });
  const selected = decisions.get(reply);
  if (signal.aborted || !selected) return cancelled;
  return { outcome: { outcome: "selected", optionId: selected.id } };
}

function options(schema: Fields): QuestionOption[] {
  if (schema.type === "boolean") return [{ id: "true", label: "是" }, { id: "false", label: "否" }];
  const values = schema.oneOf ?? schema.anyOf ?? schema.enum;
  if (!Array.isArray(values)) return [];
  return values.flatMap((choice, index) => {
    const id = string(choice?.const ?? choice);
    const name = Array.isArray(schema.enumNames) ? schema.enumNames[index] : undefined;
    return id ? [{ id, label: string(choice?.title ?? name) ?? id }] : [];
  });
}

// ACP 表单一次返回一个对象。agy 的 qN_other 是同题的自由文本字段。
export async function elicit(params: Fields, tool: RuntimeTool, callbacks: TurnCallbacks, signal: AbortSignal) {
  const properties = object(object(params.requestedSchema).properties);
  if (params.mode !== "form" || !Object.keys(properties).length) return { action: "decline" };
  const content: Fields = Object.create(null);
  for (const [key, value] of Object.entries(properties)) {
    if (/^q\d+_other$/.test(key) && Object.hasOwn(properties, key.slice(0, -6))) continue;
    signal.throwIfAborted();
    const field = object(value);
    const multiSelect = field.type === "array";
    const choices = options(multiSelect ? object(field.items) : field);
    const other = /^q\d+$/.test(key) && Object.hasOwn(properties, key + "_other");
    if (!choices.length && field.type !== "string") return { action: "decline" };
    const answer = await callbacks.askQuestion({
      tool, signal, prompt: string(field.title) ?? string(params.message) ?? key,
      options: choices, multiSelect, allowFreeText: other || !choices.length,
      secret: field.format === "password" || field.writeOnly === true,
    });
    if (answer.selected.length) content[key] = multiSelect ? answer.selected :
      field.type === "boolean" ? answer.selected[0] === "true" : answer.selected[0];
    if (answer.text) content[other ? key + "_other" : key] = answer.text;
  }
  return { action: "accept", content };
}
