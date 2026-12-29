import { randomUUID } from "node:crypto";
import { workspaceRoot } from "../workspaces/archive.js";
import { removeWorkspace } from "../workspaces/remove.js";
import type { WorkspaceRecord } from "../workspaces/index.js";
import {
  checkDelegationTree, type DelegationTree, type CancelRemoteDelegation, type AckRemoteReceipt, type PeerEvent, type RemoteDelegationKey, type Delegation,
  higherPermission, remoteDelegationPathError, resolveDelegate, type AcceptRemoteDelegation, type Delegate, type DelegationItem,
  type DelegationTarget, type ParentContext, type RemoteDelegationStatus, type ResolveDelegationTarget,
  type ResolvedTarget, type Session, type SessionRef,
  type CommandResult, type ListPeerProjects, type ListPeerSessions, type Ok, type ReadPeerSession, type SendRemoteMessage,
  type SendTurn, type SteerTurn,
} from "@tenonade/protocol";
import { authorizeInbound, requireMode } from "../peers/authorization.js";
import { quotaPrefix } from "../peers/features.js";
import type { PeerHandler, PeerManager } from "../peers/manager.js";
import { requireConfig } from "../runtime/registry.js";
import { remoteNotification, type Inbound, type Outbound } from "../storage/remote.js";
import { createWorkspace, matchProjects, projectRepositoryKey, resolveBase } from "../workspaces/index.js";
import { git, repositoryFormat } from "../workspaces/git.js";
import { type Delegations, checkCard, delegatedTitle, openDelegated, permission } from "./delegation.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import { readForPeer, type Sender } from "./history.js";
import { requireComputer } from "./remote-projects.js";
import type { Approvals } from "./approvals.js";
import type { LiveRun, Runs } from "./runs.js";
import { localGroups, type TaskGroups } from "./task-groups.js";

function status({ request, delegation, changeSeq, reason }: Inbound): RemoteDelegationStatus {
  return { type: "RemoteDelegationStatus", key: request.key, delegation, changeSeq, reason };
}

type Key = RemoteDelegationKey;
type Watch = { key: Key; peerId: string; retry: boolean };

function verify(link: Outbound, d: Delegation) {
  const previous = link.item.delegation;
  if (d.id !== previous.id || d.parentSessionId !== previous.parentSessionId || d.deviceId !== previous.deviceId ||
      d.parentDeviceId !== previous.parentDeviceId || d.rootSessionId !== previous.rootSessionId ||
      d.rootDeviceId !== previous.rootDeviceId || d.projectId !== previous.projectId || d.depth !== previous.depth ||
      d.canDelegate !== previous.canDelegate || !d.childSessionId ||
      (previous.childSessionId && d.childSessionId !== previous.childSessionId) ||
      d.base?.resolvedCommit !== previous.base?.resolvedCommit || d.revision < link.revision) {
    fail("DelegationConflict", "Remote delegation does not match the registered link");
  }
}

function keyOf({ parentSessionId, delegationId }: Key) {
  return JSON.stringify([parentSessionId, delegationId]);
}

function idle(d: Delegation) {
  return ["completed", "cancelled", "failed", "reported"].includes(d.state);
}

// cancelId 是不透明的持久键。带上点击时所见的轮次边界，B 在真正中断前也要核对，
// 避免 Get 返回后、Cancel 到达前用户另开一轮。其它客户端的普通 ID 仍按原键去重。
const cancelPattern = /^tenon:(\d+):(idle|active):(\d+):/;
function superseded(cancelId: string, d: Delegation) {
  const match = cancelPattern.exec(cancelId);
  return !!match && (d.revision !== Number(match[1]) || (match[2] === "idle" && !idle(d)));
}

function missingProject(): never {
  fail("RemoteProjectMissing", "No matching project. Register the project on that computer first");
}

export class RemoteDelegations {
  readonly accepting = new Set<Promise<RemoteDelegationStatus>>();

  private readonly messages = new Map<string, { request: string; result: Promise<Ok> }>();
  private readonly starting = new Map<string, AbortController>();
  private readonly watches = new Map<string, Watch>();
  private readonly connected = new Set<string>();
  private readonly launching = new Set<string>();

