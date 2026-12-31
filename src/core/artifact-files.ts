import { hash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, extname, join, resolve, win32 } from "node:path";
import type { ArtifactFileData, ReadArtifactFile } from "@tenonade/protocol";
import { paths } from "../paths.js";
import { inside } from "../plugins/install.js";
import { attachmentChunk } from "../storage/attachments.js";
import { versionOf } from "../storage/image-version.js";
import type { Core } from "./core.js";
import { fail } from "./errors.js";

export const maxBytes = 20 * 1024 * 1024;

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

export function artifactDirectory(core: Core, { sessionId, projectId }: { sessionId: string; projectId?: string }) {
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

export function checkArtifactPath(path: string) {
  if (!path || win32.isAbsolute(path) || path.includes("\0") || path.includes("\\") ||
      path.split("/").some(part => !part || part === "." || part === "..")) {
    fail("InvalidArguments", "Expected a relative file path");
  }
}

export interface Manifest {
  importKey?: string;
  entry: string;
  files: { path: string; sha256: string; size: number; mimeType: string }[];
  totalBytes: number;
}

export const artifactRoot = (core: Core) => paths(dirname(core.runs.config)).artifacts;

// 兼容原来由后台生成的目录。客户端指定的任意 ID 都不能直接作为路径。
export function manifestDirectory(root: string, id: string) {
  const name = /^art_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ? id : hash("sha256", JSON.stringify(id));
  return join(root, "manifests", name);
}

export function readManifest(root: string, id: string, version: number): Manifest {
  return JSON.parse(readFileSync(join(manifestDirectory(root, id), `v${version}.json`), "utf8"));
}

export function artifactManifest(core: Core, id: string, version?: number) {
  const artifact = core.store.artifacts.get(id);
  version ??= artifact.latestVersion;
  if (!Number.isSafeInteger(version) || version < 1 || version > artifact.latestVersion) fail("NotFound", "Unknown artifact version");
  return { title: artifact.title, version, manifest: readManifest(artifactRoot(core), artifact.id, version) };
}

export function manifestFile(manifest: Manifest, path: string) {
  checkArtifactPath(path);
  return manifest.files.find(file => file.path === path) ?? fail("NotFound", "File unavailable");
}

export function fileError(error: unknown): never {
  switch ((error as NodeJS.ErrnoException).code) {
    case "ENOENT": case "ENOTDIR": fail("NotFound", "File unavailable");
    case "ELOOP": case "EACCES": case "EPERM": case "EISDIR": case "ENXIO": fail("PermissionDenied", "Cannot open file");
    default: throw error;
  }
}

export async function readLocalFile(root: string, path: string, {
  offset = 0, expected, limit = maxBytes, fixedRoot = false,
}: { offset?: number; expected?: string; limit?: number; fixedRoot?: boolean }) {
  const candidate = resolve(root, path);
  if (!inside(root, candidate)) fail("PermissionDenied", "File outside session directory");
  try {
    const [realRoot, target] = await Promise.all([fixedRoot ? root : realpath(root), realpath(candidate)]);
    if (!inside(realRoot, target)) fail("PermissionDenied", "File outside session directory");
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat({ bigint: true });
      // 打开期间父目录也可能被替换，核对路径和文件句柄仍指向同一文件。
      if (!info.isFile() || await realpath(candidate) !== target) fail("PermissionDenied", "Invalid file target");
      const version = versionOf(info);
      if (expected !== undefined && expected !== version) changed();
      if (versionOf(await stat(target, { bigint: true })) !== version) changed();
      const size = Number(info.size);
      if (size > maxBytes) fail("FileTooLarge", "File must be at most 20 MiB");
      if (!Number.isInteger(offset) || offset < 0 || (offset !== 0 && offset >= size)) {
        fail("InvalidArguments", "Invalid file offset");
      }
      const bytes = Buffer.alloc(Math.min(limit, size - offset));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
      if (bytesRead !== bytes.length || versionOf(await file.stat({ bigint: true })) !== version) changed();
      return { bytes, size, version };
    } finally {
      await file.close();
    }
  } catch (error) {
    fileError(error);
  }
}

export async function readArtifactFile(core: Core, command: ReadArtifactFile): Promise<ArtifactFileData> {
  const { path, offset = 0 } = command;
  if (command.source === "artifact") {
    if (!command.artifactId || command.artifactVersion === undefined) fail("InvalidArguments", "Expected artifact ID and version");
    const { manifest } = artifactManifest(core, command.artifactId, command.artifactVersion);
    const { size, sha256, mimeType } = manifestFile(manifest, path);
    if (command.version !== undefined && command.version !== sha256) changed();
    const { bytes } = await readLocalFile(join(artifactRoot(core), "blobs"), sha256, { offset, limit: attachmentChunk });
    return { type: "ArtifactFileData", version: sha256, size, offset, mimeType, data: bytes.toString("base64") };
  }
  checkArtifactPath(path);
  if (!command.sessionId) fail("InvalidArguments", "Expected session ID");
  const root = artifactDirectory(core, { sessionId: command.sessionId, projectId: command.projectId });
  const { bytes, size, version } = await readLocalFile(root, path, { offset, expected: command.version, limit: attachmentChunk });
  return { type: "ArtifactFileData", version, size, offset, mimeType: artifactMimeType(path), data: bytes.toString("base64") };
}
