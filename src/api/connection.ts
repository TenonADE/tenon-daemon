import {
  negotiatePeerFeatures, negotiateVersion, PROTOCOL_VERSIONS, supportsRemoteDelegation,
  type CommandResult, type Message, type PeerTarget, type Request,
} from "@tenonade/protocol";
import type { Logger } from "pino";
import type { Core } from "../core/core.js";
import { fail, isFrameTooLarge, RequestError } from "../core/errors.js";
import { device } from "../paths.js";
import type { FrameSink } from "./frames.js";
import type { LanCaller } from "./lan-access.js";
import { peerCommand, peerFeatures, remoteIntent, requireFeatures } from "../peers/features.js";
import type { PeerManager } from "../peers/manager.js";
import { Subscriptions } from "./subscriptions.js";
import { authorizeMcp, bindMcp } from "./mcp-access.js";

export function serveConnection(sink: FrameSink, core: Core, logger: Logger, peers: PeerManager, caller?: LanCaller) {
  const local = !caller;
  const { lan } = peers;
  let features = negotiatePeerFeatures();
  const { output, send } = sink;
  const streams = new Subscriptions(sink, core.store);
  const requests = new Map<string, AbortController>();
  let ready = false;
  let mcp: ReturnType<typeof bindMcp> | undefined;

  const pending = new Map<string, PeerTarget>();
  let scheduled = false;
  function flushPeers() {
    scheduled = false;
    if (!output.writable) return;
    try {
      for (const [id, peer] of pending) {
        if (output.writableNeedDrain) return;
        pending.delete(id);
        if (!send({ type: "PeerUpdated", peer })) return;
      }
    } catch {
      output.destroy();
    }
  }
  function changed(peer: PeerTarget) {
    pending.set(peer.peerId, peer);
    if (scheduled || output.writableNeedDrain) return;
    scheduled = true;
    setImmediate(flushPeers);
  }
  function watchPeers(enabled: boolean) {
    peers.off("update", changed);
    pending.clear();
    if (enabled) peers.on("update", changed);
  }
  output.on("drain", flushPeers);
  output.once("close", () => {
    watchPeers(false);
    for (const controller of requests.values()) controller.abort();
  });

  function reject(reason: string) {
    send({ type: "Reject", versions: PROTOCOL_VERSIONS, reason });
    output.end();
  }

  async function route(request: Request, signal: AbortSignal): Promise<CommandResult> {
    const { command } = request;
    if (caller && "sourcePeerId" in caller) {
      const { sourcePeerId } = caller;
      const access = lan.authorize(sourcePeerId, command, "projectId" in command ? command.projectId : undefined);
      if (!peers.handleRequest) fail("PeerUnsupported", "Remote handler unavailable");
      return peers.handleRequest({ sourcePeerId, access }, request, signal, sink);
    }
    if (mcp) {
      const result = authorizeMcp(core, mcp, command);
      if (result) return result;
    }
    if (peerCommand(command)) fail("PermissionDenied", "Requires an authenticated daemon");
    requireFeatures(command, features, device.id);
    if (remoteIntent(command, device.id) || command.type === "ListDelegationTargets") {
      // 远端意图不能落入只处理本机的 Delegate。
      fail("PeerUnsupported", "Remote delegation unavailable");
    }
    switch (command.type) {
      case "BindDelegationPeer":
        if (!caller) fail("Forbidden", "Requires a paired user");
        return lan.bind(caller.clientId, command);
      case "GetPeerIdentity": case "PairPeer": case "RegisterPeerTarget": case "ListPeers":
      case "SetPeerEnabled": case "GetPeerGrant": case "SetPeerGrant": case "ForgetPeer":
        if (!local || mcp) fail("Forbidden", "Requires the local Unix socket");
        switch (command.type) {
          case "GetPeerIdentity": return lan.identity;
          case "PairPeer": return peers.pair(command.link, signal);
          case "RegisterPeerTarget": return peers.register(command);
          case "ListPeers":
            if (command.subscribe !== undefined) watchPeers(command.subscribe);
            return { type: "PeerList", peers: peers.list() };
          case "SetPeerEnabled": return peers.enable(command.peerId, command.enabled);
          case "GetPeerGrant": return lan.grant(command.peerId);
          case "SetPeerGrant": return lan.setGrant(command);
          case "ForgetPeer":
            peers.forget(command.peerId);
            return { type: "Ok" };
        }
      case "GetLanStatus":
      case "CreatePairingOffer":
      case "ListTrustedClients":
      case "RevokeTrustedClient":
        // 只有 Unix socket 入口持有管理权限。邀请不进入业务回执或事件日志。
        if (!local) fail("Forbidden", "Requires the local Unix socket");
        return lan.request(command);
      case "ListRuntimes":
        if (command.subscribe !== undefined) streams.watchRuntimes(core.registry, command.subscribe);
        return core.request(request, signal);
      case "Subscribe": return streams.start(command);
      case "Unsubscribe":
        streams.end(command.streamId);
        return { type: "Ok" };
      default: return core.request(request, signal);
    }
  }

  async function handle(request: Request) {
    const { requestId } = request;
    if (requests.has(requestId)) {
      // 同一连接在收到响应前不能复用关联 ID。
      output.destroy();
      return;
    }
    const controller = new AbortController();
    requests.set(requestId, controller);
    try {
      const result = await route(request, controller.signal);
      if (!output.writable) return;
      send({ type: "Response", requestId, result });
    } catch (err) {
      if (!output.writable) return;
      if (!(err instanceof RequestError)) logger.error({ err, requestId }, "Request failed");
      const error = err instanceof RequestError ? err.detail : {
        type: "CommandError" as const, code: "InternalError", message: "Request failed",
      };
      try {
        send({ type: "Error", requestId, error });
      } catch (cause) {
        if (!isFrameTooLarge(cause)) throw cause;
        send({ type: "Error", requestId, error: { type: "CommandError", code: "FrameTooLarge", message: "Error exceeds 1 MiB" } });
      }
    } finally {
      requests.delete(requestId);
    }
  }

  function receive(message: Message | undefined) {
    if (!output.writable) return;
    if (!ready) {
      if (message?.type !== "Hello") return reject("expected-hello");
      const version = negotiateVersion(PROTOCOL_VERSIONS, message.versions);
      if (version === null) return reject("no-common-version");
      if (message.mcp) {
        if (!local) return reject("mcp-requires-local-socket");
        try {
          mcp = bindMcp(core, message.mcp);
        } catch {
          return reject("invalid-mcp-session");
        }
      }
      features = negotiatePeerFeatures(peerFeatures, message.features);
      if (caller && "sourcePeerId" in caller) {
        if (!supportsRemoteDelegation(features)) return reject("PeerUnsupported");
        if (!lan.grant(caller.sourcePeerId).enabled) return reject("RemoteDelegationDisabled");
      }
      send({ type: "Welcome", version, versions: PROTOCOL_VERSIONS, device, features });
      ready = true;
      return;
    }
    if (!message) return;
    switch (message.type) {
      case "Request":
        void handle(message).catch(() => output.destroy());
        break;
      case "Cancel":
        requests.get(message.requestId)?.abort();
        break;
      case "Credit":
        streams.credit(message);
        break;
      default: output.destroy();
    }
  }
  return { receive, invalid: () => ready ? output.destroy() : reject("invalid-hello") };
}