  constructor(
    private readonly runs: Runs,
    readonly peers: PeerManager,
    private readonly shutdown: AbortSignal,
    private readonly start: (child: Session, live: LiveRun, task: string) => void,
    private readonly notify: (parentId: string) => void,
    private readonly links: Delegations,
    private readonly approvals: Approvals,
    private readonly stop: (id: string, newer: Set<string>) => Promise<unknown>,
    private readonly deliver: (command: SendTurn | SteerTurn, signal: AbortSignal,
      options: { sender: Sender; persist: () => void; handing: () => void; refused: () => void }) => Promise<unknown>,
    private readonly groups: TaskGroups,
  ) {
    peers.on("update", peer => {
      if (shutdown.aborted) return;
      // 入站授权变化也会发布同一个目标的状态，只在出站连接切换时恢复。
      const { peerId } = peer;
      if (peers.status(peerId)?.state === "online") {
        if (this.connected.has(peerId)) return;
        this.connected.add(peerId);
        for (const key of this.settled(peerId)) void this.watch(peerId, key);
        // 会话本身在对端运行时，之前的回执可能因断线没有送达。
        for (const id of runs.store.work.waitingSessions()) this.notify(id);
      } else if (this.connected.delete(peerId)) this.disconnected(peerId);
    });
    peers.on("switched", peerId => {
      if (shutdown.aborted) return;
      this.unwatch(peerId);
      for (const key of this.settled(peerId)) void this.watch(peerId, key);
    });
    peers.on("stream", (peerId, frame) => {
      if (shutdown.aborted) return;
      const { streamId } = frame;
      const watch = this.watches.get(streamId);
      if (!watch || watch.peerId !== peerId) return;
      try {
        if (frame.type === "StreamEnd") throw new Error("Subscription ended");
        this.receive(watch, frame.event);
        peers.credit(peerId, streamId, 1);
      } catch {
        this.watches.delete(streamId);
        this.unknown(watch.key, "Remote stream interrupted or out of order");
        // 只有收到不连续的帧才从最后完整水位重新核对一次，不循环查询。
        if (!watch.retry) void this.watch(peerId, watch.key, true);
      }
    });
  }

  recover() {
    this.disconnected();
  }

  /** 不含等受理答复的。它们可能还在换下的连接上，由 launch 得到结果后再订阅，重复订阅会互相结束。 */
  private settled(peerId?: string) {
    return this.runs.store.remote.outboundKeys(peerId).filter(key => !this.launching.has(keyOf(key)));
  }

  private unwatch(peerId?: string) {
    for (const [id, watch] of this.watches) {
      if (!peerId || watch.peerId === peerId) this.watches.delete(id);
    }
  }

  private disconnected(peerId?: string) {
    this.unwatch(peerId);
    for (const key of this.settled(peerId)) {
      const { item } = this.runs.store.remote.outbound(key)!;
      if (item.delegation.cancelPending || ["queued", "accepted", "running", "awaiting_input"].includes(item.delegation.state)) {
        this.unknown(key, "Remote connection lost");
      }
    }
  }

  private unknown(key: Key, reason: string) {
    const { remote } = this.runs.store;
    const pending = remote.outbound(key)!.item.pending?.map(({ approval: _approval, agentReviewable: _review, ...ref }) => ref);
    remote.updateOutbound(key, { state: "unknown", reason, pending });
    this.approvals.syncRemote(key);
  }

  private reconcile(link: Outbound, result: RemoteDelegationStatus) {
    const { delegation, changeSeq, reason } = result;
    verify(link, delegation);
    if (changeSeq < link.changeSeq) fail("InvalidCursor", "Remote history changed");
    // 快照不推进任一游标。未收齐的终态不能覆盖上轮卡片。
    const previous = link.item.delegation;
    if (previous.childSessionId === delegation.childSessionId && previous.state === delegation.state &&
        previous.runtimeId === delegation.runtimeId && previous.permissionMode === delegation.permissionMode &&
        previous.effectiveAccess === delegation.effectiveAccess && previous.workspace?.path === delegation.workspace?.path && link.item.reason === reason) return;
    const patch = delegation.revision === link.revision ? { ...delegation, reason }
      : { childSessionId: delegation.childSessionId, runtimeId: delegation.runtimeId, workspace: delegation.workspace };
    this.runs.store.remote.updateOutbound(link.request.key, patch);
  }

