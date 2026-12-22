import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "@tenonade/protocol";
import { expect, it, vi } from "vitest";
import {
  createWorkspace, matchProjects, MemoryWorkspaceStore, projectRepositoryKey, repositoryKey, resolveBase, workspaceResolver,
} from "../src/workspaces/index.js";
import { FakeRuntime } from "./fake-runtime.js";
import { tempHome, testCore, testProject } from "./helpers.js";
import { repository as readRepository, sessionList } from "../src/workspaces/metadata.js";

function repository(name = "local project") {
  const home = tempHome();
  const path = join(home, name);
  mkdirSync(path);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  git("config", "commit.gpgSign", "false");
  function commit(text: string) {
    writeFileSync(join(path, "file"), text);
    git("add", "file");
    git("commit", "-m", text);
    return git("rev-parse", "HEAD");
  }
  const head = commit("first");
  return { home, path, project: testProject(path), git, commit, head, root: join(home, "work trees") };
}

const missing = "f".repeat(40);
const branch = { type: "Branch", value: "main" } as const;
const error = (code: string) => ({ detail: { type: "CommandError", code } });

it("SSH、SCP、HTTPS 去掉凭据与默认端口，保留自建服务的路径大小写和非默认端口", () => {
  for (const address of ["ssh://user:secret@HOST.test:22/A/b.git/", "git@Host.test:A/b.git?key=secret",
    "https://user:secret@Host.test:443/A/b/#secret"]) {
    expect(repositoryKey(address)).toBe("host.test/A/b");
  }
  expect(repositoryKey("ssh://git@HOST.test:2222/A/b.git")).toBe("host.test:2222/A/b");
  expect(repositoryKey("https://HOST.test:8443/A/b.git")).toBe("host.test:8443/A/b");
  for (const local of ["file:///tmp/repo", "../work", "/tmp/a:b", "C:\\work", "C:/work", "https://bad:port/abc"]) {
    expect(repositoryKey(local)).toBeUndefined();
  }
});

it("只返回授权范围内同仓的全部项目，显式 ID 优先，无 remote 时不推断", async () => {
  const first = repository();
  const second = repository();
  const other = { ...second.project, id: "second" };
  expect(await projectRepositoryKey(first.project)).toBeUndefined();
  first.git("remote", "add", "upstream", "git@github.com:TenonADE/Repo.git");
  const key = await projectRepositoryKey(first.project);
  expect(key).toBe("github.com/tenonade/repo");
  first.git("remote", "add", "fork", "git@github.com:other/repo.git");
  expect(await projectRepositoryKey(first.project)).toBeUndefined();
  first.git("remote", "add", "origin", "https://user:secret@github.com/TenonADE/Repo.git?token=secret");
  second.git("remote", "add", "origin", "ssh://git@github.com/tenonade/repo");
  const projects = [first.project, other, { ...other, id: "tmp", kind: "scratch" as const }];
  expect(await matchProjects(projects, { repositoryKey: key })).toEqual([first.project, other]);
  expect(await matchProjects([other], { projectId: first.project.id })).toEqual([]);
  expect(await matchProjects(projects, { projectId: other.id, repositoryKey: "wrong" })).toEqual([other]);
});

it("拒绝非法基线、表达式和非提交对象，区分缺失分支、提交和无 remote", async () => {
  const { path, git, head } = repository();
  for (const value of ["HEAD", "@", "-f", "../bad", "main~1", "main:foo", "main.lock", "@{-1}", "bad name"]) {
    await expect(resolveBase(path, { type: "Branch", value }, true)).rejects.toMatchObject(error("InvalidBaseRef"));
  }
  const hexBranch = "a".repeat(64);
  git("branch", hexBranch);
  for (const value of ["HEAD", head.slice(0, 8), hexBranch, git("rev-parse", "HEAD:file")]) {
    await expect(resolveBase(path, { type: "Commit", value })).rejects.toMatchObject(error("InvalidBaseRef"));
  }
  await expect(resolveBase(path, { type: "Commit", value: head, resolvedCommit: missing })).rejects.toMatchObject(error("InvalidBaseRef"));
  await expect(resolveBase(path, { type: "Commit", value: missing })).rejects.toMatchObject(error("RemoteCommitMissing"));
  await expect(resolveBase(path, { type: "Branch", value: "missing" })).rejects.toMatchObject(error("RemoteBranchMissing"));
  await expect(resolveBase(path, { type: "Commit", value: missing }, true)).rejects.toMatchObject(error("RemoteFetchFailed"));
  expect(await resolveBase(path, { type: "Commit", value: head }, true)).toMatchObject({ resolvedCommit: head });
});

