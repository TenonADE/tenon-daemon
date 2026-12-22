import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { AssistInput, AssistResult } from "../driver.js";
import { turnError } from "../failure.js";
import { object, string, untilAbort } from "../stdio.js";
import { AppServer } from "./rpc.js";

// 单独的 app-server 和临时线程，不借用主会话的工具、上下文或缓存。
export async function generateAssist(child: ChildProcessWithoutNullStreams, { model, instructions, data, cwd, signal }: AssistInput): Promise<AssistResult> {
  const result = Promise.withResolvers<AssistResult>();
  let threadId: string | undefined;
  let text: string | undefined;
  const server = new AppServer(child, ({ method, params, id }) => {
    if (id !== undefined) {
      server.reject(id, "Tools are disabled");
      result.resolve({ kind: "isolation_failed" });
      return;
    }
    if (!threadId || params.threadId !== threadId) return;
    const item = object(params.item);
    if (method === "item/completed" && item.type === "agentMessage" && item.phase !== "commentary") text = string(item.text);
    const turn = object(params.turn);
    if ((method === "error" && params.willRetry === false) || (method === "turn/completed" && turn.status !== "completed")) {
      const error = object(params.error ?? turn.error);
      result.resolve(turnError(string(error.message) ?? "", error));
    } else if (method === "turn/completed") result.resolve(text);
  }, () => result.resolve({ kind: "transport" }));
  try {
    await untilAbort(server.ready, signal);
    const started = await untilAbort(server.request("thread/start", {
      cwd, model, ephemeral: true, isolatedDynamicTools: true, dynamicTools: [], environments: [],
      sandbox: "read-only", approvalPolicy: "never", baseInstructions: instructions,
      // 独立调用已经选好模型，不再为这个临时线程联网拉取模型目录。
      config: { "features.api_key_model_discovery": false },
      developerInstructions: "", allowProviderModelFallback: false,
    }), signal);
    const thread = object(started.thread);
    // 旧版本可能忽略新字段。没有明确确认隔离时绝不发送用户片段。
    threadId = string(thread.id);
    if (!threadId || started.isolatedDynamicTools !== true || thread.ephemeral !== true || started.model !== model) {
      return { kind: "isolation_failed" };
    }
    // 独立调用使用低推理档，避免超时。
    await untilAbort(server.request("turn/start", { threadId, effort: "low", input: [{ type: "text", text: data, text_elements: [] }] }), signal);
    return await untilAbort(result.promise, signal);
  } finally {
    await server.close();
  }
}
