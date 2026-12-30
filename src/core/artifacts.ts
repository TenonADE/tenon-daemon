import { hash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { mkdtemp, opendir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { ArtifactDetail, ArtifactDetailResult, ArtifactFileInfo, ArtifactItem, ArtifactKind, ArtifactSummary, GetArtifact, ListArtifacts, ResourceSource } from "@tenonade/protocol";
import { privateDirectory, writePrivateJson } from "../paths.js";
import { attachmentChunk } from "../storage/attachments.js";
import { resourceSource, useResource } from "./remote-resources.js";
import { inside } from "../plugins/install.js";
import {
  artifactDirectory, artifactManifest, artifactMimeType, artifactRoot, checkArtifactPath, fileError,
  manifestFile, readLocalFile, readManifest, type Manifest,
} from "./artifact-files.js";
import type { Core } from "./core.js";
import { checkCancelled, fail } from "./errors.js";

export const maxArtifactFiles = 256;
export const maxArtifactBytes = 64 * 1024 * 1024;

type Publish = {
  sessionId: string; turnId?: string; path: string; title?: string; entry?: string; artifactId?: string; projectId?: string;
};

type Upload = { directory: string; artifactId: string; title?: string; entry: string; paths: string[] };

function kindOf(files: ArtifactFileInfo[]): ArtifactKind {
  return files.some(f => f.path === "canvas.json") ? "canvas" : "html";
}

async function snapshot(input: Publish | Upload, directory: string, stage: string, signal?: AbortSignal): Promise<Manifest> {
  const root = await realpath(directory);
  const target = "path" in input ? await realpath(resolve(directory, input.path)) : root;
  if (!inside(root, target)) fail("PermissionDenied", "Path outside session directory");
  const info = await stat(target);
  const single = info.isFile();
  if (!single && !info.isDirectory()) fail("InvalidArguments", "Expected a regular file or directory");
  const entry = single && "path" in input ? basename(input.path) : input.entry ?? "index.html";
  checkArtifactPath(entry);
  if (single && !/\.html?$/i.test(entry)) fail("InvalidArguments", "Expected an HTML file or a directory");
  const files: Manifest["files"] = [];
  const staged = new Set<string>();
  let totalBytes = 0;

  async function add(path: string, file = path) {
    if (signal) checkCancelled(signal);
    checkArtifactPath(path);
    if (path.length > 4096) fail("InvalidArguments", "Artifact path too long");
    if (files.length >= maxArtifactFiles) fail("FileTooLarge", "At most 256 files per artifact");
    const { bytes, size } = await readLocalFile(single ? root : target, single ? target : file, { fixedRoot: true });
    totalBytes += size;
    if (totalBytes > maxArtifactBytes) fail("FileTooLarge", "Artifact must be at most 64 MiB");
    const sha256 = hash("sha256", bytes);
    if (!staged.has(sha256)) {
      await writeFile(join(stage, sha256), bytes, { mode: 0o600, flag: "wx" });
      staged.add(sha256);
    }
    files.push({ path, size, sha256, mimeType: artifactMimeType(path) });
  }

  async function walk(prefix: string) {
    const dir = resolve(target, prefix);
    if (await realpath(dir) !== dir) fail("PermissionDenied", "Directory changed during publication");
    for await (const item of await opendir(dir)) {
      if (item.name.startsWith(".")) continue;
      const path = prefix + item.name;
      if (item.isSymbolicLink()) {
        const link = await realpath(join(target, path)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.code !== "ELOOP") throw error;
        });
        if (!link) continue;
        if (!inside(target, link)) fail("PermissionDenied", "Link outside artifact directory");
        // 不跟随目录链接，避免循环。
        if ((await stat(link)).isFile()) await add(path);
      } else if (item.isDirectory()) await walk(path + "/");
      else if (item.isFile()) await add(path);
    }
  }

  if ("paths" in input) {
    for (const [i, path] of input.paths.entries()) await add(path, String(i));
  } else if (single) await add(entry);
  else await walk("");
  if (!files.some(file => file.path === entry)) fail("InvalidArguments", "Missing artifact entry");
  return { entry, files, totalBytes };
}

export async function publishArtifact(core: Core, input: Publish, signal?: AbortSignal) {
  return (await publish(core, input, signal)).result;
}

export async function publishUpload(core: Core, input: Upload, signal: AbortSignal) {
  return (await publish(core, input, signal)).summary;
}

function published({ id, latestVersion, title, kind, entry, fileCount, totalBytes }: ArtifactSummary) {
  return { artifactId: id, version: latestVersion, title, kind, entry, fileCount, totalBytes };
}

