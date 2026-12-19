import type { Socket } from "node:net";
import type { Writable } from "node:stream";
import { decodeMessage, type Message } from "@tenonade/protocol";
import { maxFrameBytes } from "../wire.js";

export interface FrameSink {
  output: Writable;
  send(message: Message): boolean;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function decodeFrame(frame: Uint8Array) {
  return decodeMessage(JSON.parse(utf8.decode(frame)));
}

export function readFrames(
  socket: Socket,
  receive: (message: Message | undefined) => void,
  invalid: () => void,
) {
  let chunks: Buffer[] = [];
  let size = 0;
  socket.on("data", (data: Buffer) => {
    let start = 0;
    while (start < data.length && !socket.destroyed && !socket.writableEnded) {
      const newline = data.indexOf(10, start);
      const part = data.subarray(start, newline === -1 ? data.length : newline);
      size += part.length;
      if (size > maxFrameBytes) {
        socket.destroy();
        return;
      }
      chunks.push(part);
      if (newline === -1) return;
      let message: Message | undefined;
      try {
        message = decodeFrame(Buffer.concat(chunks, size));
      } catch {
        invalid();
        return;
      }
      chunks = [];
      size = 0;
      receive(message);
      start = newline + 1;
    }
  });
}
