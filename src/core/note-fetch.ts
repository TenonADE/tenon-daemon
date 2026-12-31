import { existsSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import type { FetchNote, NotePreview } from "@tenonade/protocol";
import { privateAddress } from "../api/network.js";
import { agentEnv, run } from "../runtime/discovery.js";
import { proxyFetch } from "../runtime/proxy.js";
import { executable, windowsPath } from "../runtime/stdio.js";
import { plainMarkdown } from "./activity-text.js";
import { parseArticle, type Article } from "./note-parser.js";
import { checkCancelled, fail, RequestError } from "./errors.js";

const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const maxPage = 8 * 1024 * 1024;
// 私网段复用 network.ts 的 privateAddress，这里只补其余保留网段。
const reservedV4 = new BlockList();
for (const [ip, prefix] of [["0.0.0.0", 8], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) reservedV4.addSubnet(ip, prefix);
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
const reservedV6 = new BlockList();
for (const [ip, prefix] of [["2001::", 32], ["2001:2::", 48], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  reservedV6.addSubnet(ip, prefix, "ipv6");
}

// 每次请求只检查 URL 中的主机，域名交给代理或系统解析，避免把代理的 Fake-IP 当作目标地址。
function checkTarget(url: URL) {
  const host = url.hostname.replace(/^\[|\]$|\.+$/g, "");
  const family = isIP(host);
  if (/(^|\.)localhost$|\.local$/i.test(host) ||
      family === 4 && (privateAddress(host) || reservedV4.check(host)) ||
      family === 6 && (!publicV6.check(host, "ipv6") || reservedV6.check(host, "ipv6"))) {
    fail("NoteUnreachable", "Expected a public web address");
  }
}

export function shorten(s: string, length = 200) {
  return Array.from(s.trim()).slice(0, length).join("");
}

export function bodySummary(markdown: string, title: string) {
  const start = markdown.slice(0, 8000)
    .replace(/!\[(?:\\.|[^[\]\\\n])*\](?:\((?:\\.|[^()\\\n]|\([^()\n]*\))*\)|\[[^\]\n]*\])|<img\b[^>]*>/gi, "")
    .replace(/^\s*\d+[.)]\s+/gm, "");
  const lines = plainMarkdown(start).trim().split("\n");
  if (lines[0]?.trim() === plainMarkdown(title).trim()) lines.shift();
  return shorten(lines.join(" ").replace(/\s+/g, " "), 300) || undefined;
}

function httpUrl(value: string, base?: string) {
  const url = URL.parse(value, base);
  if (url && !url.username && !url.password && ["http:", "https:"].includes(url.protocol)) return url;
}

export function noteUrl(value: string) {
  if (value.length > 4096 || !/^https?:\/\/[^\s/]+\S*$/i.test(value)) fail("InvalidArguments", "Expected an HTTP(S) URL");
  return httpUrl(value) ?? fail("InvalidArguments", "Expected an HTTP(S) URL without credentials");
}

function status(code: number) {
  if (code === 401 || code === 403) fail("NoteLoginRequired", "Login required");
  if (code >= 400) fail("NoteUnreachable", "Cannot open page");
}

// 每一跳都重新检查协议和代理，不转发响应里的 cookie。上限按实际读到的字节计算。
async function download(url: URL, limit: number, parent: AbortSignal) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15000)]);
  for (let i = 0; i <= 5; i++) {
    checkTarget(url);
    signal.throwIfAborted();
    const response = await proxyFetch(url.href, { signal, redirect: "manual", headers: { "Accept-Encoding": "identity", "User-Agent": userAgent } });
    if (!response.ok) {
      await response.body?.cancel();
      status(response.status);
      const location = response.headers.get("location");
      const next = location && httpUrl(location, url.href);
      if (!next || url.protocol === "https:" && next.protocol !== "https:") break;
      url = next;
      continue;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > limit) fail("FileTooLarge", "Download exceeds size limit");
        chunks.push(chunk);
      }
    }
    return { url, bytes: Buffer.concat(chunks, size), contentType: response.headers.get("content-type") };
  }
  fail("NoteUnreachable", "Invalid or too many redirects");
}

async function local(url: URL, signal: AbortSignal): Promise<Article> {
  const page = await download(url, maxPage, signal);
  return await parseArticle(page.bytes, page.url.href, page.contentType, signal) ?? fail("NoteLoginRequired", "Login required");
}

function notConfigured(): never {
  fail("FirecrawlNotConfigured", "Install and sign in to Firecrawl first");
}

