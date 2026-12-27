import { open } from "node:fs/promises";
import type { ExternalSession, ExternalTurn } from "../driver.js";
import { object, string, untilAbort, type Fields, type Stdio } from "../stdio.js";
import { AcpItems } from "./events.js";

export type SessionLog = {
  path(cwd: string, id: string): Promise<string | undefined>;
} & ({ kind: "prompts"; text(row: Fields): string | undefined } | { kind: "updates" });

function userText(text: string) {
  return text.replace(/^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>[\s\S]*$/u, "$1")
    .replace(/<(tenon-event|system-reminder|environment_context|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)\b[^>]*>[\s\S]*?<\/\1>/gu, "")
    .replace(/^\[Attached: .*\]$/gmu, "").trim();
}

function userChunk(update: Fields) {
  const meta = object(update._meta);
  if (meta.hideFromScrollback || meta.syntheticPrompt) return;
  const content = object(update.content);
  if (content.type === "text") return string(content.text);
}

async function* records(path: string | undefined, signal: AbortSignal) {
  if (!path) return;
  const file = await open(path, "r").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return;
  try {
    for await (const line of file.readLines({ signal })) yield JSON.parse(line) as Fields;
  } finally { await file.close(); }
}

interface ReplayTurn {
  turn: ExternalTurn;
  items: AcpItems;
  times: Map<string, { startedAt: number; endedAt: number }>;
}

export class AcpReplay {
  private readonly turns: ReplayTurn[] = [];
  private readonly tools = new Map<string, ReplayTurn>();
  private input?: { id: unknown; text: string; at: number };

  constructor(private updatedAt: number, private toolMeta?: string, private preview = false) {}

  get previewReady() { return this.preview && this.turns.length > 0; }

  private flush() {
    if (!this.input) return;
    const { text, at } = this.input;
    this.input = undefined;
    const prompt = userText(text);
    if (!prompt) return;
    const turn: ExternalTurn = { text: prompt, startedAt: at, endedAt: at, status: "completed", items: [] };
    this.turns.push({ turn, items: new AcpItems(this.toolMeta), times: new Map() });
  }

  read(params: Fields) {
    if (this.previewReady) return;
    const update = object(params.update);
    const name = update.sessionUpdate;
    if (name === "available_commands_update" || name === "session_info_update" || name === "usage_update" ||
        name === "config_option_update" || name === "current_mode_update") return;
    const timestamp = object(params._meta).agentTimestampMs;
    const at = typeof timestamp === "number" ? timestamp : this.updatedAt;
    if (name === "user_message_chunk") {
      const chunk = userChunk(update);
      if (!chunk) return;
      const id = update.messageId ?? object(update._meta).promptIndex;
      if (this.input && this.input.id !== id) this.flush();
      this.input ??= { id, text: "", at };
      this.input.text += chunk;
      return;
    }
    this.flush();
    if (this.preview) return;
    // 插话开启新轮次后，较早工具的结果仍归调用所在轮次。
    const toolId = string(update.toolCallId);
    const owner = (name === "tool_call_update" && toolId && this.tools.get(toolId)) || this.turns.at(-1);
    if (!owner) return;
    if (toolId && name === "tool_call") this.tools.set(toolId, owner);
    const { turn, items, times } = owner;
    for (const event of items.read(update)) {
      if (event.type !== "ItemAdded" && event.type !== "ItemUpdated" && event.type !== "ItemDelta") continue;
      const id = event.type === "ItemDelta" ? event.itemId : event.item.id;
      times.set(id, { startedAt: times.get(id)?.startedAt ?? at, endedAt: at });
      turn.endedAt = Math.max(turn.endedAt, at);
    }
  }

  finish() {
    this.flush();
    return this.turns.map(({ turn, items, times }) => {
      Array.from(items.finish("completed"));
      turn.items = Array.from(items.items.values(), item => ({ ...item, ...times.get(item.id) }));
      return turn;
    });
  }
}

async function* sessions(rpc: Stdio, cwd: string, signal: AbortSignal) {
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await untilAbort(rpc.request("session/list", { cwd, cursor }), signal);
    for (const entry of page.sessions as Fields[]) {
      const id = string(entry.sessionId);
      if (!id || entry.cwd !== cwd) continue;
      const updatedAt = Date.parse(String(entry.updatedAt));
      if (!Number.isFinite(updatedAt)) throw new Error("Missing ACP session time");
      yield { nativeSessionId: id, cwd, updatedAt, customTitle: string(entry.title) };
    }
    cursor = string(page.nextCursor);
  } while (cursor);
}

export async function externalSessions(rpc: Stdio, cwd: string, signal: AbortSignal, log?: SessionLog) {
  const entries: ExternalSession[] = [];
  for await (const entry of sessions(rpc, cwd, signal)) {
    signal.throwIfAborted();
    const prompt = await firstPrompt(rpc, entry, signal, log);
    if (prompt) entries.push({ ...entry, firstPrompt: prompt });
  }
  return entries;
}

type Entry = Omit<ExternalSession, "firstPrompt">;

async function firstPrompt(rpc: Stdio, entry: Entry, signal: AbortSignal, log?: SessionLog) {
  if (log?.kind === "prompts") {
    const path = await log.path(entry.cwd, entry.nativeSessionId);
    if (path) {
      for await (const row of records(path, signal)) {
        const text = log.text(row);
        const prompt = text && userText(text);
        if (prompt) return prompt;
      }
      return;
    }
  }
  const turns = await history(rpc, entry, signal, new AcpReplay(entry.updatedAt, undefined, true), log);
  return turns[0]?.text;
}

export async function externalTurns(rpc: Stdio, cwd: string, id: string, signal: AbortSignal, toolMeta?: string, log?: SessionLog) {
  for await (const entry of sessions(rpc, cwd, signal)) {
    if (entry.nativeSessionId === id) return history(rpc, entry, signal, new AcpReplay(entry.updatedAt, toolMeta), log);
  }
  return [];
}

async function history(rpc: Stdio, entry: Entry, signal: AbortSignal, replay: AcpReplay, log?: SessionLog) {
  const { cwd, nativeSessionId: sessionId } = entry;
  // Grok 的 load 会追加事件并刷新最近活动时间，缺文件时也不能调用。
  if (log?.kind === "updates") {
    for await (const row of records(await log.path(cwd, sessionId), signal)) {
      if (row.method !== "session/update") continue;
      replay.read(object(row.params));
      if (replay.previewReady) break;
    }
    return replay.finish();
  }
  const idle = rpc.incoming;
  rpc.incoming = frame => {
    if (frame.id !== undefined) return idle(frame);
    const params = object(frame.params);
    if (frame.method === "session/update" && params.sessionId === sessionId) replay.read(params);
  };
  try {
    signal.throwIfAborted();
    const result = await untilAbort(rpc.request("session/load", { cwd, sessionId, mcpServers: [] }, 60_000), signal);
    if (result.sessionId && result.sessionId !== sessionId) throw new Error("Changed ACP session ID");
    return replay.finish();
  } finally { rpc.incoming = idle; }
}
