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
  const { PhotonImage, resize, SamplingFilter } = await import("@silvia-odwyer/photon-node");
  const image = PhotonImage.new_from_byteslice(workerData.mode === "svg" ? await renderSvg(workerData.bytes) : workerData.bytes);
  const w = image.get_width(), h = image.get_height();
  // 112 像素的 RGBA 即使无损编码也可控制在 64 KiB 内。保留透明度，非方图居中。
  const icon = workerData.mode !== "session";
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
