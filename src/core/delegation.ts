import { tenonEvent, type Relation, type Sender } from "./history.js";
import { randomUUID } from "node:crypto";
import {
  canTransitionDelegation, clipText, defaultPermission, delegationItemStatus, higherPermission, remoteDelegationPathError, resolveDelegate, type Delegate,
  type Delegation, type DelegationItem, type DelegationPermissionMode, type DelegationReceipt, type DelegationState,
  type DelegationTree, type DelegationPermissionRequest, type EndStatus, type Runtime, type Session, type SessionConfig, type SessionRef, type Partner,
} from "@tenonade/protocol";
import type { RuntimeSession } from "../runtime/driver.js";
import { requireConfig } from "../runtime/registry.js";
import { fits } from "../storage/segments.js";
import type { Notification } from "../storage/collaboration.js";
import type { NewEvent, Store } from "../storage/store.js";
import type { Runs } from "./runs.js";
import type { Grouping } from "./task-groups.js";
import { fail, RequestError } from "./errors.js";

export function permission(runtime: Runtime, config: SessionConfig, native?: RuntimeSession): DelegationPermissionMode {
  return native?.permissionMode ?? concrete(runtime, config).permissionMode ?? "runtime-default";
}

/** 没选过权限的定下具体一档。没有档位的 Agent 保持原样。 */
export function concrete({ capabilities }: Runtime, config: SessionConfig): SessionConfig {
  const permissionMode = config.permissionMode ?? defaultPermission(capabilities.permissionModes);
  return permissionMode === config.permissionMode ? config : { ...config, permissionMode };
}

/** 模型或项目可能比 Runtime 目录更窄。没选过权限又用不了“自动”时给出下一档，其他情况返回空。 */
export function withoutAuto({ capabilities }: Runtime, config: SessionConfig, error: unknown): SessionConfig | undefined {
  if (config.permissionMode || !(error instanceof RequestError && error.detail.type === "UnsupportedCapability" &&
      error.detail.capability === "permissionModes" && error.detail.permissionMode === "auto")) return;
  const permissionMode = defaultPermission(capabilities.permissionModes.filter(mode => mode !== "auto"));
  return permissionMode && { ...config, permissionMode };
}

export function transition(item: DelegationItem, state: DelegationState, fields: Partial<Delegation> = {}): DelegationItem {
  if (state !== item.delegation.state && !canTransitionDelegation(item.delegation.state, state)) {
    fail("InvalidDelegationState", `Cannot change delegation from ${item.delegation.state} to ${state}`);
  }
  return { ...item, status: delegationItemStatus(state), delegation: { ...item.delegation, state, ...fields } };
}

export function update(item: DelegationItem): NewEvent {
  return { type: "ItemUpdated", item };
}

const receiptLimit = 128 * 1024;

function notificationBody({ id, receipt }: Omit<Notification, "parentSessionId">) {
  if (receipt.summary) {
    const { submitted, text, ...result } = receipt.summary;
    const { revision, status, reason } = receipt;
    return JSON.stringify({ delegationId: id, revision, status,
      ...(reason && { reason: clipText(reason, 300) }), ...result, summary: text }) +
      (submitted ? "" : "\nNo result was submitted. This summary is cut from the last reply.") +
      "\nFull reply: read_session with this delegationId and revision.";
  }
  const data = JSON.stringify({ delegationId: id, ...receipt });
  if (Buffer.byteLength(data) < receiptLimit) return data;
  return JSON.stringify({ delegationId: id, revision: receipt.revision, status: receipt.status,
    permissionMode: receipt.permissionMode, note: "Reply too long. See this revision of the delegation for the full reply." });
}

export function notificationText(notice: Omit<Notification, "parentSessionId">) {
  return tenonEvent("receipt", notificationBody(notice));
}

export async function openDelegated(runs: Runs, child: Session, runtime: Runtime,
  command: Pick<Delegate, "config">, signal: AbortSignal) {
  // 没指定档位的交给 open 决定，用不了“自动”时它会换下一档。
  if (!command.config?.permissionMode) delete child.config.permissionMode;
  return runs.open(child, signal, { runtime });
}

/** 临时换模型时，搭档的模型选项不再适用。 */
export function partnerConfig({ config: { options, ...rest } }: Partner, change?: SessionConfig): SessionConfig {
  return { ...rest, ...(options && !change?.modelId && { options }), ...change };
}

