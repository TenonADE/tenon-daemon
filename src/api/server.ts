// Unix socket 安全检查参考 Paseo owner-ipc.ts，适配 TENON_HOME 并在取得监听权后打开数据库。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import { once } from "node:events";
import {
  chmodSync, lstatSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join, relative } from "node:path";
import type { DaemonInfo } from "@tenonade/protocol";
import { protectPipe } from "../windows.js";
import { logging, Logs } from "../logging/index.js";
import { Core } from "../core/core.js";
import { defaultHome, loadDevice, paths, privateDirectory, readFavoriteModels, readProjects } from "../paths.js";
import type { RuntimeDriver } from "../runtime/driver.js";
import { RuntimeRegistry } from "../runtime/registry.js";
import { guardDatabase } from "../storage/backup.js";
import { Store } from "../storage/store.js";
import { packageRoot, version } from "../version.js";
import { Updates } from "../update/index.js";
import { encode } from "../wire.js";
import { serveConnection } from "./connection.js";
import { readFrames } from "./frames.js";
import { PeerManager } from "../peers/manager.js";
import { startDirect } from "./direct.js";
import { accept, startLan, type LanBind, type MessageSocket } from "./lan-server.js";
import { startRelay } from "./relay.js";

/** 按安装目录区分完整 App 和独立服务，其他位置（如源码运行）不报安装方式。 */
function daemonInfo(home: string): DaemonInfo {
  // Node 加载模块时已解开 runtime/current 等软链，数据目录也要取真实路径再比较。
  const path = relative(realpathSync(home), realpathSync(packageRoot));
  const runtime = join("runtime", version);
  if (process.platform === "win32") return { version };
  if (path === join(runtime, "Contents/Resources/daemon")) return { version, install: "app" };
  if (path === join(runtime, "daemon")) return { version, install: "standalone" };
  return { version };
}

// 更新程序最多等新版 35 秒，连续运行一分钟后不会再换回旧版。
const confirmDelay = 60_000;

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

type Options = { home?: string; drivers?: RuntimeDriver[]; lanBind?: LanBind; assistUrl?: string; builtins?: string };

export async function startDaemon(options: Options = {}) {
  const logs = await new Logs(options.home ?? defaultHome()).start();
  logs.logger.info({ version }, "Daemon starting");
  try {
    return await logging.run(logs, () => listen(options, logs));
  } catch (err) {
    await logs.startupFailed(err);
    throw err;
  }
}

async function listen(options: Options, logs: Logs) {
  const { logger } = logs;
  logs.phase = "socket";
  const files = paths(options.home);
  privateDirectory(files.run);
  if (process.platform !== "win32") await removeStaleSocket(files.socket);
  const clients = new Set<Socket>();
  let ready = false;
  let updates: Updates;
  let core: Core;
  let peers: PeerManager;
  let lan: Awaited<ReturnType<typeof startLan>> | undefined;
  let relay: ReturnType<typeof startRelay> | undefined;
  let direct!: ReturnType<typeof startDirect>;
  const server = createServer(socket => {
    if (!ready || !lan || !relay) return socket.destroy();
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", err => logger.debug({ err }, "Client disconnected"));
    const handler = serveConnection({
      output: socket, send: message => socket.write(encode(message)),
    }, core, logs, peers, updates, { setLan: lan.setLan, relay, direct, stop });
    readFrames(socket, handler.receive, handler.invalid);
  });
  server.listen(files.socket);
  await once(server, "listening");

  let store: Store | undefined;
  let confirming: NodeJS.Timeout | undefined;
  try {
    if (process.platform === "win32") protectPipe(files.socket);
    else chmodSync(files.socket, 0o600);
    // 拿到监听权后才清理上次异常退出留下的工作目录和索引。
    rmSync(files.assist, { recursive: true, force: true });
    logs.phase = "device";
    const device = loadDevice(files.root);
    logs.phase = "peers";
    peers = new PeerManager(files, device);
    peers.on("update", ({ deviceId, state, outboundEnabled, access }) =>
      logger.info({ deviceId, state, outboundEnabled, access }, "Peer changed"));
    logs.phase = "database";
    privateDirectory(files.data);
    const confirm = guardDatabase(files.database, version);
    store = new Store(files.database);
    const registry = new RuntimeRegistry(device.id, store, readFavoriteModels(files.config));
    for (const driver of options.drivers ?? []) registry.register(driver);
    logs.phase = "core";
    core = new Core(store, () => readProjects(files.config, device.id), registry, logger, files.config, peers, options.builtins);
    updates = new Updates(files.root, daemonInfo(files.root), () => core.busy, logger);
    logs.phase = "pid";
    const previous = lstatSync(files.pid, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isFile()) throw new Error("Unsafe daemon PID file");
      unlinkSync(files.pid);
    }
    logs.phase = "lan";
    const serve = (ws: MessageSocket, privateNetwork: boolean) => accept(ws, peers, core, logs, updates, direct, { privateNetwork });
    direct = startDirect(peers, (ws, user, key) => accept(ws, peers, core, logs, updates, direct, { user, pinnedKey: key }), logs, options.assistUrl);
    lan = await startLan(peers, serve, logs, options.lanBind);
    logs.phase = "relay";
    relay = startRelay(peers, (ws, kind) => accept(ws, peers, core, logs, updates, direct, { path: kind }), logs);
    // 第二行是版本，桌面端据此判断要不要换成安装包里的 daemon。
    logs.phase = "pid";
    writeFileSync(files.pid, `${process.pid}\n${version}\n`, { mode: 0o600, flag: "wx" });
    logs.phase = "services";
    peers.start();
    core.plugins.start();
    ready = true;
    confirming = setTimeout(confirm, confirmDelay).unref();
    void updates.status().catch(err => logger.error({ err }, "Could not check the last update"));
  } catch (err) {
    server.close();
    direct?.close();
    await relay?.close();
    await lan?.close();
    store?.close();
    throw err;
  }

  logger.info({ socket: files.socket }, "Daemon listening");

  async function close() {
    ready = false;
    clearTimeout(confirming);
    peers.close();
    for (const socket of clients) socket.destroy();
    try {
      direct.close();
      await relay?.close();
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
  const shutdown = () => closed ??= logging.run(logs, async () => {
    logger.info("Daemon stopping");
    try {
      await close();
      logger.info("Daemon stopped");
    } catch (err) {
      logger.error({ err }, "Shutdown failed");
      throw err;
    } finally {
      await logs.close();
    }
  });
  function stop() {
    void shutdown().catch(() => {
      process.exitCode = 1;
    });
  }
  return { peers, close: shutdown };
}