async function firecrawl(url: URL, signal: AbortSignal): Promise<Article> {
  checkTarget(url);
  const win = process.platform === "win32";
  const path = win ? windowsPath() : process.env.PATH;
  const cli = executable("firecrawl", path);
  // Windows 的 npm .cmd 包装需要 shell，改用 Node 直接执行 CLI 入口。
  const script = !cli && win && path?.split(";").map(dir => join(dir, "node_modules/firecrawl-cli/dist/launcher.js")).find(existsSync);
  const binary = cli || (script && process.execPath) || notConfigured();
  const invoke = (args: string[]) => run(binary, script ? [script, ...args] : args, {
    signal, timeout: 30000, maxBuffer: maxPage, windowsHide: true, killSignal: "SIGKILL",
    env: { ...agentEnv("firecrawl"), FIRECRAWL_NO_AUTO_UPDATE: "1", FIRECRAWL_NO_UPDATE_CHECK: "1" },
  });
  // 1.32 的 scrape 会自动使用匿名额度。登录检查不传网址，只取布尔值。
  let stdout: string;
  try {
    const auth = await invoke(["--version", "--auth-status"]);
    if (!/^authenticated:\s*true\s*$/m.test(auth.stdout)) notConfigured();
    ({ stdout } = await invoke(["scrape", url.href, "--format", "markdown", "--only-main-content", "--json"]));
  } catch (error) {
    const { code, stderr } = error as { code?: string; stderr?: string };
    if (code === "ENOENT" || code === "EACCES" || /not authenticated|api.?key|unauthorized|not logged in|firecrawl login/i.test(stderr ?? "")) notConfigured();
    throw error;
  }
  const { markdown, metadata: m = {} } = JSON.parse(stdout);
  status(m.statusCode);
  const text = (value: unknown) => typeof value === "string" ? value : undefined;
  return { base: httpUrl(m.url ?? m.sourceURL)?.href ?? url.href, markdown: text(markdown) ?? "",
    title: text(m.title ?? m.ogTitle) };
}

// 只保留可直接打开的图片网址。代码示例不改写，正文链接按最终页面地址解析。
export function absoluteLinks(markdown: string, base?: string) {
  const images = new Set(Array.from(markdown.matchAll(/!\[([^\]\n]*)\](?:\[([^\]\n]*)\])?/g),
    match => (match[2] || match[1]!).toLowerCase()));
  const links = /~~~[\s\S]*?~~~|```[\s\S]*?```|`[^`\n]*`|(!?)\[((?:\\.|[^[\]\\\n])*)\]\((<[^>\n]+>|(?:\\.|[^\s()\\]|\([^\s()]*\))+)(?:\s+["'][^"'\n]*["'])?\)|<img\b[^>]*>|^ {0,3}\[([^\]\n]+)\]:[ \t]*(<[^>\n]+>|\S+)/gim;
  return markdown.replace(links, (match, image, label, href, key, definition) => {
    const html = /^<img/i.test(match);
    if (html) {
      const src = match.match(/\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
      href = src?.[1] ?? src?.[2] ?? src?.[3];
    } else if (definition) {
      if (!images.has(key.toLowerCase())) return match;
      href = definition;
    } else if (!href || !image && !base) return match;
    const url = href && httpUrl(href.replace(/^<|>$/g, "").replace(/\\([()])/g, "$1"), base);
    if (!url) return html || definition ? "" : image ? label : match;
    const path = url.href.replaceAll("(", "%28").replaceAll(")", "%29");
    if (definition) return match.slice(0, -href.length) + path;
    return html ? "![](" + path + ")" : match.replace("](" + href, () => "](" + path);
  });
}

export async function fetchArticle(command: FetchNote, signal: AbortSignal): Promise<NotePreview> {
  const url = noteUrl(command.url);
  const method = command.method ?? (/(^|\.)(x|twitter)\.com$/i.test(url.hostname) ? "firecrawl" : "local");
  let article: Article;
  try {
    article = await (method === "local" ? local : firecrawl)(url, signal);
  } catch (error) {
    checkCancelled(signal);
    if (error instanceof RequestError) throw error;
    fail("NoteUnreachable", "Cannot open page");
  }
  checkCancelled(signal);
  article.markdown = article.markdown.trim();
  if (article.markdown.length < 500 && /完成验证后即可继续访问|请先登录|sign in to (?:continue|read)|log in to (?:continue|read)/i.test(article.markdown)) {
    fail("NoteLoginRequired", "Login or verification required");
  }
  if (!article.markdown) fail("NoteNoContent", "No article content");
  if (Array.from(article.markdown).length > 131072) fail("FileTooLarge", "Article exceeds note length");
  const markdown = absoluteLinks(article.markdown, article.base);
  if (!markdown.trim()) fail("NoteNoContent", "No article content");
  if (Array.from(markdown).length > 131072) fail("FileTooLarge", "Article exceeds note length");
  const title = shorten(article.title || "") || shorten(markdown.split("\n", 1)[0]!) || shorten(command.url);
  return { type: "NotePreview", title, markdown, method };
}
