import type { ListWorktreeBranchesResult, Project, SessionWorktreeOptions } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import type { Store } from "../storage/store.js";
import { git } from "./git.js";
import { createWorkspace, resolveBase } from "./index.js";
import { repository } from "./metadata.js";
import { removeWorkspace } from "./remove.js";

function rootProject(projects: Project[], id: string) {
  const project = projects.find(p => p.id === id && p.kind !== "scratch");
  if (!project) fail("ProjectNotFound", "Select an existing project");
  if (!repository(project.path, true)) fail("WorkspaceUnavailable", "Select a Git repository root");
  return project;
}

export async function listWorktreeBranches(projects: Project[], id: string): Promise<ListWorktreeBranchesResult> {
  const project = rootProject(projects, id);
  const refs = await git(project.path, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:lstrip=2)", "refs/heads"]);
  if (refs === undefined) fail("WorkspaceUnavailable", "Cannot read local branches");
  const current = repository(project.path, true)?.branch;
  const branches = refs ? refs.split("\n") : [];
  if (!branches.length && !await git(project.path, ["rev-parse", "--verify", "HEAD^{commit}"])) {
    fail("WorktreeEmpty", "Create the first commit before starting a worktree");
  }
  return { type: "ListWorktreeBranchesResult", branches, current: current && branches.includes(current) ? current : undefined };
}

/** 只在新目录建分支。固定起点后，原目录切换分支也不会改变这次检出的内容。 */
export async function createSessionWorktree(store: Store, projects: Project[], id: string, root: string,
  { baseBranch, branchName }: SessionWorktreeOptions) {
  const project = rootProject(projects, id);
  const start = baseBranch ? (await resolveBase(project.path, { type: "Branch", value: baseBranch })).resolvedCommit
    : await git(project.path, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!start) fail("WorktreeEmpty", "Create the first commit before starting a worktree");
  const ref = branchName && "refs/heads/" + branchName;
  if (branchName && ref) {
    if (branchName === "@" || await git(project.path, ["check-ref-format", "--branch", branchName]) !== branchName) {
      fail("InvalidBranchName", "Invalid new branch name");
    }
    if (await git(project.path, ["show-ref", "--verify", "--hash", ref])) {
      fail("BranchExists", "A local branch with that name already exists");
    }
  }
  const commits = new Map<string, string>();
  const record = await createWorkspace(store, project, start, root, undefined, commits);
  async function discard() {
    // 只撤销仍在本次起点、干净且未被锁定的工作树，包括起点本身游离的子仓。
    if (await removeWorkspace(record, root, { commits, empty: [] })) return false;
    store.discardWorkspace(record.id);
    return true;
  }
  if (branchName && await git(record.path, ["switch", "--no-track", "-c", branchName]) === undefined) {
    await discard();
    if (ref && await git(project.path, ["show-ref", "--verify", "--hash", ref])) {
      fail("BranchExists", "A local branch with that name already exists");
    }
    fail("WorkspaceUnavailable", "Cannot create the new branch");
  }
  return {
    record,
    async rollback() {
      // 只撤销本次创建且仍在起点的工作树。用户已接手、分支已移动时保留。
      if (await git(record.path, ["symbolic-ref", "--quiet", "HEAD"]) !== ref) return;
      if (!await discard()) return;
      if (ref && await git(project.path, ["for-each-ref", "--format=%(worktreepath)", ref]) === "") {
        await git(project.path, ["update-ref", "--no-deref", "-d", ref, start]);
      }
    },
  };
}
