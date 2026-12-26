import type { Message, RemoteRunData } from "@tenonade/protocol";
import { fail } from "./core/errors.js";

export const maxFrameBytes = 1024 * 1024;

export function isRunOutput(data: RemoteRunData) {
  return data.type === "ItemAdded" || data.type === "ItemUpdated" || data.type === "ItemDelta" ||
    data.type === "BackgroundTool" || data.type === "ChildStarted" || data.type === "ChildEnded" || data.type === "TurnEnded";
}

export function encodeFrame(message: Message): string {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line) > maxFrameBytes) fail("FrameTooLarge", "Message exceeds 1 MiB");
  return line;
}

export function encode(message: Message): string {
  return encodeFrame(message) + "\n";
}

// StreamData 的 streamId 是固定长度的 UUID。写前保证这条事件可以通过 socket 补推。
const envelope = Buffer.byteLength(JSON.stringify({
  type: "StreamData", streamId: "0".repeat(36), event: null,
})) - "null".length;

export const maxEventBytes = maxFrameBytes - envelope;

export function checkEventSize(payload: string) {
  if (Buffer.byteLength(payload) + envelope > maxFrameBytes) fail("FrameTooLarge", "Event exceeds 1 MiB");
}

// Unix socket 和插件 stdio 共用字节上限，收到完整一行后再解码。
export function lineReader(receive: (frame: Buffer) => void) {
  let chunks: Buffer[] = [];
  let size = 0;
  return (data: Buffer) => {
    let start = 0;
    while (start < data.length) {
      const newline = data.indexOf(10, start);
      const part = data.subarray(start, newline === -1 ? data.length : newline);
      size += part.length;
      if (size > maxFrameBytes) throw new Error("Frame exceeds 1 MiB");
      chunks.push(part);
      if (newline === -1) return;
      receive(Buffer.concat(chunks, size));
      chunks = [];
      size = 0;
      start = newline + 1;
    }
  };
}