export function delegatedTitle(task: string) {
  // 兼容把项目和工作目录写在任务开头的委派，正文仍原样交给子会话。
  const action = task.trimStart()
    .replace(/^(?:项目|project)[ \t:：]+[^\r\n(（]+[（(]~?\/[^)）\r\n]+[)）][，,。.:：;；]?\s*/i, "")
    .replace(/^(?:项目|project)[ \t:：]+\S+[ \t]*\r?\n\s*/i, "")
    .replace(/^(?:路径|path)[ \t:：]+~?\/[^\r\n]+\r?\n\s*/i, "")
    .replace(/^(?:任务|task)[:：]\s*/i, "");
  return action.match(/^.{1,80}/u)?.[0].trimEnd() ?? "Delegated task";
}

export function checkCard(item: DelegationItem) {
  // 任务原文不能分段。为后续子链接、回执元数据和摘要、失败原因留空间。
  if (!fits(item.delegation.parentSessionId, { type: "ItemAdded", item: { ...item, reason: " ".repeat(18 * 1024) } })) {
    fail("FrameTooLarge", "Delegation metadata and task exceed the event budget");
  }
}

export class Delegations {
  constructor(private readonly store: Store) {}

  path(session: Session) {
    return this.store.delegationPath(session);
  }

  // MCP 的本机可见范围在入边处截止。计算权限和层数时再接回 A 的可信路径。
  ancestry(session: Session, deviceId: string) {
    const local = this.path(session);
    const path: SessionRef[] = local.map(sessionId => ({ deviceId, sessionId }));
    let root = local.length === 1 ? session : this.store.session(local[0]!);
    // 分叉是独立会话，继承来源限制，不新增委派层。来源会话已被永久删除时在此截断。
    while (root.forkedFrom) {
      const source = this.store.find(root.forkedFrom.sessionId);
      if (!source) break;
      const chain = this.path(source);
      path.unshift(...chain.slice(0, -1).map(sessionId => ({ deviceId, sessionId })));
      root = this.store.session(chain[0]!);
    }
    if (!root.delegatedFrom) return { path: path.slice(-local.length) };
    const inbound = this.store.remote.byChild(root.id);
    if (!inbound || inbound.sourcePeerId !== root.delegatedFrom.peerId) fail("PermissionDenied", "Invalid remote link");
    path.unshift(...inbound.request.parentContext.path);
    return { path, inbound };
  }

  tree(session: Session, deviceId: string): DelegationTree {
    if (session.delegatedFrom || session.readOnly) fail("PermissionDenied", "Only the root can read the tree");
    // 仅对外投影当前树，原卡和跨机请求仍使用原根、层数与父键。
    return { type: "DelegationTree", rootSessionId: session.id, rootRuntimeId: session.runtimeId,
      rootDeviceId: deviceId, delegations: this.descendants(session.id, session.id) };
  }

  descendants(id: string, root?: string) {
    const delegations: Delegation[] = [];
    const append = (id: string, depth: number) => {
      for (const edge of this.store.work.children(id)) {
        delegations.push(root ? { ...edge, parentSessionId: id, rootSessionId: root, depth } : edge);
        if (edge.childSessionId && !edge.targetPeerId) append(edge.childSessionId, depth + 1);
      }
    };
    append(id, 1);
    return delegations;
  }

  // B 的本机边发生变化时，只向入边发送失效提示，正文和回执留在直接父会话。
  treeChanged(parentId: string, started?: string) {
    const root = this.path(this.store.session(parentId))[0]!;
    if (this.store.remote.byChild(root)) this.store.remote.treeChanged(root, started);
  }

  /** allowed 是调用方核对过的授权，默认只看会话自己的。 */
  checkPath(parent: Session, deviceId: string, allowed = parent.canDelegate) {
    const ancestry = this.ancestry(parent, deviceId);
    const problem = remoteDelegationPathError(ancestry.path, allowed, deviceId);
    if (problem) throw new RequestError(problem);
    return ancestry;
  }

  permissionRequest(parentId: string, parentMode: DelegationPermissionMode,
    target: Runtime, requestedMode: DelegationPermissionMode, prior?: DelegationItem): DelegationPermissionRequest | undefined {
    const approved = prior?.delegation.permissionRequest;
    if (approved) {
      if (approved.harness !== target.harness || approved.requestedMode !== requestedMode) {
        fail("PermissionDenied", "Delegation target permissions changed");
      }
      return approved;
    }
    if (!higherPermission(parentMode, requestedMode)) return;
    return { harness: target.harness, parentMode, requestedMode,
      ...(this.store.work.allowsHigherPermission(parentId) && { decision: "allowSession" as const }) };
  }

  save(command: Delegate, item: DelegationItem, existing = false, partner?: Partner) {
    checkCard(item);
    const sessionId = command.sessionId;
    this.store.commitBatch([{ sessionId, drafts: [existing ? update(item) : { type: "ItemAdded", item }] }], undefined, () => {
      if (!existing) this.store.work.register(command, item, partner);
      this.treeChanged(sessionId);
    });
  }

