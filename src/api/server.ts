// Unix socket 安全检查参考 Paseo owner-ipc.ts，适配 TENON_HOME 并在取得监听权后打开数据库。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import { once } from "node:events";
import {
  chmodSync, lstatSync, mkdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { pino } from "pino";
import { Core } from "../core/core.js";
import { device, paths, readProjects } from "../paths.js";
import type { RuntimeDriver } from "../runtime/driver.js";
import { RuntimeRegistry } from "../runtime/registry.js";
import { Store } from "../storage/store.js";
import { serveConnection } from "./connection.js";

function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error(`Unsafe directory: ${path}`);
  chmodSync(path, 0o700);
}

async function removeStaleSocket(path: string) {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return;
  if (!before.isSocket()) throw new Error(`Refusing to replace non-socket: ${path}`);
  const probe = connect(path);
  try {
    await once(probe, "connect");
    throw new Error("Daemon already running");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw err;
  } finally {
    probe.destroy();
  }
  const after = lstatSync(path);
  if (before.ino !== after.ino || before.dev !== after.dev) throw new Error("Socket changed during startup");
  unlinkSync(path);
}

export async function startDaemon(options: { home?: string; drivers?: RuntimeDriver[] } = {}) {
  const files = paths(options.home);
  const projects = readProjects(files.config);
  const registry = new RuntimeRegistry(device.id);
  for (const driver of options.drivers ?? []) registry.register(driver);
  const logger = pino({ name: "tenon-daemon" }, process.stderr);
  privateDirectory(files.run);
  await removeStaleSocket(files.socket);
  const clients = new Set<Socket>();
  const server = createServer();
  server.listen(files.socket);
  await once(server, "listening");

  let store: Store | undefined;
  let core: Core;
  try {
    chmodSync(files.socket, 0o600);
    privateDirectory(files.data);
    store = new Store(files.database);
    core = new Core(store, projects, registry, logger);
    const previous = lstatSync(files.pid, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isFile()) throw new Error("Unsafe daemon PID file");
      unlinkSync(files.pid);
    }
    writeFileSync(files.pid, String(process.pid), { mode: 0o600, flag: "wx" });
  } catch (err) {
    server.close();
    store?.close();
    throw err;
  }

  let closing = false;
  server.on("connection", socket => {
    if (closing) return socket.destroy();
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    serveConnection(socket, core, logger);
  });
  logger.info({ socket: files.socket }, "Daemon listening");

  async function close() {
    closing = true;
    for (const socket of clients) socket.destroy();
    try {
      await core.close();
    } finally {
      store?.close();
      unlinkSync(files.pid);
      server.close();
      await once(server, "close");
    }
  }
  let closed: Promise<void> | undefined;
  return { close: () => closed ??= close() };
}
