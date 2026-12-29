import type { DatabaseSync } from "node:sqlite";
import {
  appendRemoteReceipt, checkRemoteReceipt, decodeCommand, delegationItemStatus, receiptSummary, remoteReceiptOrder, unattendedDecision,
  type AcceptRemoteDelegation, type AckRemoteReceipt, type AttentionRef, type CancelRemoteDelegation,
  type Delegate, type Delegation, type DelegationItem, type DelegationPermissionMode, type PeerAccess,
  type PeerEvent, type PeerId, type RemoteDelegationChanged, type RemoteDelegationKey, type RemoteReceipt,
  type SessionConfig, type TurnEnded, type WatchRemoteDelegation,
} from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { checkRequest, type Notification } from "./collaboration.js";
import { transaction } from "./database.js";
import type { Store } from "./store.js";

type Change = Exclude<PeerEvent, { type: "RemoteRunEvent" }>;
type Key = RemoteDelegationKey;
type Fragment = ReturnType<typeof appendRemoteReceipt>;
// deferred 表示紧接着开了提醒轮，本轮的回执等提醒轮结束再交。
export type RemoteResult = { text?: string; permissionMode?: DelegationPermissionMode; deferred?: boolean };
export type RemoteBinding = {
  childSessionId: string;
  workspaceId?: string;
  deviceId: string;
  config: SessionConfig;
  permissionMode: DelegationPermissionMode;
  effectiveAccess: PeerAccess;
};
export type Inbound = {
  sourcePeerId: PeerId;
  request: AcceptRemoteDelegation;
  workspaceId?: string;
  config: SessionConfig;
  delegation: Delegation & { childSessionId: string };
  changeSeq: number;
  pending: AttentionRef[];
  reason?: string;
  // B 内部记录各后代当前轮次开始时的变化序号，防止离线取消命中新轮。
  turnStarts?: Record<string, number>;
};
export type Outbound = {
  peerId: PeerId;
  request: AcceptRemoteDelegation;
  item: DelegationItem;
  revision: number;
  changeSeq: number;
  partial?: Fragment;
  pendingCancels: string[];
};
export type RemoteUpdate = Partial<Pick<RemoteDelegationChanged, "state" | "permissionMode" | "reason" | "pending">
  & Pick<Delegation, "runtimeId" | "effectiveAccess" | "workspace">>;

function applyUpdate(record: Inbound | DelegationItem, patch: RemoteUpdate) {
  const { state, permissionMode, runtimeId, effectiveAccess, pending, reason } = patch;
  const d = record.delegation;
  if (state) d.state = state;
  if (patch.workspace) d.workspace = patch.workspace;
  if (permissionMode) d.permissionMode = permissionMode;
  if (runtimeId) d.runtimeId = runtimeId;
  if (effectiveAccess) d.effectiveAccess = effectiveAccess;
  if (pending) record.pending = pending;
  if ("reason" in patch || state) record.reason = reason;
}

export function changed(record: Inbound): RemoteDelegationChanged {
  const { state, revision, childSessionId, permissionMode } = record.delegation;
  return { type: "RemoteDelegationChanged", key: record.request.key, changeSeq: record.changeSeq,
    state, revision, childSessionId, permissionMode, pending: record.pending, reason: record.reason };
}

// 跨机协议要求 steer 与发起端能力一致。本机卡片保留原选择，交接后按新 Agent 的能力投递。
export function remoteNotification(notification: DelegationItem["notification"], canSteer: boolean) {
  return notification === "steer" && !canSteer ? "after_turn" : notification;
}

export class RemoteStore {
  constructor(private readonly db: DatabaseSync, private readonly store: Store) {}

  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly filters = new Map<string, (text: string) => string>();

  filterReceipt(turnId: string, filter: (text: string) => string) {
    this.filters.set(turnId, filter);
  }

  redact(turnId: string, text: string) {
    return this.filters.get(turnId)?.(text) ?? text;
  }

  subscribe(childId: string, wake: () => void) {
    const listeners = this.listeners.get(childId) ?? new Set();
    this.listeners.set(childId, listeners);
    listeners.add(wake);
    return () => {
      listeners.delete(wake);
      if (!listeners.size) this.listeners.delete(childId);
    };
  }

