import { hash } from "node:crypto";
import { homedir } from "node:os";
import { constants } from "node:fs";
import { lstat, open, opendir, readlink, realpath } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { AvatarData, Project, ProjectAvatarCandidate } from "@tenonade/protocol";
import { mimeType } from "../storage/attachments.js";
import { dimensions } from "../storage/avatars.js";
import { thumbnail } from "./thumbnail.js";

// 只查固定入口、直接子项目和 apps/*、packages/*。不运行配置，不查依赖、示例或整个源码树。
const skip = new Set(["node_modules", "target", "dist", "vendor", "coverage", "out", "docs", "examples", "test", "tests",
  "build", "references", "fixtures", "assets", "public", "src", "ios", "android", "macos", "windows", "linux", "resources"]);
const imageName = /\.(png|jpe?g|webp|ico|icns|svg)$/i;
const frameworksByDependency = [
  ["electron", "electron"], ["@tauri-apps/api", "tauri"], ["expo", "expo"], ["react-native", "reactnative"],
  ["next", "nextjs"], ["nuxt", "nuxt"], ["astro", "astro"], ["@angular/core", "angular"], ["@nestjs/core", "nestjs"],
  ["vue", "vuejs"], ["svelte", "svelte"], ["react", "react"], ["vite", "vitejs"],
] as const;

// Darwin 的 O_NOFOLLOW_ANY 拒绝整条路径上的软链，Node 没有导出这个常量。
const noFollow = process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;

// 所有来源都相对于已选目录。清单中的 URL、绝对路径和越界软链不能成为文件读取入口。
async function read(root: string, file: string, limit = 256 * 1024) {
  const path = resolve(root, file);
  const rel = relative(root, path);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return;
  try {
    const before = await lstat(path);
    if (!before.isFile() || await realpath(path) !== path) return;
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollow);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !stat.size || stat.size > limit || stat.dev !== before.dev || stat.ino !== before.ino) return;
      // 不能让打开前被换掉的父目录把读操作引到项目外。Linux 直接核对已打开的文件。
      if (process.platform === "linux" && await readlink("/proc/self/fd/" + handle.fd) !== path) return;
      if (process.platform === "win32" && await realpath(path) !== path) return;
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead === stat.size) return bytes;
    } finally { await handle.close(); }
  } catch { /* 缺文件、无权读取都跳到下一候选。 */ }
}

async function entries(path: string) {
  const files = new Set<string>(), dirs = new Set<string>();
  try {
    const before = await lstat(path);
    if (!before.isDirectory() || await realpath(path) !== path) return { files, dirs };
    for await (const entry of await opendir(path)) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) dirs.add(entry.name);
      else if (entry.isFile()) files.add(entry.name);
      if (files.size + dirs.size >= 512) break;
    }
    const after = await lstat(path);
    if (after.isDirectory() && before.dev === after.dev && before.ino === after.ino && await realpath(path) === path) {
      return { files, dirs };
    }
  } catch { /* 目录已移动或不可读。 */ }
  return { files: new Set<string>(), dirs: new Set<string>() };
}

function parse(data?: Buffer) {
  if (!data) return;
  try { return JSON.parse(data.toString("utf8")); } catch { return; }
}

