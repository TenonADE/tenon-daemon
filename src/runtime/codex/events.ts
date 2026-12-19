import type { RuntimeEvent, TurnCallbacks } from "../driver.js";
import { fields, idOf, type Fields } from "./rpc.js";

// 工具输出可能包含大文件和 base64。给 v1 的 1 MiB 帧留足 JSON 转义和信封空间。
export function preview(value: unknown) {
  if (value == null) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 128_000 ? text.slice(0, 128_000) + "\n…[truncated]" : text;
}

export function itemEvent(item: Fields, started: boolean): RuntimeEvent | undefined {
  const id = idOf(item.id);
  if (item.type === "agentMessage" && !started && typeof item.text === "string") {
    return { type: "MessageFinal", messageId: id, role: "assistant", text: item.text };
  }

  const begin = (name: string, input: unknown): RuntimeEvent => ({
    type: "ToolStarted", toolCallId: id, name, input: preview(input),
  });
  const finish = (output: unknown, ok = true): RuntimeEvent => ({
    type: "ToolFinished", toolCallId: id, success: item.status === "completed" && ok, output: preview(output),
  });
  switch (item.type) {
    case "commandExecution":
      return started ? begin("exec_command", item.command)
        : finish(item.aggregatedOutput, item.exitCode == null || item.exitCode === 0);
    case "fileChange":
      return started ? begin("apply_patch", item.changes) : finish(item.changes);
    case "mcpToolCall":
      return started ? begin(`mcp__${item.server}__${item.tool}`, item.arguments)
        : finish(item.error ?? item.result, !item.error);
  }
}

export function usageEvent(params: Fields): RuntimeEvent {
  const { inputTokens, outputTokens } = fields(fields(params.tokenUsage).total);
  if (typeof inputTokens !== "number" || typeof outputTokens !== "number") {
    throw new Error("Invalid Codex token usage");
  }
  return { type: "UsageUpdated", inputTokens, outputTokens };
}

export function turnEnded(turn: Fields): Extract<RuntimeEvent, { type: "TurnEnded" }> {
  if (turn.status === "completed") return { type: "TurnEnded", status: "completed" };
  if (turn.status === "interrupted") return { type: "TurnEnded", status: "cancelled" };
  const reason = turn.error && fields(turn.error).message;
  return { type: "TurnEnded", status: "failed", reason: String(reason || "Codex turn failed") };
}

function approvalPrompt(p: Fields, patch: boolean, changes?: string) {
  const action = patch ? "apply_patch" : p.kind ?? "command";
  return [
    action, typeof p.command === "string" && p.command.replaceAll("\n", "\\n"), p.cwd && `cwd: ${p.cwd}`,
    patch && changes, p.grantRoot && `grantRoot: ${p.grantRoot}`,
    p.networkApprovalContext && JSON.stringify(p.networkApprovalContext),
    p.additionalPermissions && JSON.stringify(p.additionalPermissions),
    p.reason,
  ].filter(Boolean).join("\n");
}

export async function answer(
  method: string, params: Fields, callbacks: TurnCallbacks, changes?: string,
): Promise<Fields> {
  callbacks.signal.throwIfAborted();
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval": {
      const choice = await callbacks.requestPermission({
        toolCallId: idOf(params.itemId),
        prompt: approvalPrompt(params, method === "item/fileChange/requestApproval", changes),
      });
      return { decision: choice === "allow" ? "accept" : "decline" };
    }
    case "item/tool/requestUserInput": {
      if (!Array.isArray(params.questions)) throw new Error("Invalid Codex questions");
      const answers: Fields = Object.create(null);
      for (const question of params.questions) {
        callbacks.signal.throwIfAborted();
        const q = fields(question);
        // v1 的回答会明文记入会话日志，不能承接密文输入。
        if (q.isSecret) throw new Error("Secret questions are unsupported");
        const options = Array.isArray(q.options) ? q.options.map(option => String(fields(option).label)) : undefined;
        const text = await callbacks.askQuestion({ prompt: String(q.question), options });
        answers[idOf(q.id)] = { answers: [text] };
      }
      return { answers };
    }
    default: throw new Error(`Unsupported Codex request: ${method}`);
  }
}
