import { spawnSync } from "node:child_process";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP, type Socket } from "node:net";
import { ReadableStream } from "node:stream/web";
import { connect } from "node:tls";

const names = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];
let source: { enabled: () => boolean; scutil: string } | undefined;

/** 由 daemon 启动时接上开关。没接上时不读系统代理，测试因此不受本机设置影响。 */
export function useSystemProxy(enabled: () => boolean, scutil = "/usr/sbin/scutil") {
  source = { enabled, scutil };
}

export function hasProxy(env: NodeJS.ProcessEnv) {
  return names.some(name => env[name] !== undefined || env[name.toLowerCase()] !== undefined);
}

// CLI 用后缀匹配子域名，不认 *.local，也不认 169.254/16 这种省略写法。
function exception(value: string) {
  const [, network, bits] = /^(\d+(?:\.\d+){0,2})\/(\d+)$/.exec(value) ?? [];
  if (network) return network + ".0".repeat(4 - network.split(".").length) + "/" + bits;
  return value.replace(/^\*(?=\.)/, "");
}

/** 当前的系统代理，写成环境变量。没开、没接上或读取失败时返回 undefined。地址可能含密码，不能写日志。 */
export function systemProxy(env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  if (!source?.enabled()) return;
  const { status, stdout } = spawnSync(source.scutil, ["--proxy"], { encoding: "utf8", timeout: 1000, killSignal: "SIGKILL" });
  if (status !== 0) return;
  // 只取顶层的值，不取按网卡区分的嵌套设置。
  const values = Object.fromEntries([...stdout.matchAll(/^ {2}(\w+) : (.+)$/gm)].map(([, key, value]) => [key, value]));
  const vars: Record<string, string> = {};
  for (const [kind, name, scheme] of [["HTTP", "HTTP_PROXY", "http"], ["HTTPS", "HTTPS_PROXY", "http"], ["SOCKS", "ALL_PROXY", "socks5"]] as const) {
    const host = values[kind + "Proxy"], port = values[kind + "Port"];
    if (values[kind + "Enable"] === "1" && host && port) vars[name] = `${scheme}://${host}:${port}`;
  }
  if (!Object.keys(vars).length) return;
  const list = /^ {2}ExceptionsList : <array> \{\n([^}]*)\}/m.exec(stdout)?.[1] ?? "";
  const exceptions = [...list.matchAll(/^ +\d+ : (.+)$/gm)].map(([, value]) => exception(value!));
  const own = (env.NO_PROXY ?? env.no_proxy ?? "").split(",").filter(Boolean);
  vars.NO_PROXY = [...new Set(["localhost", "127.0.0.1", "::1", ...own, ...exceptions])].join();
  return Object.fromEntries(Object.entries(vars).flatMap(([name, value]) => [[name, value], [name.toLowerCase(), value]]));
}

/** 请求这个主机要用的 HTTP 代理，来源和 Agent CLI 相同。返回 undefined 时直连，包括只有 SOCKS 或地址写错。 */
function proxyFor(host: string, secure: boolean) {
  const env = hasProxy(process.env) ? process.env : systemProxy(process.env) ?? {};
  const value = (secure ? env.https_proxy || env.HTTPS_PROXY : env.http_proxy || env.HTTP_PROXY) || env.all_proxy || env.ALL_PROXY;
  if (!value) return;
  const proxy = value.includes("://") ? value : "http://" + value;
  if (!/^https?:/i.test(proxy) || !URL.canParse(proxy)) return;
  const direct = (env.no_proxy || env.NO_PROXY || "").toLowerCase().split(/[,\s]+/).filter(Boolean)
    .some(entry => entry === "*" || `.${host}`.endsWith("." + entry.replace(/^\*?\./, "")));
  if (!direct) return new URL(proxy);
}

/** 让代理接通目标主机的端口。不用 Node 的 proxyEnv：它等代理应答时不能中止，报错里还有代理地址。 */
function openTunnel(proxy: URL, host: string, signal: AbortSignal) {
  const { protocol, username, password } = proxy;
  const login = username || password ? Buffer.from(decodeURIComponent(`${username}:${password}`)).toString("base64") : undefined;
  proxy.username = proxy.password = "";
  return new Promise<Socket>((resolve, reject) => {
    // 不指定 servername 时，Node 会用 Host 头里的目标主机校验代理的证书。
    const servername = isIP(proxy.hostname) ? "" : proxy.hostname;
    (protocol === "https:" ? https : http).request(proxy, {
      method: "CONNECT", path: host, agent: false, signal, servername,
      headers: { Host: host, ...(login && { "Proxy-Authorization": "Basic " + login }) },
    }).on("connect", (response, socket) => {
      if (response.statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(Object.assign(new Error("Proxy refused the tunnel"), { code: "ERR_PROXY_TUNNEL" }));
    }).on("error", reject).end();
  });
}

type Init = { signal: AbortSignal; method?: string; headers?: Record<string, string>; body?: string; redirect?: "error" | "manual" };

/**
 * 有代理时经 CONNECT 隧道访问指定端口。没有代理时就是 fetch。
 * 走代理时不跟随跳转，3xx 原样返回。出错时只留错误码，不带出代理的地址。
 */
export async function proxyFetch(url: string, init: Init): Promise<Response> {
  const { hostname, protocol, port } = new URL(url);
  const secure = protocol === "https:";
  const defaultPort = secure ? 443 : 80;
  const proxy = proxyFor(hostname, secure);
  if (!proxy) return fetch(url, init);
  const { signal, method, headers, body } = init;
  const failure = (error: unknown) => {
    signal.throwIfAborted();
    return new TypeError("fetch failed", { cause: { code: (error as NodeJS.ErrnoException).code } });
  };
  async function* read(response: IncomingMessage) {
    try { yield* response; } catch (error) { throw failure(error); }
  }
  try {
    const socket = await openTunnel(proxy, hostname + ":" + (port || defaultPort), signal);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const createConnection = () => secure ? connect({ socket, servername: hostname }) : socket;
      (secure ? https : http).request(url, { createConnection, defaultPort, method, headers, signal }, resolve).on("error", reject).end(body);
    });
    const status = response.statusCode!;
    const stream = [204, 205, 304].includes(status) ? null : ReadableStream.from(read(response)) as BodyInit;
    if (!stream) response.resume();
    const responseHeaders = new Headers();
    for (const name of ["location", "content-type"] as const) {
      const value = response.headers[name];
      if (value) responseHeaders.set(name, value);
    }
    return new Response(stream, { status, headers: responseHeaders });
  } catch (error) { throw failure(error); }
}
