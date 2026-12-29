import { randomUUID } from "node:crypto";
import { remoteApprovalFields, type AttentionRef, type RemoteDelegationKey, type ApprovalItem, type DecideAgentApproval, type RemoteApprovalPreview,
  type Session, type ToolItem } from "@tenonade/protocol";
import type { Logger } from "pino";
import { fail } from "./errors.js";
import { tenonEvent } from "./history.js";
import type { Runs } from "./runs.js";

// 驱动有时只在原始参数里提供路径或命令。永远不把整个对象、工具输出或表单转交上级。
export function approvalFields(item: ApprovalItem, tool: ToolItem, secret: boolean) {
  if (secret) return remoteApprovalFields(item, { secret: true });
  const raw = tool.rawInput;
  const args = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const keys = ["command", "CommandLine", "cmd", "path", "file_path", "filePath", "cwd", "pattern"];
  const params = keys.flatMap(key => {
    const value = args[key];
    if (typeof value === "string") return [key + "=" + value];
    if (key === "command" && Array.isArray(value) && value.every(x => typeof x === "string")) return [value.join(" ")];
    return [];
  });
  const inputSummary = tool.command ? tool.command + (tool.cwd ? "\ncwd: " + tool.cwd : "")
    : params.join(" ") || tool.locations.map(l => l.path).join(", ") || tool.title;
  // Claude 的本地题面可能附带整行 JSON 输入。
  const prompt = item.prompt.split("\n").filter(line => !/^\s*[[{]/.test(line)).join("\n") || tool.title;
  if (/https?:\/\//i.test([prompt, inputSummary, tool.title].join("\n"))) return {};
  return remoteApprovalFields({ ...item, prompt }, { secret: false, tool, inputSummary });
}

export type Review = {
  parentId: string;
  childId: string;
  delegationId: string;
  approvalId: string;
  text: string;
  turnId?: string;
  remote?: { peerId: string; itemId: string; key: RemoteDelegationKey };
};

export class Approvals {
  private readonly pending = new Map<string, Review>();

  constructor(private readonly runs: Runs, private readonly notify: (id: string) => void,
    private readonly checkExecution: (session: Session) => void, private readonly logger: Logger) {}

  enabled(parent: Session) {
    const live = this.runs.live.get(parent.id);
    return (live ? this.runs.available(parent, live) : this.runs.delegation(parent)) !== "off" && this.runs.approvalEnabled(parent) &&
      (!live?.active || live.approval);
  }

  offer(child: Session, approvalId: string, preview: RemoteApprovalPreview) {
    const { sessionId, delegationId } = child.delegatedFrom!;
    const parentId = this.runs.store.work.get(sessionId, delegationId).takenOverBy ?? sessionId;
    if (!this.enabled(this.runs.store.session(parentId))) return;
    this.runs.store.delegationPath(child);
    this.queue(parentId, child.id, delegationId, approvalId, preview);
    return { parentId, close: () => this.pending.delete(approvalId) };
  }

  private queue(parentId: string, childId: string, delegationId: string, approvalId: string,
    preview: RemoteApprovalPreview, remote?: Review["remote"]) {
    const data = JSON.stringify({ delegationId, approvalId, ...preview });
    const text = tenonEvent("approval", "Use approve or escalate. Fields may truncate at 600 characters. Escalate if unsure.\n" + data);
    this.pending.set(approvalId, { parentId, childId, delegationId, approvalId, text, remote });
    this.notify(parentId);
  }

  syncRemote(key: RemoteDelegationKey, before: AttentionRef[] = []) {
    const { parentSessionId, delegationId } = key;
    const { peerId, item } = this.runs.store.remote.outbound(key)!;
    const parentId = item.takenOverBy ?? parentSessionId;
    const { childSessionId, cancelPending, state } = item.delegation;
    const refs = cancelPending || state === "unknown" ? [] : (item.pending ?? []).filter(ref =>
      ref.kind === "approval" && ref.sessionId === childSessionId && ref.agentReviewable && ref.approval && !ref.secret);
    for (const [id, review] of this.pending) {
      if (review.parentId === parentId && review.delegationId === delegationId && review.remote &&
          !refs.some(ref => ref.itemId === review.remote!.itemId)) this.pending.delete(id);
    }
    if (!refs.length || !this.enabled(this.runs.store.session(parentId))) return;
    for (const ref of refs) {
      if (before.some(old => old.itemId === ref.itemId && old.agentReviewable)) continue;
      // 不同设备可以给出相同 itemId，门面只接受本机分配给这次待办的引用。
      this.queue(parentId, ref.sessionId, delegationId, randomUUID(), ref.approval!, { peerId, itemId: ref.itemId, key });
    }
  }

  // 卡片和新会话一起提交，成功后才切换内存里的审批队列。
  prepareHandoff(from: string, to: string, enabled: boolean) {
    const reviews = [...this.pending.values()].filter(review => review.parentId === from);
    const groups = reviews.flatMap(({ childId, approvalId, remote }) => {
      if (remote) return [];
      const item = this.runs.store.item(childId, approvalId);
      if (item?.type !== "approval" || item.status !== "pending") return [];
      return [{ sessionId: childId, drafts: [{ type: "ItemUpdated" as const,
        item: { ...item, reviewingSession: enabled ? to : undefined } }] }];
    });
    return { groups, apply: () => {
      for (const review of reviews) {
        if (enabled) {
          review.parentId = to;
          review.turnId = undefined;
        } else if (review.remote) this.dismiss(review);
        else this.pending.delete(review.approvalId);
      }
    } };
  }

  next(id: string) {
    for (const review of this.pending.values()) if (review.parentId === id && !review.turnId) return review;
  }

  /** 已经交给上级、还没有答复的审批。 */
  waiting(id: string) {
    return [...this.pending.values()].some(review => review.parentId === id && review.turnId);
  }

  valid(review: Review) {
    return this.pending.get(review.approvalId) === review && this.enabled(this.runs.store.session(review.parentId));
  }

  dismiss(review: Review) {
    if (!this.pending.delete(review.approvalId)) return;
    if (!review.remote) return this.runs.live.get(review.childId)?.active?.dialogs.escalate(review.approvalId);
    const { peerId, itemId, key } = review.remote;
    void this.runs.remotes!.peers.request(peerId, { type: "DecideRemoteApproval", key, approvalId: itemId, decision: "escalate" })
      .catch(err => this.logger.warn({ err, key }, "Remote approval escalation failed"));
  }

  /** 会话永久删除时清理待审队列；跨机任务的代批转交回用户处理。 */
  dropSessions(ids: Set<string>) {
    for (const review of this.pending.values()) {
      if (!ids.has(review.parentId) && !ids.has(review.childId)) continue;
      if (review.remote) this.dismiss(review);
      else this.pending.delete(review.approvalId);
    }
  }

  finish(turnId: string) {
    for (const review of this.pending.values()) if (review.turnId === turnId) this.dismiss(review);
  }

  recheck() {
    for (const review of this.pending.values()) if (!this.valid(review)) this.dismiss(review);
  }

  decide(parent: Session, command: DecideAgentApproval) {
    const { approvalId } = command;
    const review = this.pending.get(approvalId);
    if (!review) fail("NotPending", "Approval is no longer pending");
    if (review.parentId !== parent.id) this.runs.store.work.resolve(parent.id, review.delegationId);
    if (review.parentId !== parent.id || !this.valid(review)) fail("PermissionDenied", "Outside approval scope");
    this.checkExecution(parent);
    if (review.remote) {
      const { peerId, itemId, key } = review.remote;
      const link = this.runs.store.remote.outbound(key);
      if (link?.peerId !== peerId || link.item.delegation.childSessionId !== review.childId ||
          link.item.delegation.cancelPending || !link.item.pending?.some(ref =>
            ref.itemId === itemId && ref.sessionId === review.childId && ref.agentReviewable)) {
        fail("NotPending", "Remote approval is no longer pending");
      }
      return this.runs.remotes!.peers.request(peerId, { ...command, type: "DecideRemoteApproval", key, approvalId: itemId })
        .then(result => { this.pending.delete(approvalId); return result; });
    }
    const child = this.runs.store.session(review.childId);
    const link = child.delegatedFrom;
    if (!link || link.peerId || link.delegationId !== review.delegationId || child.unattended ||
        this.runs.store.work.resolve(parent.id, link.delegationId)?.delegation.childSessionId !== child.id) {
      fail("PermissionDenied", "Not a direct child");
    }
    this.checkExecution(child);
    const active = this.runs.live.get(child.id)?.active;
    if (!active || active.cancel) fail("NotPending", "Approval is no longer pending");
    return active.dialogs.decide(parent.id, command);
  }
}
