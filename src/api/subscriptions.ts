// 回放水位语义参考 t3code EventSink.ts，独立实现。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { randomUUID } from "node:crypto";
import type {
  ActivityNotice, ActivitySummary, AttentionRef, Credit, GetPluginView, JsonValue, ListChanged, OpenPluginPanel, PeerEvent, PluginContext, PluginPanelMessage, PluginPanelOpened, RemoteRunEvent,
  PluginUpdated, PluginViewChanged, Runtime, Subscribe, Subscribed, WatchRemoteDelegation,
} from "@tenonade/protocol";
import type { PanelClose, ViewChanged } from "@tenonade/protocol/plugin-rpc";
import { fail, isFrameTooLarge } from "../core/errors.js";
import type { PluginHost } from "../plugins/host.js";
import type { RuntimeRegistry } from "../runtime/registry.js";
import { changed } from "../storage/remote.js";
import type { Store } from "../storage/store.js";
import { encodeFrame, isRunOutput, maxFrameBytes } from "../wire.js";
import type { FrameSink } from "./frames.js";

interface Stream {
  sessionId: string;
  cursor: number;
  highWater: number;
  latest: number;
  credit: number;
  replayOnly: boolean;
  paged: boolean;
  dispose: () => void;
}

interface PeerStream {
  childId: string;
  credit: number;
  cursor: number;
  dirty: boolean;
  frames: Generator<PeerEvent>;
  authorize: () => void;
  preview?: (ref: AttentionRef) => AttentionRef;
  dispose: () => void;
}

interface PanelStream {
  credit: number;
  pending: (PromiseWithResolvers<void> & { payload: JsonValue })[];
  handle?: Awaited<ReturnType<PluginHost["openPanel"]>>;
}

function* peerFrames(streamId: string, event: PeerEvent): Generator<PeerEvent> {
  if (event.type !== "RemoteReceipt" || !event.receipt ||
      Buffer.byteLength(JSON.stringify({ type: "PeerStreamData", streamId, event })) <= maxFrameBytes) {
    yield event;
    return;
  }
  const { receipt, ...base } = event;
  const { text, status } = receipt;
  yield { ...base, receipt: { ...receipt, text: "", partial: true } };
  let seq = 0;
  for (const part of textChunks(text)) {
    yield { ...base, delta: { type: "ItemDelta", seq: ++seq, field: "result", sessionId: base.key.parentSessionId,
      itemId: base.key.delegationId, delta: part.text, endStatus: part.last ? status : undefined } };
  }
}

// 每个 UTF-16 码元 JSON 转义后至多 6 字节，不拆开代理对。
function* textChunks(text: string) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 128 * 1024, text.length);
    if (text.codePointAt(end - 1)! > 0xffff) end--;
    yield { text: text.slice(start, end), last: end === text.length };
    start = end;
  }
}

function* outputFrames({ data, ...base }: RemoteRunEvent): Generator<RemoteRunEvent, void> {
  for (const part of textChunks(JSON.stringify(data))) {
    yield { ...base, data: { type: "OutputChunk", ...part } };
  }
}

const maxBacklog = 5000;
// 只有短文字变化时，每个会话最多这么久推一次。
const textInterval = 1000;
// 正常的插件会等上一条发出，超过说明它没有等待。
const maxPanelBacklog = 256;

export class Subscriptions {
  private readonly streams = new Map<string, Stream>();
  private readonly peerStreams = new Map<string, PeerStream>();
  private readonly runs = new Map<string, { credit: number; pending: RemoteRunEvent[]; chunks?: Generator<RemoteRunEvent, void>; dispose: () => void }>();
  private readonly panels = new Map<string, PanelStream>();
  private readonly runtimeUpdates = new Map<string, Runtime>();
  private readonly pluginUpdates = new Map<string, PluginUpdated | PluginViewChanged>();
  private readonly stopViews = new Map<string, () => void>();
  private readonly stopLists = new Map<ListChanged["list"], () => void>();
  private readonly listUpdates = new Set<ListChanged["list"]>();
  private readonly activityUpdates = new Map<string, Map<string | undefined, ActivityNotice>>();
  private overview = false;
  private readonly textTimers = new Map<string, NodeJS.Timeout>();
  private readonly sentTexts = new Map<string, string | undefined>();
  private describe?: (activity: ActivitySummary) => ActivitySummary;
  private stopPlugins?: () => void;
  private stopRuntimes?: () => void;
  private scheduled = false;

