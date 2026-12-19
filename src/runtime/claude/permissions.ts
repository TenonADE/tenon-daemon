import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import type { TurnCallbacks } from "../driver.js";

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

export async function requestTool(
  callbacks: TurnCallbacks, signal: AbortSignal, [name, input, options]: Parameters<CanUseTool>,
): Promise<PermissionResult> {
  const { toolUseID } = options;
  if (name === "AskUserQuestion") {
    const { questions } = input;
    if (!Array.isArray(questions) || !questions.length) throw new Error("Missing Claude questions");
    // Claude 用完整题面做键，Tenon v1 每次只收一个字符串。
    const answers = new Map<string, string>();
    for (const item of questions) {
      if (!item?.question || typeof item.question !== "string" || answers.has(item.question)) {
        throw new Error("Invalid Claude question");
      }
      const labels = item.options?.map((option: { label: string }) => option.label);
      const prompt = item.multiSelect ? `${item.question}（可多选，用逗号分隔）` : item.question;
      const reply = await withSignal(signal, () => callbacks.askQuestion({ prompt, options: labels }));
      answers.set(item.question, reply);
    }
    return { behavior: "allow", toolUseID, updatedInput: { ...input, answers: Object.fromEntries(answers) } };
  }

  const prompt = [options.title, options.description, name, JSON.stringify(input)].filter(Boolean).join("\n");
  const decision = await withSignal(signal, () => callbacks.requestPermission({ toolCallId: toolUseID, prompt }));
  return decision === "allow"
    ? { behavior: "allow", toolUseID, updatedInput: input }
    : { behavior: "deny", toolUseID, message: "User denied permission" };
}
