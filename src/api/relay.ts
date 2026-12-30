import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { RelayControlMessage, RelayStatus, RelayTier, SetRelay } from "@tenonade/protocol";
import { MAX_FRAME_BYTES, normalizeRelayUrl, protectedRecordByteLength } from "@tenonade/protocol/connection";
import { fail } from "../core/errors.js";
import WebSocket from "ws";
import type { Logs } from "../logging/index.js";
import type { PeerManager } from "../peers/manager.js";
import type { MessageSocket } from "./lan-server.js";

// 接入规则见 relay 仓库的 docs/protocol.md。
const relayProtocol = "tenon-relay.v1";
/** 收到这些关闭码后重连也不会成功，或者会和另一个进程互相挤掉。 */
const stopReasons: Record<number, RelayStatus["reason"]> = {
  4401: "unauthorized", 4403: "routeDenied", 4406: "unsupportedVersion", 4409: "replaced",
};

type Serve = (ws: MessageSocket, channel: RelayTier | "signal") => void;
type Target = { url: string; token?: string; ordinary: boolean; route: { id: string; secret: string }; saveIssued?(token: string): void };

/** 与 /host 同一个受信来源。任何重定向都不得带走路由密钥。 */
async function enroll(url: string, secret: string, claim = "", signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(5000);
  const response = await fetch(url.replace(/^ws/, "http") + "/enroll", {
    method: "POST", redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: { Authorization: `Tenon-Relay claim="${claim}", secret="${secret}"` },
  });
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const token = await response.text();
  if (/^[A-Za-z0-9_-]{32}$/.test(token)) return token;
}

function connectionIdOf(message: any): string | undefined {
  const id = message?.type === "incoming" ? message.connectionId : undefined;
  return typeof id === "string" && /^[A-Za-z0-9_-]{43}$/.test(id) ? id : undefined;
}

/** 保持一条控制连接，每个客户端再开一条数据连接。 */
function connect({ url, token, route, ordinary, saveIssued }: Target, serve: Serve, onPublicAddress: (address: string) => void, { logger }: Logs) {
  const sockets = new Set<WebSocket>();
  const closing = new AbortController();
  const status: Omit<RelayStatus, "type" | "enabled"> = { state: "connecting" };

  function open(path: string, id: string, headers?: Record<string, string>) {
    const ws = new WebSocket(url + path, [relayProtocol, id], {
      headers, handshakeTimeout: 10_000, perMessageDeflate: false, maxPayload: protectedRecordByteLength(MAX_FRAME_BYTES),
    });
    sockets.add(ws);
    ws.on("error", err => logger.warn({ err }, "Relay connection failed"));
    ws.once("close", () => sockets.delete(ws));
    return ws;
  }

  function answer(connectionId: string, channel: RelayTier | "signal") {
    const ws = open("/data", connectionId);
    // 首包可能紧跟着到达，必须在 open 回调里同步接上。
    ws.once("open", () => {
      logger.info("Relay client connected");
      serve(ws, channel);
    });
    ws.once("close", code => logger.info({ code }, "Relay client disconnected"));
  }

  /** 登记并等到断开，返回关闭码。 */
  function register(online: () => void) {
    const ws = open("/host", route.id, {
      Authorization: `Tenon-Relay token="${token ?? ""}", secret="${route.secret}"`,
      "X-Tenon-Relay-Service": "1",
    });
    let limited = false;
    let silence: NodeJS.Timeout | undefined;
    ws.on("unexpected-response", (_, { statusCode }) => {
      limited = statusCode === 429;
      logger.warn({ httpStatus: statusCode }, "Relay refused the connection");
      ws.terminate();
    });
    ws.once("open", () => {
      silence = setTimeout(() => ws.terminate(), 75_000);
    });
    ws.on("ping", () => silence?.refresh());
    ws.on("message", data => {
      // 关闭后可能还有已收到的消息，不能把旧 relay 的地址留给新 relay。
      if (closing.signal.aborted) return;
      let message: RelayControlMessage;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (message?.type === "registered") {
        if (message.tier === "ordinary" || message.tier === "full") {
          status.tier = token && message.tier === "full" && message.keyStatus === "valid" ? "full" : "ordinary";
          status.keyStatus = ["valid","invalid","disabled","exhausted"].includes(message.keyStatus ?? "") ? message.keyStatus : undefined;
          status.remainingBytes = Number.isSafeInteger(message.remainingBytes) && message.remainingBytes! >= 0 ? message.remainingBytes : undefined;
          status.renewsAt = Number.isSafeInteger(message.renewsAt) && message.renewsAt! >= 0 ? message.renewsAt : undefined;
        } else if (!token) {
          ws.close(4406, "ordinary relay unavailable");
          return;
        }
        if (status.state !== "online") online();
      }
      if (message?.type === "publicAddress" && typeof message.address === "string" && isIPv4(message.address)) onPublicAddress(message.address);
      const connectionId = connectionIdOf(message);
      if (connectionId && message.type === "incoming") {
        // 旧实例只有带令牌的完整中转；新版以当前主机实际登记结果为上限。
        const kind = message.channel;
        if (kind === "signal") answer(connectionId, "signal");
        else if (kind === "ordinary" || !token || status.tier === "ordinary") answer(connectionId, "ordinary");
        else if (kind === "full" || !status.tier) answer(connectionId, "full");
      }
    });
    return new Promise<{ code: number; limited: boolean }>(resolve => ws.once("close", code => {
      clearTimeout(silence);
      resolve({ code, limited });
    }));
  }

  async function run() {
    let backoff = 1000;
    while (!closing.signal.aborted) {
      if (!token && saveIssued) {
        try {
          const issued = await enroll(url, route.secret, "", closing.signal);
          if (issued && !closing.signal.aborted) {
            saveIssued(issued);
            token = issued;
          }
        } catch {
          if (!closing.signal.aborted) logger.warn("Relay enrollment failed, using basic relay");
        }
        if (closing.signal.aborted) return;
      }
      const { code, limited } = await register(() => {
        status.state = "online";
        backoff = 1000;
        logger.info("Relay connected");
      });
      if (closing.signal.aborted) return;
      status.reason = stopReasons[code];
      status.state = status.reason ? "stopped" : "connecting";
      logger.warn({ code, state: status.state }, "Relay disconnected");
      if (status.reason) return;
      const wait = limited ? 60_000 : Math.round(backoff * (0.8 + Math.random() * 0.2));
      backoff = Math.min(30_000, backoff * 2);
      await delay(wait, undefined, { signal: closing.signal }).catch(() => {});
    }
  }

  if (token || ordinary) void run();
  else {
    Object.assign(status, { state: "stopped", reason: "unauthorized" });
    logger.warn("Relay access token missing");
  }

  return {
    status,
    async close() {
      closing.abort();
      await Promise.all([...sockets].map(ws => new Promise(resolve => {
        ws.once("close", resolve);
        ws.terminate();
      })));
    },
  };
}

