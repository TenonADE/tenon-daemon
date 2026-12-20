import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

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