  // 原生插话没有幂等键。在确认窗口崩溃时保留卡片供核对，不能再次自动插话。
  steering(parent: string, { id, receipt }: Notification, turnId: string | null) {
    this.db.prepare(`UPDATE reports SET pending = json_set(pending, '$.steeringTo', ?)
      WHERE session_id = ? AND id = ? AND revision = ? AND pending IS NOT NULL`)
      .run(turnId, parent, id, receipt.revision);
  }

  unconfirmedReceipt(parent: string, id: string, revision: number, turnId: string) {
    const item = this.store.work.get(parent, id);
    item.reason = `Delivery unconfirmed for revision ${revision} to turn ${turnId}`;
    this.saveCard(item, () => {
      this.db.prepare("UPDATE reports SET pending = NULL WHERE session_id = ? AND id = ? AND revision = ?")
        .run(parent, id, revision);
    });
  }

  recover() {
    const uncertain = this.db.prepare(`SELECT session_id, id, revision, json_extract(pending,'$.steeringTo') AS target
      FROM reports WHERE pending IS NOT NULL AND json_extract(pending,'$.steeringTo') IS NOT NULL`).all();
    for (const row of uncertain) {
      this.unconfirmedReceipt(String(row.session_id), String(row.id), Number(row.revision), String(row.target));
    }
    // 旧版本可能先改 running 再创建会话。只有已提交的 TurnStarted 才证明首轮启动过。
    const interrupted = this.db.prepare(`SELECT child_id FROM remote_delegations d
      WHERE json_extract(payload, '$.delegation.state') IN ('queued','accepted','running')
      AND NOT EXISTS (SELECT 1 FROM runs r JOIN turns t ON t.run_id = r.id WHERE r.session_id = d.child_id)`).all();
    for (const row of interrupted) this.change(String(row.child_id),
      { state: "failed", reason: "Daemon interrupted before first turn" });
  }

  message(childId: string, messageId: string) {
    const row = this.db.prepare("SELECT request, delivered FROM remote_messages WHERE child_id = ? AND message_id = ?").get(childId, messageId);
    return row && { request: String(row.request), delivered: !!row.delivered };
  }

  saveMessage(childId: string, messageId: string, request: string, delivered: boolean) {
    this.db.prepare("INSERT OR REPLACE INTO remote_messages VALUES (?, ?, ?, ?)").run(childId, messageId, request, Number(delivered));
  }

  // 投递前或被原生端明确拒绝，同一个键可以再用。
  forgetMessage(childId: string, messageId: string) {
    this.db.prepare("DELETE FROM remote_messages WHERE child_id = ? AND message_id = ?").run(childId, messageId);
  }

  unconfirmed(key: Key): AckRemoteReceipt[] {
    return this.db.prepare(`SELECT revision, turn_id FROM reports JOIN remote_received USING(session_id,id,revision)
      WHERE session_id = ? AND id = ? AND acked = 0`).all(key.parentSessionId, key.delegationId)
      .map(row => ({ type: "AckRemoteReceipt", key, revision: Number(row.revision), turnId: String(row.turn_id) }));
  }

  // A 保留 Delegate 用于解析目标前的查重，另存实际发出的请求，重试不重新解析分支和继承值。
  queue(command: Delegate, request: AcceptRemoteDelegation, item: DelegationItem) {
    const { parentSessionId, delegationId } = request.key;
    const previous = this.store.work.find(command.sessionId, command.delegationId, command);
    if (previous && !(previous.id === item.id && previous.delegation.state === "queued" &&
        previous.delegation.permissionRequest?.decision && !this.outbound(request.key))) return { created: false, item: previous };
    const { targetPeerId, parentSessionId: parent, id, revision } = item.delegation;
    if (!targetPeerId || parent !== parentSessionId || id !== delegationId || revision !== 0
      || parent !== command.sessionId || id !== command.delegationId
      || remoteNotification(item.notification, request.parentContext.canSteer) !== request.notification
      || (command.targetPeerId && command.targetPeerId !== targetPeerId)) fail("InvalidItem", "Invalid remote delegation");
    if (!decodeCommand(request)) fail("InvalidCommand", "Unknown remote request");
    this.store.commitBatch([{ sessionId: parent, drafts: [{ type: previous ? "ItemUpdated" : "ItemAdded", item }] }], undefined, () => {
      if (!previous) this.store.work.register(command, item);
      this.db.prepare("INSERT INTO remote_links(session_id,id,peer_id,request) VALUES (?,?,?,?)")
        .run(parent, id, targetPeerId, JSON.stringify(request));
    });
    return { created: true, item };
  }

