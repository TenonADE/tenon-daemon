import { hash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ImportArtifact, PublishArtifactVersion, UploadArtifactFile } from "@tenonade/protocol";
import { privateDirectory } from "../paths.js";
import { attachmentChunk } from "../storage/attachments.js";
import { artifactRoot, checkArtifactPath, maxBytes } from "./artifact-files.js";
import { existingImport, maxArtifactBytes, maxArtifactFiles, publishUpload } from "./artifacts.js";
import type { Core } from "./core.js";
import { checkCancelled, fail } from "./errors.js";

type Batch = {
  directory: string;
  files: Map<string, { index: number; size: number; received: number }>;
  bytes: number;
  discard(): void;
};

export class ArtifactUploads {
  private readonly connections = new WeakMap<AbortSignal, Map<string, Batch>>();
  private readonly root: string;

  constructor(private readonly core: Core) {
    this.root = artifactRoot(core);
    if (!existsSync(this.root)) return;
    privateDirectory(this.root);
    for (const name of readdirSync(this.root)) {
      if (/^\.(upload|publish)-[a-zA-Z0-9]{6}$/.test(name)) rmSync(join(this.root, name), { recursive: true, force: true });
    }
  }

  private start(key: string, connection: AbortSignal) {
    const batches = this.connections.get(connection) ?? new Map<string, Batch>();
    this.connections.set(connection, batches);
    privateDirectory(this.root);
    const directory = mkdtempSync(join(this.root, ".upload-"));
    const discard = () => {
      connection.removeEventListener("abort", discard);
      batches.delete(key);
      rmSync(directory, { recursive: true, force: true });
    };
    const batch: Batch = { directory, files: new Map(), bytes: 0, discard };
    batches.set(key, batch);
    connection.addEventListener("abort", discard, { once: true });
    return batch;
  }

  append(peerId: string | undefined, connection: AbortSignal, command: UploadArtifactFile) {
    checkCancelled(connection);
    const { artifactId, uploadId, path, size, offset, data } = command;
    checkArtifactPath(path);
    // 导入不接受 Windows 盘符相对路径，旧产物的读取和跨机发布仍用原规则。
    if (peerId === undefined && /^[A-Za-z]:/.test(path)) fail("InvalidArguments", "Expected a relative file path");
    const bytes = Buffer.from(data, "base64");
    if (size > maxBytes || bytes.length > attachmentChunk) fail("FileTooLarge", "Artifact file or chunk too large");
    if (bytes.toString("base64") !== data || offset + bytes.length > size || (!bytes.length && size !== 0)) {
      fail("InvalidArguments", "Invalid artifact chunk");
    }
    const key = JSON.stringify([peerId, artifactId, uploadId]);
    const current = this.connections.get(connection)?.get(key);
    const file = current?.files.get(path);
    if (offset !== (file?.received ?? 0) || file && (file.size !== size || file.received === size)) {
      fail("InvalidArguments", "Unexpected artifact offset or size");
    }
    const batch = current ?? this.start(key, connection);
    if (!file && (batch.files.size >= maxArtifactFiles || batch.bytes + size > maxArtifactBytes)) {
      fail("FileTooLarge", "Artifact exceeds 256 files or 64 MiB");
    }
    // 暂存只用序号，避免路径别名、大小写和符号链接改变目标。
    const part = file ?? { index: batch.files.size, size, received: 0 };
    try {
      writeFileSync(join(batch.directory, String(part.index)), bytes, { flag: file ? "a" : "wx", mode: 0o600 });
    } catch (error) {
      batch.discard();
      throw error;
    }
    if (!file) batch.bytes += size;
    part.received += bytes.length;
    batch.files.set(path, part);
  }

  async publish(peerId: string | undefined, connection: AbortSignal, command: PublishArtifactVersion | ImportArtifact, signal: AbortSignal) {
    checkCancelled(signal);
    const { artifactId, uploadId, entry, title, url } = command;
    const key = JSON.stringify([peerId, artifactId, uploadId]);
    const batches = this.connections.get(connection);
    const batch = batches?.get(key);
    const projectId = command.type === "ImportArtifact" ? command.projectId : undefined;
    const importKey = command.type === "ImportArtifact"
      ? hash("sha256", JSON.stringify([uploadId, entry, title, url, projectId])) : undefined;
    if (importKey && !batch) {
      const previous = existingImport(this.core, artifactId, importKey);
      if (previous) return previous;
    }
    if (!batches || !batch || !batch.files.has(entry) || [...batch.files.values()].some(file => file.received !== file.size)) {
      fail("InvalidArguments", "Incomplete artifact upload or missing entry");
    }
    // 在第一次 await 前取走整批，发布期间不能追加或再次提交。
    batches.delete(key);
    connection.removeEventListener("abort", batch.discard);
    try {
      return await publishUpload(this.core, { directory: batch.directory, paths: [...batch.files.keys()],
        artifactId, entry, title, url, projectId, importKey }, signal);
    } finally {
      rmSync(batch.directory, { recursive: true, force: true });
    }
  }
}
