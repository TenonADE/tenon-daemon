import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, chmodSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { hostname, homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fail } from "./core/errors.js";
import { readPrivate } from "./peers/keys.js";
import {
  decodeCommand, decodeEntity, decodeMessage, type SetRelay, type AssistSettings,
  type ContextSettings, type Device, type ListDirectoryResult, type Partner, type PartnerList, type Project, type ProjectAvatar, type ProjectSettings, type SetAssistSettings, type SetInstructionSettings, type SetProxySettings, type SetContextSettings,
  type UpdateDevice, type UpdateGroup, type UpdateProject,
} from "@tenonade/protocol";
import { protectDirectory } from "./windows.js";
import { windowsPipe, checkRelayUrl, DEFAULT_RELAY_URL, normalizeRelayUrl } from "@tenonade/protocol/connection";
import { repository } from "./workspaces/metadata.js";

export const defaultHome = () => process.env.TENON_HOME || join(homedir(), ".tenon");

export function paths(home = defaultHome()) {
  const root = resolve(home);
  const run = join(root, "run");
  const data = join(root, "data");
  const keys = join(root, "keys");
  const socket = process.platform === "win32" ? windowsPipe(root) : join(run, "daemon.sock");
  // macOS 的 sockaddr_un.sun_path 还要留一个 NUL，避免 Node 截短后连到其他端点。
  if (process.platform !== "win32" && Buffer.byteLength(socket) > (process.platform === "darwin" ? 103 : 107)) {
    throw new Error("TENON_HOME is too long for a Unix socket");
  }
  return {
    root, run, data, socket, artifacts: join(root, "artifacts"), pid: join(run, "daemon.pid"), assist: join(run, "assist"),
    keys, hostKey: join(keys, "host.key"), trustedClients: join(root, "trusted-clients.json"),
    relayRoute: join(keys, "relay-route.key"), relayToken: join(keys, "relay-token"), relayOrigin: join(keys, "relay-origin"),
    peerTargets: join(root, "peer-targets.json"), peerClientKey: join(keys, "peer-client.key"),
    database: join(data, "tenon.db"), config: join(root, "config.json"),
  };
}

// 设备 ID 只标识数据目录，不能用于授权。主机名随网络变化，每次启动重新取。
export function loadDevice(home: string): Device {
  const file = join(home, "device-id");
  let id = readPrivate(file)?.toString("utf8").trim();
  if (id === undefined) {
    id = randomUUID();
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(file, id + "\n", { flag: "wx", mode: 0o600 });
  } else if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    throw new Error("Invalid device ID");
  }
  return deviceFrom(id, readConfig(join(home, "config.json")).device);
}

type Display = Partial<Pick<Device, "name" | "icon">>;

