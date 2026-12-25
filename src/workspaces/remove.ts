import { lstatSync, readdirSync, realpathSync, rmdirSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { WorkspaceNotice } from "@tenonade/protocol";
import { git } from "./git.js";
import type { WorkspaceRecord } from "./index.js";
import { repository } from "./metadata.js";

export function parents(path: string, name: string) {
  const dirs: string[] = [];
  let current = path;
  for (const part of name.split(sep)) {
    if (part === ".") continue;
    current = join(current, part);
    dirs.push(current);
  }
  return dirs;
}

// 必须是登记的直接子目录。不能让替换过的软链把 Git 或 rmdir 引到别处。
function checkedRoot({ path, id }: WorkspaceRecord, root: string) {
  return basename(root) === "workspaces" && basename(dirname(root)) === "data"
    && dirname(path) === resolve(root) && path === join(root, id) && !id.includes(sep)
    && lstatSync(dirname(root)).isDirectory() && lstatSync(root).isDirectory()
    && lstatSync(path).isDirectory() && realpathSync(path) === join(realpathSync(root), id);
}

function checkedTree(path: string, tree: string) {
  return (tree === path || tree.startsWith(path + sep)) &&
    realpathSync(tree) === join(realpathSync(path), tree.slice(path.length)) &&
    lstatSync(join(tree, ".git")).isFile() && repository(tree, true)?.worktree;
}

// 父仓会把未忽略的独立子仓列为一条 ?? path/。只放过本次登记的子仓，逐一另查。
async function inspect(tree: string, trees: Set<string>, initial?: string): Promise<WorkspaceNotice["reason"] | undefined> {
  const status = await git(tree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status === undefined) return "unavailable";
  for (const entry of status.split("\0")) {
    if (!entry || entry.startsWith("?? ") && entry.endsWith("/") && trees.has(join(tree, entry.slice(3, -1)))) continue;
    return "changes";
  }
  // 创建失败时，只有仍在本次检出的提交上才可直接撤销。
  if (initial) {
    if (await git(tree, ["rev-parse", "HEAD"]) !== initial) return "unavailable";
  } else {
    const branches = await git(tree, ["for-each-ref", "--count=1", "--contains=HEAD", "refs/heads", "refs/remotes"]);
    if (branches === undefined) return "unavailable";
    if (!branches) return "unbranched";
  }
  const admin = await git(tree, ["rev-parse", "--absolute-git-dir"]);
  if (!admin || lstatSync(join(admin, "locked"), { throwIfNoEntry: false })
      || lstatSync(join(admin, "modules"), { throwIfNoEntry: false })) return "unavailable";
}

// 先检查全部，再从内向外移除。普通目录只用 rmdir，绝不递归删除。
export async function removeWorkspace(record: WorkspaceRecord, root: string,
  rollback?: { empty: string[]; commits: Map<string, string> }): Promise<WorkspaceNotice["reason"] | undefined> {
  const { path, repositories = ["."] } = record;
  try {
    if (!checkedRoot(record, root)) return "unavailable";
    const trees = new Set(repositories.map(name => resolve(path, name)));
    const dirs = new Set([path]);
    for (const name of repositories) {
      if (name.split(sep).includes("..") || name.startsWith(sep)) return "unavailable";
      const tree = resolve(path, name);
      if (!checkedTree(path, tree)) return "unavailable";
      const reason = await inspect(tree, trees, rollback?.commits.get(tree));
      if (reason) return reason;
      for (const dir of parents(path, name)) {
        if (trees.has(dirname(dir))) break;
        dirs.add(dir);
      }
    }
    for (const dir of rollback?.empty ?? []) {
      if (trees.has(dirname(dir))) break;
      dirs.add(dir);
    }
    for (const dir of dirs) {
      if (trees.has(dir)) continue;
      if (readdirSync(dir).some(entry => !dirs.has(join(dir, entry)))) return "changes";
    }
    for (const tree of [...trees].reverse()) {
      if (!checkedRoot(record, root) || !checkedTree(path, tree) ||
          await git(tree, ["worktree", "remove", "--", tree]) === undefined) return "unavailable";
    }
    for (const dir of [...dirs].reverse()) {
      if (trees.has(dir)) continue;
      if (!checkedRoot(record, root) || realpathSync(dir) !== join(realpathSync(path), dir.slice(path.length))) return "unavailable";
      rmdirSync(dir);
    }
  } catch {
    return "unavailable";
  }
}
