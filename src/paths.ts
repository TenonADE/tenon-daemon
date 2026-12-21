import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fail } from "./core/errors.js";
import { decodeEntity, type SetAgentApproval, type AgentApproval, type Device, type Project } from "@tenonade/protocol";

export function paths(home = process.env.TENON_HOME || join(homedir(), ".tenon")) {
  const root = resolve(home);
  const run = join(root, "run");
  const data = join(root, "data");
  const keys = join(root, "keys");
  const socket = join(run, "daemon.sock");
  // macOS 的 sockaddr_un.sun_path 还要留一个 NUL，避免 Node 截短后连到其他端点。
  if (Buffer.byteLength(socket) > (process.platform === "darwin" ? 103 : 107)) {
    throw new Error("TENON_HOME is too long for a Unix socket");
  }
  return {
    run, data, socket, pid: join(run, "daemon.pid"),
    keys, hostKey: join(keys, "host.key"), trustedClients: join(root, "trusted-clients.json"),
    peerTargets: join(root, "peer-targets.json"), peerClientKey: join(keys, "peer-client.key"),
    database: join(data, "tenon.db"), config: join(root, "config.json"),
  };
}

export const device: Device = { type: "Device", id: hostname(), name: hostname() };

export function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error(`Unsafe directory: ${path}`);
  chmodSync(path, 0o700);
}

export function createScratch(file: string, sessionId: string): Project {
  const root = join(dirname(file), "scratch");
  const path = join(root, sessionId);
  try {
    privateDirectory(root);
    mkdirSync(path, { mode: 0o700 });
  } catch {
    fail("WorkspaceUnavailable", "Could not create a private workspace");
  }
  return { type: "Project", id: "scratch:" + sessionId, deviceId: device.id, kind: "scratch", path, name: "No project" };
}

// 重开时拒绝目录被移走、替换为链接或放宽权限，不替用户重建空目录。
export function checkScratch(file: string, project: Project) {
  const root = join(dirname(file), "scratch");
  try {
    if (dirname(project.path) !== root || project.id !== "scratch:" + basename(project.path)) throw new Error();
    for (const path of [root, project.path]) {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error();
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

function projectsFrom(entries: (string | { id?: string; name?: string; path: string })[]): Project[] {
  const ids = new Set<string>();
  return entries.map(entry => {
    const item = typeof entry === "string" ? { path: entry } : entry;
    const path = item.path;
    if (!isAbsolute(path)) throw new Error("Project path must be absolute");
    const project = decodeEntity({
      type: "Project", id: item.id ?? path, deviceId: device.id, path,
      name: item.name ?? (basename(path) || path),
    });
    if (project?.type !== "Project" || ids.has(project.id)) throw new Error("Invalid or duplicate project");
    ids.add(project.id);
    return project;
  });
}

export function readProjects(file: string) {
  return projectsFrom(readConfig(file).projects);
}

export function agentApproval(file: string, change?: SetAgentApproval): AgentApproval {
  const config = readConfig(file);
  if (change) {
    config.agentApproval = { sessions: change.sessions, superAgent: change.superAgent };
    writePrivateJson(file, config);
  }
  const { sessions, superAgent } = config.agentApproval ?? { sessions: false, superAgent: true };
  if (typeof sessions !== "boolean" || typeof superAgent !== "boolean") throw new Error("Invalid agentApproval configuration");
  return { type: "AgentApproval", sessions, superAgent };
}

function delegationConfig(value: { tools?: boolean } = {}) {
  const { tools = true } = value;
  if (typeof value !== "object" || Array.isArray(value) || typeof tools !== "boolean") {
    throw new Error("Invalid delegation configuration");
  }
  return { tools };
}

export function readDelegation(file: string) {
  return delegationConfig(readConfig(file).delegation);
}

export function setDelegation(file: string, change: { tools?: boolean }) {
  const config = readConfig(file);
  config.delegation = delegationConfig({ ...config.delegation, ...change });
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

export function addProject(file: string, directory: string) {
  const path = resolve(directory);
  if (!statSync(path).isDirectory()) throw new Error(`Not a directory: ${path}`);
  const config = readConfig(file);
  const existing = projectsFrom(config.projects).find(project => resolve(project.path) === path);
  if (existing) return existing;
  config.projects.push(path);
  const project = projectsFrom(config.projects).at(-1)!;
  writePrivateJson(file, config);
  return project;
}

export function writePrivateJson(file: string, value: unknown) {
  // 同目录原子替换，避免运行中的 daemon 读到半份配置。
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}
