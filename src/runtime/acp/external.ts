import { open } from "node:fs/promises";
import type { ExternalSession, ExternalTurn } from "../driver.js";
import { object, string, untilAbort, type Fields, type Stdio } from "../stdio.js";
import { AcpItems } from "./events.js";

export interface PromptLog {
  path(cwd: string, id: string): Promise<string | undefined>;
  text(row: Fields): string | undefined;
}

function userText(text: string) {
  return text.replace(/^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>[\s\S]*$/u, "$1")
    .replace(/<(tenon-event|system-reminder|environment_context|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)\b[^>]*>[\s\S]*?<\/\1>/gu, "")
    .replace(/^\[Attached: .*\]$/gmu, "").trim();
}

export function userChunk(update: Fields) {
  const meta = object(update._meta);
  if (meta.hideFromScrollback || meta.syntheticPrompt) return;
  const content = object(update.content);
  if (content.type === "text") return string(content.text);
}

// 原生记录可用时只读到首条用户输入，避免为列表逐条唤醒会话。空文件和没有记录是两种情况。
async function firstPrompt(log: PromptLog, cwd: string, id: string, signal: AbortSignal) {
  const path = await log.path(cwd, id);
  if (!path) return;
  const file = await open(path, "r").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return;
  try {
    for await (const line of file.readLines({ signal })) {
      const text = log.text(JSON.parse(line));
      const prompt = text && userText(text);
      if (prompt) return prompt;
    }
    return "";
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
    if (this.preview && this.turns.length) return;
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

export async function externalSessions(rpc: Stdio, cwd: string, signal: AbortSignal, log?: PromptLog) {
  const entries: ExternalSession[] = [];
  for await (const entry of sessions(rpc, cwd, signal)) {
    signal.throwIfAborted();
    let prompt = log && await firstPrompt(log, cwd, entry.nativeSessionId, signal);
    if (prompt === undefined) {
      // 同一 ACP 进程并发 load 会相互取代。
      prompt = (await load(rpc, entry, signal, new AcpReplay(entry.updatedAt, undefined, true)))[0]?.text;
    }
    if (prompt) entries.push({ ...entry, firstPrompt: prompt });
  }
  return entries;
}

export async function externalTurns(rpc: Stdio, cwd: string, id: string, signal: AbortSignal, toolMeta?: string) {
  for await (const entry of sessions(rpc, cwd, signal)) {
    if (entry.nativeSessionId === id) return load(rpc, entry, signal, new AcpReplay(entry.updatedAt, toolMeta));
  }
  return [];
}

async function load(rpc: Stdio, entry: Pick<ExternalSession, "cwd" | "nativeSessionId">, signal: AbortSignal, replay: AcpReplay) {
  const { cwd, nativeSessionId: sessionId } = entry;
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
