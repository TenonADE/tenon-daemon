import { remoteApprovalFields, type ApprovalItem, type DecideAgentApproval, type RemoteApprovalPreview,
  type Session, type ToolItem } from "@tenonade/protocol";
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
  const inputSummary = tool.command || params.join(" ") || tool.locations.map(l => l.path).join(", ") || tool.title;
  // Claude 的本地题面附带整行 JSON 输入和原生授权规则。
  const prompt = item.prompt.split("\n").filter(line => !/^\s*(?:[[{]|allow(?:Always|Session) \()/.test(line)).join("\n") || tool.title;
  if (/https?:\/\//i.test([prompt, inputSummary, tool.title].join("\n"))) return {};
  return remoteApprovalFields({ ...item, prompt }, { secret: false, tool, inputSummary });
}

export type Review = {
  parentId: string;
  childId: string;
  delegationId: string;
  approvalId: string;
  text: string;
  delivered: boolean;
};

export class Approvals {
  private readonly pending = new Map<string, Review>();

  constructor(private readonly runs: Runs, private readonly notify: (id: string) => void) {}

  enabled(parent: Session) {
    const live = this.runs.live.get(parent.id);
    return this.runs.enabled(parent) && this.runs.approvalEnabled(parent) &&
      (!live || (live.tools === "on" && (!live.active || live.approval)));
  }

  offer(child: Session, approvalId: string, preview: RemoteApprovalPreview) {
    const { sessionId: parentId, delegationId } = child.delegatedFrom!;
    if (!this.enabled(this.runs.store.session(parentId))) return;
    this.runs.store.delegationPath(child);
    const data = JSON.stringify({ delegationId, approvalId, ...preview });
    const text = tenonEvent("approval", "Use approve or escalate. Escalate if scope is unclear or details may be truncated.\n" + data);
    this.pending.set(approvalId, { parentId, childId: child.id, delegationId, approvalId, text, delivered: false });
    this.notify(parentId);
    return () => this.pending.delete(approvalId);
  }

  next(id: string) {
    for (const review of this.pending.values()) if (review.parentId === id && !review.delivered) return review;
  }

  valid(review: Review) {
    return this.pending.get(review.approvalId) === review && this.enabled(this.runs.store.session(review.parentId));
  }

  dismiss(review: Review) {
    if (!this.pending.delete(review.approvalId)) return;
    this.runs.live.get(review.childId)?.active?.dialogs.escalate(review.approvalId);
  }

  recheck() {
    for (const review of this.pending.values()) if (!this.valid(review)) this.dismiss(review);
  }

  decide(parent: Session, command: DecideAgentApproval) {
    const { approvalId } = command;
    const review = this.pending.get(approvalId);
    if (!review) fail("NotPending", "Approval is no longer pending");
    if (review.parentId !== parent.id || !this.valid(review)) fail("PermissionDenied", "Outside approval scope");
    const child = this.runs.store.session(review.childId);
    const link = child.delegatedFrom;
    if (!link || link.peerId || link.sessionId !== parent.id || link.delegationId !== review.delegationId || child.unattended) {
      fail("PermissionDenied", "Not a direct child");
    }
    this.runs.store.delegationPath(child);
    const active = this.runs.live.get(child.id)?.active;
    if (!active || active.cancel) fail("NotPending", "Approval is no longer pending");
    return active.dialogs.decide(parent.id, command);
  }
}
