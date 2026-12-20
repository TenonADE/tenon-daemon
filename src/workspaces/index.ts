import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Project } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { paths, privateDirectory } from "../paths.js";
import { resolveBase } from "./base.js";
import { git } from "./git.js";

export { resolveBase } from "./base.js";
export { matchProjects, projectRepositoryKey, repositoryKey } from "./git.js";

export type WorkspaceRecord = { id: string; projectId: string; path: string; baseCommit: string; createdAt: string };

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

export async function createWorkspace(
  store: WorkspaceStore, project: Project, baseCommit: string, root = join(paths().data, "workspaces"),
): Promise<WorkspaceRecord> {
  await resolveBase(project.path, { type: "Commit", value: baseCommit });
  const id = randomUUID();
  const path = resolve(root, id);
  if (path.startsWith(resolve(project.path) + sep)) {
    fail("WorkspaceUnavailable", "Workspaces must be outside the original project");
  }
  try {
    privateDirectory(root);
  } catch {
    fail("WorkspaceUnavailable", "Could not prepare the workspace directory");
  }
  if (await git(project.path, ["worktree", "add", "--detach", "--", path, baseCommit]) === undefined) {
    fail("WorkspaceUnavailable", "Could not create the Git worktree");
  }
  const record = { id, projectId: project.id, path, baseCommit, createdAt: new Date().toISOString() };
  store.createWorkspace(record);
  return record;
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
