import { hash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat as fileStat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Message, ReadSessionImage, SessionImageData, SessionItem, ToolItem } from "@tenonade/protocol";
import { historicalImage } from "../runtime/codex/history.js";
import { versionOf } from "../storage/image-version.js";
import { attachmentChunk, mimeType } from "../storage/attachments.js";
import { dimensions } from "../storage/avatars.js";
import type { Core } from "./core.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import { thumbnail } from "./thumbnail.js";

const maxBytes = 20 * 1024 * 1024;
const embedded = /^data:image\/(?:png|gif|webp|jpe?g);base64,/i;

const stored = /^tenon-image:stored:([a-f0-9-]{36})$/;
const imageUri = (uri: string) => embedded.test(uri) || stored.test(uri);

/** 只改协商了按需取图的用户连接。不改动原始记录。 */
function withoutImages(item: SessionItem): SessionItem {
  if (item.type !== "tool" || !item.content.some(b => b.type === "ref" && imageUri(b.uri))) return item;
  return { ...item, content: item.content.map((block, index) =>
    block.type === "ref" && imageUri(block.uri)
      ? { ...block, uri: "tenon-image:" + index, title: block.title === block.uri ? "image" : block.title } : block) };
}

export function imageReferences(frame: Message): Message {
  if (frame.type === "Response" && frame.result.type === "Snapshot") {
    return { ...frame, result: { ...frame.result, items: frame.result.items.map(withoutImages) } };
  }
  if (frame.type === "StreamData" && (frame.event.type === "ItemAdded" || frame.event.type === "ItemUpdated")) {
    return { ...frame, event: { ...frame.event, item: withoutImages(frame.event.item) } };
  }
  return frame;
}

function changed(): never {
  fail("ImageChanged", "Image has changed since it was read");
}

function checkVersion(command: ReadSessionImage, version: string | undefined, size: number) {
  if (version !== undefined && command.version !== undefined && command.version !== version) changed();
  if (!size || size > maxBytes) fail("ImageTooLarge", "Image must be at most 20 MiB");
  if ((command.offset ?? 0) >= size) fail("InvalidArguments", "Offset exceeds image size");
}

function part(bytes: Buffer, mimeType: SessionImageData["mimeType"], version: string, size: number, offset: number): SessionImageData {
  return { type: "SessionImageData", version, size, offset, mimeType, data: bytes.toString("base64") };
}

function imageType(bytes: Buffer) {
  const mime = mimeType(bytes.subarray(0, 16), false);
  if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/gif" && mime !== "image/webp") {
    fail("InvalidImage", "Unsupported image");
  }
  return mime;
}

async function preview(bytes: Buffer, version: string, signal: AbortSignal) {
  const mime = imageType(bytes);
  try {
    const [w, h] = mime === "image/gif" ? [bytes.readUInt16LE(6), bytes.readUInt16LE(8)] : dimensions(bytes, mime);
    if (!w || !h || w * h > 32_000_000 || Math.max(w, h) > 32_768) fail("ImageTooLarge", "Image dimensions exceed preview limit");
    checkCancelled(signal);
    const data = await thumbnail(bytes, signal);
    if (data.length > attachmentChunk) fail("ImageTooLarge", "Thumbnail exceeds frame budget");
    return part(data, "image/png", version, data.length, 0);
  } catch (error) {
    checkCancelled(signal);
    if (error instanceof RequestError) throw error;
    fail("InvalidImage", "Cannot decode image");
  }
}

function trustedView(core: Core, sessionId: string, tool: ToolItem) {
  if (tool.title !== "image_view" || tool.locations.length !== 1 || tool.rawInput !== tool.locations[0]?.path) return false;
  const run = core.store.turnRun(sessionId, tool.turnId);
  return run && !run.peerId && core.registry.get(run.runtimeId).runtime.harness === "codex" ? run : undefined;
}

// 原生读图可能在分段传输中从磁盘切换到历史。按内容定版本，只记文件身份对应的摘要，避免每段都重读全图。
const imageDigests = new Map<string, string>();

function imageBytes(bytes: Buffer, command: ReadSessionImage, signal: AbortSignal, identity?: string) {
  const version = hash("sha256", bytes);
  checkVersion(command, version, bytes.length);
  if (identity) {
    if (imageDigests.size >= 256) imageDigests.clear();
    imageDigests.set(identity, version);
  }
  const offset = command.offset ?? 0;
  return command.version ? part(bytes.subarray(offset, offset + attachmentChunk), imageType(bytes), version, bytes.length, offset)
    : preview(bytes, version, signal);
}

function outsideRoot(root: string, target: string) {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
}