function stack(files: Set<string>, dirs: Set<string>, pkg: ReturnType<typeof parse>, config: string) {
  const frameworks = new Set<string>(), languages = new Set<string>();
  const has = (match: RegExp) => [...files].some(name => match.test(name));
  if (files.has("package.json")) {
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
    for (const [dep, icon] of frameworksByDependency) if (deps[dep]) frameworks.add(icon);
    if (deps.typescript || files.has("tsconfig.json")) languages.add("typescript");
    languages.add("nodejs");
    if (!languages.has("typescript")) languages.add("javascript");
  }
  if (files.has("pubspec.yaml")) {
    if (/\bflutter\s*:/.test(config)) frameworks.add("flutter");
    languages.add("dart");
  }
  if (files.has("Cargo.toml") || dirs.has("src-tauri")) languages.add("rust");
  if (dirs.has("src-tauri")) frameworks.add("tauri");
  if (files.has("go.mod") || files.has("go.work")) languages.add("go");
  if (has(/^(pyproject\.toml|requirements\.txt|setup\.py|Pipfile)$/)) {
    if (/\bfastapi\b/i.test(config)) frameworks.add("fastapi");
    languages.add("python");
  }
  if (files.has("Package.swift") || [...dirs].some(d => d.endsWith(".xcodeproj"))) languages.add("swift");
  if (has(/^(pom\.xml|build\.gradle(\.kts)?)$/)) {
    if (/spring-boot|org\.springframework\.boot/.test(config)) frameworks.add("springboot");
    if (dirs.has("app") || /com\.android\.application/.test(config)) frameworks.add("android");
    languages.add(/kotlin/.test(config) || files.has("build.gradle.kts") ? "kotlin" : "java");
  }
  if (files.has("composer.json")) {
    if (config.includes("laravel/framework")) frameworks.add("laravel");
    languages.add("php");
  }
  if (files.has("Gemfile")) languages.add("ruby");
  if (files.has("CMakeLists.txt")) languages.add("cplusplus");
  if (has(/\.(sln|csproj|fsproj)$/)) languages.add("dotnetcore");
  if (files.has("Dockerfile") || has(/^(docker-)?compose\.ya?ml$/)) languages.add("docker");
  return { frameworks, languages };
}

