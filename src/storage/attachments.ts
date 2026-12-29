import {
  appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync,
} from "node:fs";
import { hash, randomUUID } from "node:crypto";
import { basename, extname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Attachment, AttachmentData, AttachmentUpload, ToolItem, UploadAttachment } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { privateDirectory } from "../paths.js";
import type { RuntimeImage } from "../runtime/driver.js";

export const attachmentChunk = 512 * 1024;
// base64 后不超过 5 MB，这是各模型接口里最小的单图上限。
const maxImage = 3.75 * 1024 * 1024;
const unsentLifetime = 7 * 24 * 60 * 60 * 1000;

export function mimeType(head: Buffer, whole: boolean) {
  const text = head.toString("latin1");
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (text.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(text)) return "image/gif";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
  if (text.startsWith("%PDF-")) return "application/pdf";
  try {
    // 只读了开头时，末尾可能是半个字符。
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: !whole });
    return head.includes(0) ? "application/octet-stream" : "text/plain";
  } catch {
    return "application/octet-stream";
  }
}

// 名字会出现在提示里，也是磁盘上的文件名。去掉目录和换行，限制字节数并保留扩展名。
function fileName(name: string) {
  const safe = basename(name.replaceAll("\\", "/")).replace(/[\p{Cc}\u2028\u2029]/gu, " ").trim();
  if (!safe || safe === "." || safe === "..") return "attachment";
  const extension = Buffer.byteLength(extname(safe)) <= 20 ? extname(safe) : "";
  const stem = Array.from(safe.slice(0, safe.length - extension.length));
  while (Buffer.byteLength(stem.join("")) > 200) stem.pop();
  return stem.join("") + extension;
}

export class Attachments {
  constructor(private readonly db: DatabaseSync, readonly root: string) {}

  private find(id: string): Attachment | undefined {
    const row = this.db.prepare("SELECT payload FROM attachments WHERE id = ?").get(id);
    return row && JSON.parse(String(row.payload));
  }

  private path({ id, name }: Attachment) {
    return join(this.root, id, name);
  }

  private bytes(path: string, offset: number, length: number) {
    const buffer = Buffer.alloc(length);
    const file = openSync(path, "r");
    try {
      return buffer.subarray(0, readSync(file, buffer, 0, length, offset));
    } finally {
      closeSync(file);
    }
  }

  // 已写入的字节数就是续传位置。重发旧段不写入，daemon 中途退出后也从这里继续。
  upload({ attachmentId: id, name, size, offset, data }: UploadAttachment): AttachmentUpload {
    const saved = this.find(id);
    if (saved) return { type: "AttachmentUpload", received: saved.size, attachment: saved };
    privateDirectory(this.root);
    const partial = join(this.root, id + ".part");
    let received = statSync(partial, { throwIfNoEntry: false })?.size ?? 0;
    const chunk = Buffer.from(data, "base64");
    if (offset > received || received > size || offset + chunk.length > size) {
      fail("InvalidArguments", "Unexpected attachment chunk");
    }
    if (offset === received) {
      appendFileSync(partial, chunk, { mode: 0o600 });
      received += chunk.length;
    }
    if (received < size) return { type: "AttachmentUpload", received };
    const attachment: Attachment = { id, name: fileName(name), size,
      mimeType: mimeType(this.bytes(partial, 0, 8192), size <= 8192) };
    mkdirSync(join(this.root, id), { recursive: true, mode: 0o700 });
    renameSync(partial, this.path(attachment));
    this.db.prepare("INSERT INTO attachments(id, payload) VALUES (?, ?)").run(id, JSON.stringify(attachment));
    return { type: "AttachmentUpload", received, attachment };
  }

  /** 大图放进已有的私有附件存储，事件只记引用。名称把图片绑定到产生它的会话和工具。 */
  preserveImages(sessionId: string, item: ToolItem): ToolItem {
    return { ...item, content: item.content.map((block, index) => {
      if (block.type !== "ref" || !/^data:image\/(png|webp|jpe?g|gif);base64,/i.test(block.uri)) return block;
      const data = block.uri.slice(block.uri.indexOf(",") + 1);
      const size = Buffer.byteLength(data, "base64");
      if (!size || size > 20 * 1024 * 1024) return block;
      const name = hash("sha256", JSON.stringify([sessionId, item.id, index]));
      const attachment = this.upload({ type: "UploadAttachment", attachmentId: randomUUID(), name, data, size, offset: 0 }).attachment;
      if (!attachment) return block;
      this.markSent([attachment]);
      return { ...block, uri: "tenon-image:stored:" + attachment.id, title: block.title === block.uri ? "image" : block.title };
    }) };
  }

  storedImage(sessionId: string, itemId: string, index: number, id: string) {
    const image = this.find(id);
    if (!image || image.name !== hash("sha256", JSON.stringify([sessionId, itemId, index]))) fail("NotFound", "Unknown tool image");
    return this.bytes(this.path(image), 0, image.size);
  }

  read(id: string, offset = 0): AttachmentData {
    const [attachment] = this.resolve([id]);
    if (offset > attachment!.size) fail("InvalidArguments", "Offset exceeds attachment size");
    const data = this.bytes(this.path(attachment!), offset, attachmentChunk).toString("base64");
    return { type: "AttachmentData", attachment: attachment!, offset, data };
  }

  resolve(ids: string[]): Attachment[] {
    return ids.map(id => {
      const attachment = this.find(id);
      if (!attachment || !statSync(this.path(attachment), { throwIfNoEntry: false })) {
        fail("AttachmentNotFound", `Unknown or incomplete attachment: ${id}`);
      }
      return attachment;
    });
  }

  // 写给模型的正文。界面只显示用户原文和附件本身。
  describe(text: string, attachments: Attachment[] = []) {
    const lines = attachments.map(item => `[Attached: ${item.name}, saved at ${this.path(item)}]`).join("\n");
    return text && lines ? text + "\n\n" + lines : text + lines;
  }

  images(attachments: Attachment[] = []): RuntimeImage[] {
    return attachments.filter(item => item.mimeType.startsWith("image/") && item.size <= maxImage)
      .map(item => ({ path: this.path(item), mimeType: item.mimeType }));
  }

  markSent(attachments: Attachment[] = []) {
    for (const { id } of attachments) this.db.prepare("UPDATE attachments SET sent = 1 WHERE id = ?").run(id);
  }

  /** 删除已经从数据库移除的附件磁盘文件与未完成分片，单个失败不影响其余清理。 */
  remove(ids: string[]) {
    for (const id of ids) {
      try { rmSync(join(this.root, id), { recursive: true, force: true }); } catch {}
      try { rmSync(join(this.root, id + ".part"), { force: true }); } catch {}
    }
  }

  clean(now = Date.now()) {
    if (!statSync(this.root, { throwIfNoEntry: false })) return;
    for (const entry of readdirSync(this.root)) {
      const id = /^([0-9a-f-]{36})(\.part)?$/.exec(entry)?.[1];
      const path = join(this.root, entry);
      if (!id || now - statSync(path).mtimeMs < unsentLifetime ||
          this.db.prepare("SELECT 1 FROM attachments WHERE id = ? AND sent = 1").get(id)) continue;
      this.db.prepare("DELETE FROM attachments WHERE id = ?").run(id);
      rmSync(path, { recursive: true });
    }
  }
}
