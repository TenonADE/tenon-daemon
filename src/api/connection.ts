import { setTimeout as delay } from "node:timers/promises";
import {
  isSharedCommand, negotiatePeerFeatures, negotiateVersion, PROTOCOL_VERSIONS, supportsRemoteDelegation,
  type ArtifactUpdated, type TodoUpdated, type RelayTier, type CommandResult, type Device, type LanStatus, type Message, type PeerTarget, type PluginContext, type RelayStatus, type Request, type SetLanEnabled, type SetRelay, type Partner,
} from "@tenonade/protocol";
import type { Logs } from "../logging/index.js";
import type { Core } from "../core/core.js";
import { checkCancelled, fail, isFrameTooLarge, RequestError } from "../core/errors.js";
import type { DirectChannels } from "./direct.js";
import type { FrameSink } from "./frames.js";
import { lanAddresses } from "./network.js";
import type { LanCaller } from "./lan-access.js";
import { pluginContext } from "../core/plugin-sessions.js";
import { inspect } from "../plugins/install.js";
import { ordinaryChannel, ordinaryItem } from "./ordinary.js";
import { imageReferences } from "../core/session-images.js";
import { resourceHistory } from "./resource-history.js";
import { childHistory } from "../core/child-history.js";
import { clientFeatures, peerCommand, peerFeatures, requireFeatures } from "../peers/features.js";
import type { PeerManager } from "../peers/manager.js";
import type { Updates } from "../update/index.js";
import { Subscriptions } from "./subscriptions.js";
import { authorizeMcp, bindMcp } from "./mcp-access.js";

// 要比客户端的 45 秒长，daemon 卡顿或电脑休眠后，先到期的连接已被客户端放弃。
const silenceLimit = 60_000;
// Node 没有网卡变化事件，只能定时检查。
const routesInterval = 30_000;

type Caller = Extract<LanCaller, { sourcePeerId: string }> | { clientId: string; direct: DirectChannels } | {
  direct: DirectChannels;
  setLan(command: SetLanEnabled): Promise<LanStatus>;
  relay: { status(): RelayStatus; set(command: SetRelay): Promise<RelayStatus> };
  stop(): void;
};

