// Unix socket 安全检查参考 Paseo owner-ipc.ts，适配 TENON_HOME 并在取得监听权后打开数据库。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import { once } from "node:events";
import {
  chmodSync, lstatSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { pino } from "pino";
import { Core } from "../core/core.js";
import { loadDevice, paths, privateDirectory, readProjects } from "../paths.js";
import type { RuntimeDriver } from "../runtime/driver.js";
import { RuntimeRegistry } from "../runtime/registry.js";
import { Store } from "../storage/store.js";
import { encode } from "../wire.js";
import { serveConnection } from "./connection.js";
import { readFrames } from "./frames.js";
import { PeerManager } from "../peers/manager.js";
import { startLan, type LanBind } from "./lan-server.js";

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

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

export async function startDaemon(options: { home?: string; drivers?: RuntimeDriver[]; lanBind?: LanBind; builtins?: string } = {}) {
  const files = paths(options.home);
  const logger = pino({ name: "tenon-daemon" }, process.stderr);
  privateDirectory(files.run);
  await removeStaleSocket(files.socket);
  const clients = new Set<Socket>();
  let ready = false;
  let core: Core;
  let peers: PeerManager;
  let lan: Awaited<ReturnType<typeof startLan>> | undefined;
  const server = createServer(socket => {
    if (!ready || !lan) return socket.destroy();
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", err => logger.debug({ err }, "Client disconnected"));
    const handler = serveConnection({
      output: socket, send: message => socket.write(encode(message)),
    }, core, logger, peers, { setLan: lan.setLan, stop });
    readFrames(socket, handler.receive, handler.invalid);
  });
  server.listen(files.socket);
  await once(server, "listening");

  let store: Store | undefined;
  try {
    chmodSync(files.socket, 0o600);
    // 拿到监听权后才清理上次异常退出留下的工作目录和索引。
    rmSync(files.assist, { recursive: true, force: true });
    const device = loadDevice(files.root);
    const registry = new RuntimeRegistry(device.id);
    for (const driver of options.drivers ?? []) registry.register(driver);
    peers = new PeerManager(files, device);
    privateDirectory(files.data);
    store = new Store(files.database);
    core = new Core(store, () => readProjects(files.config, device.id), registry, logger, files.config, peers, options.builtins);
    const previous = lstatSync(files.pid, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isFile()) throw new Error("Unsafe daemon PID file");
      unlinkSync(files.pid);
    }
    lan = await startLan(peers, core, logger, options.lanBind);
    // 第二行是版本，桌面端据此判断要不要换成安装包里的 daemon。
    writeFileSync(files.pid, `${process.pid}\n${version}\n`, { mode: 0o600, flag: "wx" });
    peers.start();
    core.plugins.start();
    ready = true;
  } catch (err) {
    server.close();
    await lan?.close();
    store?.close();
    throw err;
  }

  logger.info({ socket: files.socket }, "Daemon listening");

  async function close() {
    ready = false;
    peers.close();
    for (const socket of clients) socket.destroy();
    try {
      await lan?.close();
      await core.close();
      rmSync(files.assist, { recursive: true, force: true });
    } finally {
      store?.close();
      unlinkSync(files.pid);
      server.close();
      await once(server, "close");
    }
  }
  let closed: Promise<void> | undefined;
  const shutdown = () => closed ??= close();
  function stop() {
    void shutdown().catch(err => {
      logger.error({ err }, "Shutdown failed");
      process.exitCode = 1;
    });
  }
  return { peers, close: shutdown };
}
