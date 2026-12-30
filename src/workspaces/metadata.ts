import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { projectRepositoryKey } from "./git.js";
import type { Project, ProjectRepository, Session, SessionWorkspace } from "@tenonade/protocol";

// 只读 Git 的短文本元数据。目录可能来自未受信任的项目，不打开管道或设备。
function metadata(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.size <= 16_384) return readFileSync(path, "utf8").trimEnd();
}

function atRoot(root: string, marker: string): ProjectRepository | undefined {
  const entry = statSync(marker, { throwIfNoEntry: false });
  if (!entry) return;
  const target = entry.isDirectory() ? marker : /^gitdir: (.+)$/.exec(metadata(marker) ?? "")?.[1];
  if (!target) return;
  const git = realpathSync.native(resolve(root, target));
  const head = metadata(join(git, "HEAD"));
  if (!head) return;
  const branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
  if (!branch && !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(head)) return;
  // 附加工作树的 HEAD 独立，commondir 可能是相对路径。子模块的 .git 也可能是文件。
  const common = metadata(join(git, "commondir"));
  const id = common ? realpathSync.native(resolve(git, common)) : git;
  return { id, root, worktree: id !== git, ...(branch && { branch }) };
}

export function repository(path: string, rootOnly = false) {
  try {
    let root = realpathSync.native(path);
    for (;;) {
      const marker = join(root, ".git");
      if (lstatSync(marker, { throwIfNoEntry: false })) return atRoot(root, marker);
      const parent = dirname(root);
      if (rootOnly || parent === root) return;
      root = parent;
    }
  } catch {
    // 工作区被移动、无权限或 Git 元数据不可读时，仍可列出项目和历史会话。
    return;
  }
}

/** 只信能从工作树根反查到同一公共目录的登记，跳过已删除的工作树。 */
export function projectRoots(path: string) {
  const root = realpathSync.native(path);
  const repo = repository(root);
  const roots = new Map([[root, repo]]);
  if (!repo) return roots;
  const subdir = relative(repo.root, root);
  const include = (candidate: string) => {
    const other = repository(candidate, true);
    if (!other || other.id !== repo.id) return;
    const cwd = join(other.root, subdir);
    // 对应目录必须仍在这个工作树内，不能借软链跳到别处或跨进嵌套仓库。
    if (subdir && (repository(cwd)?.root !== other.root || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory())) return;
    roots.set(cwd, other);
  };
  if (repo.worktree) include(dirname(repo.id));
  const dir = join(repo.id, "worktrees");
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const git = join(dir, entry.name);
      const marker = metadata(join(git, "gitdir"));
      if (marker) include(dirname(resolve(git, marker)));
    }
  }
  return roots;
}

// 列表会被多条连接反复请求。共享在途查询，Git 配置变化立即重读，外部 include 最多缓存一分钟。
const keys = new Map<string, { mtime?: number; expires: number; value: Promise<string | undefined> }>();

export async function withRepositoryKey(project: Project): Promise<Project> {
  const repo = project.repository;
  if (!repo || project.kind === "scratch") return project;
  let mtime: number | undefined;
  try {
    if (repo.root !== project.path && repo.root !== realpathSync.native(project.path)) return project;
    mtime = statSync(join(repo.id, "config"), { throwIfNoEntry: false })?.mtimeMs;
  } catch {
    return project;
  }
  let entry = keys.get(repo.root);
  if (!entry || entry.mtime !== mtime || entry.expires <= Date.now()) {
    entry = { mtime, expires: Date.now() + 60_000, value: projectRepositoryKey(project) };
    keys.set(repo.root, entry);
  }
  const key = await entry.value;
  if (key) repo.repositoryKey = key;
  return project;
}

export function projectList(projects: Project[]) {
  const cache = new Map<string, ProjectRepository | undefined>();
  for (const project of projects) {
    if (!cache.has(project.path)) cache.set(project.path, repository(project.path, project.kind === "scratch"));
    project.repository = cache.get(project.path);
  }
  return projects;
}

export function workspace(path: string, projectId: string): SessionWorkspace {
  const repo = repository(path, projectId.startsWith("scratch:"));
  return { path, ...(repo && { worktree: repo.worktree }), ...(repo?.branch && { branch: repo.branch }) };
}

export function sessionList(sessions: Session[]) {
  const cache = new Map<string, SessionWorkspace>();
  for (const session of sessions) {
    const path = session.workspace?.path;
    if (!path) continue;
    if (!cache.has(path)) cache.set(path, workspace(path, session.projectId));
    session.workspace = cache.get(path);
  }
  return sessions;
}