  private async watch(peerId: string, key: Key, retry = false, accepted = false) {
    const { remote } = this.runs.store;
    const link = remote.outbound(key)!;
    if (!link.item.delegation.childSessionId && link.item.delegation.state === "failed") return;
    const client = this.peers.client(peerId);
    const current = () => !this.shutdown.aborted && this.peers.client(peerId) === client;
    try {
      const { revision: afterRevision, changeSeq: afterChangeSeq } = link;
      let status: RemoteDelegationStatus | undefined;
      if (!accepted) {
        status = await this.peers.request(peerId, { type: "GetRemoteDelegation", key, afterRevision });
        if (!current()) return;
        this.reconcile(link, status);
      }
      const sub = await this.peers.request(peerId, { type: "WatchRemoteDelegation", key, afterRevision, afterChangeSeq });
      if (!current()) return;
      if (sub.highWater === undefined || sub.highWater < afterChangeSeq || sub.revision === undefined ||
          sub.revision < afterRevision || this.watches.has(sub.streamId)) throw new Error("Invalid subscription");
      this.watches.set(sub.streamId, { peerId, key, retry });
      this.peers.credit(peerId, sub.streamId, 8);
      for (const cancelId of remote.outbound(key)!.pendingCancels) {
        void this.forward(peerId, { type: "CancelRemoteDelegation", key, cancelId }, status);
      }
      // B 可能已经提交 ACK、但响应在断线时丢失。
      for (const ack of remote.unconfirmed(key)) void this.ack(peerId, ack);
    } catch {
      if (current()) this.unknown(key, "Cannot verify remote delegation");
    }
  }

  private async ack(peerId: string, ack: AckRemoteReceipt) {
    try {
      await this.peers.request(peerId, ack);
      if (!this.shutdown.aborted) this.runs.store.remote.markAcked(ack);
    } catch {
      // 保留未确认记录，下一次连接或重复回执时重发。
    }
  }

  private receive(watch: Watch, event: PeerEvent) {
    if (event.type === "RemoteRunEvent") fail("ReceiptGap", "Unexpected Run event");
    const { key, peerId } = watch;
    const { remote } = this.runs.store;
    const link = remote.outbound(key)!;
    if (event.key.parentSessionId !== key.parentSessionId || event.key.delegationId !== key.delegationId ||
        event.changeSeq > link.changeSeq + 1) fail("ReceiptGap", "Invalid stream key or change sequence");
    if (event.type === "RemoteReceipt") {
      const ack = remote.receive(peerId, event);
      if (!ack) return;
      void this.ack(peerId, ack);
      if (event.revision > link.revision && link.item.notification !== "none" && !link.item.delegation.cancelPending) {
        this.notify(link.item.takenOverBy ?? key.parentSessionId);
      }
    } else if (event.type === "RemoteDelegationChanged") {
      if (event.revision > link.revision) fail("ReceiptGap", "Missing remote receipt");
      if (event.pending && !this.peers.online(peerId).features.agentApproval) {
        event.pending = event.pending.map(({ approval: _approval, agentReviewable: _review, ...ref }) => ref);
      }
      if (event.changeSeq === link.changeSeq && event.pending &&
          JSON.stringify(event.pending) !== JSON.stringify(link.item.pending)) {
        remote.updateOutbound(key, { pending: event.pending });
      } else remote.updateOutbound(key, event, event.changeSeq);
      if (event.pending && event.changeSeq >= link.changeSeq) this.approvals.syncRemote(key, link.item.pending);
    } else {
      remote.updateOutbound(key, {}, event.changeSeq);
    }
    if (event.changeSeq > link.changeSeq) {
      watch.retry = false;
      for (const cancelId of link.pendingCancels) {
        const d = remote.outbound(key)!.item.delegation;
        if (superseded(cancelId, d) || d.state === "cancelled") remote.confirmCancel({ type: "CancelRemoteDelegation", key, cancelId });
      }
    }
  }

