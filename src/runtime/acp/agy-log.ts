import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Fields } from "../stdio.js";

// agy 1.6.1 的 ACP 只能复制整段。仅接受当前会话自己的本地记录，不按模型给出的 URI 打开文件。
export async function agyLog(sessionId: string) {
  if (!/^[a-z0-9_-]+$/i.test(sessionId)) return;
  try {
    const root = await realpath(process.env.ANTIGRAVITY_HOME || join(homedir(), ".gemini", "antigravity-cli"));
    const path = join(root, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
    if (await realpath(path) !== path) return;
    const info = await stat(path, { bigint: true });
    if (!info.isFile() || !Number.isSafeInteger(Number(info.size))) return;
    return { path, size: Number(info.size), stamp: [info.ino, info.size, info.mtimeNs].join(":") };
  } catch {
    // 没有原生记录时仍可按 Tenon 日志回放。
    return;
  }
}

// 从本轮开始前的字节位置读完整行。保留尚未写完的行，不把重启前的用户输入当作插话回执。
export class AgyReader {
  private last = -1;

  constructor(readonly sessionId: string, private offset = 0) {}

  async read(accept: (row: Fields) => void) {
    const log = await agyLog(this.sessionId);
    if (!log || log.size <= this.offset) return;
    const file = await open(log.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!file) return;
    try {
      const stream = file.createReadStream({ start: this.offset, end: log.size - 1, autoClose: false });
      let tail = "";
      for await (const chunk of stream.setEncoding("utf8")) {
        const lines = (tail + chunk).split("\n");
        tail = lines.pop()!;
        for (const line of lines) {
          this.offset += Buffer.byteLength(line) + 1;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (row?.status !== "DONE" || !Number.isSafeInteger(row.step_index) || row.step_index <= this.last) continue;
          this.last = row.step_index;
          accept(row);
        }
      }
    } finally {
      await file.close();
    }
  }
}
