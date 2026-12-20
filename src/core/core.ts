import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  CommandResult, CreateSession, Delegate, Delegation, Handoff, Project, Request, Run, SendTurn, Session, SetDelegationTools, Turn,
} from "@tenonade/protocol";
import type { Logger } from "pino";
import { createScratch } from "../paths.js";
import { turnError } from "../runtime/failure.js";
import type { RuntimeEvent } from "../runtime/driver.js";
import { requireCapability, requireConfig, type RuntimeRegistry } from "../runtime/registry.js";
import type { NewEvent, Store } from "../storage/store.js";
import { startTurn, Timeline } from "./timeline.js";
import { Dialogs } from "./dialogs.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import { Delegations, notificationText, permission, transition, update } from "./delegation.js";
import { forkSession } from "./fork.js";
import { readHistory } from "./history.js";
import { changeRun } from "./change-run.js";
import { Runs, type ActiveTurn, type LiveRun } from "./runs.js";
import type { Notification } from "../storage/collaboration.js";

type End = Extract<RuntimeEvent, { type: "TurnEnded" }>;
type Launch = { command: Delegate; controller: AbortController; result: Promise<Delegation> };

export class Core {
  readonly runs: Runs;
  readonly links: Delegations;
  private readonly opening = new Map<string, AbortController>();
  private readonly launching = new Map<string, Launch>();
  private readonly notifying = new Map<string, Promise<void>>();
  private readonly watching = new Set<Promise<void>>();
  private readonly cancelling = new Set<string>();
  private readonly shutdown = new AbortController();
  private readonly pending = new Map<string, { command: string; result: Promise<CommandResult> }>();

  constructor(
    readonly store: Store,
    getProjects: () => Project[],
    readonly registry: RuntimeRegistry,
    private readonly logger: Logger,
    config: string,
  ) {
    this.runs = new Runs(store, getProjects, registry, config);
    this.links = new Delegations(store);
    store.recover();
    this.links.recover();
  }

  async request(request: Request, signal: AbortSignal): Promise<CommandResult> {
    try {
      return await this.dispatch(request, signal);
    } catch (error) {
      // 协作和 v4 新增命令统一返回 NotFound。
      if (error instanceof RequestError && error.detail.type === "CommandError" &&
          ["SessionNotFound", "ProjectNotFound", "RuntimeNotFound"].includes(error.detail.code) &&
          ["Delegate", "CancelDelegation", "CancelSession", "GetDelegationTree", "Handoff", "ReadHistory",
            "SetDelegationTools", "GetSessionInjections", "ForkSession", "SetUnattended", "RefreshRuntime",
            "RefreshQuota", "CheckRuntimeUpdate", "UpdateRuntime"].includes(request.command.type)) {
        fail("NotFound", error.message);
      }
      throw error;
    }
  }

  private async dispatch(request: Request, signal: AbortSignal): Promise<CommandResult> {
    const { command, requestId } = request;
    checkCancelled(signal);
    switch (command.type) {
      case "ListProjects": return { type: "ListProjectsResult", projects: this.runs.projects() };
      case "RefreshQuota": return this.registry.refreshQuota(command.runtimeId);
      case "RefreshRuntime": return this.registry.discover(command.runtimeId, true);
      case "ListRuntimes": return { type: "ListRuntimesResult", runtimes: this.registry.list() };
      case "ListSessions": return { type: "ListSessionsResult", sessions: this.store.listSessions(command.projectId) };
      case "GetSnapshot": return this.store.snapshot(command.sessionId);
      case "GetDelegationTree": {
        const session = this.store.session(command.sessionId);
        return this.links.tree(session, this.registry.get(session.runtimeId).runtime);
      }
      case "GetGlobalDelegationTools": return this.runs.global();
      case "GetSessionInjections": return this.runs.injections(this.store.session(command.sessionId));
      case "ReadHistory":
        this.store.session(command.sessionId);
        return readHistory(this.store.work, command.sessionId, this.runs.replay(command.sessionId), command.cursor);
      case "Delegate": return this.delegate(command, AbortSignal.any([signal, this.shutdown.signal]));
    }

    // 异步打开原生会话时，跨连接重试也只能调用驱动一次。
    const existing = this.pending.get(requestId);
    const key = this.store.commandKey(command);
    if (existing) {
      if (existing.command !== key) fail("RequestConflict", "Request ID already in use");
      return existing.result;
    }
    const previous = this.store.receipt(request);
    if (previous) return previous;
    const operation = AbortSignal.any([signal, this.shutdown.signal]);
    const result = this.execute(request, operation).catch(error => {
      checkCancelled(operation);
      throw error;
    });
    this.pending.set(requestId, { command: key, result });
    try {
      return await result;
    } finally {
      this.pending.delete(requestId);
    }
  }