  outbound({ parentSessionId, delegationId }: Key): Outbound | undefined {
    const row = this.db.prepare("SELECT * FROM remote_links WHERE session_id = ? AND id = ?")
      .get(parentSessionId, delegationId);
    if (!row) return;
    const pending = this.db.prepare(`SELECT cancel_id FROM remote_cancel_requests
      WHERE session_id = ? AND id = ? AND pending = 1 ORDER BY rowid`).all(parentSessionId, delegationId);
    return {
      peerId: String(row.peer_id), request: JSON.parse(String(row.request)),
      item: this.store.work.get(parentSessionId, delegationId),
      revision: Number(row.revision), changeSeq: Number(row.change_seq),
      partial: row.partial ? JSON.parse(String(row.partial)) : undefined,
      pendingCancels: pending.map(entry => String(entry.cancel_id)),
    };
  }

  // 完成后仍可续聊，重连不能只查未结束的委派。
  outboundKeys(peerId?: PeerId): Key[] {
    return this.db.prepare("SELECT session_id, id FROM remote_links WHERE ? IS NULL OR peer_id = ? ORDER BY rowid")
      .all(peerId ?? null, peerId ?? null).map(row => ({ parentSessionId: String(row.session_id), delegationId: String(row.id) }));
  }

  private link(key: Key, peerId?: PeerId) {
    const link = this.outbound(key);
    if (!link || (peerId !== undefined && peerId !== link.peerId)) fail("NotFound", "Unknown remote delegation");
    return link;
  }

  private saveCard(item: DelegationItem, persist?: () => void) {
    item.status = delegationItemStatus(item.delegation.state);
    this.store.commitBatch([{ sessionId: item.delegation.parentSessionId, drafts: [{ type: "ItemUpdated", item }] }],
      undefined, persist);
  }

  // 本机失联和核对结果可不携带变化游标。远端快照的 revision 不能代替已完整接收的回执数。
  updateOutbound(key: Key, patch: RemoteUpdate & { childSessionId?: string }, changeSeq?: number) {
    const { item, changeSeq: last, partial } = this.link(key);
    if (changeSeq !== undefined && changeSeq <= last) return false;
    if (partial && changeSeq !== undefined && changeSeq >= partial.changeSeq) {
      fail("ReceiptGap", "Incomplete remote receipt");
    }
    const { childSessionId } = patch;
    const d = item.delegation;
    if (childSessionId && d.childSessionId && childSessionId !== d.childSessionId) fail("DelegationConflict", "Child changed");
    if (childSessionId) d.childSessionId = childSessionId;
    applyUpdate(item, patch);
    this.saveCard(item, () => {
      if (changeSeq !== undefined) this.db.prepare("UPDATE remote_links SET change_seq = ? WHERE session_id = ? AND id = ?")
        .run(changeSeq, key.parentSessionId, key.delegationId);
    });
    return true;
  }

  requestCancel({ key, cancelId }: CancelRemoteDelegation) {
    const { item } = this.link(key);
    const args = [key.parentSessionId, key.delegationId, cancelId];
    if (this.db.prepare(`SELECT 1 FROM remote_cancel_requests WHERE session_id = ? AND id = ? AND cancel_id = ?`)
      .get(...args)) return false;
    item.delegation.cancelPending = true;
    this.saveCard(item, () => {
      this.store.work.muteReports(item.delegation);
      this.db.prepare("INSERT INTO remote_cancel_requests(session_id,id,cancel_id,pending) VALUES (?,?,?,1)").run(...args);
    });
    return true;
  }

  confirmCancel({ key, cancelId }: CancelRemoteDelegation) {
    const { item, pendingCancels } = this.link(key);
    if (!pendingCancels.includes(cancelId)) return false;
    item.delegation.cancelPending = pendingCancels.length > 1;
    this.saveCard(item, () => {
      this.db.prepare("UPDATE remote_cancel_requests SET pending = 0 WHERE session_id = ? AND id = ? AND cancel_id = ?")
        .run(key.parentSessionId, key.delegationId, cancelId);
    });
    return true;
  }

