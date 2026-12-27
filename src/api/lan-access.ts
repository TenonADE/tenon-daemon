import { logging } from "../logging/index.js";
import { createHash, randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import {
  canUsePeerCommand, effectivePeerAccess, type AnswerDevice, type BindDelegationPeer, type Command, type CommandResult,
  type CreatePairingOffer, type Device, type HostRoutes, type UpdateDevice, type GetLanStatus, type ListTrustedClients, type PeerBinding, type PeerGrant,
  type PeerIdentity, type PeerTarget, type RevokeTrustedClient, type SetPeerGrant, type SetRelay, type TrustedClient,
} from "@tenonade/protocol";
import { PairingOffer, publicKeyOf, type ClientPeer } from "@tenonade/protocol/connection";
import { fail } from "../core/errors.js";
import {
  type paths, privateDirectory, readDirectAssist, readLan, readProjects, readRelay, readRelayToken, relayFiles, setDirectAssist, setLan, setRelay, updateDevice, writePrivateJson,
} from "../paths.js";
import { keyId, loadKey, readPrivate } from "../peers/keys.js";
import { detectTailscale, isProxyAddress } from "./network.js";

type Binding = {
  identity: PeerIdentity;
  grant: PeerGrant;
  projects: { id: string; path: string }[];
};
type ClientRecord = TrustedClient & { assistSecret?: string; initialGrant?: true; binding?: Binding };
export type LanCaller = { clientId: string } | { sourcePeerId: string; name: string };

/** relay 按密钥的哈希确认路由归属，算法见 relay 仓库的 docs/protocol.md。 */
export function routeIdOf(secret: Uint8Array) {
  const digest = createHash("sha256").update("tenon-relay-route/1").update(secret).digest("hex");
  // 256 位补 4 个 0 凑成 52 个 base32 字符。
  const digits = (BigInt("0x" + digest) << 4n).toString(32).padStart(52, "0");
  return "rt-" + digits.replace(/./g, digit => "abcdefghijklmnopqrstuvwxyz234567"[parseInt(digit, 32)]!);
}

export class LanAccess {
  config;
  directAssist;
  relay;
  /** relay 告诉的公网 IPv4，只放在内存里。控制连接断开时保留，已接通的手机仍可能协商直连。 */
  stunAddress?: string;
  private tailscaleIp?: string;
  private detecting?: Promise<boolean>;
  private lastCheck = 0;
  private key?: Uint8Array;
  private host?: PeerIdentity;
  private offer?: PairingOffer;
  private clients: ClientRecord[];
  private readonly connections = new Map<() => void, LanCaller>();

  constructor(private readonly files: ReturnType<typeof paths>, public device: Device, private readonly changed: (peer: PeerTarget) => void) {
    this.directAssist = readDirectAssist(files.config);
    this.config = readLan(files.config);
    this.relay = readRelay(files.config);
    const saved = readPrivate(files.trustedClients);
    this.clients = saved ? JSON.parse(saved.toString("utf8")) : [];
    if (!Array.isArray(this.clients)) throw new Error("Invalid trusted clients");
  }

  // 未使用 LAN 或跨机委派时不创建密钥，出站和监听共用同一份身份。
  get secretKey() {
    if (!this.key) {
      privateDirectory(this.files.keys);
      this.key = loadKey(this.files.hostKey);
    }
    return this.key;
  }

  get identity(): PeerIdentity {
    return this.host ??= { type: "PeerIdentity", peerId: keyId(this.secretKey), deviceId: this.device.id, name: this.device.name };
  }

  updateDevice(change: UpdateDevice) {
    this.device = updateDevice(this.files.config, this.device.id, change);
    this.host = undefined;
    return this.device;
  }

  configure(enabled: boolean, port: number) {
    this.config = setLan(this.files.config, enabled, port);
    this.offer = undefined;
  }

  configureAssist(enabled: boolean) {
    this.directAssist = setDirectAssist(this.files.config, enabled);
  }

  /** 配对密钥只在本机保存，撤销配对时一并移除。只在已协商辅助直连的用户连接上生成。 */
  assistSecret(clientId: string) {
    const client = this.clients.find(item => item.clientId === clientId);
    if (!client || !this.directAssist) return;
    if (client.assistSecret) return client.assistSecret;
    const assistSecret = randomBytes(32).toString("base64url");
    this.save(this.clients.map(item => item === client ? { ...item, assistSecret } : item));
    return assistSecret;
  }

  assistPairs() {
    return this.clients.flatMap(({ clientId, assistSecret }) => assistSecret ? [{ clientId, secret: assistSecret }] : []);
  }

  matchesUser(peer: ClientPeer, clientId: string) {
    const caller = this.authenticate(peer);
    return !!caller && "clientId" in caller && caller.clientId === clientId;
  }

  configureRelay(command: SetRelay) {
    const { url } = this.relay;
    this.relay = setRelay(this.files, command);
    if (!this.relay.enabled || this.relay.url !== url) this.stunAddress = undefined;
    this.offer = undefined;
  }

  get relayToken() {
    return this.relay.full === false || !this.relay.url ? undefined : readRelayToken(this.files, this.relay.url);
  }

  /** 只在开启 relay 时读取，第一次读取时生成密钥。 */
  get route() {
    privateDirectory(this.files.keys);
    const secret = loadKey(relayFiles(this.files, this.relay.url!).route, () => randomBytes(32));
    return { id: routeIdOf(secret), secret: Buffer.from(secret).toString("base64url") };
  }

  /** 多台设备同时检查时仅查询一次。识别失败不影响已有直连。 */
  async refreshTailscale() {
    if (this.tailscaleIp && Date.now() - this.lastCheck < 2000) return false;
    return this.detecting ??= detectTailscale().then(ip => {
      this.lastCheck = Date.now();
      if (ip === this.tailscaleIp) return false;
      this.tailscaleIp = ip;
      return true;
    }).finally(() => { this.detecting = undefined; });
  }

  /** 其他设备可以用来连接的途径，邀请和推送共用。邀请不带 stunAddress。 */
  get routes(): HostRoutes {
    const addresses = !this.config.enabled ? [] : Object.values(networkInterfaces()).flatMap(items => items ?? [])
      .filter(item => !item.internal && item.family === "IPv4" && !isProxyAddress(item.address))
      .map(item => `${item.address}:${this.config.port}`);
    const known = this.tailscaleIp && this.config.enabled ? this.tailscaleIp + ":" + this.config.port : undefined;
    const tailscaleAddress = known && addresses.includes(known) ? known : undefined;
    return { type: "HostRoutes", addresses, tailscaleAddress, relay: this.relayRoute };
  }

  private get relayRoute() {
    if (!this.relay.enabled) return;
    try {
      return { url: this.relay.url!, routeId: this.route.id, stunAddress: this.stunAddress };
    } catch {
      // 路由密钥读不出来，relay 已由 startRelay 停用并记日志。
    }
  }

  request(command: GetLanStatus | CreatePairingOffer | ListTrustedClients | RevokeTrustedClient): CommandResult {
    switch (command.type) {
      case "GetLanStatus": return { type: "LanStatus", ...this.config, tailscaleAddress: this.routes.tailscaleAddress };
      case "CreatePairingOffer": {
        const { addresses, relay } = this.routes;
        if (!this.config.enabled && !relay) {
          fail("LanDisabled", "Run tenon lan enable to pair over the local network, or tenon relay enable to pair through a relay");
        }
        if (!addresses.length && !relay) fail("NoLanAddress", "No LAN IPv4 address available");
        this.offer = new PairingOffer({
          deviceId: this.device.id, publicKey: publicKeyOf(this.secretKey), addresses, relay,
        });
        return { type: "PairingOfferResult", link: this.offer.link, expiresAt: this.offer.expiresAt };
      }
      case "ListTrustedClients":
        return { type: "ListTrustedClientsResult", clients: this.clients.map(({ clientId, name, publicKey, pairedAt, binding }) =>
          ({ clientId, name: binding?.identity.name ?? name, publicKey, pairedAt })) };
      case "RevokeTrustedClient": {
        const client = this.clients.find(item => item.clientId === command.clientId);
        if (!client) fail("UnknownClient", "Unknown trusted client");
        this.save(this.clients.filter(item => item !== client));
        logging.getStore()?.logger.info("Client revoked");
        if (client.binding) this.removeBinding(client.binding);
        for (const [disconnect, caller] of this.connections) {
          if ("clientId" in caller && caller.clientId === command.clientId) disconnect();
        }
        return { type: "Ok" };
      }
    }
  }

  /** 用户正在用的设备。省略 clientId 表示本机 socket。绑定了 daemon 的电脑才有设备 ID。 */
  answerDevice(clientId?: string): AnswerDevice | undefined {
    if (clientId === undefined) return { deviceId: this.device.id, name: this.device.name };
    const client = this.clients.find(item => item.clientId === clientId);
    return client && { name: client.binding?.identity.name ?? client.name, deviceId: client.binding?.identity.deviceId };
  }

  private save(clients: ClientRecord[]) {
    writePrivateJson(this.files.trustedClients, clients);
    this.clients = clients;
  }

  private bound(peerId: string) {
    return this.clients.find(item => item.binding?.identity.peerId === peerId);
  }

  // ClientHello.clientId 不能决定角色。绑定只认 IK 已验证的静态公钥。
  authenticate({ clientId, publicKey, name }: ClientPeer): LanCaller | undefined {
    const key = Buffer.from(publicKey).toString("base64url");
    if (this.bound(key)) return { sourcePeerId: key, name };
    if (this.clients.some(item => item.clientId === clientId && item.publicKey === key)) return { clientId };
  }

  readonly pairing = {
    current: () => this.offer,
    remember: (peer: ClientPeer) => {
      const { clientId, name } = peer;
      const publicKey = Buffer.from(peer.publicKey).toString("base64url");
      if (this.bound(publicKey) || publicKey === this.identity.peerId) return false;
      if (this.authenticate(peer)) {
        // 本机邀请面板用配对时间判断这份邀请是否已用。只更新本次配对时间，不重置原授权。
        this.save(this.clients.map(item => item.clientId === clientId ? { ...item, pairedAt: Date.now() } : item));
        return true;
      }
      if (this.clients.some(item => item.clientId === clientId || item.publicKey === publicKey)) return false;
      this.save([...this.clients, { clientId, name, publicKey, pairedAt: Date.now(), initialGrant: true }]);
      logging.getStore()?.logger.info("Client paired");
      return true;
    },
  };

  bind(clientId: string, { daemonPublicKey: peerId, deviceId, name }: BindDelegationPeer): PeerBinding {
    const client = this.clients.find(item => item.clientId === clientId);
    if (!client) fail("Forbidden", "Requires a paired user");
    const owner = this.bound(peerId);
    if (peerId === this.identity.peerId || this.clients.some(item => item.publicKey === peerId) ||
        (owner && owner !== client)) fail("PeerIdentityMismatch", "Public key already in use");
    const previous = client.binding;
    const identity: PeerIdentity = { type: "PeerIdentity", peerId, deviceId, name };
    // 只有新配对自带一次授权。忘记来源、换钥都不能重新领取，同钥补绑保留现有策略。
    const binding: Binding = previous && owner ? { ...previous, identity } : {
      identity, projects: [],
      grant: { type: "PeerGrant", peerId, enabled: client.initialGrant === true, access: "full", projectOverrides: [], policyRevision: 0 },
    };
    this.replace(client, binding);
    if (previous && !owner) this.removeBinding(previous);
    return { type: "PeerBinding", peerId, pairedClientId: clientId };
  }

  renameSource(peerId: string, name: string) {
    const client = this.bound(peerId);
    const binding = client?.binding;
    if (client && binding && binding.identity.name !== name) {
      this.replace(client, { ...binding, identity: { ...binding.identity, name } });
    }
  }

  private summary({ identity, grant }: Binding): PeerTarget {
    return { ...identity, type: "PeerTarget", state: "disabled", outboundRegistered: false, outboundEnabled: false,
      access: grant.enabled ? grant.access : undefined };
  }

  sources() {
    return this.clients.flatMap(client => client.binding ? [this.summary(client.binding)] : []);
  }

  private replace(client: ClientRecord, binding?: Binding) {
    this.save(this.clients.map(item => item === client ? { ...item, initialGrant: undefined, binding } : item));
    if (binding) this.changed(this.summary(binding));
  }

  private disconnect(peerId: string) {
    for (const [disconnect, caller] of this.connections) {
      if ("sourcePeerId" in caller && caller.sourcePeerId === peerId) disconnect();
    }
  }

  private removeBinding(binding: Binding) {
    this.disconnect(binding.identity.peerId);
    this.changed({ ...this.summary(binding), access: undefined });
  }

  forget(peerId: string) {
    const client = this.bound(peerId);
    if (!client?.binding) return false;
    this.replace(client);
    this.removeBinding(client.binding);
    return true;
  }

  grant(peerId: string) {
    const binding = this.bound(peerId)?.binding;
    if (!binding) fail("NotFound", "Unknown delegation source");
    return binding.grant;
  }

  setGrant({ peerId, enabled, access, projectOverrides }: SetPeerGrant) {
    const client = this.bound(peerId);
    if (!client?.binding) fail("NotFound", "Unknown delegation source");
    const { grant: old, projects } = client.binding;
    const grant: PeerGrant = {
      ...old, enabled: enabled ?? old.enabled, access: access ?? old.access,
      projectOverrides: projectOverrides ?? old.projectOverrides, policyRevision: old.policyRevision + 1,
    };
    let pins = projects;
    if (projectOverrides) {
      const registered = readProjects(this.files.config, this.device.id);
      pins = projectOverrides.map(({ projectId }) => {
        // 已移除的项目沿用原来的登记，不妨碍修改其他项目的授权。
        const project = registered.find(item => item.id === projectId) ?? projects.find(item => item.id === projectId);
        if (!project) fail("NotFound", "Unknown project");
        return { id: project.id, path: project.path };
      });
    }
    this.replace(client, { ...client.binding, grant, projects: pins });
    if (!grant.enabled) this.disconnect(peerId);
    return grant;
  }

  // 自动匹配或按委派键找到实际项目后，业务层用该 ID 再次检查。
  authorize(sourcePeerId: string, command: Command, projectId?: string) {
    const binding = this.bound(sourcePeerId)?.binding;
    if (!binding?.grant.enabled) fail("RemoteDelegationDisabled", "Peer grant disabled");
    const { grant, projects } = binding;
    const override = grant.projectOverrides.find(item => item.projectId === projectId);
    if (override) {
      const pin = projects.find(item => item.id === projectId);
      const current = readProjects(this.files.config, this.device.id).find(item => item.id === projectId);
      if (!pin || pin.path !== current?.path) fail("PermissionDenied", "Project registration changed");
    }
    const access = effectivePeerAccess(grant.access, override?.access);
    if (!canUsePeerCommand(access, command)) fail("PermissionDenied", "Command outside peer grant");
    return access;
  }

  track(caller: LanCaller, disconnect: () => void) {
    this.connections.set(disconnect, caller);
    return () => this.connections.delete(disconnect);
  }
}
