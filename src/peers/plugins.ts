import type { JsonValue, RemoteRuntimes, RemoteTarget } from "@tenonade/protocol";
import type { PeerRequestResult } from "@tenonade/protocol/plugin-rpc";
import type { PluginHost } from "../plugins/host.js";
import { checkCancelled, fail } from "../core/errors.js";
import type { PeerManager } from "./manager.js";

// agy 的镜像会话未经真机验收，暂不开放。目录和所有打开入口都经过本类。
const unverified = "agy";

export class PeerPlugins {
  private readonly pending = new Set<{ pluginId: string; peerId: string; inbound: boolean; controller: AbortController }>();

  constructor(readonly peers: PeerManager, private readonly plugins: PluginHost) {
    plugins.on("plugin", ({ pluginId, plugin }) => {
      if (plugin?.enabled && plugin.peer && plugin.status === "running") return;
      for (const call of this.pending) if (call.pluginId === pluginId) call.controller.abort();
    });
  }

  revoke(source: string) {
    for (const call of this.pending) if (call.inbound && call.peerId === source) call.controller.abort();
  }

  providers() {
    return this.plugins.list().filter(p => p.enabled && p.status === "running" && p.manifest.contributes.workspaceProvider)
      .map(p => p.manifest.id);
  }

  available() {
    return this.providers().length > 0 && this.peers.list().some(peer => peer.outboundEnabled);
  }

  async list(signal: AbortSignal, only?: string): Promise<RemoteRuntimes> {
    const online = this.peers.list().filter(p => p.outboundEnabled && p.state === "online" && p.features?.remoteRun &&
      (!only || only === p.peerId));
    const groups = await Promise.all(online.map(async peer => {
      const { peerId } = peer;
      const { runtimes } = await this.peers.online(peerId).request({ type: "ListRemoteRuntimes" }, undefined, signal).catch(error => {
        if (this.peers.status(peerId) !== peer) return { runtimes: [] };
        throw error;
      });
      if (this.peers.status(peerId) !== peer) return [];
      if (runtimes.some(r => r.peerId !== peerId || r.runtime.deviceId !== peer.deviceId)) {
        fail("PeerIdentityMismatch", "Unexpected remote Runtime");
      }
      const providers = this.providers();
      return runtimes.map(r => ({ ...r,
        workspaceProviders: r.runtime.harness === unverified ? [] : r.workspaceProviders.filter(id => providers.includes(id)) }));
    }));
    checkCancelled(signal);
    return { type: "RemoteRuntimes", runtimes: groups.flat() };
  }

  async target({ peerId, workspaceProvider }: RemoteTarget, runtimeId: string, signal: AbortSignal) {
    if (!this.peers.online(peerId).features.remoteRun) fail("PeerUnsupported", "Remote Runs unavailable");
    const { runtimes } = await this.list(signal, peerId);
    const target = runtimes.find(r => r.runtime.id === runtimeId) ?? fail("RuntimeNotFound", "Unknown remote Runtime");
    if (target.runtime.harness === unverified) fail("RuntimeUnsupported", "agy is not available for remote hand yet");
    if (target.access === "read-only") fail("PermissionDenied", "Read-only peer");
    if (!target.workspaceProviders.includes(workspaceProvider)) fail("WorkspaceUnavailable", "Workspace provider unavailable");
    return target;
  }

  async request(pluginId: string, peerId: string, payload: JsonValue, signal: AbortSignal, inbound = false) {
    const { rpc, manifest, peer } = this.plugins.running(pluginId);
    const calls = [...this.pending].filter(c => c.pluginId === pluginId && c.peerId === peerId);
    if (!peer || !manifest.contributes.peer || (!inbound && calls.some(c => c.inbound))) {
      fail("PermissionDenied", "Plugin peer channel unavailable");
    }
    if (calls.length >= 8) fail("Busy", "Too many plugin peer requests");
    const call = { pluginId, peerId, inbound, controller: new AbortController() };
    this.pending.add(call);
    const operation = AbortSignal.any([signal, call.controller.signal]);
    try {
      if (inbound) {
        return await rpc.request({ method: "peer.request", params: { sourcePeerId: peerId, payload } }, operation) as PeerRequestResult;
      }
      const client = this.peers.online(peerId);
      const { payload: response } = await client.request({ type: "PluginRequest", pluginId, payload }, undefined, operation);
      return { payload: response };
    } catch (error) {
      checkCancelled(operation);
      throw error;
    } finally {
      this.pending.delete(call);
    }
  }
}
