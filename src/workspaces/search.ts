import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { checkCancelled, fail } from "../core/errors.js";
import { git, gitCommand } from "./git.js";
import { repository } from "./metadata.js";

// 数字越小越相关：文件名开头、文件名内、路径内、按顺序包含各字符。
function score(path: string, query: string) {
  const text = path.toLowerCase();
  const name = basename(text);
  if (name.startsWith(query)) return 0;
  if (name.includes(query)) return 1;
  if (text.includes(query)) return 2;
  let from = 0;
  for (const char of query) {
    from = text.indexOf(char, from) + 1;
    if (!from) return;
  }
  return 3;
}

/** 忽略规则交给 Git 处理。普通目录借用一个空仓库的索引，同样遵守目录里的 .gitignore。 */
export async function searchFiles(path: string, query: string, limit: number, emptyRepository: string, signal: AbortSignal) {
  const root = await realpath(path).catch(() => fail("WorkspaceUnavailable", "Project directory is unavailable"));
  const plain = !repository(root);
  if (plain && !existsSync(emptyRepository)) await git(root, ["init", "--quiet", "--bare", emptyRepository]);
  checkCancelled(signal);
  const { args, env } = gitCommand([...(plain ? ["--git-dir", emptyRepository, "--work-tree", root] : []),
    "ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate", "-z"]);
  // 极大的目录到时间就用已经读到的部分。
  const child = spawn("git", args, { cwd: root, env, stdio: ["ignore", "pipe", "ignore"],
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  let failure: Error | undefined;
  child.once("error", error => { failure = error; });
  const needle = query.trim().toLowerCase();
  const matches: { path: string; score: number }[] = [];
  let rest = "";
  child.stdout.setEncoding("utf8");
  for await (const chunk of child.stdout) {
    const paths = (rest + chunk).split("\0");
    rest = paths.pop()!;
    for (const item of paths) {
      const value = score(item, needle);
      if (value !== undefined) matches.push({ path: item, score: value });
    }
  }
  checkCancelled(signal);
  if (failure && failure.name !== "AbortError") fail("SearchFailed", "Git is unavailable");
  matches.sort((a, b) => a.score - b.score || a.path.length - b.path.length || (a.path < b.path ? -1 : 1));
  const found: string[] = [];
  for (const { path: item } of matches) {
    if (found.length === limit) break;
    // 索引里可能有已删除的文件、子模块目录和指向项目外的链接。
    const target = await realpath(join(root, item)).catch(() => undefined);
    if (target?.startsWith(root + sep) && (await stat(target)).isFile()) found.push(item);
  }
  checkCancelled(signal);
  return found;
}
