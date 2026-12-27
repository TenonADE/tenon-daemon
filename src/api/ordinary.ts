import type { Command, JsonValue, Message, SessionItem, ToolContent } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import type { Core } from "../core/core.js";

const media = /data:[^\s,;]+;base64,[A-Za-z0-9+/=_-]+/gi;
function textInput(value: JsonValue): JsonValue {
  if (typeof value === "string") return value.replace(media, "[media]");
  if (Array.isArray(value)) return value.map(textInput);
  if (value && typeof value === "object") {
    if (value.type === "base64" || value.type === "image" && ("data" in value || "source" in value)) return "[media]";
    return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, textInput(v)]));
  }
  return value;
}

function outputText(block: ToolContent) {
  if (block.type === "markdown") return block.text.replace(media, "[media]");
  if (block.type === "ref") return "";
  const changes = block.hunks.length ? block.hunks.map(h => h.oldText + "\n" + h.newText).join("\n") :
    [block.oldText, block.newText].filter(Boolean).join("\n");
  return [block.path, changes].filter(Boolean).join("\n");
}

/** 在投影中截取一次，持久化内容、审批依据和完整连接不变。 */
export function ordinaryItem(item: SessionItem): SessionItem {
  if (item.type === "userMessage" && item.attachments) {
    const { attachments: _files, ...rest } = item;
    return { ...rest, text: item.text || "[附件]" };
  }
  if (item.type === "approval" && item.diffs) {
    // 只保留审批所需的变更行，不随审批同步整个文件。
    const diffs = item.diffs.map(({ oldText, newText, ...rest }) => rest.hunks.length ? rest : { ...rest, oldText, newText });
    const preview = diffs.map(outputText).join("\n");
    if (item.status !== "pending" || diffs.some(d => d.truncated) || preview.length > 2048 ||
        Array.from(preview).length > 1024 || preview !== preview.replace(media, "[media]")) {
      const { diffs: _diffs, ...rest } = item;
      return { ...rest, detailsOmitted: true };
    }
    return { ...item, diffs };
  }
  if (item.type !== "tool") return item;
  const { imageVersion: _image, output: _output, ...tool } = item;
  const active = item.status === "running" || item.status === "pending";
  const blocks = active ? [] : [item.output, ...item.content.map(outputText)].filter(Boolean);
  const source = blocks.join("\n").replace(media, "[media]");
  // 一个 Unicode 码点最多占两个 UTF-16 码元，超长输出不展开成整段数组。
  const chars = Array.from(source.slice(0, 2050));
  const clipped = chars.length > 1024;
  const text = clipped ? chars.slice(0, 512).join("") + Array.from(source.slice(-1024)).slice(-512).join("") : source;
  return {
    ...tool, rawInput: textInput(tool.rawInput),
    ...(item.command && { command: item.command.replace(media, "[media]") }),
    ...(clipped && { outputTruncated: true }),
    ...(item.kind === "execute" ? { output: text, content: [] } :
      { content: text ? [{ type: "markdown", text }] : [] }),
  };
}

export function ordinaryMessage(message: Message, store: Core["store"]): Message {
  if (message.type === "Response" && message.result.type === "Snapshot") {
    const state = message.result;
    return { ...message, result: { ...state, items: state.items.map(ordinaryItem),
      ...(state.outsideItems && { outsideItems: state.outsideItems.map(ordinaryItem) }) } };
  }
  if (message.type !== "StreamData") return message;
  const { event } = message;
  if (event.type === "ItemAdded" || event.type === "ItemUpdated") {
    return { ...message, event: { ...event, item: ordinaryItem(event.item) } };
  }
  if (event.type !== "ItemDelta" || event.field !== "output") return message;
  // 保留序号，绝不把长命令输出按每帧 1K 发出去。末帧重建同一个水位的最终预览。
  if (event.endStatus) {
    const { sessionId, seq, itemId } = event;
    const item = store.toolAt(sessionId, itemId, seq);
    if (item) return { ...message, event: { type: "ItemUpdated", sessionId, seq, item: ordinaryItem(item) } };
  }
  return { ...message, event: { ...event, delta: "", outputOmitted: true } };
}

// 可否同意只看本连接实际交付的审批材料，客户端不能通过绕开按钮同意不完整的操作。
export function ordinaryChannel(store: Core["store"]) {
  const complete = new Set<string>();
  const approval = (session: string, id: string) => JSON.stringify(["approval", session, id]);
  const delegation = (session: string, id: string) => JSON.stringify(["delegation", session, id]);
  function check(sessionId: string, item: SessionItem, truncated: string[] = []): SessionItem {
    if (item.type !== "approval" && item.type !== "delegation") return item;
    if (item.type === "delegation") {
      const key = delegation(sessionId, item.delegation.id);
      if (!item.delegation.permissionRequest || item.delegation.permissionRequest.decision || truncated.includes(item.id)) {
        complete.delete(key);
      } else complete.add(key);
      return item;
    }
    const key = approval(sessionId, item.id);
    complete.delete(key);
    if (item.status !== "pending") return item;
    const tool = store.item(sessionId, item.parentItemId);
    if (item.detailsOmitted || truncated.includes(item.id) || truncated.includes(item.parentItemId) ||
        tool?.type !== "tool" || tool.command !== tool.command?.replace(media, "[media]") ||
        JSON.stringify(tool.rawInput) !== JSON.stringify(textInput(tool.rawInput)) ||
        tool.content.some(block => block.type === "diff" && !item.diffs?.length)) {
      return { ...item, detailsOmitted: true };
    }
    complete.add(key);
    return item;
  }
  return {
    restrict(command: Command) {
      // 其余附件、插件、目录以及远程执行命令由 requireFeatures 统一限制。
      // 开启自动放行会立即批准未决操作，包括普通中转未展示完整的材料。
      if (command.type === "ReadAvatar" || (command.type === "SetSuperAgentSettings" && command.avatar !== undefined) ||
          (command.type === "SetUnattended" && command.enabled) || (command.type === "CreateSession" && command.unattended) ||
          (command.type === "DecideApproval" && command.decision.startsWith("allow") && !complete.has(approval(command.sessionId, command.approvalId))) ||
          (command.type === "DecideDelegation" && command.decision !== "deny" && !complete.has(delegation(command.sessionId, command.delegationId)))) {
        fail("RelayRestricted", "This operation requires a direct connection or full relay");
      }
    },
    message(frame: Message) {
      const message = ordinaryMessage(frame, store);
      if (message.type === "Response" && message.result.type === "Snapshot") {
        const result = message.result;
        const inspect = (item: SessionItem) => check(result.sessionId, item, result.truncatedItems);
        result.items = result.items.map(inspect);
        if (result.outsideItems) result.outsideItems = result.outsideItems.map(inspect);
      }
      if (message.type === "StreamData" && (message.event.type === "ItemAdded" || message.event.type === "ItemUpdated")) {
        const { event } = message;
        event.item = check(event.sessionId, event.item);
      }
      return message;
    },
  };
}
