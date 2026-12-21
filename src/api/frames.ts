import type { Socket } from "node:net";
import type { Writable } from "node:stream";
import { decodeMessage, type Message } from "@tenonade/protocol";
import { lineReader } from "../wire.js";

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
  const read = lineReader(frame => {
    if (socket.destroyed || socket.writableEnded) return;
    let message: Message | undefined;
    try {
      message = decodeFrame(frame);
    } catch {
      invalid();
      return;
    }
    receive(message);
  });
  socket.on("data", (data: Buffer) => {
    try {
      read(data);
    } catch {
      socket.destroy();
    }
  });
}