  delivery({ parentSessionId, delegationId }: Key, revision: number) {
    const row = this.db.prepare(`SELECT turn_id, delivered_to, acked, change_seq FROM remote_received
      JOIN reports USING(session_id,id,revision) WHERE session_id = ? AND id = ? AND revision = ?`)
      .get(parentSessionId, delegationId, revision);
    if (row) return { turnId: String(row.turn_id), changeSeq: Number(row.change_seq), acked: Boolean(row.acked),
      deliveredToTurnId: row.delivered_to === null ? undefined : String(row.delivered_to) };
  }

  markAcked({ key, revision, turnId }: AckRemoteReceipt) {
    if (this.delivery(key, revision)?.turnId !== turnId) fail("DelegationConflict", "Unknown receipt");
    this.db.prepare("UPDATE remote_received SET acked = 1 WHERE session_id = ? AND id = ? AND revision = ?")
      .run(key.parentSessionId, key.delegationId, revision);
  }

  // 返回值只在事务提交后可发给 B。丢 ACK 时允许重发，不排第二次通知。
  receive(peerId: PeerId, frame: RemoteReceipt, muted = false): AckRemoteReceipt | undefined {
    const { key, revision, turnId, changeSeq } = frame;
    const { parentSessionId, delegationId } = key;
    const link = this.link(key, peerId);
    const { item, partial } = link;
    const { notification, delegation } = item;
    checkRemoteReceipt(frame, notification);
    const ack: AckRemoteReceipt = { type: "AckRemoteReceipt", key, revision, turnId };
    const order = remoteReceiptOrder(link.revision, revision);
    if (order === "gap") fail("ReceiptGap", "Missing remote receipt");
    if (order === "duplicate") {
      const saved = this.delivery(key, revision);
      if (saved?.turnId !== turnId || saved.changeSeq !== changeSeq) fail("DelegationConflict", "Receipt changed");
      return frame.receipt?.partial || (frame.delta && !frame.delta.endStatus) ? undefined : ack;
    }
    if (partial && (partial.turnId !== turnId || partial.changeSeq !== changeSeq)) fail("DelegationConflict", "Receipt changed");
    if (frame.delta && !partial) fail("ReceiptGap", "Missing receipt header");
    // 重连从首帧重传，新的首帧替换同一版未完成的拼接。
    const full = frame.delta ? appendRemoteReceipt(partial!, frame) : frame;
    const { receipt } = full;
    if (receipt?.partial) {
      this.db.prepare("UPDATE remote_links SET partial = ? WHERE session_id = ? AND id = ?")
        .run(JSON.stringify(full), parentSessionId, delegationId);
      return;
    }
    // 对端版本旧时不带摘要，在本机截取。
    if (receipt && link.request.submitResult) receipt.summary = receiptSummary(receipt);
    delegation.revision = revision;
    if (changeSeq >= link.changeSeq) {
      delegation.state = receipt?.status ?? "reported";
      delegation.permissionMode = receipt?.permissionMode ?? delegation.permissionMode;
      item.reason = receipt?.reason;
    }
    item.receipt = receipt;
    const pending = receipt && !muted && !delegation.cancelPending && notification !== "none"
      ? { id: delegationId, notification, receipt } : undefined;
    this.saveCard(item, () => {
      this.store.work.report(delegation, turnId, pending);
      this.db.prepare("INSERT INTO remote_received(session_id,id,revision,change_seq) VALUES (?,?,?,?)")
        .run(parentSessionId, delegationId, revision, changeSeq);
      this.db.prepare(`UPDATE remote_links SET partial = NULL, revision = ?, change_seq = max(change_seq, ?)
        WHERE session_id = ? AND id = ?`).run(revision, changeSeq, parentSessionId, delegationId);
    });
    return ack;
  }

  // B 的来源只能取自认证连接。受理后，后台执行用唯一的本机 childId 定位。
  inbound(sourcePeerId: PeerId, key: Key, request?: AcceptRemoteDelegation): Inbound | undefined {
    const row = this.db.prepare("SELECT payload FROM remote_delegations WHERE source_peer_id = ? AND parent_id = ? AND id = ?")
      .get(sourcePeerId, key.parentSessionId, key.delegationId);
    if (!row) return;
    const record: Inbound = JSON.parse(String(row.payload));
    if (request) checkRequest(record.request, request);
    return record;
  }

  byChild(childId: string): Inbound | undefined {
    const row = this.db.prepare("SELECT payload FROM remote_delegations WHERE child_id = ?").get(childId);
    return row && JSON.parse(String(row.payload));
  }

