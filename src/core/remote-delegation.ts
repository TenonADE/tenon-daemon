import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
  remoteDelegationPathError, resolveDelegate, type AcceptRemoteDelegation, type Delegate, type DelegationItem,
  type DelegationTarget, type ParentContext, type RemoteDelegationStatus, type ResolveDelegationTarget,
  type ResolvedTarget, type Session, type SessionRef,
} from "@tenonade/protocol";
import { authorizeInbound, requireMode } from "../peers/authorization.js";
import type { PeerHandler, PeerManager } from "../peers/manager.js";
import { requireConfig } from "../runtime/registry.js";
import type { Inbound } from "../storage/remote.js";
import { createWorkspace, matchProjects, projectRepositoryKey, resolveBase } from "../workspaces/index.js";
import { git, repositoryFormat } from "../workspaces/git.js";
import { checkCard, delegatedTitle, openDelegated, permission } from "./delegation.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import type { LiveRun, Runs } from "./runs.js";

function status({ request, delegation, changeSeq, reason }: Inbound): RemoteDelegationStatus {
  return { type: "RemoteDelegationStatus", key: request.key, delegation, changeSeq, reason };
}

function missingProject(): never {
  fail("RemoteProjectMissing", "No matching project. Install remote hand to sync and register the project");
}

export class RemoteDelegations {
  readonly accepting = new Set<Promise<RemoteDelegationStatus>>();

  constructor(
    private readonly runs: Runs,
    readonly peers: PeerManager,
    private readonly shutdown: AbortSignal,
    private readonly start: (child: Session, live: LiveRun, task: string) => void,
  ) {}

  private target({ targetPeerId, targetDeviceId }: Delegate) {
    if (!targetPeerId && !targetDeviceId) fail("TargetOffline", "Select a remote peer");
    const matches = this.peers.list().filter(peer => targetPeerId
      ? peer.peerId === targetPeerId : peer.deviceId === targetDeviceId);
    if (matches.length > 1) fail("AmbiguousDevice", "Select a peer by public key");
    const peer = matches[0] ?? fail("TargetOffline", "Unknown target");
    if (targetDeviceId && peer.deviceId !== targetDeviceId) fail("PeerIdentityMismatch", "Target device mismatch");
    if (!peer.outboundEnabled) fail("RemoteDelegationDisabled", "Outbound delegation disabled");
    if (peer.state !== "online") fail(peer.error ?? "TargetOffline", "Peer is not connected");
    return peer;
  }

  private context(parent: Session, path: SessionRef[]): ParentContext {
    const live = this.runs.live.get(parent.id);
    const runtime = this.runs.registry.get(parent.runtimeId).runtime;
    const permissionMode = permission(runtime, parent.config, live?.native);
    const unattended = parent.unattended ?? false;
    requireMode("full", permissionMode, undefined, unattended);
    return {
      path: path as ParentContext["path"], rootDeviceId: path[0]!.deviceId, rootSessionId: path[0]!.sessionId,
      permissionMode, unattended, canSteer: runtime.capabilities.steer &&
        (!live || (live.native.capabilities?.steer !== false && !!live.native.steerTurn)),
    };
  }

