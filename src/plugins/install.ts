import { createHash } from "node:crypto";
import { createReadStream, lstatSync, realpathSync, statSync } from "node:fs";
import { cp, mkdtemp, readdir, readFile, readlink, rm, symlink } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { InstallPlugin, PluginInfo, PluginPreview } from "@tenonade/protocol";
import { decodePluginManifest } from "@tenonade/protocol/plugin-manifest";
import { checkCancelled, fail } from "../core/errors.js";
import { checkTools, pluginInjections } from "./tools.js";
import { privateDirectory } from "../paths.js";
import { maxFrameBytes } from "../wire.js";

function inside(root: string, path: string) {
  const part = relative(root, path);
  return part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
}

// --link 的目录和入口都可能在安装后变化，每次启动重新检查。
export function pluginEntry(path: string, entry: string) {
  const root = realpathSync(path);
  const file = realpathSync(join(root, entry));
  if (!inside(root, file) || !statSync(file).isFile()) fail("InvalidPlugin", "Invalid plugin entry");
  return file;
}

export async function inspect(path: string, signal: AbortSignal): Promise<PluginPreview> {
  const root = realpathSync(path);
  const file = join(root, "tenon-plugin.json");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > maxFrameBytes) fail("InvalidPlugin", "Invalid plugin manifest");
  const bytes = await readFile(file, { signal });
  const manifest = decodePluginManifest(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
  pluginEntry(root, manifest.entry);
  const actions = manifest.contributes.actions ?? [];
  for (const items of [actions, ...actions.map(action => action.fields)]) {
    if (new Set(items.map(item => item.id)).size !== items.length) fail("InvalidPlugin", "Duplicate action or field ID");
  }

  const commands = manifest.contributes.commands ?? [];
  if (new Set(commands.map(item => item.name)).size !== commands.length) fail("InvalidPlugin", "Duplicate command name");

  // 路径、类型和内容分别定界。清单用解码时的同一份字节，避免预览与摘要不一致。
  const hash = createHash("sha256");
  async function visit(directory: string) {
    for (const name of (await readdir(directory)).sort()) {
      checkCancelled(signal);
      const item = join(directory, name);
      const info = lstatSync(item);
      const key = relative(root, item);
      if (info.isDirectory()) {
        hash.update(JSON.stringify([key, "directory"]));
        await visit(item);
      } else if (info.isSymbolicLink()) {
        const target = await readlink(item);
        if (isAbsolute(target) || !inside(root, realpathSync(item))) fail("InvalidPlugin", "Unsafe link: " + key);
        hash.update(JSON.stringify([key, "link", target]));
      } else if (info.isFile()) {
        const content = createHash("sha256");
        if (item === file) content.update(bytes);
        else for await (const chunk of createReadStream(item, { signal })) content.update(chunk);
        hash.update(JSON.stringify([key, "file", info.mode & 0o111, content.digest("hex")]));
      } else {
        fail("InvalidPlugin", "Expected regular files and directories: " + key);
      }
    }
  }
  await visit(root);
  checkTools([manifest]);
  const estimatedTokens = pluginInjections(manifest).reduce((sum, item) => sum + item.estimatedTokens, 0);
  return { type: "PluginPreview", manifest, digest: "sha256:" + hash.digest("hex"), estimatedTokens };
}

// 临时目录只属于本次安装。复核实际副本后由宿主同步登记，避免并发覆盖。
export async function install(directory: string, command: InstallPlugin, signal: AbortSignal,
  register: (staged: string, preview: PluginPreview) => PluginInfo) {
  const source = realpathSync(command.path);
  privateDirectory(directory);
  if (inside(source, realpathSync(directory))) fail("InvalidPlugin", "Plugin contains installation directory");
  const temp = await mkdtemp(join(directory, ".install-"));
  const staged = join(temp, "plugin");
  try {
    if (command.link) await symlink(source, staged);
    else await cp(source, staged, { recursive: true, verbatimSymlinks: true });
    const preview = await inspect(staged, signal);
    if (preview.digest !== command.digest) fail("PluginChanged", "Plugin changed, inspect again");
    checkCancelled(signal);
    return register(staged, preview);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
