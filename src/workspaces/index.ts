import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { DelegationWorkspace, Project } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { paths, privateDirectory } from "../paths.js";
import { resolveBase } from "./base.js";
import { parents, removeWorkspace } from "./remove.js";
import { git } from "./git.js";

export { resolveBase } from "./base.js";
export { matchProjects, projectRepositoryKey, repositoryKey } from "./git.js";

export type WorkspaceRecord = { id: string; projectId: string; path: string; baseCommit?: string; repositories?: string[]; createdAt: string };

export interface WorkspaceStore {
  createWorkspace(record: WorkspaceRecord): void;
  getWorkspace(id: string): WorkspaceRecord | undefined;
}

export class MemoryWorkspaceStore implements WorkspaceStore {
  private readonly records = new Map<string, WorkspaceRecord>();

  createWorkspace(record: WorkspaceRecord) {
    this.records.set(record.id, record);
  }

  getWorkspace(id: string) {
    return this.records.get(id);
  }
}

const skip = new Set(["node_modules", "vendor", "Pods", "build", "dist", "target", ".cache", ".dart_tool", ".next", ".venv", "__pycache__"]);

async function repositories(path: string, relative = ".", found: string[] = []) {
  const entries = await readdir(path, { withFileTypes: true });
  const marker = entries.find(entry => entry.name === ".git");
  if (marker && !marker.isDirectory()) return found;
  if (marker) found.push(relative);
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== ".git" && !skip.has(entry.name)) {
      await repositories(join(path, entry.name), join(relative, entry.name), found);
    }
  }
  return found;
}

export function workspaceInfo(record: WorkspaceRecord): DelegationWorkspace {
  const repositories = (record.repositories ?? ["."]) as DelegationWorkspace["repositories"];
  return { path: record.path, repositories,
    notice: "Git worktrees. Uncommitted changes were not copied. Install dependencies as needed. Save commits on a branch."
      + (repositories.includes(".") ? "" : " Files outside repositories were not copied.") };
}

export async function createWorkspace(
  store: WorkspaceStore, project: Project, baseCommit?: string, root = join(paths().data, "workspaces"),
  parent?: WorkspaceRecord, commits = new Map<string, string>(),
): Promise<WorkspaceRecord> {
  if (baseCommit) await resolveBase(project.path, { type: "Commit", value: baseCommit });
  const id = randomUUID();
  const path = resolve(root, id);
  if (path.startsWith(resolve(project.path) + sep)) {
    fail("WorkspaceUnavailable", "Workspaces must be outside the original project");
  }
  // 工作区内再次派活时沿用清单，从各仓当前 HEAD 检出，不能退回原项目的提交。
  // 明确选中的起点已经校验过根仓，.git 文件也有效。扫描途中仍跳过其他工作树。
  const gitFile = baseCommit && lstatSync(join(project.path, ".git"), { throwIfNoEntry: false })?.isFile();
  const repos = parent ? parent.repositories ?? ["."] : gitFile ? ["."] : await repositories(project.path)
    .catch(() => fail("WorkspaceUnavailable", "Could not scan project repositories"));
  if (!repos.length) fail("WorkspaceUnavailable", "No independent Git repository found in the project");
  if (baseCommit && repos[0] !== ".") fail("WorkspaceUnavailable", "Git project root is unavailable");
  const created: string[] = [];
  const record: WorkspaceRecord = { id, projectId: project.id, path, baseCommit, createdAt: new Date().toISOString(), repositories: created };
  try {
    privateDirectory(root);
    if (!lstatSync(join(root, "..")).isDirectory() || realpathSync(root).startsWith(realpathSync(project.path) + sep)) {
      throw new Error("Unsafe workspace root");
    }
    mkdirSync(path, { mode: 0o700 });
  } catch {
    fail("WorkspaceUnavailable", "Could not prepare the workspace directory");
  }
  const empty: string[] = [];
  try {
    for (const name of repos) {
      if (name.split(sep).includes("..") || name.startsWith(sep)) throw new Error("Invalid repository path");
      const source = join(parent?.path ?? project.path, name);
      if (parent && !lstatSync(join(source, ".git")).isFile()) throw new Error("Parent worktree unavailable");
      const target = join(path, name);
      // 父仓库检出的旧提交里，同名目录可能是指向工作区外的软链。
      for (const dir of parents(path, name)) {
        if (!lstatSync(dir, { throwIfNoEntry: false })) {
          mkdirSync(dir);
          empty.push(dir);
        }
        if (!lstatSync(dir).isDirectory()) throw new Error("Unsafe workspace path");
      }
      const commit = name === "." && baseCommit ? baseCommit : await git(source, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (!commit || await git(source, ["worktree", "add", "--detach", "--", target, commit]) === undefined) {
        throw new Error("Cannot check out repository");
      }
      if (name === ".") record.baseCommit = commit;
      created.push(name);
      commits.set(target, commit);
      empty.length = 0;
    }
    store.createWorkspace(record);
    return record;
  } catch {
    const retained = await removeWorkspace(record, root, { empty, commits });
    fail("WorkspaceUnavailable", "Could not create all Git worktrees" + (retained ? ". Check " + path : ""));
  }
}

export type WorkspaceResolver = (workspaceId: string, projectId: string) => string;

export function workspaceResolver(store: WorkspaceStore): WorkspaceResolver {
  return (id, projectId) => {
    const record = store.getWorkspace(id);
    if (record?.projectId === projectId) {
      try {
        if (lstatSync(record.path).isDirectory()) return record.path;
      } catch {
        // 缺失和无权访问都不能改用项目目录。
      }
    }
    fail("WorkspaceUnavailable", "Session workspace is missing or unavailable");
  };
}
