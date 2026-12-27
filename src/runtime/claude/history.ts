import type { SDKMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ExternalSession, ExternalTurn, RuntimeItem } from "../driver.js";
import { TurnOutput } from "./events.js";
import type { ClaudeSdk } from "./sdk.js";
import { object, textContent } from "./tools.js";

function userText(content: unknown) {
  const text = textContent(content)?.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, "").trim();
  if (!text || /^(?:<(?:local-command-|command-name>|task-notification>|system-reminder>)|\[Request interrupted by user)/u.test(text)) return;
  return text;
}

export async function externalSessions(sdk: ClaudeSdk, cwd: string) {
  const sessions: ExternalSession[] = [];
  for (const info of await sdk.listSessions({ dir: cwd, includeWorktrees: false, includeProgrammatic: false })) {
    const firstPrompt = userText(info.firstPrompt);
    if (!info.cwd || !firstPrompt || info.customTitle === "Tenon Assist") continue;
    sessions.push({ nativeSessionId: info.sessionId, cwd: info.cwd, updatedAt: info.lastModified,
      customTitle: info.customTitle, firstPrompt });
  }
  return sessions;
}

export function externalTurns(sdk: ClaudeSdk, cwd: string, id: string, messages: SessionMessage[]) {
  const output = new TurnOutput(sdk, id, cwd);
  const turns: ExternalTurn[] = [];
  const items = new Map<string, RuntimeItem>();
  let turn: ExternalTurn | undefined;
  for (const frame of messages) {
    if (frame.parent_tool_use_id || frame.parent_agent_id || frame.type === "system") continue;
    // SDK 的 SessionMessage 类型暂未声明回读时附带的时间和来源。
    const meta = object(frame);
    const content = object(frame.message).content;
    const at = Date.parse(String(meta.timestamp));
    if (frame.type === "user" && !meta.is_meta && !meta.isMeta && !meta.isCompactSummary &&
        !meta.isSynthetic && !meta.queueTranscriptOnly && (!meta.origin || object(meta.origin).kind === "human")) {
      const text = userText(content);
      if (text) {
        turn = { text, startedAt: at, endedAt: at, status: "cancelled", items: [] };
        turns.push(turn);
      }
    }
    if (!turn) continue;
    if (frame.type === "assistant" && !Array.isArray(content)) continue;
    for (const event of output.read(frame as SDKMessage, true)) {
      if (event.type !== "ItemAdded" && event.type !== "ItemUpdated") continue;
      const item = event.item;
      const current = items.get(item.id);
      if (current) Object.assign(current, item, { endedAt: at });
      else {
        item.startedAt = at;
        items.set(item.id, item);
        turn.items.push(item);
      }
      turn.endedAt = at;
      turn.status = item.type === "agentMessage" ? "completed" : "cancelled";
    }
  }
  for (const { items, endedAt } of turns) {
    for (const item of items) {
      if (item.status === "running" || item.status === "pending") {
        item.status = "cancelled";
        item.endedAt = endedAt;
      }
    }
  }
  return turns;
}