  async launch(parent: Session, command: Delegate, path: SessionRef[], signal: AbortSignal, turnId?: string) {
    const { peerId, deviceId } = this.target(command);
    const problem = remoteDelegationPathError(path, parent.canDelegate, deviceId);
    if (problem) throw new RequestError(problem);
    if (deviceId === path[0]!.deviceId) fail("AmbiguousDevice", "Source and target device IDs coincide");
    const { store } = this.runs;
    const { targetRuntimeId, task, canDelegate, fetch = false } = command;
    const initial = this.context(parent, path);
    requireMode("full", initial.permissionMode, command.config?.permissionMode, initial.unattended);
    const source = this.runs.projects().find(project => project.id === parent.projectId && project.kind !== "scratch");
    const repositoryKey = !command.projectId && source ? await projectRepositoryKey(source) : undefined;
    if (!command.projectId && !repositoryKey) fail("RemoteProjectRequired", "Select a registered target project");
    let base = command.base;
    if (!base) {
      const cwd = parent.workspaceId ? this.runs.resolveWorkspace!(parent.workspaceId, parent.projectId) : source?.path;
      const head = cwd && await repositoryFormat(cwd) && await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (!head) fail("InvalidBaseRef", "Select a branch or a full commit ID");
      base = { type: "Commit", value: head };
    }
    checkCancelled(signal);
    const resolved = await this.peers.request(peerId, {
      type: "ResolveDelegationTarget", targetRuntimeId, projectId: command.projectId, repositoryKey, base, fetch,
    });
    checkCancelled(signal);
    const target = resolved.targets[0];
    if (!target?.projectId || !resolved.base || target.peerId !== peerId || target.deviceId !== deviceId ||
        target.runtime.id !== targetRuntimeId || (command.projectId && command.projectId !== target.projectId) ||
        resolved.base.type !== base.type || resolved.base.value !== base.value ||
        (base.resolvedCommit && resolved.base.resolvedCommit !== base.resolvedCommit)) {
      fail("PeerIdentityMismatch", "Resolved target does not match request");
    }
    const { runtime, projectId, access } = target;
    const current = store.session(parent.id);
    const parentContext = this.context(current, path);
    const { config, notification } = resolveDelegate({ ...command, projectId }, current, runtime);
    if (notification === "steer" && !parentContext.canSteer) fail("PermissionDenied", "Parent cannot steer");
    const permissionMode = permission(runtime, config);
    requireMode(access, parentContext.permissionMode, permissionMode, parentContext.unattended, runtime);
    requireConfig(runtime, config);
    const key = { parentSessionId: parent.id, delegationId: command.delegationId };
    const request: AcceptRemoteDelegation = {
      type: "AcceptRemoteDelegation", key, targetRuntimeId, projectId, base: resolved.base, fetch,
      task, canDelegate, config: command.config, notification, parentContext,
    };
    const item: DelegationItem = {
      type: "delegation", id: randomUUID(), status: "pending", turnId, notification, task,
      delegation: {
        type: "Delegation", id: key.delegationId, parentSessionId: parent.id, parentDeviceId: parentContext.rootDeviceId,
        rootSessionId: parentContext.rootSessionId, rootDeviceId: parentContext.rootDeviceId, depth: path.length,
        deviceId, targetPeerId: peerId, projectId, base: resolved.base, runtimeId: targetRuntimeId, canDelegate,
        effectiveAccess: access, permissionMode, state: "queued", revision: 0,
      },
    };
    checkCard(item);
    this.target({ ...command, targetPeerId: peerId, targetDeviceId: deviceId });
    const queued = store.remote.queue(command, request, item);
    if (!queued.created) return queued.item.delegation;
    try {
      const result = await this.peers.request(peerId, request);
      const d = result.delegation;
      if (d.deviceId !== deviceId || d.parentDeviceId !== parentContext.rootDeviceId ||
          d.id !== key.delegationId || d.parentSessionId !== parent.id || d.projectId !== projectId) {
        throw new Error("Unexpected remote delegation");
      }
      // 状态快照不能代替已完整接收的回执，也不能推进补推游标。
      store.remote.updateOutbound(key, { ...d, reason: result.reason });
    } catch (error) {
      if (error instanceof RequestError && !(error.detail.type === "CommandError" &&
          ["TargetOffline", "InternalError"].includes(error.detail.code))) {
        store.remote.updateOutbound(key, { state: "failed", reason: error.message.slice(0, 256) });
        throw error;
      }
      store.remote.updateOutbound(key, { state: "unknown", reason: "Remote acceptance unconfirmed" });
    }
    return store.work.get(parent.id, key.delegationId).delegation;
  }

  readonly handleRequest: PeerHandler = async ({ sourcePeerId }, { command }, signal) => {
    switch (command.type) {
      case "ResolveDelegationTarget": return this.resolve(sourcePeerId, command);
      case "AcceptRemoteDelegation": {
        const operation = this.accept(sourcePeerId, command, signal);
        this.accepting.add(operation);
        try { return await operation; } finally { this.accepting.delete(operation); }
      }
      default: fail("PeerUnsupported", "Unsupported remote command");
    }
  };

