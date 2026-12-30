import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { BlockList } from "node:net";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";

/** 198.18.0.0/15 是测试网段，代理软件用作 TUN 网卡地址和 Fake-IP，其他设备永远连不上。 */
export function isProxyAddress(address: string) {
  return /^198\.1[89]\./.test(address);
}

// 包括环回、链路本地和 Tailscale 等私网。双栈监听的 IPv4 连接也会以 IPv6 映射地址出现。
const privateNetworks = new BlockList();
for (const [address, bits] of [
  ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
] as const) privateNetworks.addSubnet(address, bits);
privateNetworks.addAddress("::1", "ipv6");
privateNetworks.addSubnet("fc00::", 7, "ipv6");
privateNetworks.addSubnet("fe80::", 10, "ipv6");

export function privateAddress(ip?: string) {
  return !!ip && privateNetworks.check(ip, ip.includes(":") ? "ipv6" : "ipv4");
}

export function lanAddresses(privateOnly: boolean, interfaces = networkInterfaces()) {
  return Object.values(interfaces).flatMap(items => items ?? [])
    .filter(item => !item.internal && item.family === "IPv4" && !isProxyAddress(item.address) &&
      (!privateOnly || privateAddress(item.address))).map(item => item.address);
}

// macOS 的 utun 和 100.64/10 都可能属于其他 VPN。只接受本机 Tailscale 报告、且仍在网卡上的地址。
async function tailscaleIp() {
  for (const path of ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]) {
    try {
      const { stdout } = await promisify(execFile)(path, ["ip", "-4"], {
        env: { ...process.env, TAILSCALE_BE_CLI: "1", TERM: "dumb" }, timeout: 1200, maxBuffer: 4096,
      });
      return stdout.trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
  }
}

export async function detectTailscale(interfaces = networkInterfaces(), lookupIp = tailscaleIp) {
  const candidates: string[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const { family, internal, address } of entries ?? []) {
      if (family !== "IPv4" || internal || isProxyAddress(address)) continue;
      if (name === "tailscale0") return address;
      if (/^utun\d+$/.test(name)) candidates.push(address);
    }
  }
  if (!candidates.length) return;
  const ip = await lookupIp();
  if (ip && candidates.includes(ip)) return ip;
}

type DefaultRoute = { name: string; primary: boolean };

/** 解析 macOS 的 netstat -rn -f inet。带 I 标记的路由只供绑定了该网卡的连接使用，不是系统的默认路由。 */
export function parseNetstat(text: string): DefaultRoute[] {
  return text.split("\n").flatMap(line => {
    const [destination, , flags, name] = line.trim().split(/\s+/);
    // 有些 VPN 不改 default，而是用两条各占一半的路由盖住它。
    if (!name || !["default", "0/1", "128.0/1"].includes(destination!)) return [];
    return [{ name, primary: !flags!.includes("I") }];
  });
}

/** 解析 Linux 的 /proc/net/route。范围更小的路由优先，其次看 metric。 */
export function parseProcRoute(text: string): DefaultRoute[] {
  const routes = text.trim().split("\n").slice(1).map(line => line.trim().split(/\s+/)).flatMap(columns => {
    const [name, destination, , , , , metric, mask] = columns;
    const half = mask === "00000080" && (destination === "00000000" || destination === "00000080");
    if (!name || !(half || (destination === "00000000" && mask === "00000000"))) return [];
    return [{ name, half, metric: Number(metric) }];
  }).sort((a, b) => Number(b.half) - Number(a.half) || a.metric - b.metric);
  return routes.map(({ name, half }, i) => ({ name, primary: half || i === 0 }));
}

/** 默认路由被代理或 VPN 的虚拟网卡接管时，返回物理网卡的地址。没被接管或找不到物理网卡时返回 undefined。 */
export function physicalAddress(routes: DefaultRoute[], interfaces = networkInterfaces()) {
  const addresses = (name: string) => (interfaces[name] ?? []).filter(item => item.family === "IPv4" && !item.internal)
    .map(item => item.address);
  const virtual = (name: string) => /^(utun|tun|tap|wg|ppp|ipsec|tailscale)/.test(name) || addresses(name).some(isProxyAddress);
  const taken = routes.some(route => route.primary && virtual(route.name))
    || Object.keys(interfaces).some(name => addresses(name).some(isProxyAddress));
  if (!taken) return;
  return routes.filter(route => !virtual(route.name)).flatMap(route => addresses(route.name))[0];
}

async function defaultRoutes() {
  try {
    if (process.platform === "linux") return parseProcRoute(await readFile("/proc/net/route", "utf8"));
    const { stdout } = await promisify(execFile)("/usr/sbin/netstat", ["-rn", "-f", "inet"], { timeout: 2000 });
    return parseNetstat(stdout);
  } catch {
    // 读不到路由表时按没被接管处理，仍可用全部网卡。
    return [];
  }
}

export const bindAddress = async () => physicalAddress(await defaultRoutes());

/** 代理软件开了 Fake-IP 时，域名解析到假地址，发往它的 UDP 到不了服务器。 */
export async function resolvesToProxy(hostname: string) {
  const addresses = await lookup(hostname, { all: true }).catch(() => []);
  return addresses.some(({ address }) => isProxyAddress(address));
}