  constructor(private readonly sink: FrameSink, private readonly store: Store) {
    const onDeleted = (sessionIds: string[]) => {
      const dropped = new Set(sessionIds);
      for (const [streamId, stream] of this.streams) {
        if (!dropped.has(stream.sessionId)) continue;
        stream.dispose();
        this.streams.delete(streamId);
        if (this.sink.output.writable) this.sink.send({ type: "StreamEnd", streamId, reason: "deleted" });
      }
      for (const id of dropped) {
        this.activityUpdates.delete(id);
        clearTimeout(this.textTimers.get(id));
        this.textTimers.delete(id);
        this.sentTexts.delete(id);
      }
    };
    this.store.lists.on("deleted", onDeleted);
    sink.output.on("drain", () => this.schedule());
    sink.output.once("close", () => {
      this.store.lists.off("deleted", onDeleted);
      this.stopPlugins?.();
      for (const stop of this.stopLists.values()) stop();
      for (const stop of this.stopViews.values()) stop();
      this.stopRuntimes?.();
      for (const stream of this.streams.values()) stream.dispose();
      this.streams.clear();
      for (const stream of this.peerStreams.values()) stream.dispose();
      this.peerStreams.clear();
      for (const stream of this.runs.values()) stream.dispose();
      this.runs.clear();
      for (const id of this.panels.keys()) this.dropPanel(id, "detached");
    });
  }

  watchPlugins(host: PluginHost, enabled: boolean) {
    this.stopPlugins?.();
    this.stopPlugins = undefined;
    if (!enabled) {
      for (const [key, update] of this.pluginUpdates) {
        if (update.type === "PluginUpdated") this.pluginUpdates.delete(key);
      }
      return;
    }
    const changed = (update: PluginUpdated) => {
      this.pluginUpdates.set(update.pluginId, update);
      this.schedule();
    };
    host.on("plugin", changed);
    this.stopPlugins = () => host.off("plugin", changed);
  }

  async pluginView(host: PluginHost, command: GetPluginView, getContext: () => PluginContext, signal: AbortSignal) {
    const { pluginId, viewId, sessionId, projectId, subscribe } = command;
    const key = JSON.stringify([pluginId, viewId, sessionId, projectId]);
    if (subscribe === false) {
      this.stopViews.get(key)?.();
      this.stopViews.delete(key);
      this.pluginUpdates.delete(key);
    }
    const context = getContext();
    if (!subscribe || this.stopViews.has(key)) return host.view(command, context, signal);

    // 插件可能在异步读取视图期间报告变化。先记下，等快照响应后再推。
    let loading = true, dirty = false;
    const push = () => {
      this.pluginUpdates.set(key, { type: "PluginViewChanged", pluginId, viewId, sessionId, projectId });
      this.schedule();
    };
    const changed = (id: string, change: ViewChanged["params"]) => {
      if (id !== pluginId || (change.viewId ?? viewId) !== viewId || (change.sessionId ?? sessionId) !== sessionId) return;
      if (loading) dirty = true;
      else push();
    };
    const release = host.hold(pluginId, sessionId);
    const stop = () => {
      host.off("view", changed);
      release();
    };
    host.on("view", changed);
    this.stopViews.set(key, stop);
    try {
      const view = await host.view(command, context, signal);
      loading = false;
      if (dirty && this.stopViews.get(key) === stop) push();
      return view;
    } catch (error) {
      stop();
      if (this.stopViews.get(key) === stop) this.stopViews.delete(key);
      throw error;
    }
  }