  async merge(tree: DelegationTree) {
    const keys = (edge: Delegation) => ({
      parentSessionId: this.runs.store.work.inherited(edge.parentSessionId, edge.id) ?? edge.parentSessionId, delegationId: edge.id,
    });
    const edges = tree.delegations.filter(d => d.targetPeerId && (d.childSessionId || this.runs.store.remote.outbound(keys(d))));
    const subtrees = await Promise.all(edges.map(async edge => {
      const key = keys(edge);
      try {
        const sub = await this.peers.request(edge.targetPeerId!, { type: "GetRemoteDelegationTree", key });
        verify(this.runs.store.remote.outbound(key)!, sub.anchor);
        edge.runtimeId = sub.anchor.runtimeId;
        checkDelegationTree(sub);
        return sub.delegations.map(d => ({ ...d, rootSessionId: tree.rootSessionId, depth: d.depth - sub.anchor.depth + edge.depth }));
      } catch (error) {
        // 电脑还连着，只是这个项目的授权已收回：略去它的下级，不影响同一台电脑上的其他任务。
        if (edge.childSessionId && error instanceof RequestError && error.detail.type === "CommandError" &&
            error.detail.code === "PermissionDenied") return [];
        return undefined;
      }
    }));
    const incomplete = new Set<string>();
    subtrees.forEach((nodes, i) => {
      const edge = edges[i]!;
      if (!nodes || !edge.childSessionId) {
        incomplete.add(edge.deviceId);
        return;
      }
      tree.delegations.push(...nodes);
    });
    if (incomplete.size) tree.incompleteDevices = [...incomplete];
    checkDelegationTree(tree);
    return tree;
  }

  cancel(edge: Delegation, requestId: string) {
    if (edge.state === "failed" && !edge.childSessionId) return;
    const key = { parentSessionId: edge.parentSessionId, delegationId: edge.id };
    const { remote } = this.runs.store;
    const link = remote.outbound(key);
    if (!link) return;
    const { changeSeq } = link;
    const cancelId = `tenon:${edge.revision}:${idle(edge) ? "idle" : "active"}:${changeSeq}:${requestId}`;
    const command = { type: "CancelRemoteDelegation", key, cancelId } as const;
    if (!remote.requestCancel(command)) return;
    this.approvals.syncRemote(key);
    void this.forward(edge.targetPeerId!, command);
  }

  /** 发给自己派到其他电脑的任务。不排队也不重发，由调用方用同一 messageId 重试。 */
  async sendMessage(command: SendRemoteMessage) {
    const { delegation } = this.runs.store.work.get(command.key.parentSessionId, command.key.delegationId);
    const { targetPeerId: peerId, childSessionId, cancelPending } = delegation;
    if (!peerId) fail("InvalidArguments", "This task runs on this computer. Use its sessionId");
    if (!childSessionId) fail("NotFound", "This task has no session yet");
    if (cancelPending) fail("SessionBusy", "Cancellation is not confirmed yet");
    if (!this.peers.online(peerId).features.remoteMessages) fail("PeerUnsupported", "Update Tenon on the other computer to message its tasks");
    try {
      return await this.peers.request(peerId, command);
    } catch (error) {
      // 请求已经发出，断线一律算未确认。
      if (error instanceof RequestError && !(error.detail.type === "CommandError" && error.detail.code === "TargetOffline")) throw error;
      fail("MessageUnconfirmed", "Connection lost before the other computer replied");
    }
  }

  // 键与 TurnStarted 一起提交，插话在交给原生端之前先记下。发起方断线不影响已经开始的投递。
  private async message({ delegation, sourcePeerId }: Inbound, { key, messageId, text, steer = false }: SendRemoteMessage): Promise<Ok> {
    const { store, live } = this.runs;
    const { remote } = store;
    const sessionId = delegation.childSessionId;
    if (!store.find(sessionId)) fail("NotFound", "This task has no session yet");
    const id = JSON.stringify([sourcePeerId, key.parentSessionId, key.delegationId, messageId]);
    const request = JSON.stringify({ text, steer });
    const running = this.messages.get(id);
    const saved = running ?? remote.message(sessionId, messageId);
    if (saved && saved.request !== request) fail("RequestConflict", "Message ID already used");
    if (running) return running.result;
    const ok = { type: "Ok" } as const;
    if (saved) return "delivered" in saved && saved.delivered ? ok : fail("SteerUnconfirmed", "Input delivery not confirmed");
    const turnId = steer && (live.get(sessionId)?.active?.turn.id ?? fail("TurnNotActive", "No active turn"));
    const save = (delivered: boolean) => remote.saveMessage(sessionId, messageId, request, delivered);
    const result = this.deliver(turnId ? { type: "SteerTurn", sessionId, turnId, text } : { type: "SendTurn", sessionId, text }, this.shutdown, {
      sender: { sessionId: key.parentSessionId, remote: true }, persist: () => save(true),
      handing: () => save(false), refused: () => remote.forgetMessage(sessionId, messageId),
    }).then(() => ok);
    this.messages.set(id, { request, result });
    try {
      return await result;
    } finally {
      this.messages.delete(id);
    }
  }

