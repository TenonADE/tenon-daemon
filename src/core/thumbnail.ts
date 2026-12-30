import { readFile } from "node:fs/promises";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

// SVG 只用 WASM 光栅化，禁用本机字体，不解析外部资源，原文不发给客户端。
async function renderSvg(bytes: Uint8Array) {
  const { initWasm, Resvg } = await import("@resvg/resvg-wasm");
  await initWasm(await readFile(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))));
  const svg = new Resvg(bytes, { fitTo: { mode: "width", value: 112 }, font: { loadSystemFonts: false } });
  if (!svg.width || !svg.height || svg.height > svg.width * 4 || svg.imagesToResolve().length) throw new Error("Unsupported SVG icon");
  return svg.render().asPng();
}

// 解码和缩放在独立线程里进行，避免大图阻塞对话、审批和心跳。一次解码结束就释放 WASM 内存。
if (!isMainThread && workerData?.kind === "sessionThumbnail") {
  const { PhotonImage, crop, resize, SamplingFilter } = await import("@silvia-odwyer/photon-node");
  let image = PhotonImage.new_from_byteslice(workerData.mode === "svg" ? await renderSvg(workerData.bytes) : workerData.bytes);
  const icon = workerData.mode !== "session";
  // 产品图按可见轮廓缩放。只去掉全透明外边，保留半透明的抗锯齿、阴影和内部留白。
  if (icon) {
    const width = image.get_width(), height = image.get_height(), pixels = image.get_raw_pixels();
    let left = width, top = height, right = 0, bottom = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!pixels[(y * width + x) * 4 + 3]) continue;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x + 1);
        bottom = y + 1;
      }
    }
    if (!right) throw new Error("Empty project icon");
    if (left || top || right < width || bottom < height) image = crop(image, left, top, right, bottom);
  }
  // 112 像素的 RGBA 即使无损编码也可控制在 64 KiB 内。保留透明度，非方图居中。
  const w = image.get_width(), h = image.get_height();
  const scale = Math.min(1, (icon ? 112 : 340) / Math.max(w, h));
  const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
  const thumb = resize(image, width, height, SamplingFilter.Triangle);
  if (!icon || width === height) parentPort!.postMessage(thumb.get_bytes());
  else {
    const side = Math.max(width, height);
    const pixels = new Uint8Array(side * side * 4), raw = thumb.get_raw_pixels();
    const start = Math.floor((side - height) / 2) * side + Math.floor((side - width) / 2);
    for (let row = 0; row < height; row++) pixels.set(raw.subarray(row * width * 4, (row + 1) * width * 4), (start + row * side) * 4);
    parentPort!.postMessage(new PhotonImage(pixels, side, side).get_bytes());
  }
}

export function thumbnail(bytes: Buffer, signal: AbortSignal, mode: "session" | "icon" | "svg" = "session"): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL(import.meta.url), { workerData: { kind: "sessionThumbnail", bytes, mode } });
    const stop = () => { void worker.terminate(); };
    const timeout = setTimeout(stop, mode === "session" ? 10_000 : 3_000);
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", (data: Uint8Array) => resolve(Buffer.from(data)));
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      reject(new Error("Image decoding stopped"));
    });
  });
}
