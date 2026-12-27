import { closeSync, constants, createReadStream, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const home = () => process.env.CODEX_HOME || join(homedir(), ".codex");

export function agentName(path: unknown) {
  if (typeof path !== "string") return;
  const name = path.split("/").at(-1)?.trim();
  return name && name !== "root" ? name.slice(0, 120) : undefined;
}

/** 只查本机已登记的原生线程。索引缺失、版本不匹配时不猜测记录文件。 */
function threadRecord(id: string, withName = false) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(process.env.CODEX_SQLITE_HOME || home(), "state_5.sqlite"), { readOnly: true });
    // 旧索引只有记录路径，回读图片时不能要求它支持子 Agent 名称。
    const fields = withName ? "rollout_path, agent_path" : "rollout_path";
    const row = db.prepare(`SELECT ${fields} FROM threads WHERE id = ?`).get(id);
    if (typeof row?.rollout_path === "string") return { path: row.rollout_path, agentName: agentName(row.agent_path) };
  } catch { /* 原生端没有这份索引。 */ }
  finally { db?.close(); }
}

function rolloutFile(threadId: string, path: string) {
  const root = realpathSync(home());
  const file = realpathSync(path);
  if (file.endsWith("-" + threadId + ".jsonl") &&
      ["sessions", "archived_sessions"].some(dir => file.startsWith(join(root, dir) + sep))) return file;
}

export function duration(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** 老卡片的时间常常是父轮收尾时刻。只看末段，终稿一致才采用原生用时，不读整份历史。 */
export function childHistory(id: string, result: string) {
  const record = threadRecord(id, true);
  if (!record) return;
  const info = { agentName: record.agentName };
  let fd: number | undefined;
  try {
    const path = rolloutFile(id, record.path);
    if (!path || !result.trim()) return info;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return info;
    const buffer = Buffer.alloc(Math.min(65536, stat.size));
    const bytes = readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length);
    for (const line of buffer.toString("utf8", 0, bytes).split("\n").reverse()) {
      if (!line.startsWith("{") || !line.includes('"task_complete"')) continue;
      const event = JSON.parse(line);
      if (event.type !== "event_msg" || event.payload?.type !== "task_complete") continue;
      if (event.payload.last_agent_message?.trim() === result.trim()) return { ...info, durationMs: duration(event.payload.duration_ms) };
      break;
    }
  } catch { /* 旧记录可能已清理，只保留可核对的名称。 */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return info;
}

/** 不用目录外的同名文件代替旧图片。只提取这个线程、调用和 ImageView 编号对应的返回内容。 */
export async function historicalImage(threadId: string, id: string, path: string, signal: AbortSignal) {
  const record = threadRecord(threadId);
  if (!record) return;
  const file = rolloutFile(threadId, record.path);
  if (!file) return;
  const source = createReadStream(file, { signal });
  let callId: string | undefined;
  let index = -1, views = 0, own = false;
  try {
    for await (const line of createInterface({ input: source, crlfDelay: Infinity })) {
      if (!line.includes("ImageView") && !line.includes("custom_tool_call") && !line.includes("session_meta")) continue;
      const row = JSON.parse(line);
      const event = row.payload;
      if (!own) {
        if (row.type !== "session_meta" || event?.id !== threadId) return;
        own = true;
      } else if (row.type === "response_item" && event?.type === "custom_tool_call") {
        callId = event.name === "exec" && typeof event.call_id === "string" ? event.call_id : undefined;
        index = -1;
        views = 0;
      } else if (callId && row.type === "event_msg" && event?.type === "item_completed" &&
          event.thread_id === threadId && event.item?.type === "ImageView") {
        if (event.item.id === id && event.item.path === pathToFileURL(path).href) index = views;
        views++;
      } else if (callId && row.type === "response_item" && event?.type === "custom_tool_call_output" && event.call_id === callId) {
        callId = undefined;
        if (index < 0 || !Array.isArray(event.output)) continue;
        const images: string[] = event.output.flatMap((b: { type?: string; image_url?: string }) =>
          b.type === "input_image" && typeof b.image_url === "string" ? [b.image_url] : []);
        // 一次 exec 可包含多张图。数目不符时只接受与该路径唯一对应的已知编码。
        const format = /\.(png|webp|gif|jpe?g)$/i.exec(path)?.[1]?.toLowerCase().replace("jpg", "jpeg");
        const same = images.filter(url => url.startsWith("data:image/" + format + ";base64,"));
        const url = images.length === views ? images[index] : views === 1 && same.length === 1 ? same[0] : undefined;
        if (url && /^data:image\/(?:png|webp|jpeg|gif);base64,/.test(url)) return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
        return;
      }
    }
  } finally { source.destroy(); }
}