function computerName() {
  if (platform() === "linux" && process.env.WSL_DISTRO_NAME) return "WSL · " + process.env.WSL_DISTRO_NAME;
  if (platform() === "darwin") {
    const { status, stdout } = spawnSync("/usr/sbin/scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 1000 });
    const name = status === 0 && stdout.trim();
    if (name) return name;
  }
  return hostname();
}

function deviceFrom(id: string, display?: Display): Device {
  const device = decodeEntity({ type: "Device", id, name: display?.name ?? computerName(), ...(display?.icon !== undefined && { icon: display.icon }) });
  if (device?.type !== "Device") throw new Error("Invalid device configuration");
  return device;
}

function applyDisplay(item: Display, change: ProjectSettings) {
  if (change.name === null) delete item.name;
  else if (change.name !== undefined) item.name = change.name;
  if (change.icon === null) delete item.icon;
  else if (change.icon !== undefined) item.icon = change.icon;
}

export function updateDevice(file: string, id: string, change: UpdateDevice) {
  const config = readConfig(file);
  applyDisplay(config.device ??= {}, change);
  const device = deviceFrom(id, config.device);
  writePrivateJson(file, config);
  return device;
}

type ProjectEntry = Display & Pick<Project, "avatar" | "avatarSource" | "avatarShape" | "avatarNoBackground" | "letterColor" | "imageBackground" | "color" | "group" | "pluginIds" | "path"> & { id?: string };

function applySettings(entry: ProjectEntry | string, change: ProjectSettings, avatar?: ProjectAvatar) {
  const item: ProjectEntry = typeof entry === "string" ? { path: entry } : entry;
  applyDisplay(item, change);
  if (change.avatarSource) {
    delete item.avatar;
    delete item.icon;
    if (change.avatarSource === "auto") delete item.avatarSource;
    else item.avatarSource = change.avatarSource;
  } else {
    if (change.icon || change.avatar === null) delete item.avatar;
    if (avatar) {
      delete item.icon;
      item.avatar = avatar;
    }
    if (avatar || change.icon || change.icon === null && change.avatar === null) delete item.avatarSource;
  }
  // 形状、无背景和文字渐变随项目保存，图片衬底只属于当前这张上传的图片。
  if (change.avatarShape) item.avatarShape = change.avatarShape;
  if (change.avatarNoBackground === true) item.avatarNoBackground = true;
  else if (change.avatarNoBackground === false) delete item.avatarNoBackground;
  if (change.letterColor === null) delete item.letterColor;
  else if (change.letterColor) item.letterColor = change.letterColor;
  if (change.imageBackground) {
    if (item.avatar?.type !== "image") fail("InvalidArguments", "Only uploaded images can have a background");
    item.imageBackground = change.imageBackground;
  } else if (change.imageBackground === null || avatar || item.avatar?.type !== "image") {
    delete item.imageBackground;
  }
  if (change.pluginIds?.length) item.pluginIds = change.pluginIds;
  else if (change.pluginIds) delete item.pluginIds;
  return item;
}

export function updateProject(file: string, deviceId: string, change: UpdateProject, avatar?: ProjectAvatar) {
  const config = readConfig(file);
  const index = projectsFrom(config.projects, deviceId).findIndex(item => item.id === change.projectId);
  if (index < 0) fail("NotFound", "Unknown project");
  // 重新裁剪或只换衬底时，不能覆盖另一端刚换的图片。断线重发时成品可能已保存。
  if (change.expectedAvatarId) {
    const current = config.projects[index].avatar;
    if (current?.type !== "image" || current.id !== change.expectedAvatarId && !(avatar?.type === "image" && avatar.id === current.id)) {
      fail("ProjectAvatarChanged", "Project image has changed");
    }
  }
  config.projects[index] = applySettings(config.projects[index], change, avatar);
  if (change.color === null) delete config.projects[index].color;
  else if (change.color) config.projects[index].color = change.color;
  if (change.group === null) delete config.projects[index].group;
  else if (change.group) {
    const { id, name } = change.group;
    config.projects[index].group = groupMembers(config, id)[0]?.group ?? { id, name: name.trim(), updatedAt: Date.now() };
  }
  const project = projectsFrom(config.projects, deviceId)[index]!;
  writePrivateJson(file, config);
  return { ...project, repository: repository(project.path) };
}

// 已移除的项目也算成员，重新添加后回到分组。
function groupMembers(config: ReturnType<typeof readConfig>, groupId: string) {
  return [...config.projects, ...config.removedProjects ?? []].filter(entry => entry.group?.id === groupId);
}

export function updateProjectGroup(file: string, { groupId, name }: UpdateGroup) {
  const config = readConfig(file);
  const updatedAt = Date.now();
  for (const entry of groupMembers(config, groupId)) {
    if (name === null) delete entry.group;
    else if (entry.group.name !== name.trim()) entry.group = { id: groupId, name: name.trim(), updatedAt };
  }
  writePrivateJson(file, config);
}

export function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (process.platform === "win32") return protectDirectory(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error(`Unsafe directory: ${path}`);
  chmodSync(path, 0o700);
}

/** Super Agent 的工作目录放在 agents 下，其余无项目会话放在 scratch 下。 */
export function createScratch(file: string, sessionId: string, deviceId: string, kind: "scratch" | "agents" = "scratch"): Project {
  const root = join(dirname(file), kind);
  const path = join(root, sessionId);
  try {
    privateDirectory(root);
    mkdirSync(path, { mode: 0o700 });
  } catch {
    fail("WorkspaceUnavailable", "Could not create a private workspace");
  }
  return { type: "Project", id: "scratch:" + sessionId, deviceId, kind: "scratch", path, name: "No project" };
}

// 重开时拒绝目录被移走、替换为链接或放宽权限，不替用户重建空目录。
export function checkScratch(file: string, project: Project) {
  const root = dirname(project.path);
  try {
    if (!["scratch", "agents"].some(kind => root === join(dirname(file), kind)) || project.id !== "scratch:" + basename(project.path)) throw new Error();
    for (const path of [root, project.path]) {
      const stat = lstatSync(path);
      if (!stat.isDirectory()) throw new Error();
      if (process.platform === "win32") protectDirectory(path);
      else if (stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error();
    }
  } catch {
    fail("WorkspaceUnavailable", "Private workspace is missing or unsafe");
  }
}

function readConfig(file: string) {
  let config;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { projects: [] };
    throw err;
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Expected a config object");
  if (config.projects === undefined) config.projects = [];
  if (!Array.isArray(config.projects)) throw new Error("Expected a projects array");
  return config;
}

function projectsFrom(entries: (string | ProjectEntry)[], deviceId: string): Project[] {
  const ids = new Set<string>();
  return entries.map(entry => {
    const item = typeof entry === "string" ? { path: entry } : entry;
    const path = item.path;
    if (!isAbsolute(path)) throw new Error("Project path must be absolute");
    const project = decodeEntity({
      type: "Project", id: item.id ?? path, deviceId, path,
      name: item.name ?? (basename(path) || path), ...(item.icon !== undefined && { icon: item.icon }),
      ...(item.avatarSource && { avatarSource: item.avatarSource }),
      ...(item.avatarShape && { avatarShape: item.avatarShape }),
      ...(item.avatarNoBackground && { avatarNoBackground: true }),
      ...(item.letterColor && { letterColor: item.letterColor }),
      ...(item.imageBackground && { imageBackground: item.imageBackground }),
      ...(item.avatar && { avatar: item.avatar }), ...(item.color && { color: item.color }), ...(item.group && { group: item.group }),
      ...(item.pluginIds && { pluginIds: item.pluginIds }),
    });
    if (project?.type !== "Project" || ids.has(project.id)) throw new Error("Invalid or duplicate project");
    ids.add(project.id);
    return project;
  });
}

export function readProjects(file: string, deviceId = loadDevice(dirname(file)).id) {
  return projectsFrom(readConfig(file).projects, deviceId);
}

export function assistSettings(file: string, change?: SetAssistSettings): AssistSettings {
  const config = readConfig(file);
  const settings = decodeCommand({
    type: "SetAssistSettings",
    title: change?.title ?? config.assist?.title ?? { mode: "auto" },
    suggestion: change?.suggestion ?? config.assist?.suggestion ?? { mode: "auto" },
  });
  if (settings?.type !== "SetAssistSettings" || !settings.title || !settings.suggestion) throw new Error("Invalid assist configuration");
  const { title, suggestion } = settings;
  if (change) {
    config.assist = { title, suggestion };
    writePrivateJson(file, config);
  }
  return { type: "AssistSettings", title, suggestion };
}

export function contextSettings(file: string, change?: SetContextSettings): ContextSettings {
  const config = readConfig(file);
  if (change) {
    config.context = { autoRefreshPercent: change.autoRefreshPercent };
    writePrivateJson(file, config);
  }
  const { autoRefreshPercent } = config.context ?? { autoRefreshPercent: 65 };
  if (!Number.isInteger(autoRefreshPercent) || autoRefreshPercent < 50 || autoRefreshPercent > 100) {
    throw new Error("Invalid context configuration");
  }
  return { type: "ContextSettings", autoRefreshPercent };
}

export function instructionSettings(file: string, change?: Omit<SetInstructionSettings, "type">) {
  const config = readConfig(file);
  const { base = true, questionCards = false } = config.instructions ?? {};
  if (typeof base !== "boolean" || typeof questionCards !== "boolean") throw new Error("Invalid instructions configuration");
  const settings = { base: change?.base ?? base, questionCards: change?.questionCards ?? questionCards };
  if (change) {
    config.instructions = settings;
    writePrivateJson(file, config);
  }
  return { type: "InstructionSettings" as const, ...settings };
}

/** 启动 Agent CLI 时是否带上 macOS 的系统代理。 */
export function proxySettings(file: string, change?: Pick<SetProxySettings, "system">) {
  const config = readConfig(file);
  if (change) {
    config.proxy = { system: change.system };
    writePrivateJson(file, config);
  }
  const { system = true } = config.proxy ?? {};
  if (typeof system !== "boolean") throw new Error("Invalid proxy configuration");
  return { type: "ProxySettings" as const, system };
}

/** 每个 Runtime 的常用模型，按 Runtime ID 存。 */
export function readFavoriteModels(file: string): Record<string, string[]> {
  const favorites = readConfig(file).favoriteModels ?? {};
  for (const [runtimeId, modelIds] of Object.entries(favorites)) decodeCommand({ type: "SetFavoriteModels", runtimeId, modelIds });
  return favorites;
}

export function saveFavoriteModels(file: string, runtimeId: string, modelIds: string[]) {
  writePrivateJson(file, { ...readConfig(file), favoriteModels: { ...readFavoriteModels(file), [runtimeId]: modelIds } });
}

export function readPartners(file: string): Partner[] {
  const list = decodeMessage({ type: "PartnersUpdated", partners: readConfig(file).partners ?? [] });
  if (list?.type !== "PartnersUpdated") throw new Error("Invalid partners configuration");
  return list.partners;
}

function writePartners(file: string, partners: Partner[]): PartnerList {
  writePrivateJson(file, { ...readConfig(file), partners });
  return { type: "PartnerList", partners };
}

// 其余字段写满约 26 KiB。两个上限合起来，整个列表装得进一帧。
const maxPartners = 30;
const maxPartnerConfig = 8 * 1024;

export function savePartner(file: string, partner: Partner) {
  const partners = readPartners(file);
  const name = partner.name.toLowerCase();
  if (partners.some(p => p.id !== partner.id && p.name.toLowerCase() === name)) {
    fail("PartnerNameTaken", "Another partner already uses this name");
  }
  if (Buffer.byteLength(partner.runtimeId + JSON.stringify(partner.config)) > maxPartnerConfig) {
    fail("InvalidArguments", "Partner configuration exceeds 8 KiB");
  }
  const index = partners.findIndex(p => p.id === partner.id);
  if (index < 0 && partners.length >= maxPartners) {
    fail("PartnerLimitReached", `A computer can have at most ${maxPartners} partners. Remove one first`);
  }
  if (index < 0) partners.push(partner);
  else partners[index] = partner;
  return writePartners(file, partners);
}

export function removePartner(file: string, id: string) {
  const partners = readPartners(file);
  if (!partners.some(p => p.id === id)) fail("NotFound", "Unknown partner");
  return writePartners(file, partners.filter(p => p.id !== id));
}

export function baseInstructions(file: string, enabled?: boolean) {
  return instructionSettings(file, enabled === undefined ? undefined : { base: enabled }).base;
}

interface DelegationConfig {
  tools: boolean;
  requireApproval: boolean;
}

function delegationConfig(value: Partial<DelegationConfig> = {}): DelegationConfig {
  const { tools = true, requireApproval = false } = value;
  if (typeof value !== "object" || Array.isArray(value) || typeof tools !== "boolean" || typeof requireApproval !== "boolean") {
    throw new Error("Invalid delegation configuration");
  }
  return { tools, requireApproval };
}

export function readDelegation(file: string) {
  return delegationConfig(readConfig(file).delegation);
}

export function setDelegation(file: string, change: Partial<DelegationConfig>) {
  const config = readConfig(file);
  const { tools, requireApproval } = delegationConfig(config.delegation);
  config.delegation = delegationConfig({ tools: change.tools ?? tools, requireApproval: change.requireApproval ?? requireApproval });
  writePrivateJson(file, config);
  return config.delegation;
}

function lanConfig(value: { enabled?: boolean; port?: number } = {}) {
  const { enabled = false, port = 43127 } = value;
  if (typeof value !== "object" || Array.isArray(value) || typeof enabled !== "boolean") {
    throw new Error("Invalid lan configuration");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Expected a port from 1 to 65535");
  return { enabled, port };
}

export function readLan(file: string) {
  return lanConfig(readConfig(file).lan);
}

export function setLan(file: string, enabled: boolean, port?: number) {
  const config = readConfig(file);
  config.lan = lanConfig({ enabled, port: port ?? config.lan?.port });
  writePrivateJson(file, config);
  return config.lan;
}

export function readDirectAssist(file: string): boolean {
  return readConfig(file).directAssist === true;
}

export function setDirectAssist(file: string, enabled: boolean) {
  const config = readConfig(file);
  config.directAssist = enabled;
  writePrivateJson(file, config);
  return enabled;
}

export function readRelay(file: string): { enabled: boolean; url?: string; full?: boolean; autoIssue?: boolean } {
  const value = readConfig(file).relay ?? {};
  const { enabled = false, url, full, autoIssue } = value;
  if (autoIssue !== undefined && typeof autoIssue !== "boolean") throw new Error("Invalid relay enrollment");
  if (full !== undefined && typeof full !== "boolean") throw new Error("Invalid relay tier");
  if (typeof value !== "object" || Array.isArray(value) || typeof enabled !== "boolean" || (enabled && url === undefined)) {
    throw new Error("Invalid relay configuration");
  }
  if (url !== undefined) checkRelayUrl(url);
  return { enabled, ...(url !== undefined && { url }), ...(full !== undefined && { full }), ...(autoIssue && { autoIssue: true }) };
}

// 与 relay 对令牌的要求一致，也保证能原样放进请求头。
const tokenFormat = /^[A-Za-z0-9._~+/=-]{32,}$/;

// 原有文件只属于第一次登记的地址。换域名时独立存放，切回同一实例可沿用配对路由。
export function relayFiles(files: ReturnType<typeof paths>, url: string) {
  const origin = readPrivate(files.relayOrigin)?.toString("utf8").trim();
  const actual = normalizeRelayUrl(url);
  const suffix = !origin || origin === actual ? "" : "." + createHash("sha256").update(actual).digest("hex");
  return { route: files.relayRoute + suffix, token: files.relayToken + suffix };
}

export function readRelayToken(files: ReturnType<typeof paths>, url: string) {
  const token = readPrivate(relayFiles(files, url).token)?.toString("utf8").trim();
  return token && tokenFormat.test(token) ? token : undefined;
}

export function reserveRelayOrigin(files: ReturnType<typeof paths>, url: string) {
  privateDirectory(files.keys);
  if (!readPrivate(files.relayOrigin)) writePrivate(files.relayOrigin, normalizeRelayUrl(url) + "\n");
}

export function setRelay(files: ReturnType<typeof paths>, { enabled, url: input, accessToken, full: requested, autoIssue, claimCode }: Omit<SetRelay, "type">) {
  const current = readRelay(files.config);
  if (claimCode || (autoIssue !== undefined && (requested !== undefined || accessToken !== undefined))) {
    fail("InvalidArguments", "Choose one relay enrollment method");
  }
  const automatic = autoIssue ?? (requested === undefined && accessToken === undefined && current.autoIssue);
  let full = requested ?? (accessToken !== undefined && (current.full === false || (!current.url && !input)) ? true : current.full);
  let url = input?.replace(/\/$/, "") ?? current.url ?? (full !== undefined || automatic ? DEFAULT_RELAY_URL : undefined);
  if (url === undefined) {
    if (!enabled) return current;
    fail("RelayNotConfigured", "Set the relay first: tenon relay enable --url wss://relay.example.com --stdin");
  }
  try {
    url = normalizeRelayUrl(url);
  } catch {
    fail("InvalidArguments", "Expected a relay address like wss://relay.example.com. ws:// is only allowed for this computer");
  }
  if (automatic) {
    // 密钥按中继域名分开使用。已领取、停用或用完额度的密钥都不重新申请。
    reserveRelayOrigin(files, current.url ?? url);
    full = !!readRelayToken(files, url);
  } else if (full === false) {
    if (accessToken !== undefined) fail("InvalidArguments", "Ordinary relay access does not use a token");
  } else if (accessToken === undefined) {
    // 普通模式下不读取旧令牌，改换域名或重新启用完整中继必须显式提供。
    if (!current.url || url !== normalizeRelayUrl(current.url) || current.full === false || (enabled && !readRelayToken(files, url))) {
      fail("RelayTokenRequired", "Provide the relay access token with --stdin");
    }
  } else {
    if (full === true && !/^[A-Za-z0-9_-]{32}$/.test(accessToken)) fail("InvalidArguments", "Expected a 32-character relay key");
    if (!tokenFormat.test(accessToken)) fail("InvalidArguments", "Invalid relay access token");
  }
  if (!automatic) reserveRelayOrigin(files, current.url ?? url);
  if (accessToken) writePrivate(relayFiles(files, url).token, accessToken + "\n");
  const config = readConfig(files.config);
  config.relay = { enabled, url, full, ...(automatic && !full && { autoIssue: true }) };
  writePrivateJson(files.config, config);
  return readRelay(files.config);
}

function readableDirectory(directory: string) {
  const path = realpathSync.native(directory);
  if (!statSync(path).isDirectory()) throw new Error(`Not a directory: ${path}`);
  accessSync(path, constants.R_OK | constants.X_OK);
  return path;
}

async function mountedVolumes() {
  if (platform() === "win32") {
    const drives = await Promise.all([..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map(async letter => {
      const root = letter + ":\\";
      return (await stat(root).catch(() => undefined))?.isDirectory() ? root : undefined;
    }));
    return drives.filter((path): path is string => !!path);
  }
  const parent = platform() === "darwin" ? "/Volumes" : "/mnt";
  const dirs = await readdir(parent, { withFileTypes: true }).catch(() => []);
  return dirs.filter(entry => entry.isDirectory()).map(entry => join(parent, entry.name)).sort();
}

function directoryError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  fail(code === "EACCES" || code === "EPERM" ? "PermissionDenied" : code === "EEXIST" ? "AlreadyExists" : "InvalidArguments", (error as Error).message);
}

// 只允许在选定的现有目录下新建一层；取消添加不回收用户已创建的文件夹。
export async function createDirectory(parent: string, name: string) {
  if (!isAbsolute(parent) || !name.trim() || name === "." || name === ".." || /[\\/\0]/.test(name) ||
      platform() === "win32" && /[. ]$|:/.test(name)) fail("InvalidArguments", "Expected one directory name");
  try {
    const path = join(readableDirectory(parent), name);
    await mkdir(path);
    return listDirectory(path);
  } catch (error) { directoryError(error); }
}

export async function listDirectory(directory = homedir()): Promise<ListDirectoryResult> {
  if (!isAbsolute(directory)) fail("InvalidArguments", "Directory path must be absolute");
  try {
    const path = readableDirectory(directory);
    const parent = dirname(path);
    const directories: ListDirectoryResult["directories"] = [];
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const child = join(path, entry.name);
      try {
        const target = readableDirectory(child);
        directories.push({ name: entry.name, path: child, isGitRepository: !!repository(target, true) });
      } catch {
        // 无权访问、链接已断开或遍历中被移除的子项不影响其他目录。
      }
    }
    directories.sort((a, b) => a.name.localeCompare(b.name));
    return { type: "ListDirectoryResult", path, ...(parent !== path && { parent }), directories, home: homedir(), volumes: await mountedVolumes() };
  } catch (error) { directoryError(error); }
}

export function addProject(file: string, directory: string, deviceId = loadDevice(dirname(file)).id) {
  const { project, save } = prepareProject(file, directory, deviceId);
  save?.();
  return project;
}

// 导入时先确定归属，历史全部通过校验后才写配置。
export function prepareProject(file: string, directory: string, deviceId: string) {
  const path = readableDirectory(directory);
  const config = readConfig(file);
  const same = (project: Project) => {
    if (resolve(project.path) === path) return true;
    try { return realpathSync.native(project.path) === path; } catch { return false; }
  };
  const existing = projectsFrom(config.projects, deviceId).find(same);
  if (existing) return { project: existing };
  // 沿用移除前的 ID 和名称，原有会话才能对上。
  const removed = config.removedProjects ?? [];
  const index = projectsFrom(removed, deviceId).findIndex(same);
  config.projects.push(index < 0 ? path : removed.splice(index, 1)[0]);
  const project = projectsFrom(config.projects, deviceId).at(-1)!;
  return { project, save: (settings?: ProjectSettings, avatar?: ProjectAvatar) => {
    const last = config.projects.length - 1;
    if (settings) config.projects[last] = applySettings(config.projects[last], settings, avatar);
    const saved = projectsFrom(config.projects, deviceId)[last]!;
    writePrivateJson(file, config);
    return saved;
  } };
}

export function removeProject(file: string, projectId: string, deviceId: string) {
  const config = readConfig(file);
  const index = projectsFrom(config.projects, deviceId).findIndex(project => project.id === projectId);
  if (index < 0) fail("NotFound", "Unknown project");
  const [entry] = config.projects.splice(index, 1);
  // 图片随移除删掉，不留指向它的标识。
  if (entry.avatar?.type === "image") {
    delete entry.avatar;
    delete entry.imageBackground;
  }
  config.removedProjects = [...config.removedProjects ?? [], entry];
  writePrivateJson(file, config);
}

export function writePrivateJson(file: string, value: unknown) {
  writePrivate(file, JSON.stringify(value, null, 2) + "\n");
}

function writePrivate(file: string, content: string) {
  // 同目录原子替换，避免运行中的 daemon 读到半份配置。
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}
