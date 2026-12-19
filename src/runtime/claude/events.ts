import { randomUUID } from "node:crypto";
import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeEvent } from "../driver.js";

// v1 的工具详情和输出是可选文本，保留空间给 JSON 转义和 1 MiB 的事件帧。
function preview(text: string) {
  const limit = 128 * 1024;
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}

export class TurnOutput {
  // 同一个 Claude message.id 可以分多条 assistant 帧交付。每段正文独立收尾。
  private messageId = randomUUID();
  private text = "";
  private hasText = false;

  private final(text: string): RuntimeEvent {
    const { messageId } = this;
    this.messageId = randomUUID();
    this.hasText = true;
    this.text = "";
    return { type: "MessageFinal", role: "assistant", messageId, text };
  }

  *read(frame: SDKMessage): Generator<RuntimeEvent> {
    if (frame.type === "stream_event") {
      const { event } = frame;
      if (event.type === "content_block_delta" && event.delta.type === "text_delta" && event.delta.text) {
        const delta = event.delta.text;
        this.text += delta;
        yield { type: "TextDelta", messageId: this.messageId, delta };
      }
    } else if (frame.type === "assistant") {
      for (const block of frame.message.content) {
        if (block.type === "text" && block.text) yield this.final(block.text);
        if (block.type === "tool_use") {
          yield {
            type: "ToolStarted", toolCallId: block.id, name: block.name, input: preview(JSON.stringify(block.input)),
          };
        }
      }
    } else if (frame.type === "user" && Array.isArray(frame.message.content)) {
      for (const block of frame.message.content) {
        if (block.type !== "tool_result") continue;
        const output = typeof block.content === "string" ? block.content
          : block.content?.filter(item => item.type === "text").map(item => item.text).join("\n");
        yield {
          type: "ToolFinished", toolCallId: block.tool_use_id, success: !block.is_error,
          output: output && preview(output),
        };
      }
    } else if (frame.type === "result") {
      // 只有 result 的回复也要交付正文。有完整 assistant 帧时不要再复制一遍。
      const text = this.text || (!this.hasText && frame.subtype === "success" && frame.result);
      if (text) yield this.final(text);
      this.hasText = false;
      yield { type: "UsageUpdated", inputTokens: frame.usage.input_tokens, outputTokens: frame.usage.output_tokens };
    }
  }
}

export function endOfTurn(result: SDKResultMessage): Extract<RuntimeEvent, { type: "TurnEnded" }> {
  if (result.subtype !== "success" || result.is_error) {
    const reason = result.subtype === "success" ? result.result : result.errors.join("\n");
    const fallback = result.subtype === "success" ? "Claude returned an error" : result.subtype;
    return { type: "TurnEnded", status: "failed", reason: preview(reason || result.terminal_reason || fallback) };
  }
  return { type: "TurnEnded", status: "completed" };
}
