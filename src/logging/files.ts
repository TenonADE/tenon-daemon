import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";

const day = 86_400_000;
const limits = { daily: 20_000_000, test: 50_000_000 };
export type Category = keyof typeof limits;
type File = { path: string; size: number; time: number };

export async function freeBytes(dir: string) {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
}

export async function prepare(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error("Unsafe log directory");
  await chmod(dir, 0o700);
}

// 只有写队列访问。重启和写入失败后另起一份，避免把新记录接在半行后面。
export class LogFiles {
  private files: File[] = [];
  private active?: File;
  constructor(private dir: string, private kind: Category) {}

  get size() { return this.files.reduce((total, file) => total + file.size, 0); }

  async scan(clear = false) {
    const found: File[] = [];
    const match = new RegExp("^" + this.kind + "-(\\d+)-[a-f0-9-]+\\.jsonl$");
    for (const name of await readdir(this.dir)) {
      const time = match.exec(name)?.[1];
      if (!time) continue;
      const path = join(this.dir, name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error("Unsafe log file");
      if (stat.mode & 0o077) await chmod(path, 0o600);
      found.push({ path, size: stat.size, time: Math.min(Number(time), stat.mtimeMs) });
    }
    this.files = found.sort((a, b) => a.time - b.time);
    this.active = undefined;
    await this.trim(0, clear);
  }

  private async trim(extra: number, clear = false) {
    const cutoff = Date.now() - (this.kind === "daily" ? 7 : 3) * day;
    let total = this.size + extra;
    while (this.files.length) {
      const first = this.files[0]!;
      if (!clear && total <= limits[this.kind] && first.time > cutoff) break;
      await unlink(first.path);
      total -= first.size;
      this.files.shift();
      if (this.active === first) this.active = undefined;
    }
  }

  async append(lines: string[]) {
    if (!lines.length) return;
    const data = lines.join("");
    const bytes = Buffer.byteLength(data);
    if (bytes > limits[this.kind]) throw new Error("Log batch exceeds budget");
    if (this.active && this.active.size + bytes > 2_000_000) await this.scan();
    await this.trim(bytes);
    const time = Date.now();
    const file = this.active ?? { path: join(this.dir, this.kind + "-" + time + "-" + randomUUID() + ".jsonl"), time, size: 0 };
    const flags = constants.O_WRONLY | constants.O_NOFOLLOW | (this.active ? constants.O_APPEND : constants.O_CREAT | constants.O_EXCL);
    const handle = await open(file.path, flags, 0o600);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    if (!this.active) this.files.push(file);
    this.active = file;
    file.size += bytes;
  }
}