  accept(sourcePeerId: PeerId, request: AcceptRemoteDelegation, binding: RemoteBinding) {
    return transaction(this.db, () => {
      const { key, parentContext, canDelegate, targetRuntimeId, projectId, base } = request;
      const previous = this.inbound(sourcePeerId, key, request);
      if (previous) return { created: false, record: previous };
      if (!decodeCommand(request)) fail("InvalidCommand", "Unknown remote request");
      const { workspaceId, config, childSessionId, deviceId, effectiveAccess, permissionMode } = binding;
      if (this.db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(childSessionId)) {
        fail("DelegationConflict", "Cannot delegate to an existing session");
      }
      const { rootSessionId, rootDeviceId, path } = parentContext;
      const record: Inbound = {
        sourcePeerId, request, workspaceId, config, pending: [], changeSeq: 1,
        delegation: {
          type: "Delegation", id: key.delegationId, parentSessionId: key.parentSessionId, parentDeviceId: rootDeviceId,
          rootDeviceId, rootSessionId, childSessionId, deviceId, depth: path.length, canDelegate, projectId,
          runtimeId: targetRuntimeId, permissionMode, effectiveAccess, base, state: "accepted", revision: 0,
        },
      };
      this.db.prepare(`INSERT INTO remote_delegations(source_peer_id,parent_id,id,child_id,payload)
        VALUES (?,?,?,?,?)`).run(sourcePeerId, key.parentSessionId, key.delegationId, childSessionId, JSON.stringify(record));
      this.log(childSessionId, changed(record));
      return { created: true, record };
    });
  }

  // 工作区管理器可能在建立 worktree 后才分配 ID。按首次受理的项目和提交绑定一次。
  bindWorkspace(childId: string, workspaceId: string) {
    return transaction(this.db, () => {
      const record = this.byChild(childId) ?? fail("NotFound", "Unknown remote child");
      if (record.workspaceId === workspaceId) return;
      if (record.workspaceId) fail("DelegationConflict", "Workspace already bound");
      const workspace = this.store.getWorkspace(workspaceId);
      const { projectId, base } = record.request;
      if (!workspace || workspace.projectId !== projectId || workspace.baseCommit !== (base.resolvedCommit ?? base.value)) {
        fail("WorkspaceUnavailable", "Workspace does not match the delegation");
      }
      this.db.prepare("UPDATE remote_delegations SET payload = json_set(payload, '$.workspaceId', ?) WHERE child_id = ?")
        .run(workspaceId, childId);
    });
  }

  private log(childId: string, event: Change) {
    const receipt = event.type === "RemoteReceipt" ? event : undefined;
    this.db.prepare(`INSERT INTO remote_changes(child_id,change_seq,payload,revision,turn_id) VALUES (?,?,?,?,?)`)
      .run(childId, event.changeSeq, JSON.stringify(event), receipt?.revision ?? null, receipt?.turnId ?? null);
  }

  private append(record: Inbound, event: Change) {
    const { childSessionId } = record.delegation;
    this.db.prepare("UPDATE remote_delegations SET payload = ? WHERE child_id = ?").run(JSON.stringify(record), childSessionId);
    this.log(childSessionId, event);
    // 事务内只唤醒调度器，下一次事件循环从已提交的日志读，回滚也不会发出幽灵事件。
    this.listeners.get(childSessionId)?.forEach(wake => wake());
  }

  change(childId: string, patch: RemoteUpdate) {
    const write = () => {
      const record = this.byChild(childId) ?? fail("NotFound", "Unknown remote child");
      applyUpdate(record, patch);
      record.changeSeq++;
      const event = changed(record);
      this.append(record, event);
      return event;
    };
    return this.db.isTransaction ? write() : transaction(this.db, write);
  }

  treeChanged(childId: string, started?: string) {
    const write = () => {
      const record = this.byChild(childId) ?? fail("NotFound", "Unknown remote child");
      const event = { type: "RemoteTreeChanged", key: record.request.key, changeSeq: ++record.changeSeq } as const;
      if (started) (record.turnStarts ??= {})[started] = event.changeSeq;
      this.append(record, event);
      return event;
    };
    return this.db.isTransaction ? write() : transaction(this.db, write);
  }

  // 原生子任务沿只读父链找到可写会话，再沿经过校验的本机委派链找入边。分叉不属于委派树。
  private owner(sessionId: string) {
    let session = this.store.session(sessionId);
    while (session.parentSessionId) session = this.store.session(session.parentSessionId);
    return session;
  }