export function startRelay(peers: PeerManager, serve: Serve, logs: Logs) {
  const access = peers.lan;
  let link: ReturnType<typeof connect> | undefined;

  function open() {
    const { enabled, url } = access.relay;
    link = undefined;
    if (!enabled) return;
    try {
      const saveIssued = access.relay.autoIssue ? (accessToken: string) => {
        access.configureRelay({ type: "SetRelay", enabled: true, full: true, url, accessToken });
      } : undefined;
      link = connect({ url: url!, ordinary: access.relay.full === false, token: access.relayToken, route: access.route, saveIssued }, serve, address => {
        access.stunAddress = address;
        peers.emit("routes");
      }, logs);
    } catch (err) {
      // 密钥文件损坏只影响 relay，不能让 daemon 启动失败。
      logs.logger.error({ err }, "Relay disabled: cannot read its key files");
      link = { status: { state: "stopped", reason: "routeDenied" }, close: async () => {} };
    }
  }
  const status = (): RelayStatus => ({ type: "RelayStatus", ...access.relay, ...link?.status });

  open();
  return {
    status,
    async set(command: SetRelay) {
      const before = access.relay;
      if (command.claimCode) {
        if (!command.enabled || !command.url || command.full !== undefined || command.autoIssue !== undefined || command.accessToken !== undefined) {
          fail("InvalidArguments", "Specify only the relay URL and claim code");
        }
        let url: string;
        try { url = normalizeRelayUrl(command.url); }
        catch { fail("InvalidArguments", "Invalid relay address"); }
        const token = await enroll(url, access.routeFor(url).secret, command.claimCode).catch(() => undefined);
        if (!token) fail("RelayTokenRequired", "Relay unavailable or claim expired or already used");
        if (before !== access.relay) fail("InvalidArguments", "Relay configuration changed");
        command = { type: "SetRelay", enabled: true, url, accessToken: token, full: true };
      }
      const { url, full, autoIssue } = before;
      access.configureRelay(command);
      // 断开旧连接前先发出，经 relay 连接的设备才知道换到哪里。
      peers.emit("routes");
      // 未领到密钥时显式保存“自动领取”会重新登记。已领到的沿用原密钥和连接。
      const retry = command.autoIssue && access.relay.autoIssue && link?.status.state === "online";
      if (link && !retry && link.status.state !== "stopped" && command.enabled && access.relay.url === url && full === access.relay.full &&
        autoIssue === access.relay.autoIssue && command.accessToken === undefined) return status();
      void link?.close();
      open();
      return status();
    },
    close: () => link?.close(),
  };
}
