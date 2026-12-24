import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateRecord } from "@tenonade/protocol";

/** job 是独立任务标签和 App 临时目录名的后缀。没有执行过的记录不带。 */
export interface Entry { record: UpdateRecord; interruptTasks: boolean; job?: string }

const kept = 20;
const file = (home: string) => join(home, "update-records.json");
/** SSH 更新脚本用同一个目录互斥。 */
export const lockPath = (home: string) => join(home, ".updating");
export const active = (entry?: Entry) => entry?.record.phase !== undefined;

export function readEntries(home: string): Entry[] {
  try {
    return JSON.parse(readFileSync(file(home), "utf8")) as Entry[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** 按时间排列，最后一条是最近一次。同一 updateId 覆盖原记录。 */
export function saveEntry(home: string, entry: Entry) {
  const others = readEntries(home).filter(({ record }) => record.updateId !== entry.record.updateId);
  const temporary = `${file(home)}.tmp`;
  writeFileSync(temporary, JSON.stringify([...others, entry].slice(-kept)), { mode: 0o600 });
  renameSync(temporary, file(home));
}

export function finish(home: string, entry: Entry, result: NonNullable<UpdateRecord["result"]>, message?: string) {
  const { updateId, component, targetVersion } = entry.record;
  entry.record = { updateId, component, targetVersion, result, ...(message && { message }), updatedAt: Date.now() };
  saveEntry(home, entry);
}

export function useRuntime(home: string, version: string) {
  const link = join(home, "runtime/current.tmp");
  mkdirSync(join(home, "runtime"), { recursive: true });
  rmSync(link, { force: true });
  symlinkSync(version, link);
  renameSync(link, join(home, "runtime/current"));
}

/** 按 SemVer 比较，忽略构建摘要。 */
export function newerThan(next: string, current: string) {
  const parse = (version: string) => {
    const [, core, pre] = /^([^-+]+)(?:-([^+]+))?/.exec(version)!;
    return { core: core!.split("."), pre: pre?.split(".") ?? [] };
  };
  const compare = (a: string, b: string) => {
    const numeric = [a, b].map(part => /^\d+$/.test(part));
    if (numeric[0] && numeric[1]) return Number(BigInt(a) - BigInt(b));
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const a = parse(next), b = parse(current);
  for (const [i, part] of a.core.entries()) {
    const order = compare(part, b.core[i]!);
    if (order) return order > 0;
  }
  if (!a.pre.length || !b.pre.length) return b.pre.length > a.pre.length;
  for (const [i, part] of a.pre.entries()) {
    if (b.pre[i] === undefined) return true;
    const order = compare(part, b.pre[i]);
    if (order) return order > 0;
  }
  return false;
}