  // 每次只替换发生变化的会话。重建时丢弃缓存，按同一查询从未决条目生成各组。
  syncAttention(sessionId: string) {
    const owner = this.owner(sessionId);
    if (!owner.delegatedFrom) return;
    const root = this.store.delegationPath(owner)[0]!;
    const record = this.byChild(root);
    if (record) this.updateAttention(record, new Set([sessionId]));
  }

  rebuildAttention() {
    transaction(this.db, () => {
      const groups = new Map<string, Set<string>>();
      for (const row of this.db.prepare("SELECT child_id FROM remote_delegations WHERE json_array_length(payload, '$.pending') > 0").all()) {
        groups.set(String(row.child_id), new Set());
      }
      const active = this.db.prepare(`SELECT r.session_id FROM runs r JOIN turns t ON t.run_id = r.id
        WHERE r.status IS NULL AND t.status IS NULL`).all();
      for (const row of active) {
        const sessionId = String(row.session_id);
        const root = this.store.delegationPath(this.owner(sessionId))[0]!;
        if (!groups.has(root)) groups.set(root, new Set());
        groups.get(root)!.add(sessionId);
      }
      for (const [root, sessions] of groups) {
        const record = this.byChild(root);
        if (record) this.updateAttention(record, sessions, true);
      }
    });
  }

  private updateAttention(record: Inbound, sessions: Set<string>, rebuild = false) {
    const { deviceId, id: delegationId, rootSessionId, childSessionId, state } = record.delegation;
    const pending = rebuild ? [] : record.pending.filter(ref => !sessions.has(ref.sessionId));
    // 已回答或过期的对话也排除其工具，拒绝审批后工具可能仍短暂处于 pending。
    // 显式保留 open_items 的部分索引条件，避免扫描整个会话历史。
    const items = this.db.prepare(`SELECT i.id, i.turn_id, json_extract(i.payload, '$.type') AS kind
      FROM runs r JOIN turns t ON t.run_id = r.id JOIN items i ON i.turn_id = t.id AND i.session_id = r.session_id
      WHERE r.session_id = ? AND r.status IS NULL AND t.status IS NULL
        AND i.status IN ('pending','running') AND i.status = 'pending'
        AND json_extract(i.payload, '$.submission') IS NULL
        AND (kind IN ('approval','question') OR (kind = 'tool' AND NOT EXISTS (
          SELECT 1 FROM items d WHERE d.session_id = i.session_id AND d.turn_id = i.turn_id
            AND json_extract(d.payload, '$.type') IN ('approval','question')
            AND CAST(json_extract(d.payload, '$.parentItemId') AS TEXT) = i.id)))
      ORDER BY i.rowid`);
    const plan = this.db.prepare(`SELECT 1 FROM items WHERE session_id = ? AND json_extract(payload, '$.type') = 'plan'
      AND json_extract(payload, '$.parentItemId') = ?`);
    for (const sessionId of sessions) {
      for (const row of items.all(sessionId)) {
        const itemId = String(row.id);
        // Dialogs 在提交请求后同步代批，不把这两次提交之间的短暂状态推给 A。
        if (row.kind === "approval" && this.owner(sessionId).unattended) {
          const item = this.store.item(sessionId, itemId);
          // 退出计划不代批，照常上报。
          if (item?.type === "approval" && unattendedDecision(item.options) && !plan.get(sessionId, item.parentItemId)) continue;
        }
        pending.push({ deviceId, sessionId, itemId, turnId: String(row.turn_id),
          kind: row.kind === "tool" ? "blocked" : String(row.kind), status: "pending", delegationId, rootSessionId });
      }
    }
    pending.sort((a, b) => Number(a.kind === "blocked") - Number(b.kind === "blocked"));
    if (JSON.stringify(record.pending) === JSON.stringify(pending)) return;
    // 只有受托轮次本身及其原生子任务影响入边状态。后代可在回执和 ACK 之后继续等待。
    const patch: RemoteUpdate = { pending };
    if (state === "running" || state === "awaiting_input") {
      patch.state = pending.some(ref => this.owner(ref.sessionId).id === childSessionId) ? "awaiting_input" : "running";
    }
    this.change(childSessionId, patch);
  }

