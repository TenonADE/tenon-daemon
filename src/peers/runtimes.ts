import type { RemoteRuntimes, RemoteTarget } from "@tenonade/protocol";
import type { Store } from "../storage/store.js";
import { checkCancelled, fail } from "../core/errors.js";
import type { PeerManager } from "./manager.js";

/** 其他电脑上可用于远程执行的 Runtime。 */
export class PeerRuntimes {
  constructor(readonly peers: PeerManager, private readonly store: Store) {
    peers.on("remoteRuntimes", () => store.lists.emit("changed", "remoteRuntimes"));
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
      return runtimes.map(r => ({ ...r, remoteExecutionEnabled: this.store.remoteExecution(peerId, r.runtime.id) }));
    }));
    checkCancelled(signal);
    return { type: "RemoteRuntimes", runtimes: groups.flat() };
  }

  async target({ peerId }: RemoteTarget, runtimeId: string, signal: AbortSignal) {
    if (!this.peers.online(peerId).features.remoteRun) fail("RemotePeerOutdated", "Remote Runs unavailable");
    const { runtimes } = await this.list(signal, peerId);
    const target = runtimes.find(r => r.runtime.id === runtimeId) ?? fail("RemoteRuntimeUnavailable", "Unknown remote Runtime");
    if (target.access === "read-only") fail("RemoteReadOnly", "Read-only peer");
    if (target.access !== "full") fail("RemoteFullAccessRequired", "Remote execution requires full access");
    if (!target.remoteExecution) fail("RemoteRuntimeUnavailable", "Remote execution unavailable");
    return target;
  }
}
