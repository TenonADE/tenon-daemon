import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createProxy } from "node:http";
import { createServer as createSite, type ServerOptions } from "node:https";
import { connect, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { inspect } from "node:util";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { refreshCursorQuota } from "../src/runtime/acp/cursor-quota.js";
import { cachedClaudeSdk } from "../src/runtime/claude/sdk.js";
import { checkUpdate } from "../src/runtime/maintenance.js";
import { proxyFetch, useSystemProxy } from "../src/runtime/proxy.js";
import { tempHome } from "./helpers.js";

// Cursor 的登录改从临时目录读，不碰本机钥匙串。
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), platform: () => "linux" }));

const token = "test-only-credential";
const npm = "https://registry.npmjs.org/@openai%2fcodex/latest";
const signal = () => AbortSignal.timeout(10_000);
/** 直连时用到的 fetch。测试不访问外网。 */
const direct = vi.fn<typeof fetch>();

beforeEach(() => {
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    vi.stubEnv(name, undefined);
    vi.stubEnv(name.toLowerCase(), undefined);
  }
  direct.mockImplementation(async () => Response.json({ version: "3.0.0" }));
  vi.stubGlobal("fetch", direct);
});
afterEach(() => {
  useSystemProxy(() => false);
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { server.close(); });
  return (server.address() as AddressInfo).port;
}

/** 本机的 https 网站，证书写着三个真实域名，也给本机的 HTTPS 代理用。 */
async function site() {
  const dir = tempHome();
  const key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=test", "-keyout", key, "-out", cert,
    "-addext", "subjectAltName=DNS:registry.npmjs.org,DNS:api2.cursor.sh,DNS:antigravity.google,DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
  const trusted = getCACertificates();
  setDefaultCACertificates([readFileSync(cert, "utf8")]);
  onTestFinished(() => setDefaultCACertificates(trusted));
  const seen: string[] = [];
  const certificate = { key: readFileSync(key), cert: readFileSync(cert) };
  const server = createSite(certificate, async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { host, authorization } = request.headers;
    seen.push([request.method, host + request.url!, authorization, body].filter(Boolean).join(" "));
    if (request.url === "/slow") response.write("partial");
    else if (request.url === "/error") response.writeHead(503).end("x".repeat(1024 * 1024));
    else if (request.url === "/moved") response.writeHead(302, { location: npm }).end();
    else response.end(JSON.stringify({ version: "2.0.0", planUsage: { totalPercentUsed: 50 } }));
  });
  onTestFinished(() => server.closeAllConnections());
  return { port: await listen(server), seen, certificate };
}

/** 只认 CONNECT 的代理，全部转到本机网站，记下看到的明文。 */
async function proxy(target: number, login?: string, certificate?: ServerOptions) {
  const connects: string[] = [];
  let bytes = "";
  const server = (certificate ? createSite(certificate) : createProxy()).on("connect", (request, socket) => {
    connects.push(request.url!);
    bytes += JSON.stringify(request.headers);
    socket.on("error", () => {});
    if (login && request.headers["proxy-authorization"] !== "Basic " + Buffer.from(login).toString("base64")) {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const upstream = connect(target, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      socket.on("data", chunk => { bytes += chunk.toString("latin1"); });
      socket.pipe(upstream).pipe(socket);
    }).on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  });
  return { port: await listen(server), connects, bytes: () => bytes };
}

function system(port: number, enabled = () => true) {
  const dir = tempHome();
  const file = join(dir, "output"), scutil = join(dir, "scutil");
  const set = (port?: number, kind = "HTTPS") => writeFileSync(file, port
    ? `<dictionary> {\n  ${kind}Enable : 1\n  ${kind}Port : ${port}\n  ${kind}Proxy : 127.0.0.1\n}\n` : "<dictionary> {\n}\n");
  set(port);
  writeFileSync(scutil, `#!/bin/sh\ncat '${file}'\n`, { mode: 0o700 });
  // macOS 首次运行新文件要先检查，机器繁忙时会超过读取时限。
  spawnSync(scutil);
  useSystemProxy(enabled, scutil);
  return set;
}

