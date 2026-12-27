import { createReadStream } from "node:fs";
import { glob } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ExternalSession, ExternalTurn, RuntimeItem } from "../driver.js";
import { stripUserContext } from "../external-text.js";
import { TurnOutput } from "./events.js";
import type { ClaudeSdk } from "./sdk.js";
import { textContent } from "./tools.js";

function userText(content: unknown) {
  const raw = textContent(content);
  if (!raw) return;
  const text = stripUserContext(raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, ""));
  if (!text || /^(?:<(?:local-command-|command-name>|command-message>|task-notification>|system-reminder>)|\[Request interrupted by user)/u.test(text)) return;
  return text;
}

export async function externalSessions(sdk: ClaudeSdk, cwd: string) {
  const sessions: ExternalSession[] = [];
  for (const info of await sdk.listSessions({ dir: cwd, includeWorktrees: false, includeProgrammatic: false })) {
    const firstPrompt = userText(info.firstPrompt) || userText(info.summary);
    if (!info.cwd || !firstPrompt || info.customTitle === "Tenon Assist") continue;
    sessions.push({ nativeSessionId: info.sessionId, cwd: info.cwd, updatedAt: info.lastModified,
      customTitle: info.customTitle, firstPrompt });
  }
  return sessions;
}

async function sessionFile(id: string) {
  if (!/^[\w-]+$/u.test(id)) throw new Error("Invalid Claude session ID");
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  for await (const file of glob("*/" + id + ".jsonl", { cwd: projects, withFileTypes: true })) {
    if (file.isFile()) return join(file.parentPath, file.name);
  }
  throw new Error("Claude session file not found");
}

type HistoryFrame = Extract<SDKMessage, { type: "user" | "assistant" } | { subtype: "compact_boundary" }> & { timestamp: string };

// SDK 回读只保留最后一次压缩后的链，压缩点的父指针也可能已断开。
async function* history(id: string, signal: AbortSignal): AsyncGenerator<HistoryFrame> {
  const seen = new Set<string>();
  const source = createReadStream(await sessionFile(id), { signal });
  try {
    for await (const line of createInterface({ input: source, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { throw new Error("Invalid Claude session record"); }
      const boundary = row.type === "system" && row.subtype === "compact_boundary";
      if (!boundary && row.type !== "user" && row.type !== "assistant") continue;
      if (row.isSidechain || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly ||
          row.isSynthetic || row.queueTranscriptOnly || row.parentToolUseId || row.parentAgentId) continue;
      if (row.uuid && seen.has(row.uuid)) continue;
      if (row.uuid) seen.add(row.uuid);
      if (boundary) {
        row.compact_metadata = { pre_tokens: row.compactMetadata?.preTokens, post_tokens: row.compactMetadata?.postTokens };
      } else if (row.type === "user") {
        row.tool_use_result = row.toolUseResult;
      }
      yield row;
    }
  } finally {
    source.destroy();
  }
}

export async function externalTurns(sdk: ClaudeSdk, cwd: string, id: string, signal: AbortSignal) {
  const output = new TurnOutput(sdk, id, cwd);
  const turns: ExternalTurn[] = [];
  const items = new Map<string, RuntimeItem>();
  let turn: ExternalTurn | undefined;
  for await (const frame of history(id, signal)) {
    const at = Date.parse(frame.timestamp);
    if (frame.type === "user" && (!frame.origin || frame.origin.kind === "human")) {
      const text = userText(frame.message.content);
      if (text) {
        turn = { text, startedAt: at, endedAt: at, status: "cancelled", items: [] };
        turns.push(turn);
      }
    }
    if (!turn) continue;
    if (frame.type === "assistant" && !Array.isArray(frame.message.content)) continue;
    for (const event of output.read(frame, true)) {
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
      if (item.type !== "compaction") turn.status = item.type === "agentMessage" ? "completed" : "cancelled";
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
