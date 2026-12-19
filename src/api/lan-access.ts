import { chmodSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import type {
  CommandResult, CreatePairingOffer, GetLanStatus, ListTrustedClients, RevokeTrustedClient, TrustedClient,
} from "@tenonade/protocol";
import {
  generateKeyPair, PairingOffer, publicKeyOf, type ClientPeer,
} from "@tenonade/protocol/connection";
import { fail } from "../core/errors.js";
import { device, type paths, privateDirectory, readLan, writePrivateJson } from "../paths.js";

type Files = ReturnType<typeof paths>;

function readPrivate(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.uid !== process.getuid?.()) throw new Error(`Unsafe file: ${file}`);
  chmodSync(file, 0o600);
  return readFileSync(file);
}

function hostKey(files: Files) {
  privateDirectory(files.keys);
  const saved = readPrivate(files.hostKey);
  if (saved) {
    if (saved.length !== 32) throw new Error("Invalid host key");
    return saved;
  }
  const { secretKey } = generateKeyPair();
  writeFileSync(files.hostKey, secretKey, { mode: 0o600, flag: "wx" });
  return secretKey;
}

export class LanAccess {
  readonly config;
  readonly secretKey?: Uint8Array;
  private offer?: PairingOffer;
  private clients: TrustedClient[];
  private readonly connections = new Map<() => void, string>();

  constructor(private readonly files: Files) {
    this.config = readLan(files.config);
    if (this.config.enabled) this.secretKey = hostKey(files);
    const saved = readPrivate(files.trustedClients);
    this.clients = saved ? JSON.parse(saved.toString("utf8")) : [];
    if (!Array.isArray(this.clients)) throw new Error("Invalid trusted clients");
  }

  request(command: GetLanStatus | CreatePairingOffer | ListTrustedClients | RevokeTrustedClient): CommandResult {
    switch (command.type) {
      case "GetLanStatus": return { type: "LanStatus", ...this.config };
      case "CreatePairingOffer": {
        if (!this.secretKey) fail("LanDisabled", "请先运行 tenon lan enable 并重启 daemon");
        const addresses = Object.values(networkInterfaces()).flatMap(items => items ?? [])
          .filter(item => !item.internal && item.family === "IPv4")
          .map(item => `${item.address}:${this.config.port}`);
        if (!addresses.length) fail("NoLanAddress", "没有可用的局域网 IPv4 地址");
        this.offer = new PairingOffer({
          deviceId: device.id, publicKey: publicKeyOf(this.secretKey), addresses,
        });
        return { type: "PairingOfferResult", link: this.offer.link, expiresAt: this.offer.expiresAt };
      }
      case "ListTrustedClients": return { type: "ListTrustedClientsResult", clients: this.clients };
      case "RevokeTrustedClient": {
        const next = this.clients.filter(item => item.clientId !== command.clientId);
        if (next.length === this.clients.length) fail("UnknownClient", "Unknown trusted client");
        this.save(next);
        for (const [disconnect, id] of this.connections) {
          if (id === command.clientId) disconnect();
        }
        return { type: "Ok" };
      }
    }
  }

  private save(clients: TrustedClient[]) {
    writePrivateJson(this.files.trustedClients, clients);
    this.clients = clients;
  }

  isTrusted({ clientId, publicKey }: ClientPeer) {
    const key = Buffer.from(publicKey).toString("base64url");
    return this.clients.some(item => item.clientId === clientId && item.publicKey === key);
  }

  // 所有并发握手共享同一份一次性邀请。已有 ID 不能借一次新配对换掉公钥。
  readonly pairing = {
    current: () => this.offer,
    remember: (peer: ClientPeer) => {
      if (this.isTrusted(peer)) return true;
      const { clientId, name } = peer;
      const publicKey = Buffer.from(peer.publicKey).toString("base64url");
      if (this.clients.some(item => item.clientId === clientId || item.publicKey === publicKey)) return false;
      this.save([...this.clients, { clientId, name, publicKey, pairedAt: Date.now() }]);
      return true;
    },
  };

  track(clientId: string, disconnect: () => void) {
    this.connections.set(disconnect, clientId);
    return () => this.connections.delete(disconnect);
  }
}