  queue(command: Delegate, parent: Session, target: Runtime, path: SessionRef[], turnId?: string,
    permissionRequest?: DelegationPermissionRequest, prior?: DelegationItem, grouping: Grouping = {},
    assigned?: { request: Delegate; partner: Partner }) {
    const id = randomUUID();
    // 授权已由 checkPath 核对，这里只查新会话 ID。
    const problem = remoteDelegationPathError(path, true, target.deviceId, id);
    if (problem) throw new RequestError(problem);
    const { projectId, config, notification, task, delegationId, canDelegate, unattended } = resolveDelegate(command, parent, target);
    requireConfig(target, config);
    const title = delegatedTitle(task);
    const { id: partnerId, name, instructions } = assigned?.partner ?? {};
    const partner = partnerId && name ? { id: partnerId, name } : undefined;
    const child: Session = { type: "Session", id, runtimeId: target.id, projectId, title, titleSource: "delegation", config, kind: "main",
      ...(parent.workspaceId && projectId === parent.projectId && { workspaceId: parent.workspaceId }),
      ...(grouping.group && { group: this.store.savedGroup(grouping.group) }),
      ...(partner && { partner: { ...partner, ...(instructions && { instructions }) } }),
      readOnly: false, canDelegate, unattended, delegatedFrom: { sessionId: parent.id, delegationId,
        ...(permissionRequest?.decision && { authorizedMode: permissionRequest.requestedMode }) } };
    const item: DelegationItem = {
      type: "delegation", id: prior?.id ?? randomUUID(), turnId, task, notification, status: "pending",
      delegation: {
        type: "Delegation", id: delegationId, canDelegate, depth: path.length, state: "queued", revision: 0,
        parentSessionId: parent.id, rootSessionId: path[0]!.sessionId,
        ...(path[0]!.deviceId !== target.deviceId && { rootDeviceId: path[0]!.deviceId, parentDeviceId: target.deviceId }),
        runtimeId: target.id, deviceId: target.deviceId,
        projectId, permissionMode: permission(target, config), ...(permissionRequest && { permissionRequest }), ...grouping,
        ...(partner && { partner }),
      },
    };
    // 幂等键按原请求核对，搭档之后改了配置也不算参数变化。
    this.save(assigned?.request ?? command, item, !!prior, assigned?.partner);
    return { item, child };
  }

  incoming(sessionId: string) {
    const link = this.store.session(sessionId).delegatedFrom;
    return link && !link.peerId ? this.store.work.get(link.sessionId, link.delegationId) : undefined;
  }

  relation(session: Session, { sessionId, remote }: Partial<Sender>): Relation {
    // 其他电脑上只有派活的上级能发消息过来，没有来源的是最初的任务。
    if (remote || !sessionId) return "parent";
    if (session.topicOf === sessionId) return "main";
    const path = this.store.delegationPath(session, true);
    return path.includes(sessionId) || this.store.session(path[0]!).topicOf === sessionId ? "parent" : "peer";
  }

  /** 上级派活时选了不收结果。 */
  silent(session: Session) {
    if (!session.delegatedFrom) return false;
    const notification = session.delegatedFrom.peerId ? this.store.remote.byChild(session.id)?.request.notification
      : this.incoming(session.id)?.notification;
    return notification === "none";
  }

  // 由 Super Agent 直接派出，回执只给它摘要。
  supervised(sessionId: string) {
    return !!this.store.session(sessionId).delegatedFrom?.submitResult;
  }

  // 没有子轮次，因而没有回执可交。
  reportUnstarted({ delegation, takenOverBy, notification, reason }: DelegationItem) {
    if (notification === "none") return;
    const { id: delegationId, parentSessionId, state: status } = delegation;
    this.store.work.addMessage(takenOverBy ?? parentSessionId, tenonEvent("receipt", JSON.stringify({ delegationId, status, reason })), undefined, delegation);
  }

  waiting(sessionId: string, waiting: boolean) {
    const item = this.incoming(sessionId);
    if (item && item.delegation.state === (waiting ? "running" : "awaiting_input")) {
      this.store.commit(item.delegation.parentSessionId, [update(transition(item, waiting ? "awaiting_input" : "running"))]);
      this.treeChanged(item.delegation.parentSessionId);
    }
  }

