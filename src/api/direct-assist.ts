import { isIPv4 } from "node:net";
import type { DirectAssistStatus, DirectChannelAnswer, HostAssist } from "@tenonade/protocol";
import { SecureChannel } from "@tenonade/protocol/connection";
import WebSocket from "ws";
import type { PeerManager } from "../peers/manager.js";
import { encodeFrame } from "../wire.js";
import { decodeFrame } from "./frames.js";
import { routeIdOf } from "./lan-access.js";

export type AssistEndpoint = { url: string; stunAddress?: string };
type Open = (clientId: string, offer: string, signal: AbortSignal, endpoint: AssistEndpoint) => Promise<DirectChannelAnswer>;
const official = "wss://relay.tenon.fans";

/** 一个配对一条待命信令连接，不接受邀请和业务消息。交换完成后重新登记，已建的直连不依赖信令。 */
function register(peers: PeerManager, clientId: string, secret: string, open: Open, url: string) {
  const { lan } = peers;
  const route: HostAssist = { routeId: routeIdOf(Buffer.from(secret, "base64url")) };
  const lifetime = new AbortController();
  let state: NonNullable<DirectAssistStatus["state"]> = "connecting";
  let active: WebSocket | undefined;
  let retry: NodeJS.Timeout | undefined;
  let failures = 0;

  function connect() {
    const ws = new WebSocket(url + "/assist/host", ["tenon-assist.v1", route.routeId], {
      headers: { Authorization: 'Tenon-Assist secret="' + secret + '"' },
      handshakeTimeout: 10_000, perMessageDeflate: false, maxPayload: 32 * 1024,
    });
    active = ws;
    const pending = new AbortController();
    let registered = false;
    let answered = false;
    let started = false;
    let offered = false;
    let limited = false;
    // 登记或首包后都不能无限等待。空闲期间官方服务须定时发 ping。
    let deadline = setTimeout(() => ws.terminate(), 12_000);
    function expire(ms: number) {
      clearTimeout(deadline);
      deadline = setTimeout(() => ws.terminate(), ms);
    }

    const channel = new SecureChannel({
      send: bytes => ws.send(bytes),
      onMessage(receive) {
        function message(data: Buffer, binary: boolean) {
          if (!registered) {
            if (binary) return ws.terminate();
            let info;
            try {
              info = JSON.parse(data.toString());
            } catch {
              return ws.terminate();
            }
            if (info?.type !== "registered") return ws.terminate();
            registered = true;
            state = "online";
            expire(75_000);
            const address = typeof info.stunAddress === "string" && isIPv4(info.stunAddress) ? info.stunAddress : undefined;
            if (address !== route.stunAddress) {
              route.stunAddress = address;
              peers.emit("routes");
            }
            return;
          }
          if (!binary || offered || lifetime.signal.aborted) return ws.terminate();
          started = true;
          expire(15_000);
          receive(data);
        }
        ws.on("message", message);
        return () => ws.off("message", message);
      },
    }, {
      role: "host", deviceId: lan.device.id, name: lan.device.name, staticSecretKey: lan.secretKey,
      isTrusted: peer => lan.matchesUser(peer, clientId),
      onReady() {},
      onError: () => ws.close(),
      onFrame(frame) {
        offered = true;
        const request = decodeFrame(frame);
        if (request?.type !== "Request" || request.command.type !== "OpenDirectChannel") return ws.terminate();
        const signal = AbortSignal.any([lifetime.signal, pending.signal]);
        void open(clientId, request.command.offer, signal, { url, stunAddress: route.stunAddress }).then(result => {
          if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
          channel.sendFrame(Buffer.from(encodeFrame({ type: "Response", requestId: request.requestId, result })));
          answered = true;
          ws.close();
        }).catch(() => ws.terminate());
      },
    });
    ws.on("unexpected-response", (_, response) => {
      limited = response.statusCode === 429;
      ws.terminate();
    });
    ws.on("error", () => ws.terminate());
    ws.on("ping", () => { if (registered && !started) deadline.refresh(); });
    ws.once("open", () => channel.start());
    ws.once("close", code => {
      clearTimeout(deadline);
      channel.close();
      if (!answered) pending.abort();
      if (lifetime.signal.aborted) return;
      state = answered ? "connecting" : "unavailable";
      if (code === 4409) return; // 被另一实例接替，不反复抢占。
      if (answered || registered) failures = 0;
      const wait = limited ? 60_000 : answered ? 0 : Math.min(60_000, 2000 * 2 ** failures++);
      retry = setTimeout(connect, wait);
    });
  }
  connect();
  return {
    route,
    get state() { return state; },
    close() {
      clearTimeout(retry);
      lifetime.abort();
      active?.terminate();
    },
  };
}

export function startAssist(peers: PeerManager, open: Open, url = official) {
  const { lan } = peers;
  const links = new Map<string, ReturnType<typeof register>>();
  let stopped = false;
  let failed = false;
  function restore() {
    if (lan.directAssist) {
      for (const { clientId, secret } of lan.assistPairs()) {
        links.set(clientId, register(peers, clientId, secret, open, url));
      }
    }
  }
  function remove(clientId: string) {
    links.get(clientId)?.close();
    links.delete(clientId);
  }
  function disconnect() {
    for (const id of links.keys()) remove(id);
  }
  function status(): DirectAssistStatus {
    if (!lan.directAssist) return { type: "DirectAssistStatus", enabled: false };
    const states = [...links.values()].map(link => link.state);
    const state = failed || states.includes("unavailable") ? "unavailable" : !states.length ? "waiting"
      : states.includes("connecting") ? "connecting" : "online";
    return { type: "DirectAssistStatus", enabled: true, state };
  }
  restore();
  return {
    status,
    remove,
    set(enabled: boolean) {
      if (enabled === lan.directAssist) return status();
      lan.configureAssist(enabled);
      failed = false;
      if (enabled) restore();
      peers.emit("routes");
      if (!enabled) disconnect();
      return status();
    },
    route(clientId: string) {
      if (stopped || !lan.directAssist) return;
      let link = links.get(clientId);
      if (!link) {
        try {
          const secret = lan.assistSecret(clientId);
          if (!secret) return;
          link = register(peers, clientId, secret, open, url);
          links.set(clientId, link);
          failed = false;
        } catch {
          // 密钥无法保存时保留原来的连接，下次检查路由时再试。
          failed = true;
          return;
        }
      }
      return link.route;
    },
    close() {
      stopped = true;
      disconnect();
    },
  };
}
