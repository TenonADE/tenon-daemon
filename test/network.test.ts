import { once } from "node:events";
import { lookup } from "node:dns/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { generateKeyPair } from "@tenonade/protocol/connection";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { Client } from "../src/api/client.js";
import { detectTailscale, lanAddresses, parseNetstat, parseProcRoute, physicalAddress, privateAddress, resolvesToProxy } from "../src/api/network.js";
import { startDaemon } from "../src/api/server.js";
import { paths, setLan } from "../src/paths.js";
import { clientFeatures } from "../src/peers/features.js";
import { FakeRuntime } from "./fake-runtime.js";
import { logRecords, tempHome } from "./helpers.js";
import { accessToken } from "./real-relay.js";
import { secureClient } from "./secure-client.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
// 模拟当前平台没有可用的原生库。
vi.mock("node-datachannel", () => { throw new Error("Cannot load native library"); });

function interfaces(addresses: Record<string, string>) {
  return Object.fromEntries(Object.entries(addresses).map(([name, address]): [string, NetworkInterfaceInfo[]] =>
    [name, [{ address, family: "IPv4", internal: name === "lo0", netmask: "", mac: "", cidr: null }]]));
}

const lan = { lo0: "127.0.0.1", en0: "192.168.0.5", utun0: "100.98.160.76" };
it("仅限局域网的邀请过滤公网和代理网卡，允许映射私网地址、环回和 VPN", () => {
  const all = interfaces({ ...lan, en1: "203.0.113.2", tun: "198.19.0.1" });
  expect(lanAddresses(true, all)).toEqual([lan.en0, lan.utun0]);
  expect(lanAddresses(false, all)).toEqual([lan.en0, lan.utun0, "203.0.113.2"]);
  for (const ip of ["::1", "::ffff:10.0.0.8", "172.31.0.1", "127.0.0.1", "fd00::2"]) expect(privateAddress(ip)).toBe(true);
  for (const ip of ["::ffff:203.0.113.2", "172.32.0.1", "2001:db8::3", undefined]) expect(privateAddress(ip)).toBe(false);
});

it("只把 Tailscale 专用网卡或经本机确认的 utun 地址标为 Tailscale", async () => {
  const lookupIp = vi.fn(async () => lan.utun0);
  expect(await detectTailscale(interfaces({ en0: lan.utun0 }), lookupIp)).toBeUndefined();
  expect(await detectTailscale(interfaces({ tailscale0: lan.utun0 }), lookupIp)).toBe(lan.utun0);
  expect(lookupIp).not.toHaveBeenCalled();
  expect(await detectTailscale(interfaces(lan), lookupIp)).toBe(lan.utun0);
  expect(await detectTailscale(interfaces(lan), async () => lan.en0)).toBeUndefined();
  expect(await detectTailscale(interfaces(lan), async () => undefined)).toBeUndefined();
});

const header = "Routing tables\n\nInternet:\nDestination        Gateway            Flags               Netif Expire\n";

it("macOS 上只有虚拟网卡接管默认路由时才返回物理网卡的地址", () => {
  const direct = "default            192.168.0.1        UGScg                 en0\n";
  const scoped = "default            192.168.0.1        UGScIg                en0\n";
  const address = (text: string, extra = {}) => physicalAddress(parseNetstat(header + text), interfaces({ ...lan, ...extra }));
  // Tailscale 平时也有一条只供自己使用的默认路由。
  expect(address(direct + "default            link#14            UCSIg               utun0\n")).toBeUndefined();
  expect(address("default            link#20            UCSg                utun4\n" + scoped, { utun4: "10.8.0.2" })).toBe("192.168.0.5");
  expect(address(direct + "0/1                10.8.0.1           UGSc                utun4\n128.0/1            10.8.0.1           UGSc                utun4\n",
    { utun4: "10.8.0.2" })).toBe("192.168.0.5");
  expect(address(direct, { utun4: "198.18.0.1" })).toBe("192.168.0.5");
  expect(address("default            link#20            UCSg                utun4\n", { utun4: "198.18.0.1" })).toBeUndefined();
  expect(address("")).toBeUndefined();
});

it("Linux 上按范围和 metric 找默认路由", () => {
  const table = (...rows: string[]) => "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" + rows.join("\n") + "\n";
  const row = (name: string, metric: number, destination = "00000000", mask = "00000000") =>
    `${name}\t${destination}\t0100A8C0\t0003\t0\t0\t${metric}\t${mask}\t0\t0\t0`;
  const address = (text: string, extra = {}) => physicalAddress(parseProcRoute(text), interfaces({ eth0: "192.168.0.6", ...extra }));
  expect(address(table(row("eth0", 100), row("eth0", 100, "0000A8C0", "00FFFFFF")))).toBeUndefined();
  expect(address(table(row("eth0", 100), row("tun0", 600)), { tun0: "10.8.0.2" })).toBeUndefined();
  expect(address(table(row("eth0", 100), row("tun0", 50)), { tun0: "10.8.0.2" })).toBe("192.168.0.6");
  expect(address(table(row("eth0", 100), row("wg0", 600, "00000080", "00000080")), { wg0: "10.8.0.2" })).toBe("192.168.0.6");
  // 代理的路由常放在别的路由表里，只能从网卡地址看出来。
  expect(address(table(row("eth0", 100)), { Meta: "198.18.0.1" })).toBe("192.168.0.6");
});

it("域名解析到 Fake-IP 时不用 STUN，原生库加载失败时说明原因，其余功能照常", async () => {
  vi.mocked(lookup).mockImplementation((async () => [{ address: "198.18.0.7", family: 4 }]) as unknown as typeof lookup);
  expect(await resolvesToProxy("relay.example.com")).toBe(true);
  const home = tempHome();
  const files = paths(home);
  setLan(files.config, true);
  const daemon = await startDaemon({ home, drivers: [new FakeRuntime()], lanBind: { host: "127.0.0.1", port: 0 } });
  onTestFinished(() => daemon.close());
  const local = await Client.connect(files.socket);
  onTestFinished(() => local.close());
  // 没有服务在监听，设置照样生效。
  await local.request({ type: "SetRelay", enabled: true, url: "ws://localhost:1", accessToken });
  const { lan: { device, config } } = daemon.peers;
  const ws = new WebSocket(`ws://127.0.0.1:${config.port}`);
  onTestFinished(() => ws.terminate());
  await once(ws, "open");
  const { link: pairingLink } = await local.request({ type: "CreatePairingOffer" });
  const client = await secureClient(ws, device, { pairingLink }, generateKeyPair().secretKey);
  await client.hello({ ...clientFeatures, directChannel: true });
  expect(await client.call({ type: "OpenDirectChannel", offer: "v=0" }))
    .toMatchObject({ type: "Error", error: { code: "DirectChannelUnavailable" } });
  expect(await client.call({ type: "ListProjects" })).toMatchObject({ type: "Response" });
  await vi.waitFor(() => expect(logRecords(home, "daily").map(row => row.msg)).toEqual(expect.arrayContaining([
    "STUN skipped: the relay host resolves to a proxy Fake-IP", "WebRTC library unavailable",
  ])));
  expect(JSON.stringify(logRecords(home, "daily"))).not.toContain("198.18.");

  vi.mocked(lookup).mockRejectedValue(new Error("ENOTFOUND"));
  expect(await resolvesToProxy("relay.example.com")).toBe(false);
});
