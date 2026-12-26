import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

// 解码和缩放在独立线程里进行，避免大图阻塞对话、审批和心跳。一次解码结束就释放 WASM 内存。
if (!isMainThread && workerData?.kind === "sessionThumbnail") {
  const { PhotonImage, resize, SamplingFilter } = await import("@silvia-odwyer/photon-node");
  const image = PhotonImage.new_from_byteslice(workerData.bytes);
  const w = image.get_width(), h = image.get_height();
  const scale = Math.min(1, 340 / Math.max(w, h));
  const thumb = resize(image, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)), SamplingFilter.Triangle);
  parentPort!.postMessage(thumb.get_bytes());
}

export function thumbnail(bytes: Buffer, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { kind: "sessionThumbnail", bytes } });
    const stop = () => { void worker.terminate(); };
    const timeout = setTimeout(stop, 10_000);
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