  // 仅由 Store 在写 TurnEnded 的事务中调用，重复结束由 turns.status 和唯一索引拒绝。
  recordTurn({ sessionId, turnId, status, reason }: TurnEnded, result?: RemoteResult) {
    if (!this.db.isTransaction) throw new Error("TurnEnded requires a transaction");
    const record = this.byChild(sessionId);
    if (!record) return;
    if (result?.deferred) {
      this.filters.delete(turnId);
      return;
    }
    const d = record.delegation;
    const revision = ++d.revision;
    const permissionMode = result?.permissionMode ?? d.permissionMode;
    d.permissionMode = permissionMode;
    d.state = "reported";
    const filter = this.filters.get(turnId);
    if (reason && filter) reason = filter(reason);
    // 进程中断后已失去回调和密文匹配值，不能把未过滤的本机消息当作终稿。
    const text = result?.text ?? (status === "failed" && !result ? "" : this.store.work.finalReply(turnId));
    const work = this.store.work.settle({ turnId, status, reason, text: filter ? filter(text) : text }, !!record.request.submitResult);
    record.reason = work.reason;
    const receipt = record.request.notification === "none" ? undefined : { ...work, revision, permissionMode };
    this.append(record, { type: "RemoteReceipt", key: record.request.key,
      changeSeq: ++record.changeSeq, revision, turnId: work.turnId, receipt });
    this.filters.delete(turnId);
  }

  // 在一个事务中冻结两个水位和待发序号（含丢 ACK 的旧版）。按流量额度逐条取不可变的正文。
  snapshot(source: PeerId, { key, afterChangeSeq, afterRevision }: WatchRemoteDelegation) {
    return transaction(this.db, () => {
      const record = this.inbound(source, key) ?? fail("NotFound", "Unknown remote delegation");
      const { childSessionId, revision } = record.delegation;
      if (afterRevision > revision || (afterChangeSeq ?? 0) > record.changeSeq) {
        fail("InvalidCursor", "Cursor is ahead of remote delegation");
      }
      const sequences = this.db.prepare(`SELECT change_seq FROM remote_changes WHERE child_id = ?
        AND (change_seq > ? OR revision > ? OR (revision IS NOT NULL AND acked = 0)) ORDER BY change_seq`)
        .all(childSessionId, afterChangeSeq ?? record.changeSeq, afterRevision).map(row => Number(row.change_seq));
      return { record, sequences };
    });
  }

  event(childId: string, seq: number): Change | undefined {
    const row = this.db.prepare("SELECT payload FROM remote_changes WHERE child_id = ? AND change_seq = ?")
      .get(childId, seq);
    return row && JSON.parse(String(row.payload));
  }

  replay(source: PeerId, command: WatchRemoteDelegation) {
    const { record, sequences } = this.snapshot(source, command);
    const events = sequences.map(seq => this.event(record.delegation.childSessionId, seq)!);
    if (command.afterChangeSeq === undefined) events.push(changed(record));
    return { record, events };
  }

  acknowledge(sourcePeerId: PeerId, { key, turnId, revision }: AckRemoteReceipt) {
    return transaction(this.db, () => {
      const record = this.inbound(sourcePeerId, key) ?? fail("NotFound", "Unknown remote delegation");
      const d = record.delegation;
      const row = this.db.prepare(`SELECT c.acked, t.status FROM remote_changes c JOIN turns t ON t.id = c.turn_id
        WHERE c.child_id = ? AND c.revision = ? AND c.turn_id = ?`).get(d.childSessionId, revision, turnId);
      if (!row) fail("DelegationConflict", "Unknown receipt");
      if (row.acked) return false;
      this.db.prepare("UPDATE remote_changes SET acked = 1 WHERE child_id = ? AND revision = ?")
        .run(d.childSessionId, revision);
      if (revision === d.revision && d.state === "reported") {
        d.state = row.status as TurnEnded["status"];
        record.changeSeq++;
        this.append(record, changed(record));
      }
      return true;
    });
  }

  cancel(sourcePeerId: PeerId, { key, cancelId }: CancelRemoteDelegation) {
    const record = this.inbound(sourcePeerId, key) ?? fail("NotFound", "Unknown remote delegation");
    return !!this.db.prepare("INSERT INTO remote_cancels(child_id,cancel_id) VALUES (?,?) ON CONFLICT DO NOTHING")
      .run(record.delegation.childSessionId, cancelId).changes;
  }
}