it("默认不触发部分克隆的隐式拉取，显式失败时不泄露 Git 的凭据或错误输出", async () => {
  const { path, git, head, project, root } = repository();
  git("remote", "add", "origin", "ssh://secret@host.test/repo");
  git("config", "remote.origin.promisor", "true");
  git("config", "ssh.variant", "ssh");
  git("config", "core.sshCommand", "touch attempted; echo secret >&2; exit 1;");
  const attempted = join(path, "attempted");
  expect(await projectRepositoryKey(project)).toBe("host.test/repo");
  const base = { type: "Commit", value: missing } as const;
  await expect(resolveBase(path, base)).rejects.toMatchObject(error("RemoteCommitMissing"));
  await expect(resolveBase(path, { type: "Branch", value: "missing" }, false)).rejects.toMatchObject(error("RemoteBranchMissing"));
  await createWorkspace(new MemoryWorkspaceStore(), project, head, root);
  expect(existsSync(attempted)).toBe(false);
  const failure = await resolveBase(path, base, true).catch(err => err);
  expect(failure).toMatchObject(error("RemoteFetchFailed"));
  expect(String(failure) + JSON.stringify(failure)).not.toContain("secret");
  expect(existsSync(attempted)).toBe(true);
});

function dirty(repo: ReturnType<typeof repository>) {
  const { git, path } = repo;
  writeFileSync(join(path, "file"), "staged");
  git("add", "file");
  writeFileSync(join(path, "file"), "unstaged");
  writeFileSync(join(path, "new"), "untracked");
  writeFileSync(join(path, ".git/FETCH_HEAD"), "unchanged");
  return () => ({
    branch: git("symbolic-ref", "HEAD"), refs: git("show-ref"), index: readFileSync(join(path, ".git/index")),
    fetch: readFileSync(join(path, ".git/FETCH_HEAD"), "utf8"), tracked: readFileSync(join(path, "file"), "utf8"),
    untracked: readFileSync(join(path, "new"), "utf8"),
  });
}

it("显式 fetch 仅从已配置的 remote 补齐分支或提交对象，不写引用、索引或工作目录", async () => {
  const remote = repository("configured remote");
  const local = repository();
  const tip = remote.commit("remote branch");
  remote.git("branch", "feature/x");
  remote.git("tag", "tagged");
  const next = remote.commit("new tip");
  local.git("remote", "add", "origin", remote.path);
  const snapshot = dirty(local);
  const before = snapshot();
  const feature = { type: "Branch", value: "feature/x" } as const;
  await expect(resolveBase(local.path, feature)).rejects.toMatchObject(error("RemoteBranchMissing"));
  expect(await resolveBase(local.path, feature, true)).toEqual({ ...feature, resolvedCommit: tip });
  expect(local.git("cat-file", "-t", tip)).toBe("commit");
  await expect(resolveBase(local.path, { type: "Commit", value: next })).rejects.toMatchObject(error("RemoteCommitMissing"));
  expect(await resolveBase(local.path, { type: "Commit", value: next }, true)).toMatchObject({ resolvedCommit: next });
  expect(snapshot()).toEqual(before);
});

