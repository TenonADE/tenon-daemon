import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { extname, resolve, win32 } from "node:path";
import type { ArtifactFileData, ReadArtifactFile } from "@tenonade/protocol";
import { inside } from "../plugins/install.js";
import { attachmentChunk } from "../storage/attachments.js";
import { versionOf } from "../storage/image-version.js";
import type { Core } from "./core.js";
import { fail } from "./errors.js";

const maxBytes = 20 * 1024 * 1024;

export function artifactMimeType(path: string) {
  switch (extname(path).toLowerCase()) {
    case ".html": case ".htm": return "text/html; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".js": case ".mjs": return "text/javascript; charset=utf-8";
    case ".json": return "application/json";
    case ".svg": return "image/svg+xml";
    case ".png": return "image/png";
    case ".jpg": case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".gif": return "image/gif";
    case ".ico": return "image/x-icon";
    case ".avif": return "image/avif";
    case ".woff2": return "font/woff2";
    case ".woff": return "font/woff";
    case ".ttf": return "font/ttf";
    case ".otf": return "font/otf";
    case ".mp4": return "video/mp4";
    case ".webm": return "video/webm";
    case ".mp3": return "audio/mpeg";
    case ".wav": return "audio/wav";
    case ".txt": return "text/plain; charset=utf-8";
    case ".md": return "text/markdown; charset=utf-8";
    default: return "application/octet-stream";
  }
}

function directory(core: Core, { sessionId, projectId }: ReadArtifactFile) {
  let owner = core.store.session(sessionId);
  while (owner.parentSessionId) owner = core.store.session(owner.parentSessionId);
  if (projectId === undefined || projectId === owner.projectId) return core.runs.projectRoot(owner);
  if (!core.runs.scope(owner).projectIds.includes(projectId)) {
    fail("PermissionDenied", "Project outside session scope");
  }
  return core.runs.projects().find(project => project.id === projectId)?.path ?? fail("NotFound", "Unknown project");
}

function changed(): never {
  fail("FileChanged", "File has changed since it was read");
}

export async function readArtifactFile(core: Core, command: ReadArtifactFile): Promise<ArtifactFileData> {
  const { path, offset = 0 } = command;
  if (!path || win32.isAbsolute(path) || path.includes("\0") || path.includes("\\") ||
      path.split("/").some(part => !part || part === "." || part === "..")) {
    fail("InvalidArguments", "Expected a relative file path");
  }
  const root = directory(core, command);
  const candidate = resolve(root, path);
  if (!inside(root, candidate)) fail("PermissionDenied", "File outside session directory");
  try {
    const [realRoot, target] = await Promise.all([realpath(root), realpath(candidate)]);
    if (!inside(realRoot, target)) fail("PermissionDenied", "File outside session directory");
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat({ bigint: true });
      // 打开期间父目录也可能被替换，核对路径和文件句柄仍指向同一文件。
      if (!info.isFile() || await realpath(candidate) !== target) fail("PermissionDenied", "Invalid file target");
      const version = versionOf(info);
      if (command.version !== undefined && command.version !== version) changed();
      if (versionOf(await stat(target, { bigint: true })) !== version) changed();
      const size = Number(info.size);
      if (size > maxBytes) fail("FileTooLarge", "File must be at most 20 MiB");
      if (!Number.isInteger(offset) || offset < 0 || (offset !== 0 && offset >= size)) {
        fail("InvalidArguments", "Invalid file offset");
      }
      const bytes = Buffer.alloc(Math.min(attachmentChunk, size - offset));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
      if (bytesRead !== bytes.length || versionOf(await file.stat({ bigint: true })) !== version) changed();
      return { type: "ArtifactFileData", version, size, offset, mimeType: artifactMimeType(path), data: bytes.toString("base64") };
    } finally {
      await file.close();
    }
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case "ENOENT": case "ENOTDIR": fail("NotFound", "File unavailable");
      case "ELOOP": case "EACCES": case "EPERM": case "EISDIR": case "ENXIO": fail("PermissionDenied", "Cannot open file");
      default: throw error;
    }
  }
}