  private async execute(request: Request, signal: AbortSignal): Promise<CommandResult> {
    const { command } = request;
    checkCancelled(signal);
    if ("sessionId" in command && command.type !== "DecideApproval" && command.type !== "AnswerQuestion" &&
        this.store.session(command.sessionId).readOnly) {
      fail("ReadOnlySession", "Native subagent sessions are read-only");
    }
    switch (command.type) {
      case "CheckRuntimeUpdate":
      case "UpdateRuntime": {
        const result = await this.registry.maintain(command.runtimeId, command.type === "UpdateRuntime", signal);
        if (command.type === "UpdateRuntime") this.store.commitBatch([], { request, result });
        return result;
      }
      case "SetUnattended": {
        const { sessionId, enabled } = command;
        const session = this.store.session(sessionId);
        const result = { ...session, unattended: enabled };
        this.store.commit(sessionId, (session.unattended ?? false) === enabled ? [] :
          [{ type: "UnattendedChanged", enabled }], { request, result });
        if (enabled) this.runs.live.get(sessionId)?.active?.dialogs.approvePending();
        return result;
      }
      case "SetGlobalDelegationTools": {
        const result = this.runs.global(command.enabled);
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "CreateSession": return this.create(request, command, signal);
      case "ForkSession":
        return this.exclusive(command.sessionId, signal, operation =>
          forkSession(this.runs, request, command, operation), "SessionBusy");
      case "SendTurn": return this.send(command, signal, request);
      case "CancelDelegation":
      case "CancelSession": return this.cancel(request, command.sessionId, command.type === "CancelDelegation" ? command.delegationId : undefined);
      case "Handoff":
      case "SetDelegationTools":
        if (command.type === "SetDelegationTools" && command.enabled && !this.store.session(command.sessionId).canDelegate) {
          fail("DelegationNotAllowed", "Session cannot delegate");
        }
        return this.exclusive(command.sessionId, signal, async operation =>
          this.change(command, operation, request), "SessionBusy");
      case "DecideApproval":
      case "AnswerQuestion": {
        let session = this.store.session(command.sessionId);
        while (session.parentSessionId) session = this.store.session(session.parentSessionId);
        const live = this.runs.live.get(session.id);
        if (live && command.type === "DecideApproval") requireCapability(live.runtime, "permissionRequest", live.native);
        if (!live?.active) fail("NotPending", "No pending request");
        return live.active.dialogs.answer(command, request);
      }
      case "SteerTurn":
      case "CancelTurn": {
        const { sessionId, turnId } = command;
        const live = this.runs.live.get(sessionId);
        if (!live?.active || live.active.turn.id !== turnId) fail("TurnNotActive", "Turn is not active");
        const { native, runtime, active } = live;
        const receipt = { request, result: { type: "Ok" } as const };
        if (command.type === "SteerTurn") {
          requireCapability(runtime, "steer", native);
          await native.steerTurn!(turnId, command.text, signal);
          if (live.active !== active) fail("TurnNotActive", "Turn ended before steer acknowledgement");
          this.store.commit(sessionId, [{
            type: "ItemAdded", item: { type: "userMessage", id: randomUUID(), turnId, status: "completed", text: command.text },
          }], receipt);
        } else {
          await native.cancelTurn(turnId, signal);
          this.store.commit(sessionId, [], receipt);
          active.dialogs.close();
        }
        return receipt.result;
      }
      default: fail("UnsupportedCommand", `Unsupported command: ${command.type}`);
    }
  }

  private async create(request: Request, command: CreateSession, signal: AbortSignal) {
    const { runtimeId, title, canDelegate = true, delegationTools = true } = command;
    const id = randomUUID();
    const scratch = command.projectId === undefined ? createScratch(this.runs.config, id) : undefined;
    const projectId = command.projectId ?? scratch!.id;
    const session: Session = {
      type: "Session", id, projectId, runtimeId, title,
      kind: "main", readOnly: false, canDelegate, unattended: command.unattended ?? false, config: command.config ?? {},
    };
    const live = await this.runs.open(session, signal, { project: scratch, preference: delegationTools });
    try {
      checkCancelled(signal);
      this.store.commitBatch([{ sessionId: session.id, drafts: [
        { type: "SessionCreated", session }, { type: "RunStarted", run: live.run },
      ] }], { request, result: session }, () => {
        if (scratch) this.store.saveScratch(scratch);
        this.store.work.setTools(session.id, delegationTools);
      });
      this.runs.live.set(session.id, live);
      return session;
    } catch (error) {
      await live.native.close();
      throw error;
    }
  }

  private async exclusive<T>(id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>, code = "TurnBusy") {
    if (this.runs.live.get(id)?.active || this.opening.has(id) || this.cancelling.has(id)) {
      fail(code, "Session is busy");
    }
    const controller = new AbortController();
    this.opening.set(id, controller);
    try {
      return await work(AbortSignal.any([signal, controller.signal]));
    } finally {
      this.opening.delete(id);
      this.notify(id);
    }
  }

  private async change(command: Handoff | SetDelegationTools, signal: AbortSignal, request?: Request) {
    const session = this.store.session(command.sessionId);
    const { result, replaced } = await changeRun(this.runs, this.links, session, command, signal, request);
    if (replaced) await replaced.native.close().catch(() => this.logger.warn({ sessionId: session.id }, "Close old run failed"));
    return result;
  }

  private async delegate(command: Delegate, signal: AbortSignal) {
    const { sessionId, delegationId } = command;
    const parent = this.store.session(sessionId);
    if (parent.readOnly) fail("ReadOnlySession", "Native subagent sessions are read-only");
    const existing = this.store.work.find(sessionId, delegationId, command);
    if (existing) return existing.delegation;
    const key = JSON.stringify([sessionId, delegationId]);
    const pending = this.launching.get(key);
    if (pending) {
      if (!isDeepStrictEqual(pending.command, command)) {
        fail("DelegationConflict", "Delegation ID already used with different parameters");
      }
      return pending.result;
    }
    if (this.cancelling.has(sessionId) || this.runs.live.get(sessionId)?.active?.cancel) {
      fail("SessionBusy", "Session is cancelling");
    }
    const controller = new AbortController();
    const result = this.launch(parent, command, AbortSignal.any([signal, controller.signal]));
    this.launching.set(key, { controller, command, result });
    try {
      return await result;
    } finally {
      this.launching.delete(key);
    }
  }

  private async launch(parent: Session, command: Delegate, signal: AbortSignal) {
    const { targetRuntimeId, targetDeviceId, task } = command;
    const path = this.links.checkPath(parent);
    const origin = this.runs.live.get(parent.id);
    const turnId = origin?.active?.turn.id;
    if (command.notification === "steer") {
      const runtime = this.registry.get(parent.runtimeId).runtime;
      if (!runtime.capabilities.steer || origin) requireCapability(runtime, "steer", origin?.native);
    }
    if (!this.runs.projects().some(p => p.id === (command.projectId ?? parent.projectId))) {
      fail("NotFound", "Unknown target project");
    }
    const target = await this.registry.discover(targetRuntimeId);
    if (targetDeviceId && targetDeviceId !== target.deviceId) fail("TargetOffline", "Target device is not available");
    checkCancelled(signal);
    const { item, child } = this.links.queue(command, parent, target, path, turnId);
    let live: LiveRun | undefined;
    try {
      try {
        live = await this.runs.open(child, signal, { runtime: target });
      } catch (error) {
        // 模型或项目级能力可能比 Runtime 目录更窄，仅缺省档位可以重开无输入的原生会话。
        if (command.config?.permissionMode || child.config.permissionMode !== "auto" ||
            !(error instanceof RequestError && error.detail.type === "UnsupportedCapability" &&
              error.detail.capability === "permissionModes" && error.detail.permissionMode === "auto")) throw error;
        delete child.config.permissionMode;
        live = await this.runs.open(child, signal, { runtime: target });
      }
      checkCancelled(signal);
      const accepted = transition(item, "accepted", {
        childSessionId: child.id, permissionMode: permission(target, child.config, live.native),
      });
      const running = transition(accepted, "running");
      const turn = this.turn(live.run, task, child.config);
      this.store.commitBatch([
        { sessionId: child.id, drafts: [{ type: "SessionCreated", session: child }, { type: "RunStarted", run: live.run },
          ...startTurn(turn)] },
        { sessionId: parent.id, drafts: [update(accepted), update(running)] },
      ]);
      this.begin(live, turn);
      return running.delegation;
    } catch (error) {
      const stopped = signal.aborted;
      const reason = stopped ? "Delegation cancelled before start" : error instanceof RequestError ? error.message : "Runtime start failed";
      const failed = { ...transition(item, stopped ? "cancelled" : "failed"), reason: reason.slice(0, 256) };
      this.store.commit(parent.id, [update(failed)]);
      await live?.native.close();
      if (stopped) return failed.delegation;
      throw error;
    }
  }

  private turn(run: Run, text: string, config: Session["config"]): Turn {
    return { type: "Turn", id: randomUUID(), runId: run.id, text, config, status: "running" };
  }

  private send(command: SendTurn, signal: AbortSignal, request?: Request, notice?: Notification) {
    const { sessionId, text } = command;
    return this.exclusive(sessionId, signal, async operation => {
      const session = this.store.session(sessionId);
      const config = command.config ?? session.config;
      const enabled = this.runs.enabled(session);
      let current = this.runs.live.get(sessionId);
      if (current && current.tools !== "unavailable" && (current.tools === "on") !== enabled) {
        await this.change({ type: "SetDelegationTools", sessionId, enabled: this.runs.preference(sessionId) }, operation);
        current = this.runs.live.get(sessionId);
      }
      let live = current;
      let replay = this.runs.replay(sessionId);
      try {
        const events: NewEvent[] = [];
        if (live && (command.config || Object.keys(config).length)) await this.registry.discover(live.runtime.id);
        if (live && live.native.alive !== false) {
          requireConfig(live.runtime, config, live.native);
          checkCancelled(operation);
          await live.native.configure?.(config, operation);
        }
        // 只在提交 TurnStarted 之前处理断线。输入一旦交给驱动，哪怕没有回执也不重发。
        if (!live || live.native.alive === false) {
          const previous = this.store.lastRun(sessionId);
          const saved = this.store.work.replay(sessionId);
          // 首次输入前退出的空会话可能还没有原生历史文件。
          const untouched = (saved?.runId === previous.id && !saved.sent) ||
            ((current || this.registry.get(session.runtimeId).runtime.capabilities.resume) &&
              !this.store.work.hasHistory(sessionId, previous.nativeSessionId));
          if (current) events.push({ type: "RunEnded", runId: previous.id, status: "failed", reason: "Runtime disconnected" });
          const context = saved?.runId === previous.id && (current || !saved.sent) ? saved : undefined;
          live = await this.runs.open({ ...session, config }, operation, {
            previous: untouched ? undefined : previous, replay: context,
          });
          if (context) replay = { ...context, runId: live.run.id };
          events.push({ type: "RunStarted", run: live.run });
        }
        checkCancelled(operation);
        const turn = this.turn(live.run, text, config);
        if (notice) {
          events.push({ type: "TurnStarted", turn }, ...this.links.delivered(sessionId, notice, turn.id));
        } else events.push(...startTurn(turn));
        const groups = [{ sessionId, drafts: events }];
        const link = this.links.incoming(sessionId);
        if (link) {
          const running = transition(link, "running", { permissionMode: permission(live.runtime, config, live.native) });
          groups.push({ sessionId: link.delegation.parentSessionId, drafts: [update({ ...running, reason: undefined })] });
        }
        const prompt = replay && !replay.sent ? replay.prompt : "";
        this.store.commitBatch(groups, request && { request, result: turn }, () => {
          if (notice) this.store.work.acknowledge(sessionId, notice, turn.id);
          if (replay && (!replay.sent || live !== current)) this.store.work.saveReplay(sessionId, { ...replay, sent: true });
        });
        this.begin(live, prompt ? { ...turn, text: prompt + text } : turn);
        if (current && live !== current) {
          await current.native.close().catch(() => this.logger.warn({ sessionId }, "Close old run failed"));
        }
        return turn;
      } catch (error) {
        if (live && live !== current) await live.native.close();
        throw error;
      }
    });
  }

  private begin(live: LiveRun, turn: Turn) {
    const { sessionId } = live.run;
    this.runs.live.set(sessionId, live);
    const timeline = new Timeline(this.store, live.run, turn, this.shutdown.signal, this.watching);
    const dialogs = new Dialogs(this.store, timeline, live.runtime, live.native, waiting => this.links.waiting(sessionId, waiting));
    live.active = { turn, dialogs, timeline };
    void this.consume(live, live.active).catch(() => this.logger.error({ sessionId }, "Turn failed"));
  }

  private async consume(live: LiveRun, active: ActiveTurn) {
    const { run, native, runtime } = live;
    const { turn, dialogs, timeline } = active;
    const turnId = turn.id;
    let end: End = { type: "TurnEnded", status: "failed", reason: "Runtime stream ended without a terminal event", error: { kind: "transport" } };
    let parent: string | undefined;
    try {
      for await (const event of native.sendTurn(turn, dialogs.callbacks)) {
        if (live.active !== active) return;
        if (event.type === "TurnEnded") {
          end = event;
          break;
        }
        if (event.type === "UsageUpdated") requireCapability(runtime, "usageReport", native);
        // Pi 的扩展可能只安装在当前项目，临时目录探测不到。优先采用会话明确确认的子任务能力。
        if (event.type === "ChildStarted" && native.capabilities?.subagents !== true) {
          requireCapability(runtime, "subagents", native);
        }
        timeline.accept(event, id => dialogs.closeTool(id));
      }
      if (live.active !== active) return;
      end = timeline.redact(end);
      timeline.close(end.status);
      parent = this.recordEnd(live, active, end);
    } catch {
      if (live.active !== active) return;
      if (dialogs.callbacks.signal.aborted) {
        end = { type: "TurnEnded", status: "cancelled" };
      } else {
        this.logger.warn({ turnId }, "Runtime stream failed");
        end = { type: "TurnEnded", status: "failed", reason: "Runtime stream failed", error: { kind: "transport" } };
      }
      timeline.close(end.status);
      parent = this.recordEnd(live, active, end);
    }
    live.active = undefined;
    dialogs.close();
    if (parent) this.notify(parent);
    if (end.status === "failed" || native.alive === false) {
      this.runs.live.delete(run.sessionId);
      await native.close();
    }
    this.notify(run.sessionId);
  }

  private recordEnd({ run, native }: LiveRun, active: ActiveTurn, end: End, closing = false) {
    const { status, reason, finalText } = end;
    const turnId = active.turn.id;
    const error = status === "failed" ? end.error ?? turnError(reason ?? "") : undefined;
    const events: NewEvent[] = [{ type: "TurnEnded", turnId, status, reason, error }];
    if (closing || status === "failed" || native.alive === false) {
      events.push({ type: "RunEnded", runId: run.id, status: closing ? "completed" : status, reason });
    }
    return this.links.finish(run.sessionId, turnId, status, reason, events,
      !!active.mute || this.shutdown.signal.aborted, finalText, native.permissionMode);
  }

  // 只在新回执、轮次结束或打开操作释放时唤醒，不轮询。按上级串行确认，避免同一份通知入轮两次。
  private notify(id: string) {
    if (this.shutdown.signal.aborted || this.notifying.has(id) || this.cancelling.has(id) || this.opening.has(id)) return;
    this.notifying.set(id, this.deliver(id));
  }

  private async deliver(id: string) {
    // 先登记任务。最后一次查空与释放占用之间不能有异步间隙。
    await Promise.resolve();
    try {
      while (!this.shutdown.signal.aborted && !this.cancelling.has(id) && !this.opening.has(id)) {
        const live = this.runs.live.get(id);
        const active = live?.active;
        const notice = this.store.work.next(id, !!active);
        if (!notice) return;
        const text = notificationText(notice);
        if (!live || !active) {
          await this.send({ type: "SendTurn", sessionId: id, text }, this.shutdown.signal, undefined, notice);
        } else {
          requireCapability(live.runtime, "steer", live.native);
          try {
            await live.native.steerTurn!(active.turn.id, text, this.shutdown.signal);
          } catch (error) {
            if (live.active !== active) continue;
            throw error;
          }
          const drafts = this.links.delivered(id, notice, active.turn.id);
          this.store.commitBatch([{ sessionId: id, drafts }], undefined,
            () => this.store.work.acknowledge(id, notice, active.turn.id));
        }
      }
    } catch {
      if (!this.shutdown.signal.aborted) this.logger.warn({ sessionId: id }, "Receipt delivery pending");
    } finally {
      this.notifying.delete(id);
    }
  }

  private async cancel(request: Request, sessionId: string, delegationId?: string) {
    const selected = delegationId ? this.store.work.find(sessionId, delegationId) : undefined;
    const start = delegationId ? selected && selected.delegation.childSessionId : sessionId;
    const branch = new Set<string>();
    if (start) branch.add(start);
    for (const id of branch) {
      for (const child of this.store.work.children(id)) if (child.childSessionId) branch.add(child.childSessionId);
    }
    const launches = [...this.launching.values()].filter(({ command }) => branch.has(command.sessionId) ||
      (command.sessionId === sessionId && command.delegationId === delegationId));
    if (delegationId && !selected && !launches.length) fail("NotFound", "Unknown delegation");
    const stopping = [...branch].filter(id => !this.cancelling.has(id));
    for (const id of branch) {
      this.cancelling.add(id);
      this.opening.get(id)?.abort();
      this.store.work.mute(id);
      const active = this.runs.live.get(id)?.active;
      if (active && id !== start) active.mute = true;
    }
    for (const launch of launches) launch.controller.abort();
    try {
      // 先标记整条分支再自底向上中断，即使中间会话空闲也不截断传播。
      const stopped = await Promise.allSettled(stopping.reverse().map(async id => {
        const live = this.runs.live.get(id);
        if (!live?.active) return;
        const active = live.active;
        active.cancel ??= live.native.cancelTurn(active.turn.id, this.shutdown.signal);
        try {
          await active.cancel;
          active.dialogs.close();
        } catch (error) {
          active.cancel = undefined;
          if (live.active === active) throw error;
        }
      }));
      await Promise.allSettled(launches.map(launch => launch.result));
      if (stopped.some(result => result.status === "rejected")) fail("CancelFailed", "Could not stop all active turns");
      const result = { type: "Ok" as const };
      this.store.commit(sessionId, [], { request, result });
      return result;
    } finally {
      for (const id of stopping) this.cancelling.delete(id);
    }
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled([this.registry.close(), ...Array.from(this.pending.values(), item => item.result),
      ...Array.from(this.launching.values(), item => item.result), ...this.notifying.values()]);
    const closing: Promise<void>[] = [];
    for (const live of this.runs.live.values()) {
      const { run, native, active } = live;
      if (active) {
        live.active = undefined;
        active.dialogs.close();
        active.timeline.close("cancelled");
        this.recordEnd(live, active, { type: "TurnEnded", status: "cancelled" }, true);
      } else {
        this.store.commit(run.sessionId, [{ type: "RunEnded", runId: run.id, status: "completed" }]);
      }
      closing.push(native.close());
    }
    this.runs.live.clear();
    await Promise.all([...closing, ...this.watching]);
  }
}