it("分支移动后仍从已预检的提交并发创建独立 detached worktree，保留脏目录和索引", async () => {
  const repo = repository();
  const { path, head, project, root } = repo;
  const fixed = await resolveBase(path, branch);
  expect(fixed.resolvedCommit).toBe(head);
  repo.commit("moved");
  expect(await resolveBase(path, fixed)).toEqual(fixed);
  const snapshot = dirty(repo);
  const before = snapshot();
  const store = new MemoryWorkspaceStore();
  await expect(createWorkspace(store, project, fixed.resolvedCommit, join(path, "nested")))
    .rejects.toMatchObject(error("WorkspaceUnavailable"));
  const create = () => createWorkspace(store, project, fixed.resolvedCommit, root);
  const [one, two] = await Promise.all([create(), create()]);
  expect(one.id).not.toBe(two.id);
  expect(one.path).not.toBe(two.path);
  for (const workspace of [one, two]) {
    expect(store.getWorkspace(workspace.id)).toEqual(workspace);
    expect(workspaceResolver(store)(workspace.id, project.id)).toBe(workspace.path);
    expect(repo.git("-C", workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(repo.git("-C", workspace.path, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(workspace.path, "file"), "utf8")).toBe("first");
  }
  expect(snapshot()).toEqual(before);
});

it("同仓多工作树共用仓库 ID，嵌套目录取各自分支，列表同一路径只解析一次", async () => {
  const { path, git, project, root } = repository();
  const sub = join(path, "dir");
  mkdirSync(sub);
  git("worktree", "add", "-b", "feat/demo", root);
  const main = readRepository(sub)!;
  expect(main).toMatchObject({ root: path, branch: "main", worktree: false });
  expect(readRepository(sub, true)).toBeUndefined();
  expect(readRepository(root)).toEqual({ ...main, root, branch: "feat/demo", worktree: true });
  const { create, call, store } = testCore(new FakeRuntime(), project);
  const session = await create();
  expect(session.workspace).toEqual({ path, branch: "main", worktree: false });
  git("switch", "-c", "review");
  const list = sessionList(Array.from({ length: 500 }, () => ({ ...session })));
  expect(new Set(list.map(s => s.workspace)).size).toBe(1);
  expect(await call({ type: "ListProjects" })).toMatchObject({ projects: [{ repository: { branch: "review" } }] });
  expect(await call({ type: "ListSessions" })).toMatchObject({ sessions: [{ workspace: { branch: "review" } }] });
  expect(store.snapshot(session.id).entities[0]).toMatchObject({ workspace: { branch: "review" } });
  const changes = vi.fn();
  store.lists.on("changed", changes);
  await call({ type: "SendTurn", sessionId: session.id, text: "hello" });
  await vi.waitFor(() => expect(store.session(session.id).workspace?.branch).toBe("review"));
  expect(changes).toHaveBeenCalledWith("projects");
  expect(changes).toHaveBeenCalledWith("sessions");
  git("switch", "--detach");
  expect(readRepository(sub)).toEqual({ id: main.id, root: path, worktree: false });
  expect((await call({ type: "ListSessions" }))).toMatchObject({ sessions: [{ workspace: { path, worktree: false } }] });
  expect(store.snapshot(session.id).entities[0]).not.toHaveProperty("workspace.branch");
});

it("打开、重启续聊、交接和分叉使用同一工作区，记录或目录丢失时拒绝回退", async () => {
  const { project, head, root, home } = repository();
  const db = join(home, "sessions.db");
  const driver = new FakeRuntime();
  const start = vi.spyOn(driver, "startSession");
  const f = testCore(driver, project, db);
  const workspaces = new MemoryWorkspaceStore();
  const record = await createWorkspace(workspaces, project, head, root);
  const session: Session = {
    type: "Session", kind: "main", id: "s", projectId: project.id, runtimeId: f.runtime.id,
    workspaceId: record.id, config: {}, canDelegate: false, readOnly: false,
  };
  const open = () => f.core.runs.open(session, new AbortController().signal);
  const unavailable = error("WorkspaceUnavailable");
  await expect(open()).rejects.toMatchObject(unavailable);
  f.core.runs.resolveWorkspace = workspaceResolver(workspaces);
  expect(() => f.core.runs.resolveWorkspace!(record.id, "wrong")).toThrow();
  await expect(f.core.runs.open({ ...session, workspaceId: "unknown" }, new AbortController().signal))
    .rejects.toMatchObject(unavailable);
  expect(start).not.toHaveBeenCalled();
  const live = await open();
  expect(session.workspace).toEqual({ path: record.path, worktree: true });
  expect(session.workspace?.branch).toBeUndefined();
  const input = { session: { workspaceId: record.id, projectId: project.id }, project: { id: project.id, path: record.path } };
  expect(start.mock.calls[0]![0]).toMatchObject(input);
  f.store.commit(session.id, [{ type: "SessionCreated", session }, { type: "RunStarted", run: live.run }]);
  f.core.runs.live.set(session.id, live);
  const send = { type: "SendTurn", sessionId: session.id, text: "first" } as const;
  const turn = await f.call(send);
  if (turn.type !== "Turn") throw new Error();
  await vi.waitFor(() => expect(f.store.snapshot(session.id).entities.at(-1)).toMatchObject({ status: "completed" }));
  await f.core.close();

  const next = testCore(driver, project, db);
  next.core.runs.resolveWorkspace = workspaceResolver(workspaces);
  const resume = vi.spyOn(driver, "resumeSession");
  await next.call({ ...send, text: "again" });
  expect(resume.mock.calls[0]![0]).toMatchObject(input);
  await vi.waitFor(() => expect(next.store.snapshot(session.id).entities.at(-1)).toMatchObject({ status: "completed" }));
  const other = Object.assign(new FakeRuntime(), { accountId: "another" });
  const target = vi.spyOn(other, "startSession");
  const toRuntimeId = next.registry.register(other).id;
  await next.call({ type: "Handoff", sessionId: session.id, toRuntimeId });
  expect(target.mock.calls[0]![0]).toMatchObject(input);
  const fork = { type: "ForkSession", sessionId: session.id, at: { kind: "turn", id: turn.id } } as const;
  expect(await next.call(fork)).toMatchObject(input.session);
  expect(target.mock.calls[1]![0]).toMatchObject(input);
  expect(next.core.runs.projects()[0]!.path).toBe(project.path);
  renameSync(record.path, record.path + "-moved");
  await expect(next.call(send)).rejects.toMatchObject(unavailable);
  await expect(next.call(fork)).rejects.toMatchObject(unavailable);
  expect(target).toHaveBeenCalledTimes(2);
});
