import { createHmac, randomBytes } from "node:crypto";

// 不把任意 *Id 当成标识符。peerId 就是公钥，projectId 可能是绝对路径。
const ids = new Set([
  "id", "uuid", "requestId", "sessionId", "runId", "turnId", "itemId", "parentItemId", "delegationId",
  "runtimeId", "pluginId", "streamId", "deviceId", "projectId", "nativeSessionId",
  "childSessionId", "parentSessionId", "session_id", "threadId", "callId", "toolCallId", "toolUseID",
  "tool_use_id", "parent_tool_use_id", "agent_id", "command_uuid", "messageId", "call_id",
]);
const enums = new Set([
  "type", "subtype", "kind", "role", "status", "state", "sessionUpdate", "stopReason", "stop_reason",
  "permissionMode", "behavior", "decision", "decidedBy", "harness", "tool_name", "toolName", "method", "direction",
  "version", "signal", "phase", "commandType", "resultType", "itemType", "errorType", "code", "access",
]);
const sensitive = /token(?!s$)|secret|claimCode|password|credential|authorization|cookie|key|invitation|invite|pairing|^link$|^env|^headers$|^auth$|peerId$|clientId$/i;
const containers = new Set([
  "frame", "events", "event", "before", "after", "message", "content", "content_block", "delta", "params",
  "result", "update", "item", "items", "thread", "turn", "data", "error", "toolCall", "toolCalls",
]);
const contentFields = new Set(["text", "command", "path", "file_path", "cwd", "prompt", "input", "output", "arguments"]);
const pathField = /(?:path|directory|cwd|socket|filename|root)$/i;
const symbol = /^[a-zA-Z0-9_][\w.:-]{0,159}$/;
const aliasKey = randomBytes(32);

function alias(value: string) {
  return "path#" + createHmac("sha256", aliasKey).update(value).digest("hex").slice(0, 12);
}

// message 可跨行，甚至包含伪造的 at 行。先跳过整个消息，再只提取 V8 帧中的安全字段。
function stackFrames({ stack, message }: Error) {
  if (typeof stack !== "string") return [];
  const start = stack.indexOf(message);
  if (start < 0) return [];
  const frames = [];
  for (const line of stack.slice(start + message.length).split("\n").slice(1)) {
    const frame = /^\s+at (?:async )?(?:(?:new )?([\w.$#]{1,128})(?: \[as [\w$]+\])? \((.+)\)|(\S+))$/.exec(line);
    if (!frame) continue;
    const location = /(?:^|[/\\]|node:)([\w.-]{1,128}):(\d{1,9}):(\d{1,9})$/.exec(frame[2] ?? frame[3]!);
    if (!location) continue;
    frames.push({ function: frame[1] ?? "<anonymous>", file: location[1], line: Number(location[2]), column: Number(location[3]) });
    if (frames.length === 10) break;
  }
  return frames;
}

/** 只遍历有界结构。工具参数、返回值和任意字典里的同名字段不继承协议的白名单。 */
export function redact(data: object) {
  let left = 512;
  function visit(value: unknown, field: string, depth: number, trusted: boolean): unknown {
    if (--left < 0 || depth > 12) return "[truncated]";
    if (typeof value === "string") {
      const length = { type: "string", length: value.length };
      if (value.length > 4096 || /^(?:sk-|gh[pousr]_|github_pat_|Bearer |eyJ|tenon:)/i.test(value)) return length;
      if (pathField.test(field) || ids.has(field) && /[/\\]/.test(value)) return alias(value);
      if (!trusted) return length;
      if (field === "method" && /^[\w.-]+(?:\/[\w.-]+){1,6}$/.test(value) && value.length <= 160) return value;
      if (field === "code" && (depth > 2 || !/^(?:[A-Z][A-Za-z0-9_]{1,60}|-?\d+)$/.test(value))) return length;
      return (ids.has(field) || enums.has(field)) && symbol.test(value) ? value : length;
    }
    if (value instanceof Error) {
      const code = (value as NodeJS.ErrnoException).code;
      return { errorType: /^(?:Type|Syntax|Range|Reference|Abort|Request)?Error$/.test(value.name) ? value.name : "Error",
        code: code && /^E[A-Z_0-9]+$/.test(code) ? code : undefined,
        message: { type: "string", length: value.message.length }, stack: stackFrames(value) };
    }
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      const list = value.slice(0, Math.min(64, left)).map(item => visit(item, field, depth + 1, trusted));
      if (value.length > list.length) list.push({ omitted: value.length - list.length });
      return list;
    }
    const record = value as Record<string, unknown>;
    const result: Record<string, unknown> = Object.create(null);
    let n = 0;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      if (++n > 80 || left <= 0) { result.truncated = true; break; }
      if (sensitive.test(key)) continue;
      const name = /^[a-zA-Z_][\w-]{0,63}$/.test(key) && (trusted || contentFields.has(key)) ? key : "#" + n;
      const tool = key === "name" && record.type === "tool_use";
      const nested = typeof record[key] === "object";
      const structured = trusted && (!nested || containers.has(key)) &&
        !(key === "content" && (record.type === "tool_result" || record.role === "toolResult"));
      result[name] = visit(record[key], tool ? "tool_name" : key, depth + 1, structured);
    }
    return result;
  }
  return visit(data, "", 0, true) as Record<string, unknown>;
}
