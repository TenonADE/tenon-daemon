import { EventEmitter } from "node:events";
import { RecordAssembler, splitRecord } from "@tenonade/protocol/connection";
import type { DataChannel } from "node-datachannel";
import type { MessageSocket } from "./lan-server.js";

const highWater = 256 * 1024;
const lowWater = 64 * 1024;

/** 把 DataChannel 包装成与 WebSocket 相同的收发接口，两端通用。 */
export class DirectSocket extends EventEmitter<{ message: [Buffer, boolean]; error: [Error]; close: [] }> implements MessageSocket {
  private readonly assembler = new RecordAssembler();
  private resume?: () => void;

  /** 库在关闭时会先发完手上的少量内容，所以 close 和 terminate 相同。 */
  constructor(private readonly channel: DataChannel, readonly close: () => void, readonly terminate = close) {
    super();
    channel.setBufferedAmountLowThreshold(lowWater);
    channel.onBufferedAmountLow(() => this.resume?.());
    channel.onMessage(data => {
      if (typeof data === "string") return this.terminate();
      let record;
      try {
        record = this.assembler.add(new Uint8Array(data));
      } catch {
        return this.terminate();
      }
      if (record) this.emit("message", Buffer.from(record.buffer), true);
    });
  }

  /** 逐片发送，缓冲到上限就等它降下来。全部交给库之后才回调，由上层的 Writable 继续限流。 */
  send(bytes: Uint8Array, done?: (error?: Error) => void) {
    const fragments = splitRecord(bytes);
    const pump = () => {
      this.resume = undefined;
      try {
        while (this.channel.bufferedAmount() < highWater) {
          const { value, done: finished } = fragments.next();
          if (finished) return done?.();
          this.channel.sendMessageBinary(value);
        }
      } catch (error) {
        return done?.(error as Error);
      }
      this.resume = pump;
    };
    pump();
  }
}