async function read(core: Core, command: ReadSessionImage, signal: AbortSignal) {
  checkCancelled(signal);
  const { sessionId, itemId, replyId, offset = 0 } = command;
  let owner = core.store.session(sessionId);
  while (owner.parentSessionId) owner = core.store.session(owner.parentSessionId);
  let path = command.path;
  let tool: ToolItem | undefined;
  // 绝对路径只作查找键，归档后仍能读已保存的图片。相对路径只在工作目录内展开。
  let directory: string | undefined;
  let source: SessionItem | undefined;
  if (replyId && path) {
    const absolute = isAbsolute(path);
    if (!absolute) {
      directory = core.runs.projectRoot(owner);
      path = resolve(directory, path);
      if (outsideRoot(directory, path)) fail("PermissionDenied", "Image outside session directory");
    }
    // 目录内可能刚生成了同名新图，只匹配本轮。目录外可沿用本对话之前读过的原图。
    const external = absolute && !!owner.workspace && outsideRoot(owner.workspace.path, path);
    source = core.store.imageReadForReply(sessionId, replyId, path, external);
  }
  if (itemId || source) {
    const item = source ?? core.store.item(sessionId, itemId!);
    if (item?.type !== "tool" || item.status !== "completed" || (itemId && path !== undefined)) {
      fail("PermissionDenied", "No completed image read");
    }
    let { contentIndex } = command;
    if (source) {
      const images = item.content.flatMap((block, i) => block.type === "ref" && imageUri(block.uri) ? [i] : []);
      if (images.length > 1) fail("PermissionDenied", "Ambiguous image result");
      contentIndex = images[0];
    }
    if (contentIndex !== undefined) {
      const block = item.content[contentIndex];
      if (block?.type !== "ref" || !imageUri(block.uri)) fail("NotFound", "No embedded image");
      const storedId = stored.exec(block.uri)?.[1];
      const bytes = storedId ? core.store.attachments.storedImage(sessionId, item.id, contentIndex, storedId) :
        Buffer.from(block.uri.slice(block.uri.indexOf(",") + 1), "base64");
      return imageBytes(bytes, command, signal);
    }
    if (item.kind !== "read" || item.locations.length !== 1) fail("PermissionDenied", "Not an image read");
    tool = item;
    path = item.locations[0]!.path;
  }
  if (!path || path.includes("\0")) fail("InvalidArguments", "Missing path");
  const native = tool && trustedView(core, sessionId, tool);
  const original = async () => {
    if (!native || !tool) return;
    const id = tool.id.slice(tool.turnId.length + 1);
    const bytes = await historicalImage(native.nativeSessionId, id, tool.locations[0]!.path, signal).catch(() => undefined);
    checkCancelled(signal);
    if (bytes) return imageBytes(bytes, command, signal);
  };
  if (native && !tool?.imageVersion) {
    const saved = await original();
    if (saved) return saved;
  }
  try {
    const cwd = directory ?? core.runs.projectRoot(owner);
    const candidate = resolve(cwd, path);
    if (outsideRoot(cwd, candidate) && (!native || !tool?.imageVersion)) {
      fail("PermissionDenied", "Image outside session directory");
    }
    const [root, target] = await Promise.all([realpath(cwd), realpath(candidate)]);
    const outside = outsideRoot(root, target);
    if (outside) {
      // macOS 将 /var、/tmp 映射到 /private。除系统别名外不接受目录外的链接重定向。
      const expected = process.platform === "darwin" && /^\/(tmp|var)\//.test(candidate) ? "/private" + candidate : candidate;
      if (!native || !tool?.imageVersion || !isAbsolute(path) || expected !== target) {
        fail("PermissionDenied", "Image outside session directory");
      }
    }
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || await realpath(candidate) !== target) fail("PermissionDenied", "Not a regular image file");
      const size = Number(stat.size), identity = versionOf(stat);
      if (versionOf(await fileStat(target, { bigint: true })) !== identity) changed();
      if (native && tool?.imageVersion && tool.imageVersion !== identity) changed();
      const version = native && tool?.imageVersion ? imageDigests.get(identity) : identity;
      checkVersion(command, version, size);
      const chunk = command.version && version;
      const length = chunk ? Math.min(attachmentChunk, size - offset) : size;
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await file.read(bytes, 0, length, chunk ? offset : 0);
      const head = chunk && offset ? (await file.read(Buffer.alloc(16), 0, 16, 0)).buffer : bytes;
      if (bytesRead !== length || versionOf(await file.stat({ bigint: true })) !== identity) changed();
      if (!version) return imageBytes(bytes, command, signal, identity);
      return command.version ? part(bytes, imageType(head), version, size, offset) : await preview(bytes, version, signal);
    } finally {
      await file.close();
    }
  } catch (error) {
    // 临时文件被清理或覆盖时，只能找回这次调用原本返回的图片。
    const code = error instanceof RequestError && error.detail.type === "CommandError"
      ? error.detail.code : (error as NodeJS.ErrnoException).code;
    if (native && tool?.imageVersion && ["ImageChanged", "WorkspaceUnavailable", "ProjectNotFound", "ENOENT", "ENOTDIR"].includes(code ?? "")) {
      const saved = await original();
      if (saved) return saved;
    }
    if (error instanceof RequestError) throw error;
    fail("NotFound", "Image unavailable");
  }
}

// 同时可见的图集可能很长。按次读取和解码，避免原图与多个 WASM 实例挤占内存。
let queue = Promise.resolve();
export function readSessionImage(core: Core, command: ReadSessionImage, signal: AbortSignal) {
  if (command.version) return read(core, command, signal);
  const next = queue.then(() => read(core, command, signal));
  queue = next.then(() => {}, () => {});
  return next;
}
