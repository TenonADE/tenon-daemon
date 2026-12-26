import { hash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AvatarData } from "@tenonade/protocol";
import { fail } from "../core/errors.js";
import { mimeType } from "./attachments.js";

const maxBytes = 64 * 1024;

export type AvatarFile = Pick<AvatarData, "id" | "mimeType"> & { bytes: Buffer };

/** 只读文件头里的宽高，不解码图片。文件不完整时越界报错。 */
export function dimensions(bytes: Buffer, type: AvatarData["mimeType"]) {
  if (type === "image/png") return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (type === "image/webp") {
    switch (bytes.toString("latin1", 12, 16)) {
      case "VP8X": return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
      case "VP8L": {
        const bits = bytes.readUInt32LE(21);
        return [(bits & 0x3fff) + 1, (bits >>> 14 & 0x3fff) + 1];
      }
      default: return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
    }
  }
  // JPEG 逐段跳到帧头。C4、C8 和 CC 不是帧头。
  let at = 2;
  while (!(bytes.readUInt8(at + 1) >= 0xc0 && bytes[at + 1]! <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(bytes[at + 1]!))) {
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
}

export function decodeAvatar(data: string): AvatarFile {
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > maxBytes) fail("InvalidArguments", "Avatar exceeds 64 KB");
  const type = mimeType(bytes, true);
  if (type !== "image/png" && type !== "image/jpeg" && type !== "image/webp") {
    fail("InvalidArguments", "Avatar must be a PNG, JPEG or WebP image");
  }
  let size: number[];
  try {
    size = dimensions(bytes, type);
  } catch {
    fail("InvalidArguments", "Avatar image is incomplete");
  }
  if (!size[0] || size[0] !== size[1]) fail("InvalidArguments", "Avatar must be square");
  return { id: hash("sha256", bytes), mimeType: type, bytes };
}

export function avatarText(value: string) {
  const text = value.trim();
  const { length } = [...new Intl.Segmenter().segment(text)];
  if (!length || length > 2) fail("InvalidArguments", "Avatar text must be one or two characters");
  return text;
}

/** 每个会话或项目只存当前这一张。 */
export class Avatars {
  constructor(private readonly db: DatabaseSync, private readonly table: "avatars" | "project_avatars",
    private readonly owner: "session_id" | "project_id") {}

  save(ownerId: string, file?: AvatarFile) {
    this.db.prepare(`DELETE FROM ${this.table} WHERE ${this.owner} = ?`).run(ownerId);
    if (file) this.db.prepare(`INSERT INTO ${this.table} VALUES (?, ?, ?, ?)`).run(ownerId, file.id, file.mimeType, file.bytes);
  }

  read(ownerId: string): AvatarData {
    const row = this.db.prepare(`SELECT id, mime_type, bytes FROM ${this.table} WHERE ${this.owner} = ?`).get(ownerId) ??
      fail("NotFound", "No uploaded avatar");
    return { type: "AvatarData", id: String(row.id), mimeType: row.mime_type as AvatarData["mimeType"],
      data: Buffer.from(row.bytes as Uint8Array).toString("base64") };
  }
}