/** 三处实际的调用。SDK 的内容是假的，下载完停在完整性校验。 */
function calls() {
  const dir = tempHome();
  const binary = join(dir, "codex");
  writeFileSync(binary, "#!/bin/sh\necho 'codex 1.0.0'\n", { mode: 0o700 });
  mkdirSync(join(dir, "cursor"));
  writeFileSync(join(dir, "cursor", "auth.json"), JSON.stringify({ accessToken: token }));
  vi.stubEnv("TENON_HOME", dir);
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  const runtime = { id: "codex", harness: "codex", capabilities: { updateCli: true } } as Parameters<typeof checkUpdate>[0];
  return {
    sdk: () => cachedClaudeSdk(binary),
    version: () => checkUpdate(runtime, binary, signal()),
    cursor: () => refreshCursorQuota(signal()),
  };
}

it("笔记抓取通过 HTTP 代理连接指定端口，并保留下一跳地址", async () => {
  const server = createProxy((_request, response) => response.writeHead(302, { Location: "/article", "Content-Type": "text/html; charset=gbk" }).end());
  const { port, connects } = await proxy(await listen(server));
  vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:" + port);
  const response = await proxyFetch("http://example.org:8080/", { signal: signal(), redirect: "manual" });
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe("/article");
  expect(response.headers.get("content-type")).toBe("text/html; charset=gbk");
  await response.body?.cancel();
  expect(connects).toEqual(["example.org:8080"]);
});

it("SDK 下载、版本查询和 Cursor 额度都经过系统代理的隧道，关掉开关后直连", async () => {
  const { port, seen } = await site();
  const { port: proxyPort, connects, bytes } = await proxy(port);
  let enabled = true;
  system(proxyPort, () => enabled);
  const { sdk, version, cursor } = calls();
  await expect(sdk()).rejects.toThrow("SHA-512 integrity mismatch");
  expect(await version()).toMatchObject({ currentVersion: "1.0.0", latestVersion: "2.0.0", canUpdate: true });
  expect(await cursor()).toMatchObject([{ id: "cursor:total", usedRatio: 0.5 }]);
  expect(connects).toEqual(["registry.npmjs.org:443", "registry.npmjs.org:443", "api2.cursor.sh:443"]);
  expect(seen).toEqual([
    expect.stringMatching(/^GET registry\.npmjs\.org\/@anthropic-ai\/claude-agent-sdk\/-\/claude-agent-sdk-[\d.]+\.tgz$/),
    "GET registry.npmjs.org/@openai%2fcodex/latest",
    `POST api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage Bearer ${token} {}`,
  ]);
  expect(bytes()).not.toContain(token);
  expect(direct).not.toHaveBeenCalled();

  enabled = false;
  await expect(sdk()).rejects.toThrow("SHA-512 integrity mismatch");
  expect(await version()).toMatchObject({ latestVersion: "3.0.0" });
  await cursor();
  expect(direct).toHaveBeenCalledTimes(3);
  expect(connects).toHaveLength(3);
});

it("系统代理中途开关或换端口，下一次请求跟着变，只开 SOCKS 时直连", async () => {
  const { port } = await site();
  const first = await proxy(port), second = await proxy(port);
  const set = system(first.port);
  const get = () => proxyFetch(npm, { signal: signal() }).then(response => response.json());
  expect(await get()).toMatchObject({ version: "2.0.0" });
  set(second.port);
  expect(await get()).toMatchObject({ version: "2.0.0" });
  expect([first.connects.length, second.connects.length]).toEqual([1, 1]);
  set();
  expect(await get()).toEqual({ version: "3.0.0" });
  set(first.port, "SOCKS");
  expect(await get()).toEqual({ version: "3.0.0" });
  set(first.port);
  expect(await get()).toMatchObject({ version: "2.0.0" });
  expect([first.connects.length, second.connects.length]).toEqual([2, 1]);
});

it.each([["HTTPS_PROXY", "http://"], ["https_proxy", ""], ["ALL_PROXY", "http://"]])("环境里的 %s 优先于系统代理，不受开关影响", async (name, scheme) => {
  const { port } = await site();
  const own = await proxy(port), other = await proxy(port);
  let enabled = true;
  system(other.port, () => enabled);
  vi.stubEnv(name, `${scheme}127.0.0.1:${own.port}`);
  expect((await proxyFetch(npm, { signal: signal() })).ok).toBe(true);
  enabled = false;
  expect((await proxyFetch(npm, { signal: signal() })).ok).toBe(true);
  expect(own.connects).toHaveLength(2);
  expect(other.connects).toEqual([]);
  expect(direct).not.toHaveBeenCalled();
});

