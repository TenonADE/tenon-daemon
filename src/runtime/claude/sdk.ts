import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { paths, privateDirectory } from "../../paths.js";
import { proxyFetch } from "../proxy.js";
import { executable } from "../stdio.js";

export type ClaudeSdk = typeof import("@anthropic-ai/claude-agent-sdk");
export const version = "0.3.353";
export const integrity = "sha512-hdFaGUX33nWSO+jr3wkwv48JOYfmWsyetA6u6HB5P9ig925ImL1qh613YZDW0Ut/dF5Qi1MX9kyrYA5s/fJ6qw==";
const url = `https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-${version}.tgz`;

async function download() {
  const response = await proxyFetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) throw new Error(`npm registry HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error("tarball exceeds 16 MiB");
    chunks.push(chunk);
  }
  const archive = Buffer.concat(chunks);
  if ("sha512-" + hash("sha512", archive, "base64") !== integrity) throw new Error("SHA-512 integrity mismatch");
  return archive;
}

async function install(root: string, directory: string) {
  const archive = await download();
  privateDirectory(root);
  const staging = await mkdtemp(join(root, ".install-"));
  try {
    const file = join(staging, "sdk.tgz");
    await writeFile(file, archive);
    // sdk.mjs 内联了运行依赖，query 始终指定用户的 CLI。无需安装平台二进制包。
    // Windows tar 对命令行里的非 ASCII 路径支持不一致，目录交给系统的宽字符 cwd。
    const tar = process.platform === "win32" ? join(process.env.SystemRoot!, "System32/tar.exe") : "/usr/bin/tar";
    await promisify(execFile)(tar, ["-xzf", "sdk.tgz", "--strip-components=1", "package/sdk.mjs"], { cwd: staging, windowsHide: true });
    await rm(file);
    await rename(staging, directory);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function removeOlder(root: string) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name) && entry.name.localeCompare(version, "en", { numeric: true }) < 0) {
      await rm(join(root, entry.name), { recursive: true, force: true });
    }
  }
}

export async function loadClaudeSdk(binary: string): Promise<ClaudeSdk> {
  try {
    return await import("@anthropic-ai/claude-agent-sdk");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
  }
  return cachedClaudeSdk(binary);
}

async function load(binary: string) {
  const root = join(paths().root, "claude-agent-sdk");
  const directory = join(root, version);
  const file = join(directory, "sdk.mjs");
  if (!existsSync(file)) {
    if (!executable(binary, isAbsolute(binary) ? dirname(binary) : undefined)) throw new Error("Claude CLI not installed");
    await install(root, directory);
  }
  const sdk: ClaudeSdk = await import(pathToFileURL(file).href);
  // 新版确认可以加载后再清理。清理失败不影响已经可用的 SDK。
  await removeOlder(root).catch(() => {});
  return sdk;
}

// 一个 daemon 只服务一个 TENON_HOME。探测、命令列表和首个会话共用下载，失败后允许手动刷新。
let pending: Promise<ClaudeSdk> | undefined;
export function cachedClaudeSdk(binary: string) {
  return pending ??= load(binary).catch((error: Error) => {
    pending = undefined;
    const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
    const reason = code ? `npm download failed (${code})` : error.message;
    throw new Error(`Claude Agent SDK ${version}: ${reason}`, { cause: error });
  });
}