  async openPanel(host: PluginHost, command: OpenPluginPanel, context: PluginContext, signal: AbortSignal): Promise<PluginPanelOpened> {
    const streamId = randomUUID();
    const panel: PanelStream = { credit: 0, pending: [] };
    this.panels.set(streamId, panel);
    try {
      const handle = await host.openPanel(command, context, streamId, {
        push: payload => {
          if (panel.pending.length >= maxPanelBacklog) fail("PanelBusy", "Wait for earlier panel messages");
          const sent = Promise.withResolvers<void>();
          panel.pending.push({ ...sent, payload });
          if (panel.credit) this.schedule();
          return sent.promise;
        },
        end: reason => {
          if (this.dropPanel(streamId, "detached")) this.sink.send({ type: "StreamEnd", streamId, reason });
        },
      }, signal);
      // 等待期间连接断开，或插件已经停止。
      if (!this.panels.has(streamId)) {
        handle.close("detached");
        fail("PluginUnavailable", "Panel closed while opening");
      }
      panel.handle = handle;
      return { type: "PluginPanelOpened", streamId, context };
    } catch (error) {
      this.dropPanel(streamId, "detached");
      throw error;
    }
  }

  sendPanel({ streamId, payload }: PluginPanelMessage) {
    const handle = this.panels.get(streamId)?.handle;
    if (!handle) fail("StreamNotFound", "Unknown stream");
    handle.send(payload);
  }

  closePanel(streamId: string, reason: PanelClose["params"]["reason"]) {
    if (!this.dropPanel(streamId, reason)) fail("StreamNotFound", "Unknown stream");
    this.sink.send({ type: "StreamEnd", streamId });
  }

  private dropPanel(streamId: string, reason: PanelClose["params"]["reason"]) {
    const panel = this.panels.get(streamId);
    if (!panel) return false;
    this.panels.delete(streamId);
    for (const { reject } of panel.pending) reject(new Error("Panel closed"));
    panel.handle?.close(reason);
    return true;
  }

  listChanged(list: ListChanged["list"]) {
    this.listUpdates.add(list);
    this.schedule();
  }

