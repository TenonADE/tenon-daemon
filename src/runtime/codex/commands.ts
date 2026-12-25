import { fields, untilAbort, type AppServer, type Incoming } from "./rpc.js";
import type { RuntimeTool, TurnCallbacks } from "../driver.js";
import { command, status } from "./events.js";
import { string } from "../stdio.js";

// processId 是 app-server 的终端标识，不能当成本机 PID。按原生轮次隔离迟到的启动通知。
export class Commands {
  private readonly turns = new Map<string, { ids: Set<string>; interrupted: boolean }>();
  private readonly pending = new Set<Promise<void>>();

  private readonly background = new Map<string, { item: RuntimeTool; finish?: (item: RuntimeTool) => void }>();

  constructor(private server: AppServer, private threadId: string, private changed: () => void) {}

  get running() { return this.background.size > 0; }

  watch(turnId: string, item: RuntimeTool, callbacks: TurnCallbacks) {
    this.background.set(turnId + ":" + item.id, { item, finish: callbacks.backgroundTool?.(item.id) });
  }

  close() {
    for (const { item, finish } of this.background.values()) finish?.({ ...item, status: "cancelled" });
    this.background.clear();
  }

  private get(id: string) {
    let turn = this.turns.get(id);
    if (!turn) {
      turn = { ids: new Set(), interrupted: false };
      this.turns.set(id, turn);
      if (this.turns.size > 16) this.turns.delete(this.turns.keys().next().value!);
    }
    return turn;
  }

  receive({ method, params }: Incoming) {
    if (params.threadId !== this.threadId || (method !== "item/started" && method !== "item/completed")) return;
    const item = fields(params.item);
    const turnId = string(params.turnId), processId = string(item.processId);
    // 向旧终端写入并不转移其归属。中断时原生端也可能把仍存活的命令标为 failed。
    if (!turnId || item.type !== "commandExecution" || item.source === "unifiedExecInteraction") return;
    const turn = this.get(turnId);
    if (method === "item/completed") {
      const key = turnId + ":" + item.id;
      const job = this.background.get(key);
      if (job) {
        this.background.delete(key);
        job.finish?.(command(job.item.id, item, status(item, true), job.item));
        this.changed();
      }
      if (processId && !turn.interrupted && (item.status === "completed" || typeof item.exitCode === "number")) turn.ids.delete(processId);
    } else if (processId && !turn.ids.has(processId)) {
      turn.ids.add(processId);
      if (turn.interrupted) this.terminate(processId);
    }
  }

  interrupt(id: string) {
    const turn = this.get(id);
    if (turn.interrupted) return;
    turn.interrupted = true;
    for (const processId of turn.ids) this.terminate(processId);
  }

  private terminate(processId: string) {
    const cleanup = this.server.request("thread/backgroundTerminals/terminate", {
      threadId: this.threadId, processId,
    }, 1000).then(() => {}, () => {
      console.warn("Codex command termination unconfirmed", processId);
    }).finally(() => this.pending.delete(cleanup));
    this.pending.add(cleanup);
  }

  async drain() {
    if (!this.pending.size) return;
    // 等待期间还可能收到本轮命令的启动通知。
    const deadline = AbortSignal.timeout(1500);
    while (this.pending.size && !deadline.aborted) {
      await untilAbort(Promise.all(this.pending), deadline).catch(() => {});
    }
  }
}