export function serveConnection(transport: FrameSink, core: Core, logs: Logs, peers: PeerManager, updates: Updates, caller: Caller, relayTier?: RelayTier) {
  const ordinary = relayTier === "ordinary" ? ordinaryChannel(core.store) : undefined;
  const local = "setLan" in caller;
  const { lan } = peers;
  let features = negotiatePeerFeatures();
  const { logger } = logs;
  const connectionId = logs.nextConnection();
  const { output } = transport;
  const send = (message: Message) => {
    if (!features.unifiedWorkbench || !features.resourceAccess) message = resourceHistory(message, features, core.deviceId);
    if (features.sessionImages) message = imageReferences(message);
    if (!mcp && !("sourcePeerId" in caller)) message = childHistory(message, core);
    if (ordinary) message = ordinary.message(message);
    logs.protocol("send", message, connectionId);
    return transport.send(message);
  };
  const sink = { send, output };
  const streams = new Subscriptions(sink, core.store);
  const requests = new Map<string, AbortController>();
  const closed = new AbortController();
  let ready = false;
  let silence: NodeJS.Timeout | undefined;
  let mcp: ReturnType<typeof bindMcp> | undefined;

  const contextOf = (command: Parameters<typeof pluginContext>[1]): PluginContext =>
    ({ ...pluginContext(core, command), computer: { name: lan.device.name, local } });

  const pending = new Map<string, PeerTarget>();
  let pendingDevice: Device | undefined;
  function deviceChanged(device: Device, sender: FrameSink) {
    pendingDevice = sender === sink ? undefined : device;
    if (pendingDevice) flushPeers();
  }
  const pendingResources = new Map<string, ArtifactUpdated | TodoUpdated>();
  function artifactChanged(update: ArtifactUpdated) {
    pendingResources.set("artifact:" + update.artifactId, update);
    flushPeers();
  }
  function todoChanged(update: TodoUpdated) {
    pendingResources.set("todo:" + update.todoId, update);
    flushPeers();
  }
  let pendingPartners: Partner[] | undefined;
  function partnersChanged(partners: Partner[]) {
    pendingPartners = partners;
    flushPeers();
  }
  const pendingDeleted = new Set<string>();
  function sessionsDeleted(sessionIds: string[]) {
    for (const id of sessionIds) pendingDeleted.add(id);
    if (pendingDeleted.size) flushPeers();
  }
  let scheduled = false;
  function flushPeers() {
    scheduled = false;
    if (!output.writable) return;
    try {
      if (output.writableNeedDrain) return;
      if (pendingDevice) {
        const device = pendingDevice;
        pendingDevice = undefined;
        if (!send({ type: "DeviceUpdated", device })) return;
      }
      for (const [id, update] of pendingResources) {
        pendingResources.delete(id);
        if (!send(update)) return;
      }
      if (pendingPartners) {
        const partners = pendingPartners;
        pendingPartners = undefined;
        if (!send({ type: "PartnersUpdated", partners })) return;
      }
      if (pendingDeleted.size) {
        const [first, ...rest] = pendingDeleted;
        pendingDeleted.clear();
        if (first && !send({ type: "SessionsDeleted", sessionIds: [first, ...rest] })) return;
      }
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
  let stopProjectIcons: (() => void) | undefined;
  let routesTimer: NodeJS.Timeout | undefined;
  let sentRoutes: string | undefined;
  async function refreshTailscale() {
    if (lan.config.enabled && await lan.refreshTailscale()) peers.emit("routes");
  }
  function checkRoutes() {
    sendRoutes();
    void refreshTailscale();
  }
  function sendRoutes() {
    if (!output.writable) return;
    try {
      const { routes } = lan;
      if (features.directAssist && features.directChannel && "clientId" in caller) {
        routes.assist = caller.direct.assist.route(caller.clientId);
      }
      const content = JSON.stringify([routes.addresses.toSorted(), routes.relay, routes.tailscaleAddress, routes.assist]);
      if (content === sentRoutes) return;
      sentRoutes = content;
      send(routes);
    } catch (err) {
      logger.error({ err, connectionId }, "Could not send host routes");
      output.destroy();
    }
  }
  output.on("drain", flushPeers);
  output.once("close", () => {
    logger.info({ connectionId, ready }, "Disconnected");
    clearTimeout(silence);
    watchPeers(false);
    stopProjectIcons?.();
    peers.off("device", deviceChanged);
    core.store.lists.off("artifacts", artifactChanged);
    core.store.lists.off("todos", todoChanged);
    core.store.lists.off("partners", partnersChanged);
    core.store.lists.off("deleted", sessionsDeleted);
    peers.off("routes", sendRoutes);
    clearInterval(routesTimer);
    closed.abort();
    for (const controller of requests.values()) controller.abort();
  });

  function reject(reason: string) {
    send({ type: "Reject", versions: PROTOCOL_VERSIONS, reason });
    output.end();
  }

  async function route(request: Request, signal: AbortSignal): Promise<CommandResult> {
    const { command } = request;
    ordinary?.restrict(command);
    if ("sourcePeerId" in caller) {
      const { sourcePeerId } = caller;
      requireFeatures(command, features, core.deviceId, true);
      if (command.type === "Unsubscribe") {
        streams.end(command.streamId);
        return { type: "Ok" };
      }
      lan.authorize(sourcePeerId, command);
      if (isSharedCommand(command) || command.type === "PeerReply") {
        return core.resources!.receive(sourcePeerId, sink, command, signal);
      }
      if (!peers.handleRequest) fail("PeerUnsupported", "Remote handler unavailable");
      return peers.handleRequest({ sourcePeerId, agentApproval: features.agentApproval, backgroundTasks: features.backgroundTasks }, request, signal, sink, streams);
    }
    // 会话工具可以请本机 daemon 列出总管负责的远端项目里的会话，由 authorizeMcp 限制范围。
    if (peerCommand(command) && !(mcp && (command.type === "ListPeerSessions" || command.type === "SendRemoteMessage"))) fail("PermissionDenied", "Requires an authenticated daemon");
    requireFeatures(command, features, core.deviceId);
    if (ordinary && command.type === "GetSnapshot" && command.limit) {
      return core.store.snapshotPage(command.sessionId, command.limit, command.before, ordinaryItem);
    }
    if (mcp) {
      const result = authorizeMcp(core, mcp, request, signal);
      if (result) return result;
    }
    switch (command.type) {
      case "UploadArtifactFile":
        core.plugins.requireWorkbench();
        core.uploads.append(undefined, closed.signal, command);
        return { type: "Ok" };
      case "ImportArtifact":
        core.plugins.requireWorkbench();
        return { type: "ArtifactPublished", artifact: await core.uploads.publish(undefined, closed.signal, command, signal) };
      case "InspectPlugin": case "InstallPlugin": case "SetPluginEnabled": case "RemovePlugin":
      case "ListPlugins": case "GetPluginView": case "InvokePluginAction":
      case "GetPluginAsset": case "OpenPluginPanel": case "PluginPanelMessage": case "ClosePluginPanel":
        const toggle = command.type === "SetPluginEnabled" && features.builtinPlugins &&
          core.plugins.list().some(p => p.builtin && p.manifest.id === command.pluginId);
        if (mcp || (!local && !toggle && ["InspectPlugin", "InstallPlugin", "SetPluginEnabled", "RemovePlugin"].includes(command.type))) {
          fail("Forbidden", "Requires the local Unix socket");
        }
        try {
          switch (command.type) {
            case "InspectPlugin": return await inspect(command.path, signal);
            case "InstallPlugin": return await core.plugins.install(command, signal);
            case "SetPluginEnabled": return await core.plugins.setEnabled(command);
            case "RemovePlugin":
              await core.plugins.remove(command.pluginId);
              return { type: "Ok" };
            case "ListPlugins":
              if (command.subscribe !== undefined) streams.watchPlugins(core.plugins, command.subscribe);
              return { type: "PluginList", plugins: core.plugins.list() };
            case "GetPluginView": return await streams.pluginView(core.plugins, command, () => contextOf(command), signal);
            case "InvokePluginAction": return await core.plugins.invoke(command, contextOf(command), signal);
            case "GetPluginAsset": return await core.plugins.asset(command);
            case "OpenPluginPanel": return await streams.openPanel(core.plugins, command, contextOf(command), signal);
            case "PluginPanelMessage":
              streams.sendPanel(command);
              return { type: "Ok" };
            case "ClosePluginPanel":
              streams.closePanel(command.streamId, "closed");
              return { type: "Ok" };
          }
        } catch (error) {
          checkCancelled(signal);
          if (error instanceof RequestError) throw error;
          fail("PluginError", (error as Error).message);
        }
      case "ReadDelegation": case "ReadReference":
      case "DecideAgentApproval":
      case "SubmitResult":
      case "CallPluginTool": fail("PermissionDenied", "Requires an MCP connection");
      case "BindDelegationPeer":
        if (local) fail("Forbidden", "Requires a paired user");
        return lan.bind(caller.clientId, command);
      case "OpenDirectChannel":
        if (local) fail("Forbidden", "Requires a paired user");
        return caller.direct.open(caller.clientId, command.offer, output, signal);
      case "GetRemoteExecution": case "SetRemoteExecution":
      case "GetPeerIdentity": case "PairPeer": case "RegisterPeerTarget": case "ListPeers":
      case "SetPeerEnabled": case "GetPeerGrant": case "SetPeerGrant": case "ForgetPeer":
        if (!local || mcp) fail("Forbidden", "Requires the local Unix socket");
        switch (command.type) {
          case "GetRemoteExecution": case "SetRemoteExecution": {
            const { peerId, runtimeId } = command;
            if (command.type === "SetRemoteExecution") {
              if (command.enabled) await core.runs.target({ peerId }, runtimeId, signal);
              core.store.setRemoteExecution(peerId, runtimeId, command.enabled);
            }
            return { type: "RemoteExecution", peerId, runtimeId, enabled: core.store.remoteExecution(peerId, runtimeId) };
          }
          case "GetPeerIdentity": return lan.identity;
          case "PairPeer": return peers.pair(command.link, signal);
          case "RegisterPeerTarget": return peers.register(command, features.peerRelay);
          case "ListPeers":
            if (command.subscribe !== undefined) watchPeers(command.subscribe);
            return { type: "PeerList", peers: peers.list() };
          case "SetPeerEnabled": return peers.enable(command.peerId, command.enabled);
          case "GetPeerGrant": return lan.grant(command.peerId);
          case "SetPeerGrant": {
            const grant = lan.setGrant(command);
            core.hosted?.recheck(command.peerId);
            core.remote?.recheck(command.peerId);
            return grant;
          }
          case "ForgetPeer":
            peers.forget(command.peerId);
            core.store.forgetRemoteExecution(command.peerId);
            return { type: "Ok" };
        }
      // 委派连接和 MCP 协商不到 remoteUpdate，已在前面拒绝。
      case "GetUpdateStatus": return updates.status(command.updateId);
      case "StartUpdate": return updates.start(command);
      case "ReadLogs": return logs.read();
      case "GetLogStatus": return logs.status();
      case "SetTestLogging": return logs.status(command.enabled);
      case "ClearLogs": return logs.status("clear");
      case "GetDaemonStatus":
      case "StopDaemon":
      case "SetLanEnabled":
      case "GetLanStatus":
      case "GetDirectAssist":
      case "SetDirectAssist":
      case "GetRelayStatus":
      case "SetRelay":
      case "ExportRelayKey":
      case "CreatePairingOffer":
      case "ListTrustedClients":
      case "RevokeTrustedClient":
        // 只有本机用户连接持有管理权限。邀请不进入业务回执或事件日志。
        if (!local || mcp) fail("Forbidden", "Requires a local user connection");
        if (command.type === "GetDaemonStatus") return { type: "DaemonStatus", busy: core.busy };
        if (command.type === "StopDaemon") {
          // 判断和停止之间不能有异步间隙，否则会打断刚进来的任务。
          if (command.forcePid !== undefined) {
            if (process.platform !== "win32" || command.forcePid !== process.pid) fail("InvalidArguments", "Unexpected daemon PID");
          } else if (core.busy) fail("DaemonBusy", "Tasks are still running");
          caller.stop();
          return { type: "Ok" };
        }
        if (command.type === "SetLanEnabled" || command.type === "GetLanStatus") {
          if (command.type === "SetLanEnabled") await caller.setLan(command);
          await refreshTailscale();
          return lan.request({ type: "GetLanStatus" });
        }
        if (command.type === "GetDirectAssist") return caller.direct.assist.status();
        if (command.type === "SetDirectAssist") return caller.direct.assist.set(command.enabled);
        if (command.type === "GetRelayStatus") return caller.relay.status();
        if (command.type === "ExportRelayKey") {
          const { url } = lan.relay;
          const accessToken = lan.relayToken;
          if (!url || !accessToken || !/^[A-Za-z0-9_-]{32}$/.test(accessToken)) fail("RelayTokenRequired", "No relay key to export");
          return { type: "RelayKeyBackup", url, accessToken };
        }
        if (command.type === "SetRelay") return caller.relay.set(command);
        if (command.type === "CreatePairingOffer" && command.crossNetwork !== undefined) {
          if (command.crossNetwork) {
            let relay = caller.relay.status();
            if (!relay.enabled || relay.state === "stopped") {
              relay = await caller.relay.set({ type: "SetRelay", enabled: true, ...(!relay.url && { autoIssue: true }) });
            }
            // 只在用户明确发起跨网邀请时等待。尚未准备好时不占用 5 分钟有效期。
            const url = relay.url;
            const end = Date.now() + 12_000;
            while (relay.state === "connecting" && Date.now() < end) {
              await delay(100, undefined, { signal });
              relay = caller.relay.status();
            }
            if (relay.state !== "online" || relay.url !== url || !lan.routes.relay) {
              fail("RelayUnavailable", "Relay not online. Retry or choose local network only.");
            }
          } else {
            if (!lanAddresses(true).length) fail("NoLanAddress", "No private LAN IPv4 address available");
            await caller.setLan({ type: "SetLanEnabled", enabled: true });
          }
          checkCancelled(signal);
        }
        if (command.type === "RevokeTrustedClient") {
          const result = lan.request(command);
          caller.direct.assist.remove(command.clientId);
          return result;
        }
        return lan.request(command);
      case "UpdateDevice": {
        const device = lan.updateDevice(command);
        peers.emit("device", device, sink);
        return device;
      }
      case "AddProject":
        if (!local && !features.projectDirectories) fail("PeerUnsupported", "Upgrade the client to add remote projects");
        return core.addProject(command.path, command.settings, signal);
      case "RemoveProject": return core.removeProject(command.projectId);
      case "ListProjects":
      case "ListSessions":
        if (command.subscribe !== undefined) {
          streams.watchList(command.type === "ListProjects" ? "projects" : "sessions", command.subscribe, features.sessionActivity,
            features.sessionOrganization ? activity => core.describe(activity) : undefined, features.sessionOverview);
        }
        if (command.type === "ListProjects" && features.projectSetup && features.projectAvatars) {
          if (command.subscribe) stopProjectIcons ??= core.watchProjectIcons();
          else if (command.subscribe === false) {
            stopProjectIcons?.();
            stopProjectIcons = undefined;
          }
          return core.listProjects();
        }
        return core.request(request, signal);
      case "ListRemoteRuntimes":
        streams.watchList("remoteRuntimes", true);
        return core.request(request, signal);
      case "ListRuntimes":
        if (command.subscribe !== undefined) streams.watchRuntimes(core.registry, command.subscribe);
        return core.request(request, signal);
      // MCP 只为读日志里的历史而订阅，积压再多也不能换成快照。
      case "Subscribe": return streams.start(command, !!mcp, features.snapshotPaging);
      case "Unsubscribe":
        streams.end(command.streamId);
        return { type: "Ok" };
      default: return core.request(request, signal, mcp?.sessionId, lan.answerDevice(local ? undefined : caller.clientId));
    }
  }

  async function handle(request: Request) {
    const { requestId } = request;
    if (requests.has(requestId)) {
      // 同一连接在收到响应前不能复用关联 ID。
      output.destroy();
      return;
    }
    const start = performance.now();
    let code: string | undefined;
    const controller = new AbortController();
    requests.set(requestId, controller);
    try {
      let result = await route(request, controller.signal);
      if (!output.writable) return;
      if (result.type === "InstructionSettings" && !features.questionCards) result = { type: "InstructionSettings", base: result.base };
      if (result.type === "AssistSettings" && !features.inputSuggestions) result = { type: "AssistSettings", title: result.title };
      // 紧挨着发送计算，之后的变化都会再推一次。
      if (result.type === "ListSessionsResult" && features.sessionActivity) {
        const activities = core.store.activities(result.sessions.map(session => session.id), features.sessionOverview);
        result = { ...result, activities: features.sessionOrganization ? activities.map(activity => core.describe(activity)) : activities };
      }
      send({ type: "Response", requestId, result });
    } catch (err) {
      code = err instanceof RequestError ? (err.detail.type === "CommandError" ? err.detail.code : err.detail.type) : "InternalError";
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
      const { command } = request;
      logger.info({ connectionId, requestId, commandType: command.type, code,
        sessionId: "sessionId" in command ? command.sessionId : undefined,
        durationMs: Math.round(performance.now() - start) }, "Command");
      requests.delete(requestId);
    }
  }

  function receive(message: Message | undefined) {
    if (message && message.type !== "Ping") logs.protocol("receive", message, connectionId);
    if (!output.writable) return;
    // 读不懂的消息也证明对方还在。
    silence?.refresh();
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
      const offered = "sourcePeerId" in caller ? peerFeatures : {
        ...clientFeatures, lanControl: local && !mcp, projectDirectories: !mcp, projectSetup: !mcp, avatarNoBackground: !mcp, assistSettings: !mcp, inputSuggestions: !mcp,
        builtinPlugins: !mcp, usageHistory: !mcp, contextRefresh: !mcp, instructionSettings: !mcp, questionCards: !mcp, questionSkipping: !mcp, steerReferences: !mcp,
        inputCommands: !mcp, fileSearch: !mcp, messageSearch: !mcp, projectRemoval: !mcp, daemonControl: local && !mcp,
        displaySettings: !mcp, logManagement: !mcp, logExport: !mcp, superAgentSettings: !mcp, remoteMessages: !!mcp,
        backgroundTasks: !mcp, sessionImport: !mcp, sessionActivity: !mcp, sessionOverview: !mcp && !ordinary, sessionImages: !mcp, snapshotPaging: !mcp, heartbeat: !local, relayControl: local && !mcp, hostRoutes: !local, directChannel: !local, remoteUpdate: !mcp,
        directAssist: !mcp && (local || message.features?.directChannel === true),
        sessionWorktree: !mcp, artifactFiles: !mcp && !ordinary, unifiedWorkbench: !mcp && !ordinary, resourceAccess: !mcp && !ordinary,
        peerRelay: local && !mcp, sessionOrganization: !mcp, readSync: !mcp, projectAvatars: !mcp, favoriteModels: !mcp, projectPlugins: !mcp, proxySettings: !mcp && process.platform === "darwin", sessionDeletion: !mcp,
      };
      features = negotiatePeerFeatures(offered, message.features);
      if (ordinary) {
        if (!features.relayService) return reject("PeerUnsupported");
        features = { ...features, attachments: false, sessionImages: false, artifactFiles: false, unifiedWorkbench: false, resourceAccess: false, projectAvatars: false,
          pluginPanels: false, plugins: false, builtinPlugins: false, remoteRun: false, projectDirectories: false, projectSetup: false, avatarNoBackground: false,
          fileSearch: false, logManagement: false, remoteUpdate: false };
      }
      if ("sourcePeerId" in caller) {
        if (!supportsRemoteDelegation(features) && !features.remoteRun && !features.resourceAccess && !features.remoteProjects) return reject("PeerUnsupported");
        if (!lan.grant(caller.sourcePeerId).enabled) return reject("RemoteDelegationDisabled");
        core.resources!.accept(caller.sourcePeerId, sink, features);
        // 等受保护的 Hello，不能仅凭可重放的连接首包改目录。
        try {
          lan.renameSource(caller.sourcePeerId, caller.name);
        } catch (err) {
          logger.warn({ err }, "Could not save peer name");
        }
      }
      if (features.displaySettings) peers.on("device", deviceChanged);
      if (features.unifiedWorkbench && !("sourcePeerId" in caller)) {
        core.store.lists.on("artifacts", artifactChanged);
        core.store.lists.on("todos", todoChanged);
      }
      if (features.partners && !mcp) core.store.lists.on("partners", partnersChanged);
      if (features.sessionDeletion && !mcp) core.store.lists.on("deleted", sessionsDeleted);
      send({ type: "Welcome", version, versions: PROTOCOL_VERSIONS, device: lan.device, daemon: updates.daemon, features, ...(features.relayService && relayTier && { relayTier }) });
      ready = true;
      if (features.heartbeat) {
        silence = setTimeout(() => {
          logger.info({ connectionId }, "Heartbeat timed out");
          output.destroy();
        }, silenceLimit);
      }
      if (features.hostRoutes) {
        checkRoutes();
        peers.on("routes", sendRoutes);
        routesTimer = setInterval(checkRoutes, routesInterval);
      }
      logger.info({ connectionId, role: mcp ? "mcp" : local ? "local" : "sourcePeerId" in caller ? "peer" : "user" }, "Connected");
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
      case "Ping":
        // 积压的内容到达后同样证明 daemon 还在，不再往后面排。心跳不写日志，所以不经过 send。
        if (features.heartbeat && !output.writableNeedDrain) transport.send({ type: "Pong" });
        break;
      default: output.destroy();
    }
  }
  return { receive, invalid: () => ready ? output.destroy() : reject("invalid-hello") };
}