  /** describe 给摘要补上总管的短文字，不提供时也不因文字变化而推送。 */
  watchList(list: ListChanged["list"], enabled: boolean, activities = false, describe?: (activity: ActivitySummary) => ActivitySummary, overview = false) {
    if (!enabled) {
      this.stopLists.get(list)?.();
      this.stopLists.delete(list);
      this.listUpdates.delete(list);
      if (list === "sessions") this.activityUpdates.clear();
      return;
    }
    if (this.stopLists.has(list)) return;
    const changed = (which: ListChanged["list"]) => {
      if (which === list) this.listChanged(list);
    };
    const active = (sessionId: string, notices?: ActivityNotice[]) => {
      // 背压时合并同一条目和同一会话的轮次结果。列表重读不会重放通知。
      const changes = this.activityUpdates.get(sessionId) ?? new Map<string | undefined, ActivityNotice>();
      if (overview && notices) for (const notice of notices) changes.set(notice.itemId, notice);
      this.activityUpdates.set(sessionId, changes);
      this.schedule();
    };
    // 到时间才取值，所以最后一次变化总会推出去。
    const progress = (sessionId: string) => {
      if (this.textTimers.has(sessionId)) return;
      this.textTimers.set(sessionId, setTimeout(() => {
        this.textTimers.delete(sessionId);
        if (describe!(this.store.activity(sessionId)).text !== this.sentTexts.get(sessionId)) active(sessionId);
      }, textInterval));
    };
    const { lists } = this.store;
    lists.on("changed", changed);
    if (list === "sessions" && activities) {
      lists.on("activity", active);
      this.overview = overview;
      if (overview) lists.on("overview", active);
      this.describe = describe;
      if (describe) lists.on("progress", progress);
    }
    this.stopLists.set(list, () => {
      lists.off("changed", changed);
      lists.off("activity", active);
      lists.off("overview", active);
      lists.off("progress", progress);
      if (list !== "sessions") return;
      for (const timer of this.textTimers.values()) clearTimeout(timer);
      this.textTimers.clear();
      this.sentTexts.clear();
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

  start({ sessionId, cursor }: Subscribe, replayOnly = false, paged = false): Subscribed {
    this.store.session(sessionId);
    const streamId = randomUUID();
    // 先监听提交，再取 H。监听器只记最新水位，事件正文始终从日志按序读取。
    const stream = { sessionId, cursor, highWater: 0, latest: 0, credit: 0, replayOnly, paged };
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

  watchRemote(source: string, childId: string, command: WatchRemoteDelegation, authorize: () => void,
    preview?: PeerStream["preview"]): Subscribed {
    const { remote } = this.store;
    const streamId = randomUUID();
    const dispose = remote.subscribe(childId, () => {
      stream.dirty = true;
      if (stream.credit) this.schedule();
    });
    let snapshot;
    try {
      snapshot = remote.snapshot(source, command);
    } catch (error) {
      dispose();
      throw error;
    }
    const { record, sequences } = snapshot;
    const { changeSeq: highWater, delegation: { revision } } = record;
    function* replay() {
      let hasSnapshot = false;
      for (const seq of sequences) {
        const event = remote.event(childId, seq)!;
        yield* peerFrames(streamId, event);
        hasSnapshot = seq === highWater && event.type === "RemoteDelegationChanged";
      }
      if (!hasSnapshot) yield changed(record);
    }
    const stream: PeerStream = { childId, cursor: highWater, dirty: true, credit: 0, frames: replay(), authorize, preview, dispose };
    // 同一连接按原键重订时释放旧的回放游标和监听。
    for (const [id, old] of this.peerStreams) {
      if (old.childId === childId) this.end(id);
    }
    this.peerStreams.set(streamId, stream);
    return { type: "Subscribed", streamId, highWater, revision };
  }

  watchRun(dispose: () => void) {
    const streamId = randomUUID();
    this.runs.set(streamId, { credit: 0, pending: [], dispose });
    return streamId;
  }

  pushRun(streamId: string, event: RemoteRunEvent) {
    const stream = this.runs.get(streamId);
    if (!stream) return;
    if (stream.pending.length >= maxBacklog) return this.end(streamId);
    stream.pending.push(event);
    if (stream.credit) this.schedule();
  }

  credit({ streamId, credit }: Credit) {
    const stream = this.streams.get(streamId) ?? this.peerStreams.get(streamId) ?? this.runs.get(streamId) ?? this.panels.get(streamId);
    if (!stream) return;
    stream.credit = Math.min(Number.MAX_SAFE_INTEGER, stream.credit + credit);
    this.schedule();
  }

  end(streamId: string) {
    if (this.panels.has(streamId)) return this.closePanel(streamId, "detached");
    const stream = this.streams.get(streamId) ?? this.peerStreams.get(streamId) ?? this.runs.get(streamId);
    if (!stream) fail("StreamNotFound", "Unknown stream");
    this.runs.delete(streamId);
    stream.dispose();
    this.streams.delete(streamId);
    this.peerStreams.delete(streamId);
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
    for (const [streamId, stream] of this.runs) {
      while (stream.credit && (stream.chunks || stream.pending.length)) {
        if (this.sink.output.writableNeedDrain) return;
        const event = stream.chunks ? stream.chunks.next().value : stream.pending.shift();
        if (!event) {
          stream.chunks = undefined;
          continue;
        }
        try {
          const ready = this.sink.send({ type: "PeerStreamData", streamId, event });
          stream.credit--;
          if (!ready) return;
        } catch (error) {
          if (!isFrameTooLarge(error)) throw error;
          // 同一条输出发完再取下一条，每段按帧扣 credit。
          if (isRunOutput(event.data)) {
            stream.chunks = outputFrames(event);
            continue;
          }
          this.end(streamId);
          break;
        }
      }
    }
    for (const [streamId, stream] of this.peerStreams) {
      if (this.sink.output.writableNeedDrain) return;
      if (!stream.credit || !stream.dirty) continue;
      stream.authorize();
      while (stream.credit) {
        const frame = stream.frames.next();
        if (frame.done) {
          const next = this.store.remote.event(stream.childId, stream.cursor + 1);
          if (!next) {
            stream.dirty = false;
            break;
          }
          stream.cursor = next.changeSeq;
          stream.frames = peerFrames(streamId, next);
          continue;
        }
        stream.credit--;
        const event = frame.value;
        // 历史变化只保存定位，发送前按连接和当前回调附上仍有效的摘要。
        if (stream.preview && event.type === "RemoteDelegationChanged" && event.pending) {
          event.pending = event.pending.map(stream.preview);
        }
        if (!this.sink.send({ type: "PeerStreamData", streamId, event })) return;
      }
    }
    for (const [key, update] of this.pluginUpdates) {
      if (this.sink.output.writableNeedDrain) return;
      this.pluginUpdates.delete(key);
      if (!this.sink.send(update)) return;
    }
    for (const [id, runtime] of this.runtimeUpdates) {
      if (this.sink.output.writableNeedDrain) return;
      this.runtimeUpdates.delete(id);
      if (!this.sink.send({ type: "RuntimeUpdated", runtime })) return;
    }
    for (const list of this.listUpdates) {
      if (this.sink.output.writableNeedDrain) return;
      this.listUpdates.delete(list);
      if (!this.sink.send({ type: "ListChanged", list })) return;
    }
    // 发送时才取最新的状态。通知只带定位，已解决的请求不再提示。
    for (const [sessionId, changes] of this.activityUpdates) {
      if (this.sink.output.writableNeedDrain) return;
      this.activityUpdates.delete(sessionId);
      if (!this.store.find(sessionId)) continue;
      let activity = this.store.activity(sessionId, this.overview);
      if (this.describe) {
        activity = this.describe(activity);
        this.sentTexts.set(sessionId, activity.text);
      }
      const notices = [...changes.values()].filter(n => n.itemId ? activity.waitingCount > 0 : n.seq === activity.endedSeq);
      if (!this.sink.send({ type: "ActivityUpdated", activity, ...(notices.length && { notices }) })) return;
    }
    for (const [streamId, stream] of this.streams) {
      if (this.sink.output.writableNeedDrain) return;
      const { sessionId, latest, cursor, highWater, credit } = stream;
      if (!credit || cursor === latest) continue;
      if (!stream.replayOnly && latest - cursor > maxBacklog) {
        // 协商了 snapshotPaging 的客户端只取最近一页，总能放进单帧。
        // 其他客户端要取整份快照，若响应放不进单帧，则保留原游标，继续逐页补推。
        if (!stream.paged) {
          try {
            encodeFrame({ type: "Response", requestId: streamId, result: this.store.snapshot(sessionId) });
          } catch (error) {
            if (!isFrameTooLarge(error)) throw error;
            stream.replayOnly = true;
          }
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
    // 面板可能一直有输出，排在会话事件之后。
    for (const [streamId, panel] of this.panels) {
      while (panel.credit && panel.pending.length) {
        if (this.sink.output.writableNeedDrain) return;
        const { payload, resolve, reject } = panel.pending.shift()!;
        try {
          this.sink.send({ type: "PluginPanelData", streamId, payload });
          panel.credit--;
          resolve();
        } catch (error) {
          if (!isFrameTooLarge(error)) throw error;
          reject(error);
        }
      }
    }
  }
}
