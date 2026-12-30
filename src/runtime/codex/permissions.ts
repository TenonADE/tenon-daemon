import type { ApprovalDecision, ApprovalGrant } from "@tenonade/protocol";
import { toolDiffs } from "../diff.js";
import type { RuntimeTool, TurnCallbacks } from "../driver.js";
import { choices, response } from "../items.js";
import { fields, idOf, type Fields } from "./rpc.js";

const once = new Map<string, ApprovalDecision>([
  ["accept", "allowOnce"], ["acceptForSession", "allowSession"], ["decline", "deny"],
]);

// 人工复核只能做一次性决定。持久规则必须能唯一定位，不能将多个授权提议合并成一个按钮。
export function offered(params: Fields, patch: boolean) {
  const human = params.kind === "humanCommand";
  const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : undefined;
  const decisions = new Map<ApprovalDecision, unknown>();
  const proposals = new Map<string, Fields>();
  function propose(value: unknown) {
    if (!value || typeof value !== "object") return;
    const row = fields(value);
    if (row.acceptWithExecpolicyAmendment) {
      const args = fields(row.acceptWithExecpolicyAmendment).execpolicy_amendment;
      if (Array.isArray(args) && args.length && args.every(arg => typeof arg === "string" && arg)) {
        proposals.set(JSON.stringify(args), row);
      }
    }
    if (row.applyNetworkPolicyAmendment) {
      const rule = fields(fields(row.applyNetworkPolicyAmendment).network_policy_amendment);
      if (rule.action === "allow" && typeof rule.host === "string" && rule.host) proposals.set(rule.host, row);
    }
  }
  // 有的审批不给 decline，只给 cancel，这时用它拒绝。
  const refusal = available?.includes("cancel") && !available.includes("decline") ? "cancel" : "decline";
  for (const value of available ?? [...once.keys()]) {
    const decision = value === refusal ? "deny" : typeof value === "string" && once.get(value);
    if (decision && (!human || decision !== "allowSession")) decisions.set(decision, value);
    if (!human && !patch) propose(value);
  }
  if (!patch && !human) {
    const candidates = [...proposals.keys()];
    if (params.proposedExecpolicyAmendment) propose({
      acceptWithExecpolicyAmendment: { execpolicy_amendment: params.proposedExecpolicyAmendment },
    });
    if (Array.isArray(params.proposedNetworkPolicyAmendments)) {
      for (const rule of params.proposedNetworkPolicyAmendments) {
        propose({ applyNetworkPolicyAmendment: { network_policy_amendment: rule } });
      }
    }
    if (proposals.size === 1 && (!available || candidates.length === 1)) {
      decisions.set("allowAlways", proposals.values().next().value);
    }
  }
  return decisions;
}

// Codex 只给出规则，没有说明保存位置，不填 scope。
function grant(proposal: unknown): ApprovalGrant | undefined {
  if (!proposal) return;
  const { acceptWithExecpolicyAmendment: command, applyNetworkPolicyAmendment: network } = fields(proposal);
  return { decision: "allowAlways", rules: [command
    ? { type: "commandPrefix", value: (fields(command).execpolicy_amendment as string[])
      .map(arg => /^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg)).join(" ") }
    : { type: "host", value: String(fields(fields(network).network_policy_amendment).host) }] };
}

export async function approve(
  method: string, params: Fields, tool: RuntimeTool, callbacks: TurnCallbacks, signal: AbortSignal, route?: string, remote = false,
) {
  const patch = method === "item/fileChange/requestApproval";
  const proposals = offered(params, patch);
  // 原生持久授权会写进 B 的隔离目录，无法成为 A 的规则。
  if (remote) proposals.delete("allowAlways");
  const [first, ...rest] = proposals.keys();
  if (!first) throw new Error("No supported approval decisions");
  const diffs = patch ? toolDiffs(tool) : undefined;
  const prompt = [
    params.reason || (patch ? "Apply changes" : params.kind ?? "Run command"),
    params.command !== tool.command && params.command,
    params.cwd !== tool.cwd && params.cwd && `cwd: ${params.cwd}`, patch && !diffs && JSON.stringify(tool.rawInput),
    params.grantRoot && `grantRoot: ${params.grantRoot}`, params.networkApprovalContext && JSON.stringify(params.networkApprovalContext),
    params.additionalPermissions && JSON.stringify(params.additionalPermissions),
    proposals.has("allowSession") && "allowSession applies only to this native session",
  ].filter(Boolean).join("\n");
  const choice = await callbacks.requestPermission({ route, signal, tool, prompt, options: [first, ...rest],
    grant: grant(proposals.get("allowAlways")) });
  if (!proposals.has(choice)) throw new Error("Invalid Codex decision");
  return { decision: proposals.get(choice) };
}

export async function requestPermissions(
  params: Fields, tool: RuntimeTool, callbacks: TurnCallbacks, signal: AbortSignal, route?: string,
) {
  const permissions = fields(params.permissions);
  const prompt = [params.reason, params.cwd && "cwd: " + params.cwd, JSON.stringify(permissions),
    "allowOnce applies to this turn. allowSession lasts until the session ends."].filter(Boolean).join("\n");
  const decision = await callbacks.requestPermission({
    tool, signal, route, prompt, mcpServerName: typeof params.serverName === "string" ? params.serverName : "codex",
    options: ["allowOnce", "allowSession", "deny"],
  });
  return { permissions: decision === "deny" ? {} : permissions, scope: decision === "allowSession" ? "session" : "turn" };
}

export async function ask(
  questions: unknown, tool: RuntimeTool, callbacks: TurnCallbacks, signal: AbortSignal, route?: string, nonBlocking = false,
) {
  if (!Array.isArray(questions) || !questions.length) throw new Error("Missing Codex questions");
  const answers: Record<string, { answers: string[] }> = Object.create(null);
  for (const [index, value] of questions.entries()) {
    signal.throwIfAborted();
    const q = fields(value);
    const id = nonBlocking ? String(index) : idOf(q.id);
    if (answers[id]) throw new Error("Duplicate Codex question");
    const options = choices(q.options);
    const reply = await callbacks.askQuestion({
      answerDelivery: nonBlocking ? index === questions.length - 1 ? "steer" : "collect" : undefined,
      route, signal, tool, canSkip: true, prompt: idOf(nonBlocking ? q.title : q.question), options,
      multiSelect: q.multiSelect === true, allowFreeText: nonBlocking || q.isOther === true || !options.length, secret: q.isSecret === true,
    });
    if ("type" in reply) return nonBlocking ? { answers, skip: reply } : { answers };
    answers[id] = { answers: response(options, reply) };
  }
  return { answers };
}
