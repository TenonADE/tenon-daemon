import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { DiffContent } from "@tenonade/protocol";
import { maxFrameBytes } from "../../wire.js";
import { fileDiff, textDiff } from "../diff.js";
import { object } from "./tools.js";

function inside(root: string, path: string) {
  const rest = relative(root, path);
  return !!rest && rest !== ".." && !rest.startsWith(".." + sep) && !isAbsolute(rest);
}

// 只读会话工作目录里的普通文本文件，符号链接按实际位置判断。不存在时返回 null，不能读时返回 undefined。
async function current(cwd: string, path: string): Promise<string | null | undefined> {
  const root = await realpath(cwd).catch(() => undefined);
  if (!root) return;
  try {
    const file = await realpath(path);
    if (!inside(root, file)) return;
    // 不等待命名管道的另一端。
    await using handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxFrameBytes) return;
    const text = await handle.readFile("utf8");
    return text.includes("\0") ? undefined : text;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    // 从最近存在的父目录判断。悬空链接也存在，无法解析时不猜目标位置。
    for (let dir = path; ; dir = dirname(dir)) {
      try {
        await lstat(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT" && dir !== dirname(dir)) continue;
        return;
      }
      if (dir === path) return;
      const parent = await realpath(dir).catch(() => undefined);
      if (parent && (parent === root || inside(root, parent))) return null;
      return;
    }
  }
}

function apply(text: string, edits: unknown[]): string | undefined {
  for (const edit of edits) {
    const { old_string: before, new_string: after, replace_all: all } = object(edit);
    if (typeof before !== "string" || typeof after !== "string") return;
    if (!before) {
      if (text) return;
      text = after;
    } else if (!text.includes(before) || (!all && text.indexOf(before) !== text.lastIndexOf(before))) return;
    else text = all ? text.replaceAll(before, () => after) : text.replace(before, () => after);
  }
  return text;
}

/** 批准 Write、Edit、MultiEdit 后将要做的改动。算不准时返回 undefined，由题面显示原始输入。 */
export async function pendingDiff(name: string, input: unknown, cwd: string): Promise<DiffContent | undefined> {
  const args = object(input);
  if (!["Write", "Edit", "MultiEdit"].includes(name) || typeof args.file_path !== "string") return;
  const path = resolve(cwd, args.file_path);
  const before = await current(cwd, path);
  if (before === undefined) return;
  const after = name === "Write" ? args.content :
    apply(before ?? "", name === "Edit" ? [args] : Array.isArray(args.edits) ? args.edits : [undefined]);
  if (typeof after !== "string" || before === after) return;
  const { oldText: _old, newText: _new, ...diff } = before === null ? fileDiff(path, "", after) : textDiff(path, before, after);
  // 改动过大没有比较完，行数和正文都不可信。
  if (diff.truncated) return;
  // 整文件正文已在分段里。空的 oldText 只用来标明这是新文件。
  return before === null ? { ...diff, oldText: "" } : diff;
}
