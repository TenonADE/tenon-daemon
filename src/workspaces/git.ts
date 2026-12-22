import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Project, ResolveDelegationTarget } from "@tenonade/protocol";

const run = promisify(execFile);

// 项目的 Git 配置不受信任，不运行它指定的钩子和文件监视程序。
export function gitCommand(args: string[]) {
  const network = args[0] === "ls-remote" || args[0] === "fetch";
  const env = {
    ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined,
    GIT_COMMON_DIR: undefined, GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1",
    ...(!network && { GIT_ALLOW_PROTOCOL: "" }),
  };
  return { env, args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", ...args] };
}

// Git 的错误和 stderr 可能带有完整 remote 地址，不向上游传递。
export async function git(cwd: string, args: string[]): Promise<string | undefined> {
  const command = gitCommand(args);
  try {
    const { stdout } = await run("git", command.args, { cwd, env: command.env });
    return stdout.trimEnd();
  } catch {
    return undefined;
  }
}

// 不把碰巧位于其他仓库内的普通目录当作该仓库根目录。
export async function repositoryFormat(path: string) {
  const info = await git(path, ["rev-parse", "--show-prefix", "--is-inside-work-tree", "--show-object-format"]);
  const [prefix, inside, format] = info?.split("\n") ?? [];
  if (prefix === "" && inside === "true") return format;
}

export function repositoryKey(address: string): string | undefined {
  let url: URL;
  try {
    if (/^[a-z]+:\/\//i.test(address)) {
      url = new URL(address);
      if (url.protocol !== "ssh:" && url.protocol !== "https:") return;
    } else {
      const scp = /^(?:[^@/:\s]+@)?(\[[^\]]+\]|[\w.-]+):(.+)$/.exec(address);
      if (!scp || /^(?:[a-z]|file):/i.test(address) || scp[2]!.startsWith(":")) return;
      url = new URL("ssh://" + scp[1] + "/" + scp[2]);
    }
  } catch {
    return;
  }
  const host = url.hostname.toLowerCase();
  const port = url.protocol === "ssh:" && url.port === "22" ? "" : url.port;
  const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!host || !path) return;
  return host + (port ? ":" + port : "") + "/" + (host === "github.com" ? path.toLowerCase() : path);
}

export async function projectRemote(path: string) {
  const names = (await git(path, ["remote"]))?.split("\n").filter(Boolean) ?? [];
  const candidates = names.includes("origin") ? ["origin"] : names;
  const remotes = [];
  for (const name of candidates) {
    const address = await git(path, ["remote", "get-url", "--", name]);
    if (!address) continue;
    const key = repositoryKey(address);
    if (key || candidates.length === 1) remotes.push({ name, key });
  }
  if (remotes.length === 1) return remotes[0];
}

export async function projectRepositoryKey(project: Project) {
  if (project.kind === "scratch" || !await repositoryFormat(project.path)) return;
  return (await projectRemote(project.path))?.key;
}

// 目录由调用方按 peer 授权过滤。无条件的目录查询保留所有已登记项目。
export async function matchProjects(
  authorized: readonly Project[], target: Pick<ResolveDelegationTarget, "projectId" | "repositoryKey">,
): Promise<Project[]> {
  const projects = authorized.filter(project => project.kind !== "scratch");
  if (target.projectId !== undefined) return projects.filter(project => project.id === target.projectId);
  if (!target.repositoryKey) return projects;
  const matches = [];
  for (const project of projects) {
    if (await projectRepositoryKey(project) === target.repositoryKey) matches.push(project);
  }
  return matches;
}