it("环境里只有 HTTP_PROXY、SOCKS 或写错的地址时直连，不改用系统代理", async () => {
  system(1);
  for (const [name, value] of [["HTTP_PROXY", "http://127.0.0.1:1"], ["ALL_PROXY", "socks5://127.0.0.1:1"], ["HTTPS_PROXY", "http://127.0.0.1:bad"]] as const) {
    vi.stubEnv(name, value);
    expect((await proxyFetch(npm, { signal: signal() })).ok).toBe(true);
    vi.stubEnv(name, undefined);
  }
  expect(direct).toHaveBeenCalledTimes(3);
});

it("NO_PROXY 里的主机直连，按域名后缀匹配", async () => {
  const { port } = await site();
  const { port: proxyPort, connects } = await proxy(port);
  vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${proxyPort}`);
  const bypass = ["*", "registry.npmjs.org", "localhost, NPMJS.org", ".npmjs.org", "*.npmjs.org"];
  for (const value of bypass) {
    vi.stubEnv("NO_PROXY", value);
    await proxyFetch(npm, { signal: signal() });
  }
  expect(direct).toHaveBeenCalledTimes(bypass.length);
  expect(connects).toEqual([]);
  vi.stubEnv("NO_PROXY", "localhost,js.org,api2.cursor.sh,registry.npmjs.org.cn");
  await proxyFetch(npm, { signal: signal() });
  expect(connects).toHaveLength(1);
});

it("代理本身用 HTTPS 时按代理的主机名校验证书", async () => {
  const { port, certificate } = await site();
  const { port: proxyPort, connects } = await proxy(port, "user:s3cret", certificate);
  for (const host of ["localhost", "127.0.0.1"]) {
    vi.stubEnv("HTTPS_PROXY", `https://user:s3cret@${host}:${proxyPort}`);
    expect((await proxyFetch(npm, { signal: signal() })).ok).toBe(true);
  }
  expect(connects).toHaveLength(2);
});

it("代理要密码时能用，密码不对时报错里没有密码和地址", async () => {
  const { port } = await site();
  const { port: proxyPort, connects } = await proxy(port, "user:s3cret@");
  const { sdk, version, cursor } = calls();
  vi.stubEnv("HTTPS_PROXY", `http://user:s3cret%40@127.0.0.1:${proxyPort}`);
  expect(await version()).toMatchObject({ latestVersion: "2.0.0" });
  vi.stubEnv("HTTPS_PROXY", `http://user:s3cret-old@127.0.0.1:${proxyPort}`);
  const errors = await Promise.all([sdk, version, cursor, () => proxyFetch(npm, { signal: signal() })]
    .map(call => call().then(() => { throw new Error("应当失败"); }, (error: unknown) => inspect(error, { depth: null, showHidden: true }))));
  expect(connects).toHaveLength(5);
  expect(errors[0]).toContain("npm download failed (ERR_PROXY_TUNNEL)");
  expect(errors[2]).toContain("无法连接 Cursor 用量服务");
  for (const error of errors) expect(error).not.toMatch(/s3cret|user:|127\.0\.0\.1/);
  expect(direct).not.toHaveBeenCalled();
});

it("等代理应答、读内容时都能中止并保留原因，没读的错误响应不影响进程，不跟随跳转", async () => {
  const { port, seen } = await site();
  const { port: proxyPort, connects } = await proxy(port);
  let open = 0;
  const hang = await listen(createProxy().on("connect", (_, socket) => {
    open++;
    socket.on("error", () => {}).on("end", () => socket.destroy()).on("close", () => open--).resume();
  }));
  const reason = new Error("已取消");
  const abort = () => { const controller = new AbortController(); return { signal: controller.signal, stop: () => controller.abort(reason) }; };

  vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${hang}`);
  const connecting = abort();
  const pending = proxyFetch(npm, { signal: connecting.signal });
  setTimeout(connecting.stop, 50);
  await expect(pending).rejects.toBe(reason);
  await expect(proxyFetch(npm, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  await expect(proxyFetch(npm, { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ name: "TimeoutError" });
  await expect.poll(() => open).toBe(0);

  vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${proxyPort}`);
  const reading = abort();
  const response = await proxyFetch("https://registry.npmjs.org/slow", { signal: reading.signal });
  setTimeout(reading.stop, 50);
  await expect(response.text()).rejects.toBe(reason);

  const unread = abort();
  expect((await proxyFetch("https://registry.npmjs.org/error", { signal: unread.signal })).status).toBe(503);
  unread.stop();
  await delay(50);
  expect((await proxyFetch("https://registry.npmjs.org/moved", { signal: signal() })).status).toBe(302);
  expect(connects).toHaveLength(3);
  expect(seen).toHaveLength(3);
});
