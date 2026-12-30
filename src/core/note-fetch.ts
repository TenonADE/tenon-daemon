import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FetchNote, NotePreview } from "@tenonade/protocol";
import { agentEnv, run } from "../runtime/discovery.js";
import { proxyFetch } from "../runtime/proxy.js";
import { executable, windowsPath } from "../runtime/stdio.js";
import { mimeType } from "../storage/attachments.js";
import { plainMarkdown } from "./activity-text.js";
import { parseArticle, type Article } from "./note-parser.js";
import { checkCancelled, fail, RequestError } from "./errors.js";

export const maxNoteBytes = 64 * 1024 * 1024;
const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const maxPage = 8 * 1024 * 1024;
const maxImage = 20 * 1024 * 1024;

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
  if (!/^https?:\/\/[^\s/]+\S*$/i.test(value)) fail("InvalidArguments", "Expected an HTTP(S) URL");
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
    const response = await proxyFetch(url.href, { signal, redirect: "manual", headers: { "Accept-Encoding": "identity", "User-Agent": userAgent } });
    if (!response.ok) {
      await response.body?.cancel();
      status(response.status);
      const location = response.headers.get("location");
      const next = location && httpUrl(location, url.href);
      if (!next) break;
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
    title: text(m.title ?? m.ogTitle), site: text(m.ogSiteName), author: text(m.author),
    published: text(m.publishedTime ?? m["article:published_time"]), summary: text(m.description ?? m.ogDescription), image: text(m.ogImage) };
}

function date(value?: string) {
  const day = value?.match(/^\d{4}-\d\d-\d\d/)?.[0];
  if (day && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day)) return day;
}

// 两种提取器都输出内联链接。跳过代码里的示例，下载失败仍保留完整网址。
async function images(article: Article, root: string, signal: AbortSignal) {
  const links = /~~~[\s\S]*?~~~|```[\s\S]*?```|`[^`\n]*`|(!?)\[(?:\\.|[^[\]\\\n])*\]\((<[^>\n]+>|(?:\\.|[^\s()\\]|\([^\s()]*\))+)(?:\s+"[^"\n]*")?\)/g;
  const files = new Map<string, string>();
  function replace(markdown: string, collect: boolean) {
    return markdown.replace(links, (match, image, href) => {
      if (!href) return match;
      const url = httpUrl(href.replace(/^<|>$/g, "").replace(/\\([()])/g, "$1"), article.base);
      if (!url) return match;
      if (image && article.imageUrls && !article.imageUrls.has(url.href)) return match.slice(1);
      if (collect && image && files.size < 256) files.set(url.href, "");
      const path = image && files.get(url.href) || url.href.replaceAll("(", "%28").replaceAll(")", "%29");
      return match.replace("](" + href, () => "](" + path);
    });
  }
  const initialBytes = Buffer.byteLength(replace(article.markdown, true));
  let imageBytes = 0;
  let imageCount = 0;
  if (files.size) await mkdir(join(root, "images"), { mode: 0o700 });
  const queue = files.keys();
  async function worker() {
    for (const href of queue) {
      let bytes: Buffer;
      try {
        ({ bytes } = await download(new URL(href), Math.min(maxImage, maxNoteBytes - initialBytes - imageBytes), signal));
      } catch {
        checkCancelled(signal);
        continue;
      }
      const mime = bytes.toString("latin1", 4, 12) === "ftypavif" ? "image/avif" : mimeType(bytes.subarray(0, 16), false);
      if (!mime.startsWith("image/") || initialBytes + imageBytes + bytes.length > maxNoteBytes) continue;
      const path = "images/" + (++imageCount) + "." + mime.slice(6);
      imageBytes += bytes.length;
      await writeFile(join(root, path), bytes, { mode: 0o600, flag: "wx" });
      files.set(href, path);
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: Math.min(4, files.size) }, worker));
  for (const result of workers) if (result.status === "rejected") throw result.reason;
  const markdown = replace(article.markdown, false);
  const cover = article.image && httpUrl(article.image, article.base);
  const coverPath = cover && files.get(cover.href) || Array.from(files.values()).find(Boolean);
  return { markdown, imageCount, coverPath, imageBytes };
}

export async function fetchArticle(command: FetchNote, root: string, signal: AbortSignal) {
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
  const { markdown, imageCount, coverPath, imageBytes } = await images(article, root, signal);
  const totalBytes = imageBytes + Buffer.byteLength(markdown);
  if (Array.from(markdown).length > 131072 || totalBytes > maxNoteBytes) fail("FileTooLarge", "Article exceeds note limits");
  checkCancelled(signal);
  await writeFile(join(root, "body.md"), markdown, { mode: 0o600, flag: "wx" });
  const title = shorten(article.title || "") || shorten(markdown.split("\n", 1)[0]!) || shorten(command.url);
  const description = shorten((article.summary ?? "").replace(/\\x0d\\x0a|\\x0[ad]/gi, "\n"), 2000);
  // 标记来源，改正文时只重算自动摘要。标记随正文目录一起提交或回滚。
  if (!description) await writeFile(join(root, "summary-from-body"), "", { mode: 0o600, flag: "wx" });
  const fields: Omit<NotePreview, "type" | "draftId" | "method"> = {
    title,
    site: shorten(article.site ?? "") || undefined, author: shorten(article.author ?? "") || undefined,
    publishedDate: date(article.published), summary: description || bodySummary(markdown, title), imageCount, coverPath,
  };
  return { fields, totalBytes, method };
}
