import type { DelegationTargets, ListDelegationTargets } from "@tenonade/protocol";
import { projectRepositoryKey } from "../workspaces/index.js";
import type { Core } from "./core.js";
import { checkCancelled, fail } from "./errors.js";
import { requireComputer } from "./remote-projects.js";

export async function remoteTargets(
  core: Core, { sessionId, peerId, sourceProjectId, projectId }: ListDelegationTargets, signal: AbortSignal, scoped = false, requestId?: string,
): Promise<DelegationTargets> {
  const parent = core.store.session(sessionId);
  if (core.links.checkPath(parent, core.deviceId).inbound) fail("PermissionDenied", "Cannot forward a remote delegation");
  const peers = core.remote?.peers;
  const online = peers?.list().filter(peer => peer.outboundEnabled && peer.state === "online" &&
    (!peerId || peer.peerId === peerId));
  const result: DelegationTargets = { type: "DelegationTargets", targets: [] };
  if (projectId) requireComputer(peers, peerId!);
  if (!peers || !online?.length) return result;

  if (projectId) {
    const { targets } = await peers.request(peerId!, { type: "ResolveDelegationTarget", projectId }, requestId);
    checkCancelled(signal);
    return { ...result, targets };
  }

  // 用户可显式选择其他已授权项目。MCP 只向 B 请求当前仓库的匹配项，无法识别时不查全目录。
  const project = (scoped || sourceProjectId) && core.runs.projects().find(p => p.id === (sourceProjectId ?? parent.projectId));
  if (sourceProjectId && !project) fail("NotFound", "Unknown source project");
  const repositoryKey = project ? await projectRepositoryKey(project) : undefined;
  if (scoped && !repositoryKey) return result;
  checkCancelled(signal);
  const groups = await Promise.all(online.map(async peer => {
    const { targets } = await peers.request(peer.peerId, { type: "ResolveDelegationTarget", repositoryKey }, requestId)
      .catch(error => {
        // 查询期间已断开的对端不应阻断其他在线目标。
        if (peers.status(peer.peerId) !== peer) return { targets: [] };
        throw error;
      });
    if (targets.some(t => t.peerId !== peer.peerId || t.deviceId !== peer.deviceId)) {
      fail("PeerIdentityMismatch", "Unexpected peer in delegation directory");
    }
    return scoped ? targets.filter(t => t.match === "repository" && t.projectId) : targets;
  }));
  checkCancelled(signal);
  result.targets = groups.flat();
  return result;
}