  private async resolve(source: string, command: ResolveDelegationTarget): Promise<ResolvedTarget> {
    const { lan } = this.peers;
    const { targetRuntimeId, projectId, repositoryKey, base, fetch } = command;
    const { peerId, deviceId } = lan.identity;
    const projects = this.runs.projects().filter(project => {
      if (project.kind === "scratch" || (projectId && project.id !== projectId)) return false;
      try {
        lan.authorize(source, { type: "ResolveDelegationTarget" }, project.id);
        return true;
      } catch (error) {
        if (error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "PermissionDenied") return false;
        throw error;
      }
    });
    const matches = await matchProjects(projects, command);
    if (base && !projectId && !repositoryKey) fail("RemoteProjectRequired", "Select a registered target project");
    if (!matches.length && (base || projectId)) missingProject();
    if (base && matches.length !== 1) fail("AmbiguousProject", "Select one matching project");
    const runtimes = targetRuntimeId ? [await this.runs.registry.discover(targetRuntimeId)] : this.runs.registry.list();
    const targets: DelegationTarget[] = [];
    for (const project of matches) {
      const access = lan.authorize(source, command, project.id);
      for (const runtime of runtimes) {
        targets.push({ peerId, deviceId, runtime, access, projectId: project.id, projectName: project.name,
          match: projectId ? "explicit" : repositoryKey ? "repository" : undefined });
      }
    }
    if (!base) return { type: "ResolvedTarget", targets };
    if (targets.length !== 1) fail("NotFound", "Select a target runtime");
    const resolved = await resolveBase(matches[0]!.path, base, fetch);
    targets[0]!.access = lan.authorize(source, command, matches[0]!.id);
    return { type: "ResolvedTarget", targets, base: resolved };
  }

  private async accept(source: string, request: AcceptRemoteDelegation, signal: AbortSignal) {
    const { lan } = this.peers;
    const { store, registry } = this.runs;
    const { key, parentContext, projectId, targetRuntimeId, task, canDelegate, base, fetch } = request;
    const { rootDeviceId, path, permissionMode: parentMode, unattended } = parentContext;
    if (lan.sources().find(peer => peer.peerId === source)?.deviceId !== rootDeviceId ||
        rootDeviceId === lan.identity.deviceId) fail("PermissionDenied", "Invalid parent device");
    const previous = store.remote.inbound(source, key, request);
    if (previous) return status(previous);
    const id = randomUUID();
    const problem = remoteDelegationPathError(path, true, lan.identity.deviceId, id);
    if (problem) throw new RequestError(problem);
    const project = this.runs.projects().find(p => p.id === projectId && p.kind !== "scratch") ?? missingProject();
    const runtime = await registry.discover(targetRuntimeId);
    const config = { ...(runtime.capabilities.permissionModes.includes("auto") && { permissionMode: "auto" as const }),
      ...request.config };
    const permissionMode = permission(runtime, config);
    const access = lan.authorize(source, request, project.id);
    requireMode(access, parentMode, permissionMode, unattended, runtime);
    requireConfig(runtime, config);
    const { resolvedCommit } = await resolveBase(project.path, base, fetch);
    checkCancelled(signal);
    checkCancelled(this.shutdown);
    const effectiveAccess = lan.authorize(source, request, project.id);
    requireMode(effectiveAccess, parentMode, permissionMode, unattended, runtime);
    const { created, record } = store.remote.accept(source, request, {
      childSessionId: id, deviceId: runtime.deviceId, config, permissionMode, effectiveAccess,
    });
    if (!created) return status(record);

    // 从唯一登记开始，连接断开不能中止或重发首轮。只有 daemon 退出会中止启动。
    let live: LiveRun | undefined;
    try {
      const root = join(dirname(this.runs.config), "data", "workspaces");
      const workspace = await createWorkspace(store, project, resolvedCommit, root);
      store.remote.bindWorkspace(id, workspace.id);
      const child: Session = {
        type: "Session", id, projectId, workspaceId: workspace.id, runtimeId: runtime.id, title: delegatedTitle(task),
        kind: "main", readOnly: false, config, canDelegate, unattended,
        delegatedFrom: { deviceId: rootDeviceId, peerId: source, sessionId: key.parentSessionId, delegationId: key.delegationId },
      };
      live = await openDelegated(this.runs, child, runtime, request, this.shutdown);
      checkCancelled(this.shutdown);
      const actual = permission(runtime, child.config, live.native);
      const granted = authorizeInbound(lan, record, projectId, runtime, actual, unattended);
      store.remote.change(id, { state: "running", permissionMode: actual, effectiveAccess: granted });
      this.start(child, live, task);
      return status(store.remote.byChild(id)!);
    } catch (error) {
      const reason = error instanceof RequestError ? error.message.slice(0, 256) : "Runtime start failed";
      store.remote.change(id, { state: "failed", reason });
      await live?.native.close();
      throw error;
    }
  }
}
