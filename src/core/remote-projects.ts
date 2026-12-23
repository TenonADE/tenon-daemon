import type { ManagedRemoteProject, RemoteComputer, RemoteProjects, Session, SessionPlugin } from "@tenonade/protocol";
import type { PeerManager } from "../peers/manager.js";
import { fail, RequestError } from "./errors.js";

/** 会话工具和记忆里的写法。项目 ID 默认是路径，不同电脑上可能相同。 */
export function remoteProjectId({ peerId, projectId }: Pick<ManagedRemoteProject, "peerId" | "projectId">) {
  return peerId + ":" + projectId;
}

export function parseRemoteProject(id: unknown) {
  const [, peerId, projectId] = typeof id === "string" && /^([A-Za-z0-9_-]{43}):(.+)$/s.exec(id) || [];
  return peerId && projectId ? { peerId, projectId } : undefined;
}

/** 能查询项目和会话的已连接电脑。 */
export function requireComputer(peers: PeerManager | undefined, peerId: string) {
  const peer = peers?.status(peerId) ?? fail("TargetOffline", "This computer is not connected");
  if (!peers!.online(peerId).features.remoteProjects) {
    fail("PeerUnsupported", `Update Tenon on ${peer.name} to use its projects and tasks from here`);
  }
  return peer;
}

function code(error: unknown) {
  return error instanceof RequestError && error.detail.type === "CommandError" ? error.detail.code : "TargetOffline";
}

export async function listRemoteProjects(peers?: PeerManager, selected: ManagedRemoteProject[] = []): Promise<RemoteProjects> {
  const computers = await Promise.all((peers?.list() ?? []).filter(peer => peer.outboundRegistered)
    .map(async ({ peerId, name, state, error }) => {
      const computer: RemoteComputer = { peerId, name, state, error, projects: [] };
      if (state !== "online") return computer;
      try {
        requireComputer(peers, peerId);
        const { projects } = await peers!.request(peerId, { type: "ListPeerProjects" });
        computer.projects = projects.map(({ id, name }) => ({ id, name }));
      } catch (error) {
        computer.error = code(error);
      }
      return computer;
    }));
  for (const { peerId, projectId, name = projectId, computer = peerId } of selected) {
    let owner = computers.find(item => item.peerId === peerId);
    if (!owner) computers.push(owner = { peerId, name: computer, state: "disabled", error: "RemoteDelegationDisabled", projects: [] });
    if (owner.projects.some(project => project.id === projectId)) continue;
    const { state, error } = owner;
    owner.projects.push({ id: projectId, name, unavailable: state === "online" && !error ? "removed"
      : error === "PeerUnsupported" ? "unsupported"
      : error === "RemoteDelegationDisabled" || error === "PeerIdentityMismatch" ? "revoked" : "offline" });
  }
  return { type: "RemoteProjects", computers };
}

/** 新选的项目须由对方确认存在。已选的沿用保存的名称，对方离线也不妨碍修改其他项目。 */
export async function resolveBindings(peers: PeerManager | undefined, bindings: SessionPlugin[], session?: Session) {
  const saved = session?.plugins?.flatMap(p => p.remoteProjects ?? []) ?? [];
  return Promise.all(bindings.map(async binding => {
    if (!binding.remoteProjects) return binding;
    const remoteProjects = await Promise.all(binding.remoteProjects.map(async ({ peerId, projectId }) => {
      const previous = saved.find(p => p.peerId === peerId && p.projectId === projectId);
      if (previous) return previous;
      const { name: computer } = requireComputer(peers, peerId);
      const { projects } = await peers!.request(peerId, { type: "ListPeerProjects" });
      const project = projects.find(p => p.id === projectId) ?? fail("RemoteProjectMissing", `Project not found on ${computer}`);
      return { peerId, projectId, name: project.name, computer };
    }));
    return { ...binding, remoteProjects: remoteProjects as SessionPlugin["remoteProjects"] };
  }));
}
