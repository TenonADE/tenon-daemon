// 打包、桌面本机更新和已配对电脑的更新共用。下载内容只当数据，执行的是当前版本内置的代码。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type * as FS from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
// Electron 会把 app.asar 展开成虚拟目录。校验和删除都必须按磁盘上的原文件来做。
const fs: typeof FS = createRequire(import.meta.url)(process.versions.electron ? "original-fs" : "node:fs");
const { lstat, mkdir, readdir, readlink, rename, rm } = fs.promises;
// Helper 的版本号和签名会随应用变化，必须随增量包交付。
const electron = "Contents/Frameworks/Electron Framework.framework";
const modules = "Contents/Resources/daemon/node_modules";
const patchFile = "Tenon-arm64-incremental.tgz";
const modulesFile = "Tenon-arm64-modules.tgz";

interface Asset { name: string; size: number; sha256: string }
interface Incremental {
  appSha256: string;
  electronSha256: string;
  modulesSha256: string;
  patch: Asset;
  modules: Asset;
}

async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const part of fs.createReadStream(file)) hash.update(part);
  return hash.digest("hex");
}

/** 按稳定顺序校验所有路径、类型、权限和内容。链接只核对目标文本，不跟随。 */
export async function treeDigest(root: string) {
  const hash = createHash("sha256");
  async function visit(relative: string) {
    const file = join(root, relative);
    const stat = await lstat(file);
    const mode = stat.mode & 0o7777;
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([relative, "directory", mode]));
      for (const child of (await readdir(file)).sort()) await visit(join(relative, child));
    } else if (stat.isFile()) {
      hash.update(JSON.stringify([relative, "file", mode, await digest(file)]));
    } else if (stat.isSymbolicLink() && relative) {
      hash.update(JSON.stringify([relative, "link", await readlink(file)]));
    } else throw new Error("Unexpected entry in app");
  }
  await visit("");
  return hash.digest("hex");
}

/** 签名完成后的同一个 App 生成两个可选组件。任何旧版只要目录内容相同就能复用。 */
export async function packIncremental(output: string): Promise<Incremental> {
  const app = join(output, "Tenon.app");
  async function pack(name: string, cwd: string, ...args: string[]) {
    const file = join(output, name);
    await exec("/usr/bin/tar", ["-czf", file, ...args], { cwd, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    return { name, size: (await lstat(file)).size, sha256: await digest(file) };
  }
  return {
    patch: await pack(patchFile, output, "--exclude", "Tenon.app/" + electron, "--exclude", "Tenon.app/" + modules, "Tenon.app"),
    modules: await pack(modulesFile, join(app, "Contents/Resources/daemon"), "node_modules"),
    electronSha256: await treeDigest(join(app, electron)),
    modulesSha256: await treeDigest(join(app, modules)),
    appSha256: await treeDigest(app),
  };
}

const sha = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const valid = (file: Asset | undefined, name: string) =>
  file?.name === name && Number.isSafeInteger(file.size) && file.size > 0 && sha(file.sha256);

async function directory(root: string, relative: string) {
  let dir = root;
  for (const part of relative.split("/")) {
    dir = join(dir, part);
    if (!(await lstat(dir)).isDirectory()) throw new Error("Expected a directory");
  }
  return dir;
}

/** 从不向旧 App 或下载包提供的链接里写文件。任何一步失败都丢弃本次拼装，交回原全量路径。 */
export async function stageIncremental(
  value: unknown, installed: string, stage: string,
  download: (asset: Asset, file: string, offset: number, total: number) => Promise<void>,
  verify: (app: string) => Promise<void>,
): Promise<boolean> {
  const part = value as Incremental | undefined;
  if (!part || !valid(part.patch, patchFile) || !valid(part.modules, modulesFile) || !sha(part.electronSha256) ||
      !sha(part.modulesSha256) || !sha(part.appSha256)) return false;
  const tmp = join(stage, "incremental");
  try { await mkdir(tmp, { mode: 0o700 }); } catch { return false; }
  try {
    if (!(await lstat(installed)).isDirectory()) return false;
    const shell = await directory(installed, electron);
    if (await treeDigest(shell) !== part.electronSha256) return false;
    const deps = await directory(installed, modules);
    const reuse = await treeDigest(deps) === part.modulesSha256;
    const total = part.patch.size + (reuse ? 0 : part.modules.size);
    async function unpack(asset: Asset, offset: number, dest: string) {
      const file = join(tmp, asset.name);
      await download(asset, file, offset, total);
      if ((await lstat(file)).size !== asset.size || await digest(file) !== asset.sha256) throw new Error("Invalid component");
      // 系统 bsdtar 默认拒绝 .. 和经符号链接写到目录之外。不使用 -P。
      await exec("/usr/bin/tar", ["-xzf", file, "-C", dest, "--no-same-owner"]);
    }
    await unpack(part.patch, 0, tmp);
    const app = await directory(tmp, "Tenon.app");
    await directory(app, "Contents/Frameworks");
    const daemon = await directory(app, "Contents/Resources/daemon");
    for (const entry of [electron, modules]) {
      if (fs.lstatSync(join(app, entry), { throwIfNoEntry: false })) throw new Error("Unexpected component");
    }
    if (reuse) await exec("/bin/cp", ["-cpR", deps, join(app, modules)]);
    else await unpack(part.modules, part.patch.size, daemon);
    await exec("/bin/cp", ["-cpR", shell, join(app, electron)]);
    if (await treeDigest(app) !== part.appSha256) return false;
    await verify(app);
    await rename(app, join(stage, "Tenon.app"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
