import { open, readdir, readFile, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExternalSession, ExternalTurn } from "../driver.js";
import { object, string, type Fields } from "../stdio.js";
import { agentDir } from "./config.js";
import { PiItems, PiUsage } from "./events.js";

function directory(cwd: string, value: string) {
  if (value.startsWith("file://")) return fileURLToPath(value);
  if (value === "~" || value.startsWith("~/")) return join(homedir(), value.slice(1));
  return resolve(cwd, value);
}

async function setting(dir: string) {
  try {
    return string(JSON.parse(await readFile(join(dir, "settings.json"), "utf8")).sessionDir);
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function files(cwd: string) {
  const agent = directory(cwd, agentDir());
  const custom = process.env.PI_CODING_AGENT_SESSION_DIR || await setting(join(cwd, ".pi")) || await setting(agent);
  const key = cwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-");
  const dir = custom ? directory(cwd, custom) : join(agent, "sessions", "--" + key + "--");
  try {
    // pi-subagents 在主会话的子目录里另存记录。parentSession 也用于普通分叉，不能据此排除。
    return (await readdir(dir, { withFileTypes: true })).filter(f => f.isFile() && f.name.endsWith(".jsonl"))
      .map(f => join(dir, f.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function parse(line: string) {
  try { return object(JSON.parse(line)); }
  catch { return {}; } // Pi 恢复时跳过损坏的行，包括写到一半的末行。
}

function prompt(message: Fields) {
  if (message.role !== "user") return;
  const content = message.content;
  const text = Array.isArray(content) ? content.filter(b => b.type === "text").map(b => b.text).join("\n") : string(content);
  return text?.trim()
    .replace(/^(?:<(kettu-[\w-]+|system-reminder|tenon-event|subagent_notification)(?: [^>]*)?>[\s\S]*?<\/\1>\s*)+/u, "")
    .replace(/^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n|$)/u, "/skill:$1 ").trim();
}

async function* sessions(cwd: string, signal: AbortSignal, id?: string) {
  signal.throwIfAborted();
  const paths = await files(cwd);
  // Pi 按头部 ID 找会话，文件可改名。优先检查原生文件名。
  if (id) paths.sort((a, b) => Number(b.endsWith("_" + id + ".jsonl")) - Number(a.endsWith("_" + id + ".jsonl")));
  for (const path of paths) {
    signal.throwIfAborted();
    const file = await open(path, "r");
    try {
      const lines = file.readLines({ autoClose: false, signal })[Symbol.asyncIterator]();
      const first = await lines.next();
      if (first.done) continue;
      const header = parse(first.value);
      const nativeSessionId = string(header.id), pathCwd = string(header.cwd);
      if (header.type !== "session" || !nativeSessionId || id && nativeSessionId !== id || !pathCwd) continue;
      if (pathCwd !== cwd && await realpath(pathCwd).catch(() => undefined) !== cwd) continue;
      yield { nativeSessionId, cwd: pathCwd, lines, file };
    } finally {
      await file.close();
    }
  }
}

// 最后一条 session_info 生效（包括清空）。它可在文件中间，倒查时跳过没有命名记录的整块数据。
async function metadata(file: FileHandle, signal: AbortSignal) {
  let end = (await file.stat()).size;
  let buffer = Buffer.allocUnsafe(128 * 1024);
  let updatedAt: number | undefined, title: Fields | undefined;
  while (end) {
    signal.throwIfAborted();
    const start = Math.max(0, end - buffer.length);
    const { bytesRead } = await file.read(buffer, 0, end - start, start);
    const chunk = buffer.subarray(0, bytesRead);
    const offset = start ? chunk.indexOf(10) + 1 : 0;
    if (start && (!offset || offset === chunk.length)) {
      // 图片等单行可能比整个缓冲区还长。
      buffer = Buffer.allocUnsafe(buffer.length * 2);
      continue;
    }
    end = start + offset;
    const data = chunk.subarray(offset);
    if (updatedAt !== undefined && !data.includes('"session_info"')) continue;
    for (const line of data.toString().split("\n").reverse()) {
      if (!title && line.includes('"session_info"')) {
        const entry = parse(line);
        if (entry.type === "session_info") title = entry;
      }
      if (updatedAt === undefined && line.includes('"message"')) {
        const entry = parse(line);
        const role = object(entry.message).role;
        if (entry.type === "message" && (role === "user" || role === "assistant")) {
          const time = Date.parse(String(entry.timestamp));
          if (Number.isFinite(time)) updatedAt = time;
        }
      }
      if (title && updatedAt !== undefined) {
        const customTitle = title.autoTitle === true ? undefined : string(title.name)?.trim() || undefined;
        return { updatedAt, customTitle };
      }
    }
  }
  return { updatedAt, customTitle: undefined };
}

export async function listExternalSessions(cwd: string, signal: AbortSignal) {
  const result: ExternalSession[] = [];
  for await (const { nativeSessionId, cwd: path, lines, file } of sessions(cwd, signal)) {
    for await (const line of lines) {
      if (!line.includes('"user"')) continue;
      const entry = parse(line);
      const firstPrompt = entry.type === "message" && prompt(object(entry.message));
      if (!firstPrompt) continue;
      const { updatedAt, customTitle } = await metadata(file, signal);
      if (updatedAt !== undefined) result.push({ nativeSessionId, cwd: path, customTitle, firstPrompt, updatedAt });
      break;
    }
  }
  return result;
}

function* events(entry: Fields, message: Fields) {
  if (entry.type === "compaction") yield { type: "compaction_end", result: entry };
  if (message.role === "toolResult") yield { type: "tool_execution_end", toolCallId: message.toolCallId,
    toolName: message.toolName, result: message };
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  // 文件中的调用和正文交错存放，按块交给实时转换器，保留出现顺序。
  for (const block of message.content) {
    if (block.type === "toolCall") {
      yield { type: "tool_execution_start", toolCallId: block.id, toolName: block.name, args: block.arguments };
    } else {
      yield { type: "message_start", message };
      yield { type: "message_end", message: { role: "assistant", stopReason: message.stopReason, content: [block] } };
    }
  }
}

function turns(cwd: string, branch: Fields[]) {
  const result: ExternalTurn[] = [];
  let output: PiItems | undefined;
  function finish() {
    const turn = result.at(-1);
    if (!turn || !output) return;
    for (const event of output.finish(turn.status)) {
      if (event.type === "ItemUpdated") event.item.endedAt = turn.endedAt;
    }
    turn.items = [...output.items.values()];
  }
  for (const entry of branch.reverse()) {
    if (entry.type !== "message" && entry.type !== "compaction") continue;
    const message = object(entry.message);
    const at = Date.parse(String(entry.timestamp));
    if (!Number.isFinite(at)) throw new Error("Invalid Pi session entry timestamp");
    const text = prompt(message);
    if (text) {
      finish();
      output = new PiItems(cwd, new PiUsage());
      result.push({ text, startedAt: at, endedAt: at, status: "cancelled", items: [] });
      continue;
    }
    const turn = result.at(-1);
    if (!turn || !output) continue;
    if (message.role !== "assistant" && message.role !== "toolResult" && entry.type !== "compaction") continue;
    turn.endedAt = at;
    if (message.role === "assistant") turn.status = message.stopReason === "stop" ? "completed" : "cancelled";
    for (const frame of events(entry, message)) {
      for (const event of output.read(frame)) {
        if (event.type !== "ItemAdded" && event.type !== "ItemUpdated") continue;
        event.item.startedAt ??= at;
        event.item.endedAt = at;
      }
    }
  }
  finish();
  return result;
}

export async function readExternalSession(cwd: string, id: string, signal: AbortSignal) {
  for await (const { lines } of sessions(cwd, signal, id)) {
    const entries = new Map<string, Fields>();
    let leaf;
    for await (const line of lines) {
      const entry = parse(line);
      if (entry.type === "session" || typeof entry.id !== "string") continue;
      entries.set(entry.id, entry);
      leaf = entry;
    }
    // Pi 重开文件时以最后一条非 session 记录为叶子。沿父链保留压缩点之前的原文。
    const branch: Fields[] = [];
    while (leaf) {
      branch.push(leaf);
      entries.delete(String(leaf.id));
      leaf = entries.get(String(leaf.parentId));
    }
    return turns(cwd, branch);
  }
  return [];
}
