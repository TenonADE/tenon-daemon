import { readFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { decodeEntity, type Device, type Project } from "@tenonade/protocol";

export function paths(home = process.env.TENON_HOME || join(homedir(), ".tenon")) {
  const root = resolve(home);
  const run = join(root, "run");
  const data = join(root, "data");
  const socket = join(run, "daemon.sock");
  // macOS 的 sockaddr_un.sun_path 还要留一个 NUL，避免 Node 截短后连到其他端点。
  if (Buffer.byteLength(socket) > (process.platform === "darwin" ? 103 : 107)) {
    throw new Error("TENON_HOME is too long for a Unix socket");
  }
  return {
    run, data, socket, pid: join(run, "daemon.pid"),
    database: join(data, "tenon.db"), config: join(root, "config.json"),
  };
}

export const device: Device = { type: "Device", id: hostname(), name: hostname() };

export function readProjects(file: string): Project[] {
  let config;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const projects = config.projects ?? [];
  if (!Array.isArray(projects)) throw new Error("Expected a projects array");
  const ids = new Set<string>();
  return projects.map(entry => {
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
