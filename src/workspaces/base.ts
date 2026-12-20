import { decodeCommand, type DelegationBase } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { git, projectRemote, repositoryFormat } from "./git.js";

function invalid(): never {
  fail("InvalidBaseRef", "Expected a branch name or a full commit ID");
}

function fetchFailed(): never {
  fail("RemoteFetchFailed", "Check the configured remote and push the requested commit first");
}

async function check(path: string, base: DelegationBase) {
  // 协议包通过 decodeCommand 执行 schema 和 checkBase 校验。
  try {
    const command = decodeCommand({ type: "ResolveDelegationTarget", base });
    if (command?.type !== "ResolveDelegationTarget" || !command.base) invalid();
  } catch {
    invalid();
  }
  const format = await repositoryFormat(path);
  if (!format) fail("WorkspaceUnavailable", "Git project is unavailable");
  if (base.type === "Branch" && await git(path, ["check-ref-format", "--branch", base.value]) !== base.value) invalid();
  return format === "sha256" ? 64 : 40;
}

async function remoteBranch(path: string, remote: string, ref: string) {
  const lines = await git(path, ["ls-remote", "--refs", "--", remote, ref]);
  const entry = lines?.split("\n").find(line => line.endsWith("\t" + ref));
  const id = entry?.split("\t")[0];
  if (!id || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(id)) fetchFailed();
  return id;
}

export async function resolveBase(path: string, base: DelegationBase, fetch = false): Promise<Required<DelegationBase>> {
  const length = await check(path, base);
  // 已预检的分支只复核固定 ID，不再跟随分支。
  let id = base.type === "Commit" ? base.value : base.resolvedCommit;
  let remote: string | undefined;
  if (!id) {
    const ref = "refs/heads/" + base.value;
    id = await git(path, ["show-ref", "--verify", "--hash", ref]);
    if (!id) {
      if (fetch !== true) fail("RemoteBranchMissing", "Select an existing branch or commit");
      remote = (await projectRemote(path))?.name ?? fetchFailed();
      id = await remoteBranch(path, remote, ref);
    }
  }
  // SHA-256 仓库会把 40 位字符串当作缩写，SHA-1 仓库可能把 64 位字符串当作引用。
  if (id.length !== length) invalid();
  let type = await git(path, ["cat-file", "-t", id]);
  if (!type) {
    if (fetch !== true) fail("RemoteCommitMissing", "Push the commit and retry with fetch, or install remote hand");
    remote ??= (await projectRemote(path))?.name ?? fetchFailed();
    // 空 refmap 屏蔽 remote.*.fetch 的跟踪引用映射。只取固定对象，不写 FETCH_HEAD。
    const result = await git(path, ["fetch", "--refmap=", "--no-write-fetch-head", "--no-tags", "--no-prune",
      "--no-prune-tags", "--no-recurse-submodules", "--no-auto-maintenance", "--no-write-commit-graph", "--", remote, id]);
    type = await git(path, ["cat-file", "-t", id]);
    if (result === undefined || !type) fetchFailed();
  }
  if (type !== "commit") invalid();
  return { ...base, resolvedCommit: id };
}