async function upload(core: Core, source: ResourceSource, artifactId: string, stage: string,
  { files, entry }: Manifest, signal: AbortSignal, title?: string) {
  const uploadId = randomUUID();
  for (const { path, sha256, size } of files) {
    const bytes = await readFile(join(stage, sha256));
    // 空文件也要发一次。
    for (let offset = 0; offset === 0 || offset < size; offset += attachmentChunk) {
      const data = bytes.toString("base64", offset, offset + attachmentChunk);
      await useResource(core, source, { type: "UploadArtifactFile", artifactId, uploadId, path, size, offset, data }, signal);
    }
  }
  const result = await useResource(core, source, { type: "PublishArtifactVersion", artifactId, uploadId, entry, title }, signal);
  return result.artifact;
}

async function publish(core: Core, input: Publish | Upload, signal?: AbortSignal, source?: ResourceSource) {
  const { artifactId } = input;
  const local = "sessionId" in input ? input : undefined;
  const turnId = local && (local.turnId ?? core.runs.live.get(local.sessionId)?.active?.turn.id);
  const title = input.title?.trim();
  if ((!artifactId && !title) || title === "" || (title && Array.from(title).length > 200)) {
    fail("InvalidArguments", "Provide a title of 1 to 200 characters");
  }
  const directory = "directory" in input ? input.directory : artifactDirectory(core, input);
  const root = artifactRoot(core);
  privateDirectory(root);
  const stage = await mkdtemp(join(root, ".publish-"));
  try {
    const manifest = await snapshot(input, directory, stage, signal).catch(fileError);
    if (signal) checkCancelled(signal);
    if (source && local) {
      const summary = await upload(core, source, artifactId!, stage, manifest, signal!, title);
      const result = published(summary);
      const item: ArtifactItem = { type: "artifact", id: randomUUID(), status: "completed", ...result,
        deviceId: source.deviceId, turnId, action: "updated" };
      core.store.commit(local.sessionId, [{ type: "ItemAdded", item }]);
      return { result, summary };
    }
    if (!local) core.plugins.requireWorkbench();
    // 从分配版本号到提交不让出事件循环，避免并发发布覆盖同一版或与回收交错。
    const { store } = core;
    const previous = artifactId === undefined ? undefined : store.artifacts.get(artifactId);
    const id = previous?.id ?? "art_" + randomUUID();
    const version = (previous?.latestVersion ?? 0) + 1;
    const { entry, files, totalBytes } = manifest;
    const now = Date.now();
    const kind = kindOf(files);
    const summary: ArtifactSummary = { id, latestVersion: version, title: title ?? previous!.title, kind, entry,
      fileCount: files.length, totalBytes, sourceSessionId: previous?.sourceSessionId ?? local?.sessionId,
      projectId: previous?.projectId ?? (local && (local.projectId ?? store.session(local.sessionId).projectId)),
      createdAt: previous?.createdAt ?? now, updatedAt: now };
    const result = published(summary);
    const item: ArtifactItem = { type: "artifact", id: randomUUID(), status: "completed", ...result,
      turnId, action: previous ? "updated" : "created" };
    const blobs = join(root, "blobs");
    const manifests = join(root, "manifests");
    const dir = join(manifests, id);
    const file = join(dir, `v${version}.json`);
    privateDirectory(blobs);
    privateDirectory(manifests);
    privateDirectory(dir);
    const added: string[] = [];
    try {
      for (const { sha256 } of files) {
        const blob = join(blobs, sha256);
        if (existsSync(blob)) continue;
        renameSync(join(stage, sha256), blob);
        added.push(blob);
      }
      writePrivateJson(file, manifest);
      store.commitBatch(local ? [{ sessionId: local.sessionId, drafts: [{ type: "ItemAdded", item }] }] : [],
        undefined, () => store.artifacts.save(summary));
    } catch (error) {
      for (const blob of added) rmSync(blob, { force: true });
      rmSync(previous ? file : dir, { recursive: true, force: true });
      throw error;
    }
    store.lists.emit("artifacts", { type: "ArtifactUpdated", artifactId: id, artifact: summary });
    return { result, summary };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function deleteArtifact(core: Core, artifactId: string) {
  const { artifacts, lists } = core.store;
  const { id } = artifacts.get(artifactId);
  const root = artifactRoot(core);
  const blobs = join(root, "blobs");
  const unused = new Set(readdirSync(blobs).filter(name => /^[0-9a-f]{64}$/.test(name)));
  for (const artifact of artifacts.list({})) {
    if (artifact.id === id) continue;
    for (let version = 1; version <= artifact.latestVersion; version++) {
      for (const file of readManifest(root, artifact.id, version).files) unused.delete(file.sha256);
    }
  }
  artifacts.delete(id);
  rmSync(join(root, "manifests", id), { recursive: true, force: true });
  for (const sha of unused) rmSync(join(blobs, sha), { force: true });
  lists.emit("artifacts", { type: "ArtifactUpdated", artifactId: id });
}

function fileList(manifest: Manifest) {
  return manifest.files.map(({ path, mimeType, size }) => ({ path, mimeType, size })) as NonNullable<ArtifactDetail["files"]>;
}

export function getArtifact(core: Core, { artifactId, version }: GetArtifact): ArtifactDetailResult {
  const artifact = core.store.artifacts.detail(artifactId);
  if (version !== undefined) artifact.files = fileList(artifactManifest(core, artifactId, version).manifest);
  return { type: "ArtifactDetailResult", artifact };
}

const textLimit = 64 * 1024;

function content(info: ArtifactFileInfo, bytes: Buffer) {
  const { size, mimeType } = info;
  if (!mimeType.startsWith("text/") && !["application/json", "image/svg+xml", "application/octet-stream"].includes(mimeType)) return info;
  if (bytes.some(byte => byte < 32 && ![9, 10, 12, 13].includes(byte))) return info;
  const truncated = size > bytes.length;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
    return { ...info, text, truncated };
  } catch {
    return info;
  }
}

async function readArtifact(core: Core, source: ResourceSource | undefined,
  { artifactId, version: requested, path }: { artifactId: string; version?: number; path?: string }, signal: AbortSignal) {
  if (path !== undefined) checkArtifactPath(path);
  if (requested !== undefined && !Number.isSafeInteger(requested)) fail("InvalidArguments", "Invalid artifact version");
  if (!source) {
    const { manifest, title, version } = artifactManifest(core, artifactId, requested);
    if (path === undefined) return { artifactId, version, title, kind: kindOf(manifest.files), fileCount: manifest.files.length,
      entry: manifest.entry, totalBytes: manifest.totalBytes, files: fileList(manifest) };
    const { size, mimeType, sha256 } = manifestFile(manifest, path);
    const { bytes } = await readLocalFile(join(artifactRoot(core), "blobs"), sha256, { limit: textLimit });
    return content({ path, mimeType, size }, bytes);
  }
  const get = async (version?: number) =>
    (await useResource(core, source, { type: "GetArtifact", artifactId, version }, signal)).artifact;
  const version = requested ?? (await get()).latestVersion;
  if (path === undefined) {
    const { title, versions, files } = await get(version);
    const info = versions.find(v => v.version === version);
    if (!files || !info) fail("InvalidResponse", "Missing artifact version or files");
    return { artifactId, version, title, kind: kindOf(files), fileCount: info.fileCount,
      entry: info.entry, totalBytes: info.totalBytes, files };
  }
  const read = { type: "ReadArtifactFile", source: "artifact", artifactId, artifactVersion: version, path } as const;
  const first = await useResource(core, source, read, signal);
  const { size, mimeType } = first;
  const bytes = Buffer.alloc(Math.min(size, textLimit));
  let chunk = first;
  for (;;) {
    const offset = chunk.offset + bytes.write(chunk.data, chunk.offset, "base64");
    if (offset === bytes.length) break;
    if (offset === chunk.offset) fail("InvalidResponse", "Empty artifact chunk");
    chunk = await useResource(core, source, { ...read, version: first.version, offset }, signal);
  }
  return content({ path, mimeType, size }, bytes);
}

// 输入已经由内置工具的 JSON Schema 校验。
export async function artifactTool(core: Core, sessionId: string, name: string, args: object, signal: AbortSignal) {
  switch (name) {
    case "publish_artifact": {
      const input = { ...args as Omit<Publish, "sessionId" | "turnId">, sessionId };
      const source = resourceSource(core, sessionId, "artifact", input.artifactId);
      return (await publish(core, input, signal, source)).result;
    }
    case "list_artifacts": return core.store.artifacts.list(args as Omit<ListArtifacts, "type">);
    case "read_artifact": {
      const input = args as Parameters<typeof readArtifact>[2];
      return readArtifact(core, resourceSource(core, sessionId, "artifact", input.artifactId), input, signal);
    }
    default: fail("InvalidArguments", "Unknown artifact tool");
  }
}
