import { createRequire } from "node:module";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

export type Article = {
  markdown: string; base: string; title?: string; site?: string; author?: string;
  published?: string; summary?: string; image?: string; imageUrls?: Set<string>;
};

function decode(bytes: Uint8Array, contentType: string | null) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const charset = contentType?.match(/\bcharset\s*=\s*["']?([\w.-]+)/i)?.[1]
    ?? head.match(/<meta\b[^>]*?\bcharset\s*=\s*["']?([\w.-]+)/i)?.[1];
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

async function extract(bytes: Uint8Array, base: string, contentType: string | null): Promise<Article | null> {
  const { hostname } = new URL(base);
  // linkedom 的声明与全局 DOM 类型冲突，只加载实际需要的 HTML 解析入口。
  const { parseHTML }: { parseHTML(html: string): { document: Document } } = createRequire(import.meta.url)("linkedom");
  const { document } = parseHTML(decode(bytes, contentType));
  if (document.querySelector('input[type="password"]') && !document.querySelector("article")) {
    return null;
  }
  if (hostname === "github.com") {
    for (const n of document.querySelectorAll(".react-line-number")) n.remove();
  }
  // 公众号正文要等脚本运行才可见。只读取原始页面中的内容。
  const wechat = hostname === "mp.weixin.qq.com" && document.querySelector("#js_content");
  if (wechat) wechat.removeAttribute("style");
  const { Defuddle } = await import("defuddle/node");
  const result = await Defuddle(document, base, { useAsync: false, separateMarkdown: true,
    removeSmallImages: false, contentSelector: wechat ? "#js_content" : undefined });
  // Defuddle 也会把视频等嵌入转成 ![](...)。只允许正文 img 的地址进入下载队列。
  const imageUrls = new Set<string>();
  for (const img of parseHTML(result.content).document.querySelectorAll("img")) {
    const sources = img.getAttribute("srcset")?.split(/,\s+/).map(s => s.split(/\s+/)[0]) ?? [];
    for (const src of [img.getAttribute("src"), ...sources]) {
      const resolved = src && URL.parse(src, base);
      if (resolved) imageUrls.add(resolved.href);
    }
  }
  return { base, imageUrls, markdown: result.contentMarkdown ?? "", title: result.title, site: result.site,
    author: result.author, published: result.published, summary: result.description, image: result.image };
}

if (!isMainThread && workerData?.kind === "noteArticle") {
  const { bytes, base, contentType } = workerData;
  parentPort!.postMessage(await extract(bytes, base, contentType));
}

// DOM 构建、正文识别和 Markdown 转换都可能长时间占用 CPU。超时或取消时直接终止线程。
export function parseArticle(bytes: Buffer, base: string, contentType: string | null, signal: AbortSignal, timeout = 10_000) {
  return new Promise<Article | null>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL(import.meta.url), { workerData: { kind: "noteArticle", bytes, base, contentType } });
    const stop = () => { void worker.terminate(); };
    const timer = setTimeout(stop, timeout);
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      reject(signal.reason ?? new Error("Note parsing stopped"));
    });
  });
}