  // 子轮次终态、上级卡片与每个 revision 的独立通知一起提交。
  finish(sessionId: string, turnId: string, status: EndStatus, reason: string | undefined,
    drafts: NewEvent[], muted: boolean, finalText?: string, nativeMode?: RuntimeSession["permissionMode"]) {
    const item = this.incoming(sessionId);
    if (!item) {
      this.store.commitBatch([{ sessionId, drafts, remoteResult: { text: finalText, permissionMode: nativeMode } }]);
      return;
    }
    const { work } = this.store;
    const settled = work.settle({ turnId, status, reason, text: finalText ?? (status === "completed" ? work.finalReply(turnId) : "") },
      this.supervised(sessionId));
    if (work.reported(item.delegation, settled.turnId)) return;
    const { id, parentSessionId } = item.delegation;
    // ACP 会在轮次中报告模式变化。回执和卡片一起采用本轮最后确认的档位。
    const permissionMode = nativeMode ?? item.delegation.permissionMode;
    const revision = item.delegation.revision + 1;
    const receipt: DelegationReceipt | undefined = item.notification === "none" ? undefined : { ...settled, revision, permissionMode };
    const reported = { ...transition(item, "reported", { revision, permissionMode }), receipt, reason: settled.reason };
    const complete = transition(reported, settled.status);
    const pending = receipt && !muted && item.notification !== "none"
      ? { id, notification: item.notification, receipt } : undefined;
    this.store.commitBatch([{ sessionId, drafts },
      { sessionId: parentSessionId, drafts: [update(reported), update(complete)] }],
    undefined, () => {
      work.report(complete.delegation, settled.turnId, pending);
      this.treeChanged(parentSessionId);
    });
    return pending && (item.takenOverBy ?? parentSessionId);
  }

  notifications(sessionId: string, steerOnly: boolean) {
    const { work } = this.store;
    if (steerOnly) {
      const notice = work.next(sessionId, true);
      return notice && { notices: [notice], text: notificationText(notice) };
    }
    const notices: Notification[] = [], bodies: string[] = [];
    const wrapper = Buffer.byteLength(tenonEvent("receipt", ""));
    let bytes = wrapper;
    for (const notice of work.notifications(sessionId, false)) {
      const body = notificationBody(notice);
      // 算上标签转义和分隔换行。首份始终按原有的单份规则送达。
      bytes += Buffer.byteLength(tenonEvent("receipt", body)) - wrapper + (notices.length ? 1 : 0);
      if (notices.length && bytes > receiptLimit) break;
      notices.push(notice);
      bodies.push(body);
    }
    if (notices.length) return { notices, text: tenonEvent("receipt", bodies.join("\n")) };
  }

  acknowledge(notices: Notification[], turnId: string) {
    this.store.commitBatch(this.delivered(notices, turnId), undefined, () => {
      for (const notice of notices) this.store.work.acknowledge(notice.parentSessionId, notice, turnId);
    });
  }

  // 一轮可能合并多个原会话的回执。只改最新一版的原卡，省略 turnId 时撤销送达。
  delivered(notices: Notification[], turnId?: string) {
    return notices.flatMap(({ parentSessionId: sessionId, id, receipt }) => {
      const item = this.store.work.get(sessionId, id);
      if (item.receipt?.revision !== receipt.revision) return [];
      const drafts = [update({ ...item, receipt: { ...item.receipt, deliveredToTurnId: turnId } })];
      return [{ sessionId, drafts }];
    });
  }

  recover() {
    this.store.remote.recover();
    this.store.work.recoverMessages();
    for (const item of this.store.work.unfinished()) {
      const { parentSessionId, childSessionId, state } = item.delegation;
      if (state === "queued" && item.delegation.permissionRequest && !item.delegation.permissionRequest.decision) continue;
      if (state === "queued" || state === "accepted") {
        const failed = { ...transition(item, "failed"), reason: "Daemon interrupted before start" };
        this.store.commit(parentSessionId, [update(failed)]);
        // 用户批准后才创建的委派没有等待结果的工具调用，只能另行通知。
        if (item.delegation.permissionRequest?.decision) this.reportUnstarted(failed);
        continue;
      }
      if (state === "reported") {
        this.store.commit(parentSessionId, [update(transition(item, item.receipt?.status ?? "completed"))]);
        continue;
      }
      // 本机的残留轮次已由 Store.recover 结算。没有可核对的终态则保持 unknown。
      const turns = this.store.work.unreported(item.delegation);
      if (childSessionId && turns.length) {
        for (const turn of turns) if (turn.status !== "running") {
          this.finish(childSessionId, turn.id, turn.status, turn.reason, [], !this.supervised(childSessionId), turn.status === "failed" ? "" : undefined);
        }
      } else if (state !== "unknown") {
        this.store.commit(parentSessionId, [update(transition(item, "unknown"))]);
      }
    }
  }
}