  private async forward(peerId: string, command: CancelRemoteDelegation, snapshot?: RemoteDelegationStatus) {
    const { key, cancelId } = command;
    const { remote } = this.runs.store;
    const link = remote.outbound(key)!;
    try {
      const current = snapshot ?? await this.peers.request(peerId, { type: "GetRemoteDelegation", key, afterRevision: link.revision });
      if (this.shutdown.aborted) return;
      verify(link, current.delegation);
      if (superseded(cancelId, current.delegation)) {
        if (remote.outbound(key)!.revision >= current.delegation.revision) remote.confirmCancel(command);
        return;
      }
      await this.peers.request(peerId, command);
      // Ok 仅表示受理，正在执行的边须等到实际轮末。空闲节点只有下级需要停止。
      if (!this.shutdown.aborted && idle(current.delegation)) remote.confirmCancel(command);
    } catch {
      if (!this.shutdown.aborted && remote.outbound(key)!.pendingCancels.includes(cancelId)) {
        this.unknown(key, "Remote cancellation unconfirmed");
      }
    }
  }

  target({ targetPeerId, targetDeviceId }: Delegate) {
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

  private async context(parent: Session, path: SessionRef[], signal: AbortSignal, gated: boolean): Promise<ParentContext> {
    const live = this.runs.live.get(parent.id);
    const runtime = parent.remote ? live?.runtime ?? await this.runs.discover(parent, signal)
      : this.runs.registry.get(parent.runtimeId).runtime;
    const permissionMode = permission(runtime, parent.config, live?.native);
    const unattended = parent.unattended ?? false;
    // 要问用户时，先得知道上级是哪一档才能比较。
    if (gated) requireMode("full", permissionMode, undefined, unattended);
    return {
      path: path as ParentContext["path"], rootDeviceId: path[0]!.deviceId, rootSessionId: path[0]!.sessionId,
      permissionMode, unattended, canSteer: runtime.capabilities.steer &&
        (!live || (live.native.capabilities?.steer !== false && !!live.native.steerTurn)),
    };
  }

  async launch(parent: Session, command: Delegate, path: SessionRef[], signal: AbortSignal, turnId?: string,
    prior?: DelegationItem) {
    const { peerId, deviceId } = this.target(command);
    const problem = remoteDelegationPathError(path, parent.canDelegate, deviceId);
    if (problem) throw new RequestError(problem);
    if (deviceId === path[0]!.deviceId) fail("AmbiguousDevice", "Source and target device IDs coincide");
    const { store } = this.runs;
    const { targetRuntimeId, task, canDelegate } = command;
    const sourceId = command.sourceProjectId ?? parent.projectId;
    const source = this.runs.projects().find(project => project.id === sourceId && project.kind !== "scratch");
    const repositoryKey = !command.projectId && source ? await projectRepositoryKey(source) : undefined;
    if (!command.projectId && !repositoryKey) fail("RemoteProjectRequired", "Select a registered target project");
    let base = prior?.delegation.base ?? command.base;
    // 总管负责的远端项目不要求本机也有，基线由对方取该项目当前的 HEAD。
    const manages = (session: Session) => this.runs.scope(session).remoteProjects
      .some(p => p.peerId === peerId && p.projectId === command.projectId);
    const managed = !command.sourceProjectId && manages(parent);
    const head = !base && managed;
    if (head) requireComputer(this.peers, peerId);
    // 对方用自己的 HEAD，没有要拉取的提交。
    const fetch = !head && !!command.fetch;
    if (!base && !head) {
      const cwd = parent.workspaceId && sourceId === parent.projectId ?
        this.runs.resolveWorkspace!(parent.workspaceId, parent.projectId) : source?.path;
      const head = cwd && await repositoryFormat(cwd) && await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (!head) fail("InvalidBaseRef", "Select a branch or a full commit ID");
      base = { type: "Commit", value: head };
    }
    checkCancelled(signal);
    const resolved = await this.peers.request(peerId, {
      type: "ResolveDelegationTarget", targetRuntimeId, projectId: command.projectId, repositoryKey, base, fetch,
      ...(head && { head }),
    });
    checkCancelled(signal);
    const target = resolved.targets[0];
    if (!target?.projectId || !resolved.base || target.peerId !== peerId || target.deviceId !== deviceId ||
        target.runtime.id !== targetRuntimeId || (command.projectId && command.projectId !== target.projectId) ||
        base && (resolved.base.type !== base.type || resolved.base.value !== base.value ||
        (base.resolvedCommit && resolved.base.resolvedCommit !== base.resolvedCommit))) {
      fail("PeerIdentityMismatch", "Resolved target does not match request");
    }
    const { runtime, projectId, access } = target;
    const grouping = await this.groups.assign(command, parent, { peerId, projectId }, prior);
    const gated = !!prior || this.runs.asks(parent);
    const parentContext = await this.context(store.session(parent.id), path, signal, gated);
    // 预检期间用户可能收回了项目，登记授权或发往对端前再核对。
    const current = store.session(parent.id);
    if (managed && !manages(current)) fail("PermissionDenied", "Remote project outside coordinator scope");
    const { config, notification } = resolveDelegate({ ...command, projectId }, current, runtime);
    const permissionMode = permission(runtime, config);
    requireMode(access, "full-access", permissionMode, parentContext.unattended, runtime);
    requireConfig(runtime, config);
    if (prior && (prior.delegation.targetPeerId !== peerId || prior.delegation.projectId !== projectId)) {
      fail("PermissionDenied", "Remote delegation target changed");
    }
    checkCancelled(signal);
    const permissionRequest = gated ? this.links.permissionRequest(parent.id, parentContext.permissionMode,
      runtime, permissionMode, prior) : undefined;
    if (permissionRequest?.decision) parentContext.authorizedMode = permissionRequest.requestedMode;
    if (!gated && (parentContext.permissionMode === "runtime-default" || higherPermission(parentContext.permissionMode, permissionMode))) {
      parentContext.authorizedMode = permissionMode === "runtime-default" ? "full-access" : permissionMode;
    } else if (!permissionRequest) requireMode(access, parentContext.permissionMode, permissionMode, parentContext.unattended, runtime);
    const key = { parentSessionId: parent.id, delegationId: command.delegationId };
    const request: AcceptRemoteDelegation = {
      type: "AcceptRemoteDelegation", key, targetRuntimeId, projectId, base: resolved.base, fetch,
      task, canDelegate, config: command.config, notification: remoteNotification(notification, parentContext.canSteer), parentContext,
      ...(notification !== "none" && this.runs.scope(current).coordinator && { submitResult: true }),
      ...(grouping.group && { group: grouping.group }),
    };
    const item: DelegationItem = {
      type: "delegation", id: prior?.id ?? randomUUID(), status: "pending", turnId, notification, task,
      delegation: {
        type: "Delegation", id: key.delegationId, parentSessionId: parent.id, parentDeviceId: parentContext.rootDeviceId,
        rootSessionId: parentContext.rootSessionId, rootDeviceId: parentContext.rootDeviceId, depth: path.length,
        deviceId, targetPeerId: peerId, projectId, base: resolved.base, runtimeId: targetRuntimeId, canDelegate,
        effectiveAccess: access, permissionMode, state: "queued", revision: 0, ...(permissionRequest && { permissionRequest }), ...grouping,
      },
    };
    checkCard(item);
    this.target({ ...command, targetPeerId: peerId, targetDeviceId: deviceId });
    if (permissionRequest && !permissionRequest.decision) {
      if (!this.peers.online(peerId).features.sessionCollaboration) fail("PeerUnsupported", "Upgrade the target daemon");
      this.links.save(command, item);
      return item.delegation;
    }
    const queued = store.remote.queue(command, request, item);
    if (!queued.created) return queued.item.delegation;
    let result: RemoteDelegationStatus | undefined;
    const client = this.peers.client(peerId);
    const launching = keyOf(key);
    this.launching.add(launching);
    try {
      result = await this.peers.request(peerId, request).finally(() => this.launching.delete(launching));
      this.reconcile(store.remote.outbound(key)!, result);
      void this.watch(peerId, key, false, true);
    } catch (error) {
      if (!result && error instanceof RequestError && !(error.detail.type === "CommandError" &&
          ["TargetOffline", "InternalError"].includes(error.detail.code))) {
        store.remote.updateOutbound(key, { state: "failed", reason: error.message.slice(0, 256) });
        throw error;
      }
      store.remote.updateOutbound(key, { state: "unknown", reason: "Remote acceptance unconfirmed" });
      // 换途径后原连接才断，不会再有重连来触发核对。
      const current = this.peers.client(peerId);
      if (current && current !== client) void this.watch(peerId, key);
    }
    return store.work.get(parent.id, key.delegationId).delegation;
  }

  // 授权收紧后即使没有新会话事件也要让 A 清除摘要。
  recheck(source: string) {
    for (const [id, live] of this.runs.live) {
      if (!live.active) continue;
      const record = this.runs.store.remote.byChild(id);
      if (record?.sourcePeerId === source && record.pending.some(ref => ref.kind === "approval")) {
        this.runs.store.remote.change(id, {});
      }
    }
  }

  private checkApproval(record: Inbound) {
    const { childSessionId } = record.delegation;
    const session = this.runs.store.session(childSessionId);
    const link = session.delegatedFrom;
    const { key } = record.request;
    if (!link || link.peerId !== record.sourcePeerId || link.sessionId !== key.parentSessionId ||
        link.delegationId !== key.delegationId || session.unattended) fail("PermissionDenied", "Not a direct child");
    const live = this.runs.live.get(childSessionId);
    if (!live?.active || live.active.cancel) fail("NotPending", "No active child request");
    authorizeInbound(this.peers.lan, record, session.projectId, live.runtime, permission(live.runtime, session.config, live.native), false);
    return live.active.dialogs;
  }

  readonly handleRequest: PeerHandler = async ({ sourcePeerId, agentApproval }, { command, requestId }, signal, _sink, streams) => {
    switch (command.type) {
      case "ResolveDelegationTarget": return this.resolve(sourcePeerId, command, requestId.startsWith(quotaPrefix));
      case "ListPeerProjects": case "ListPeerSessions": case "ReadPeerSession": return this.browse(sourcePeerId, command);
      case "ListPeerGroups": return localGroups(this.runs);
      case "AcceptRemoteDelegation": {
        const operation = this.accept(sourcePeerId, command, signal);
        this.accepting.add(operation);
        try { return await operation; } finally { this.accepting.delete(operation); }
      }
    }
    const { remote } = this.runs.store;
    if (!("key" in command)) fail("PeerUnsupported", "Unsupported remote command");
    const record = remote.inbound(sourcePeerId, command.key) ??
      fail(command.type === "DecideRemoteApproval" ? "PermissionDenied" : "NotFound", "Unknown remote delegation");
    const { projectId } = record.request;
    const authorize = () => this.peers.lan.authorize(sourcePeerId, command, projectId);
    authorize();
    switch (command.type) {
      case "DecideRemoteApproval":
        return this.checkApproval(record).decide(command.key.parentSessionId, command);
      case "SendRemoteMessage": return this.message(record, command);
      case "GetRemoteDelegation": return status(record);
      case "GetRemoteDelegationTree": {
        const anchor = record.delegation;
        const delegations = this.links.descendants(anchor.childSessionId);
        for (const edge of delegations) this.peers.lan.authorize(sourcePeerId, command, edge.projectId);
        const tree = { type: "RemoteDelegationSubtree", key: command.key, anchor, delegations } as const;
        checkDelegationTree(tree);
        return tree;
      }
      case "CancelRemoteDelegation": {
        const d = record.delegation;
        for (const edge of this.links.descendants(d.childSessionId)) {
          if (edge.projectId !== projectId) this.peers.lan.authorize(sourcePeerId, command, edge.projectId);
        }
        if (remote.cancel(sourcePeerId, command) && !superseded(command.cancelId, d)) {
          const starting = this.starting.get(d.childSessionId);
          if (starting) {
            remote.change(d.childSessionId, { state: "cancelled", reason: "Cancelled before first turn" });
            starting.abort();
          } else {
            const seen = Number(cancelPattern.exec(command.cancelId)?.[3] ?? record.changeSeq);
            const newer = new Set(Object.keys(record.turnStarts ?? {}).filter(id => record.turnStarts![id]! > seen));
            await this.stop(d.childSessionId, newer);
          }
        }
        return { type: "Ok" };
      }
      case "WatchRemoteDelegation":
        return streams.watchRemote(sourcePeerId, record.delegation.childSessionId, command, authorize, ref => {
          if (!agentApproval || ref.kind !== "approval" || ref.sessionId !== record.delegation.childSessionId) return ref;
          try {
            const fields = this.checkApproval(record).remoteFields(ref.itemId);
            return fields ? { ...ref, ...fields } : ref;
          } catch (error) {
            if (error instanceof RequestError) return ref;
            throw error;
          }
        });
      case "AckRemoteReceipt":
        remote.acknowledge(sourcePeerId, command);
        return { type: "Ok" };
      default: fail("PeerUnsupported", "Unsupported remote command");
    }
  };

  // 只读。已移除的项目和其中的会话都不可见。
  private browse(source: string, command: ListPeerProjects | ListPeerSessions | ReadPeerSession): CommandResult {
    const { lan } = this.peers;
    const { store } = this.runs;
    const projects = this.runs.projects().filter(p => p.kind !== "scratch");
    if (command.type === "ListPeerProjects") {
      return { type: "ListProjectsResult", projects };
    }
    if (command.type === "ListPeerSessions") {
      if (!projects.some(p => p.id === command.projectId)) fail("NotFound", "Unknown project");
      const sessions = store.listSessions(command.projectId).filter(session => session.kind === "main")
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const limit = 50;
      return { type: "ListSessionsResult", sessions: sessions.slice(0, limit), ...(sessions.length > limit && { truncated: true }) };
    }
    const { sessionId, projectIds, cursor } = command;
    const session = store.find(sessionId);
    if (!session || projectIds && !projectIds.includes(session.projectId) ||
        !projects.some(p => p.id === session.projectId)) fail("NotFound", "Unknown session");
    lan.authorize(source, command, session.projectId);
    return readForPeer(store.work, sessionId, cursor);
  }

  private async resolve(source: string, command: ResolveDelegationTarget, refreshQuota: boolean): Promise<ResolvedTarget> {
    const { lan } = this.peers;
    const { targetRuntimeId, projectId, repositoryKey, head, fetch } = command;
    let { base } = command;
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
    if (head) {
      const { path } = matches[0] ?? fail("RemoteProjectMissing", "This project is no longer registered on the target computer");
      const value = await repositoryFormat(path) && await git(path, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (!value) fail("InvalidBaseRef", "This project has no Git commit to start from");
      base = { type: "Commit", value };
    }
    if (!matches.length && (base || projectId)) missingProject();
    if (base && matches.length !== 1) fail("AmbiguousProject", "Select one matching project");
    const { registry } = this.runs;
    const runtimes = targetRuntimeId ? [await registry.discover(targetRuntimeId)]
      : refreshQuota && matches.length ? await registry.listForDelegation() : registry.list();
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
    const { rootDeviceId, path, unattended } = parentContext;
    const parentMode = parentContext.authorizedMode ?? parentContext.permissionMode;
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

    // 登记后仅显式取消或 daemon 退出能中止启动。断线不重发首轮。
    const starting = new AbortController();
    this.starting.set(id, starting);
    const operation = AbortSignal.any([starting.signal, this.shutdown]);
    let live: LiveRun | undefined;
    const root = workspaceRoot(this.runs.config);
    let workspace: WorkspaceRecord | undefined;
    try {
      workspace = await createWorkspace(store, project, resolvedCommit, root);
      checkCancelled(operation);
      store.remote.bindWorkspace(id, workspace.id);
      const child: Session = {
        type: "Session", id, projectId, workspaceId: workspace.id, runtimeId: runtime.id, title: delegatedTitle(task),
        kind: "main", titleSource: "delegation", readOnly: false, config, canDelegate, unattended,
        ...(request.group && { group: store.savedGroup(request.group) }),
        delegatedFrom: { deviceId: rootDeviceId, peerId: source, sessionId: key.parentSessionId, delegationId: key.delegationId,
          ...(parentContext.authorizedMode && { authorizedMode: parentContext.authorizedMode }),
          ...(request.submitResult && { submitResult: true }) },
      };
      live = await openDelegated(this.runs, child, runtime, request, operation);
      checkCancelled(operation);
      const actual = permission(runtime, child.config, live.native);
      const granted = authorizeInbound(lan, record, projectId, runtime, actual, unattended);
      if (granted !== effectiveAccess) store.remote.change(id, { effectiveAccess: granted });
      this.start(child, live, task);
      return status(store.remote.byChild(id)!);
    } catch (error) {
      await live?.native.close();
      if (workspace) await removeWorkspace(workspace, root);
      if (starting.signal.aborted) {
        return status(store.remote.byChild(id)!);
      }
      const reason = error instanceof RequestError ? error.message.slice(0, 256) : "Runtime start failed";
      store.remote.change(id, { state: "failed", reason });
      throw error;
    } finally {
      this.starting.delete(id);
    }
  }
}