async function inspect(root: string, base: string, { files, dirs }: Awaited<ReturnType<typeof entries>>) {
  const name = (file: string) => posix.join(base, file);
  const contents = async (file: string) => files.has(file) ? read(root, name(file)) : undefined;
  const pkg = parse(await contents("package.json"));
  const config = await Promise.all(["pubspec.yaml", "pyproject.toml", "requirements.txt", "pom.xml", "build.gradle",
    "build.gradle.kts", "composer.json", "electron-builder.yml", "electron-builder.yaml"].map(contents));
  const text = config.filter(Boolean).join("\n");
  const { frameworks, languages } = stack(files, dirs, pkg, text);
  const logos = new Set<string>();
  function add(value: unknown, folder = "") {
    if (typeof value !== "string" || !imageName.test(value) || /[:\\\0]/.test(value) || value.startsWith("//")) return;
    const path = name(posix.join(folder, value.replace(/^\/+/, "")));
    if (logos.size < 64 && path.length <= 1024 && !path.startsWith("../")) logos.add(path);
  }
  const build = pkg?.build;
  for (const item of [build?.icon, build?.mac?.icon, build?.win?.icon, build?.linux?.icon, pkg?.icon]) add(item);
  for (const match of text.matchAll(/^[ \t]*icon:\s*['"]?([^\s'"]+)/gm)) add(match[1]);
  const app = parse(await contents("app.json"));
  add(app?.expo?.icon ?? app?.icon);
  // 同一套图标优先取普通尺寸和通用版，跳过 maskable 变体。
  for (const folder of ["", "public", "web", "static"]) {
    if (folder && !dirs.has(folder)) continue;
    const list = folder ? (await entries(join(root, base, folder))).files : files;
    for (const file of ["manifest.webmanifest", "manifest.json", "site.webmanifest"]) {
      if (!list.has(file)) continue;
      const manifest = parse(await read(root, name(posix.join(folder, file))));
      if (!Array.isArray(manifest?.icons)) continue;
      const icons = manifest.icons.slice(0, 32).filter((i: unknown) => i && typeof i === "object");
      for (const icon of icons) if (icon.purpose !== "maskable") add(icon.src, folder);
    }
    if (list.has("index.html")) {
      const html = (await read(root, name(posix.join(folder, "index.html"))))?.toString() ?? "";
      for (const [link] of html.matchAll(/<link\b[^>]{1,2048}>/gi)) {
        if (/\brel\s*=\s*["'](?:shortcut |apple-touch-)?icon["']/i.test(link)) add(link.match(/\bhref\s*=\s*["']([^"']+)/i)?.[1], folder);
      }
    }
    for (const file of ["apple-touch-icon.png", "favicon.svg", "favicon.png", "favicon.ico", "logo.svg", "logo.png", "icon.svg", "icon.png"]) {
      if (list.has(file)) add(file, folder);
    }
  }
  const xcode = [...dirs].some(d => d.endsWith(".xcodeproj"));
  for (const platform of ["", "ios", "macos"]) {
    if (platform ? !dirs.has(platform) : !xcode && !dirs.has("Assets.xcassets")) continue;
    const subdirs = platform ? (await entries(join(root, base, platform))).dirs : dirs;
    const names = ["", ...[...subdirs].filter(d => !skip.has(d)).sort().slice(0, 12)];
    for (const dir of names) {
      if (!platform && dir && !xcode) continue;
      const folder = posix.join(platform, dir, "Assets.xcassets/AppIcon.appiconset");
      const set = parse(await read(root, name(folder + "/Contents.json")));
      if (Array.isArray(set?.images)) {
        const images = set.images.slice(0, 64).filter((i: unknown) => i && typeof i === "object");
        const size = (image: { size?: unknown }) => typeof image.size === "string" ? parseFloat(image.size) || 0 : 0;
        images.sort((a: object, b: object) => size(b) - size(a));
        for (const image of images) add(image.filename, folder);
      }
    }
  }
  if (dirs.has("android") || dirs.has("app")) {
    const prefix = dirs.has("android") ? "android/" : "";
    for (const density of ["xxxhdpi", "xxhdpi", "xhdpi", "hdpi", "mdpi"]) {
      for (const ext of ["png", "webp"]) add(prefix + "app/src/main/res/mipmap-" + density + "/ic_launcher." + ext);
    }
  }
  for (const folder of ["build", "resources", "assets", "app", "src/app", "src/assets", "src-tauri/icons"]) {
    if (!dirs.has(folder.split("/")[0]!)) continue;
    const list = await entries(join(root, base, folder));
    for (const file of ["icon.svg", "icon.png", "icon.icns", "icon.ico", "favicon.ico", "logo.svg", "logo.png", "128x128.png"]) {
      if (list.files.has(file)) add(file, folder);
    }
  }
  return { logos, frameworks, languages };
}

// macOS 图标含多个分辨率。只取其中独立的 PNG，不解码历史图标格式。
function icns(bytes: Buffer) {
  let best: Buffer | undefined;
  for (let at = 8; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32BE(at + 4);
    if (size <= 8 || at + size > bytes.length) break;
    if (size > 32 && bytes.toString("ascii", at + 9, at + 12) === "PNG") {
      const png = bytes.subarray(at + 8, at + size);
      const w = png.readUInt32BE(16);
      if (w >= 112 && w <= 256) return png;
      if (!best || w > best.readUInt32BE(16)) best = png;
    }
    at += size;
  }
  return best;
}

async function raster(data: Buffer, source: string, signal: AbortSignal) {
  const bytes = data.toString("ascii", 0, 4) === "icns" ? icns(data) : data;
  if (!bytes) return;
  const type = mimeType(bytes.subarray(0, 16), false);
  const svg = /\.svg$/i.test(source);
  if (svg) {
    if (bytes.length > 512 * 1024 || !/<svg[\s>]/i.test(bytes.toString("utf8", 0, 2048))) return;
  } else if (type === "image/png" || type === "image/jpeg" || type === "image/webp") {
    const [w, h] = dimensions(bytes, type);
    if (!w || !h || w * h > 4_194_304 || w > 4096 || h > 4096) return;
  } else if (bytes.readUInt32LE(0) !== 65536) return;
  const png = await thumbnail(bytes, signal, svg ? "svg" : "icon");
  if (png.length > 65536) return;
  return { type: "AvatarData", id: hash("sha256", png), mimeType: "image/png", data: png.toString("base64") } as const;
}

export class ProjectIcons {
  private readonly images = new Map<string, AvatarData>();
  private readonly selected = new Map<string, ProjectAvatarCandidate>();
  private readonly pending = new Map<string, Promise<ProjectAvatarCandidate[]>>();

  candidates(path: string, signal: AbortSignal, pinned = "auto") {
    const key = JSON.stringify([path, pinned]);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const task = this.discover(path, signal, pinned).finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }

  private async discover(root: string, signal: AbortSignal, pinned: string) {
    const top = await entries(root);
    const projects = [await inspect(root, "", top)];
    const dirs = [...top.dirs].filter(d => !skip.has(d)).sort();
    // 不扫描用户主目录、磁盘根目录内的任意文件。子目录有项目标记才继续。
    if (root !== homedir() && resolve(root, "..") !== root) {
      for (const group of ["apps", "packages"]) if (top.dirs.has(group)) {
        const names = [...(await entries(join(root, group))).dirs].sort();
        dirs.unshift(...names.slice(0, 16).map(name => group + "/" + name));
      }
      for (const child of dirs.slice(0, 32)) {
        if (signal.aborted) break;
        const info = await entries(join(root, child));
        if (![...info.files].some(f => /^(package\.json|pubspec\.yaml|index\.html|manifest\.(json|webmanifest)|go\.mod|Cargo\.toml|build\.gradle(\.kts)?|pom\.xml|composer\.json|pyproject\.toml|Gemfile|Package\.swift|CMakeLists\.txt|requirements\.txt|Dockerfile|logo\.(png|svg)|favicon\.ico)$/.test(f))) continue;
        projects.push(await inspect(root, child, info));
      }
    }
    const result: ProjectAvatarCandidate[] = [];
    let attempts = 0;
    const load = async (source: string) => {
      const data = await read(root, source, 4 * 1024 * 1024);
      if (!data || signal.aborted) return;
      attempts++;
      const key = hash("sha256", data);
      try {
        const image = this.images.get(key) ?? await raster(data, source, signal);
        if (!image) return;
        if (this.images.size >= 96) this.images.delete(this.images.keys().next().value!);
        this.images.set(key, image);
        return image;
      } catch { /* 损坏或不支持的图片不影响添加。 */ }
    };
    for (const project of projects) {
      if (signal.aborted || result.length >= 6 || attempts >= 12) break;
      for (const source of project.logos) {
        if (attempts >= 12 || signal.aborted) break;
        const image = await load(source);
        if (!image) continue;
        if (!result.some(c => c.image?.id === image.id)) result.push({ source, image });
        break;
      }
    }
    // 新增更优图标后，用户选定的原来源仍可用。只从刚识别的入口中选，不按客户端提供的路径读文件。
    if (!result.some(c => c.source === pinned) && projects.some(p => p.logos.has(pinned))) {
      const image = await load(pinned);
      if (image) {
        if (result.length === 6) result.pop();
        result.push({ source: pinned, image });
      }
    }
    for (const kind of ["frameworks", "languages"] as const) {
      for (const project of projects) for (const id of project[kind]) {
        const source = "stack-" + id;
        if (result.some(c => c.source === source)) continue;
        if (result.length === 16) {
          if (source !== pinned) continue;
          result.pop();
        }
        result.push({ source, icon: { type: "builtin", name: source } });
      }
    }
    return result;
  }

  // 配置只记用户的选择，扫描结果不写回，用户手动设置的头像始终优先。
  apply(project: Project, candidates?: ProjectAvatarCandidate[]): Project {
    const { id, avatarSource = "auto" } = project;
    if (project.kind === "scratch" || project.icon || project.avatar || avatarSource === "initials") {
      this.selected.delete(id);
      return project;
    }
    if (candidates) {
      const next = avatarSource === "auto" ? candidates[0] : candidates.find(c => c.source === avatarSource);
      if (next) this.selected.set(id, next);
      else this.selected.delete(id);
    }
    const current = this.selected.get(id);
    if (!current || avatarSource !== "auto" && avatarSource !== current.source) return project;
    return { ...project, avatarSource, ...(current.icon && { icon: current.icon }),
      ...(current.image && { avatar: { type: "image", id: current.image.id } }) };
  }

  version(id: string) {
    const candidate = this.selected.get(id);
    return candidate?.image?.id ?? candidate?.icon?.name;
  }

  read(id: string) { return this.selected.get(id)?.image; }
  forget(id: string) { this.selected.delete(id); }
}
