import { spawnSync } from "node:child_process";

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
