import type { DatabaseSync } from "node:sqlite";
import type { ListUsageRequests, SummarizeUsage, UsageGroup, UsageRecord, UsageRequestPage, UsageSummary } from "@tenonade/protocol";
import { fail } from "../core/errors.js";

// 单个会话（含它的原生子 agent）和全库各有上限，超出时删最早的记录。
const sessionLimit = 2_000;
const totalLimit = 100_000;
const groupLimit = 500;

function range({ sessionId, since, until }: Pick<ListUsageRequests, "sessionId" | "since" | "until">) {
  return {
    where: "(? IS NULL OR session_id = ?) AND at >= ? AND at < ?",
    values: [sessionId ?? null, sessionId ?? null, since ?? 0, until ?? Number.MAX_SAFE_INTEGER],
  };
}

export class UsageStore {
  constructor(private readonly db: DatabaseSync, private readonly limits = { session: sessionLimit, total: totalLimit }) {}

  add(record: UsageRecord) {
    const { sessionId, request } = record;
    const { lastInsertRowid } = this.db.prepare("INSERT INTO usage_requests(session_id, at, payload) VALUES (?, ?, ?)")
      .run(sessionId, request.at, JSON.stringify(record));
    this.db.prepare(`DELETE FROM usage_requests WHERE session_id = ? AND id <= (
      SELECT id FROM usage_requests WHERE session_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`)
      .run(sessionId, sessionId, this.limits.session);
    // 单会话清理会在 ID 中留下空洞，只能数现存的行。累计写入没到上限时不必数，十万行约半毫秒。
    if (Number(lastInsertRowid) > this.limits.total) this.db.prepare(`DELETE FROM usage_requests WHERE id IN (
      SELECT id FROM usage_requests ORDER BY id LIMIT max(0, (SELECT count(*) FROM usage_requests) - ?))`).run(this.limits.total);
  }

  get capacity() { return this.limits.session; }

  sessionPage(sessionId: string): UsageRequestPage {
    const rows = this.db.prepare("SELECT payload FROM usage_requests WHERE session_id=? ORDER BY id DESC").all(sessionId);
    return { type: "UsageRequestPage", requests: rows.map(row => JSON.parse(String(row.payload))) };
  }

  list(command: ListUsageRequests): UsageRequestPage {
    const { cursor, limit = 100 } = command;
    if (cursor !== undefined && !/^\d{1,15}$/.test(cursor)) fail("InvalidCursor", "Invalid usage cursor");
    const { where, values } = range(command);
    const rows = this.db.prepare(`SELECT id, payload FROM usage_requests WHERE ${where} AND id < ? ORDER BY id DESC LIMIT ?`)
      .all(...values, Number(cursor ?? Number.MAX_SAFE_INTEGER), limit + 1);
    const page = rows.slice(0, limit);
    return { type: "UsageRequestPage", requests: page.map(row => JSON.parse(String(row.payload))),
      ...(rows.length > limit && { nextCursor: String(page.at(-1)!.id) }) };
  }

  summary(command: SummarizeUsage): UsageSummary {
    const { where, values } = range(command);
    const key = command.groupBy ? { session: "session_id", runtime: "json_extract(payload, '$.runtimeId')",
      model: "json_extract(payload, '$.request.model')" }[command.groupBy] : "NULL";
    const sum = (field: string) => `coalesce(sum(json_extract(payload, '$.request.${field}')), 0) AS ${field}`;
    const rows = this.db.prepare(`SELECT ${key} AS key, coalesce(json_extract(payload, '$.request.subagent'), 0) AS subagent,
      sum(coalesce(json_extract(payload, '$.request.calls'), 1)) AS requests,
      ${["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"].map(sum).join(", ")}
      FROM usage_requests WHERE ${where} GROUP BY 1, 2`).all(...values);
    const groups = new Map<unknown, UsageGroup>();
    const empty = { requests: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    for (const { key, subagent, ...totals } of rows) {
      const group = groups.get(key) ?? { ...(key !== null && { key: String(key) }), main: empty, subagents: empty };
      group[subagent ? "subagents" : "main"] = totals as typeof empty;
      groups.set(key, group);
    }
    const size = ({ main, subagents }: UsageGroup) => [main, subagents].reduce((n, t) =>
      n + t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens + t.outputTokens, 0);
    return { type: "UsageSummary", groups: [...groups.values()].sort((a, b) => size(b) - size(a)).slice(0, groupLimit) };
  }
}
