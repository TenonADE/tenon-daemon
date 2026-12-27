import type { DatabaseSync } from "node:sqlite";
import type { Run, SessionItem, Snapshot, Turn } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { maxFrameBytes } from "../wire.js";
import { shorten } from "./segments.js";

type Kind = "run" | "turn" | "item";
interface Entry { kind: Kind; rowid: number; value: Run | Turn | SessionItem }
type Group = Map<string, Entry>;

// 留给响应外壳、分页位置和截短的条目 ID。
const reserved = 16 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;

/** 从新到旧取一页，按索引逐行读，条数或大小先到为止。首屏另带窗口外未结束的条目和最近两轮。 */
export function snapshotPage(db: DatabaseSync, base: Snapshot, limit: number, before?: string, project?: (item: SessionItem) => SessionItem): Snapshot {
  const { sessionId, usage } = base;
  const itemById = db.prepare("SELECT rowid, payload FROM items WHERE session_id = ? AND id = ?");
  const turnById = db.prepare("SELECT rowid, payload FROM turns WHERE id = ?");
  const runById = db.prepare("SELECT rowid, payload FROM runs WHERE id = ?");
  const picked: Group = new Map();
  const truncated: string[] = [];
  let left = maxFrameBytes - reserved - bytes(base);

  function read(kind: Kind, id: string) {
    switch (kind) {
      case "run": return runById.get(id);
      case "turn": return turnById.get(id);
      case "item": return itemById.get(sessionId, id);
    }
  }

  /** 连同它引用的条目、所属的轮次和 Run 一起收进 group，已选的不重复。 */
  function collect(group: Group, kind: Kind, id?: string, row?: Record<string, unknown>) {
    const key = kind + ":" + id;
    if (!id || picked.has(key) || group.has(key)) return group;
    row ??= read(kind, id);
    if (!row) return group;
    let value = JSON.parse(String(row.payload)) as Entry["value"];
    // 先按传输策略裁剪，再确定页面大小，避免尾部缩短吞掉工具输出开头。
    if (kind === "item" && project) value = project(value as SessionItem);
    group.set(key, { kind, rowid: Number(row.rowid), value });
    if (value.type === "Run") return group;
    if (value.type === "Turn") {
      value.text = ""; // 与 userMessage 重复，不占页内空间。
      return collect(group, "run", value.runId);
    }
    collect(group, "item", value.parentItemId);
    if (value.type === "userMessage") collect(group, "item", value.answersTo?.itemId);
    return collect(group, "turn", value.turnId);
  }

  /** 整组放入。放不下时 force 截短其中过大的条目，否则留给下一页。 */
  function place(group: Group, budget: number, force: boolean) {
    const total = () => [...group.values()].reduce((sum, entry) => sum + bytes(entry.value), 0);
    if (total() > budget) {
      if (!force) return false;
      const share = Math.floor(budget / group.size);
      for (const entry of group.values()) {
        if (entry.kind !== "item" || bytes(entry.value) <= share) continue;
        entry.value = shorten(entry.value as SessionItem, share - 1);
        truncated.push(entry.value.id);
      }
    }
    left -= total();
    for (const [key, entry] of group) picked.set(key, entry);
    return true;
  }

  let end = Number.MAX_SAFE_INTEGER;
  if (before === undefined) {
    const group: Group = new Map();
    const turns = db.prepare(`SELECT id FROM turns WHERE rowid IN (SELECT t.rowid FROM runs r JOIN turns t ON t.run_id = r.id
      WHERE r.session_id = ? ORDER BY t.rowid DESC LIMIT 2)`).all(sessionId);
    for (const { id } of turns) collect(group, "turn", String(id));
    const run = db.prepare("SELECT id FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1").get(sessionId);
    if (run) collect(group, "run", String(run.id));
    collect(group, "run", usage?.runId);
    const open = db.prepare("SELECT id, rowid, payload FROM items WHERE session_id = ? AND status IN ('pending', 'running')").all(sessionId);
    for (const row of open) collect(group, "item", String(row.id), row);
    // 未结束的条目最多占一半，保证最近一条总能放下。
    place(group, Math.floor(left / 2), true);
  } else {
    end = Number((itemById.get(sessionId, before) ?? fail("InvalidCursor", "Unknown page position")).rowid);
  }

  const page: string[] = [];
  let more = false;
  // 条目从不删除，rowid 就是首次出现的顺序，翻页期间的新条目只会排在后面。
  const rows = db.prepare("SELECT id, rowid, payload FROM items WHERE session_id = ? AND rowid < ? ORDER BY rowid DESC");
  for (const row of rows.iterate(sessionId, end)) {
    const id = String(row.id);
    if (page.length === limit || !place(collect(new Map(), "item", id, row), left, !page.length)) {
      more = true;
      break;
    }
    page.push(id);
  }

  const sorted = <T extends Entry["value"]>(kind: Kind) => [...picked.values()].filter(entry => entry.kind === kind)
    .sort((a, b) => a.rowid - b.rowid).map(entry => entry.value as T);
  const inPage = new Set(page);
  const items = sorted<SessionItem>("item");
  const outside = items.filter(item => !inPage.has(item.id));
  return {
    ...base,
    entities: [...base.entities, ...sorted<Run>("run"), ...sorted<Turn>("turn")],
    items: items.filter(item => inPage.has(item.id)),
    ...(more && { before: page.at(-1) }),
    ...(outside.length && { outsideItems: outside }),
    ...(truncated.length && { truncatedItems: truncated }),
  };
}
