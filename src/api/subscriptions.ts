// 回放水位语义参考 t3code EventSink.ts，独立实现。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { randomUUID } from "node:crypto";
import type { Credit, Runtime, Subscribe, Subscribed } from "@tenonade/protocol";
import { fail, isFrameTooLarge } from "../core/errors.js";
import type { RuntimeRegistry } from "../runtime/registry.js";
import type { Store } from "../storage/store.js";
import { encodeFrame } from "../wire.js";
import type { FrameSink } from "./frames.js";

interface Stream {
  sessionId: string;
  cursor: number;
  highWater: number;
  latest: number;
  credit: number;
  replayOnly: boolean;
  dispose: () => void;
}

const maxBacklog = 5000;

export class Subscriptions {
  private readonly streams = new Map<string, Stream>();
  private readonly runtimeUpdates = new Map<string, Runtime>();
  private stopRuntimes?: () => void;
  private scheduled = false;

  constructor(private readonly sink: FrameSink, private readonly store: Store) {
    sink.output.on("drain", () => this.schedule());
    sink.output.once("close", () => {
      this.stopRuntimes?.();
      for (const stream of this.streams.values()) stream.dispose();
      this.streams.clear();
    });
  }

  watchRuntimes(registry: RuntimeRegistry, enabled: boolean) {
    if (!enabled) {
      this.stopRuntimes?.();
      this.stopRuntimes = undefined;
      this.runtimeUpdates.clear();
      return;
    }
    // 在取快照前监听。沿用 drain 调度，响应先发，背压期间每个 Runtime 只留最新值。
    this.stopRuntimes ??= registry.subscribe(runtime => {
      this.runtimeUpdates.set(runtime.id, runtime);
      this.schedule();
    });
  }

  start({ sessionId, cursor }: Subscribe): Subscribed {
    this.store.session(sessionId);
    const streamId = randomUUID();
    // 先监听提交，再取 H。监听器只记最新水位，事件正文始终从日志按序读取。
    const stream = { sessionId, cursor, highWater: 0, latest: 0, credit: 0, replayOnly: false };
    const dispose = this.store.subscribe(sessionId, seq => {
      if (seq <= stream.highWater) return;
      stream.latest = Math.max(stream.latest, seq);
      if (stream.credit) this.schedule();
    });
    const highWater = this.store.highWater(sessionId);
    if (cursor > highWater) {
      dispose();
      fail("InvalidCursor", "Cursor is ahead of the session");
    }
    stream.highWater = highWater;
    stream.latest = Math.max(stream.latest, highWater);
    this.streams.set(streamId, Object.assign(stream, { dispose }));
    return { type: "Subscribed", streamId, highWater };
  }

  credit({ streamId, credit }: Credit) {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    stream.credit = Math.min(Number.MAX_SAFE_INTEGER, stream.credit + credit);
    this.schedule();
  }

  end(streamId: string) {
    const stream = this.streams.get(streamId);
    if (!stream) fail("StreamNotFound", "Unknown stream");
    stream.dispose();
    this.streams.delete(streamId);
    this.sink.send({ type: "StreamEnd", streamId });
  }

  private schedule() {
    if (this.scheduled || this.sink.output.writableNeedDrain) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (!this.sink.output.writable) return;
      try {
        this.flush();
      } catch {
        this.sink.output.destroy();
      }
    });
  }

  private flush() {
    for (const [id, runtime] of this.runtimeUpdates) {
      if (this.sink.output.writableNeedDrain) return;
      this.runtimeUpdates.delete(id);
      if (!this.sink.send({ type: "RuntimeUpdated", runtime })) return;
    }
    for (const [streamId, stream] of this.streams) {
      if (this.sink.output.writableNeedDrain) return;
      const { sessionId, latest, cursor, highWater, credit } = stream;
      if (!credit || cursor === latest) continue;
      if (!stream.replayOnly && latest - cursor > maxBacklog) {
        // 快照没有分页。若响应放不进单帧，则保留原游标，继续逐页补推。
        try {
          encodeFrame({ type: "Response", requestId: streamId, result: this.store.snapshot(sessionId) });
        } catch (error) {
          if (!isFrameTooLarge(error)) throw error;
          stream.replayOnly = true;
        }
        if (!stream.replayOnly) {
          const event = { type: "SnapshotRequired" as const, sessionId, seq: latest };
          this.sink.send({ type: "StreamData", streamId, event });
          this.end(streamId);
          continue;
        }
      }
      const through = cursor < highWater ? highWater : latest;
      const page = this.store.events(sessionId, cursor, through, Math.min(credit, 64));
      for (const event of page) {
        stream.credit--;
        stream.cursor = event.seq;
        if (!this.sink.send({ type: "StreamData", streamId, event })) return;
      }
      if (stream.credit && stream.cursor < latest) this.schedule();
    }
  }
}
