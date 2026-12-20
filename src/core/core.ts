import { randomUUID } from "node:crypto";
import type {
  CommandResult, CreateSession, Project, Request, Run, Runtime, SendTurn, Session, Turn,
} from "@tenonade/protocol";
import type { Logger } from "pino";
import type { RuntimeEvent, RuntimeSession } from "../runtime/driver.js";
import { requireCapability, requireConfig, type RuntimeRegistry } from "../runtime/registry.js";
import type { NewEvent, Store } from "../storage/store.js";
import { startTurn, Timeline } from "./timeline.js";
import { Dialogs } from "./dialogs.js";
import { checkCancelled, fail } from "./errors.js";

interface ActiveTurn {
  turn: Turn;
  dialogs: Dialogs;
  timeline: Timeline;
}

interface LiveRun {
  run: Run;
  runtime: Runtime;
  native: RuntimeSession;
  active?: ActiveTurn;
}

export class Core {
  private readonly runs = new Map<string, LiveRun>();
  private readonly opening = new Set<string>();
  private readonly shutdown = new AbortController();
  private readonly pending = new Map<string, { command: string; result: Promise<CommandResult> }>();

  constructor(
    readonly store: Store,
    private readonly getProjects: () => Project[],
    private readonly registry: RuntimeRegistry,
    private readonly logger: Logger,
  ) {
    store.recover();
  }

  async request(request: Request, signal: AbortSignal): Promise<CommandResult> {
    const { command, requestId } = request;
    checkCancelled(signal);
    switch (command.type) {
      case "ListProjects": return { type: "ListProjectsResult", projects: this.getProjects() };
      case "ListRuntimes": return { type: "ListRuntimesResult", runtimes: await this.registry.list() };
      case "ListSessions": return { type: "ListSessionsResult", sessions: this.store.listSessions(command.projectId) };
      case "GetSnapshot": return this.store.snapshot(command.sessionId);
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
      case "CreateSession": return this.create(request, command, signal);
      case "SendTurn": return this.send(request, command, signal);
      case "DecideApproval":
      case "AnswerQuestion": {
        let session = this.store.session(command.sessionId);
        while (session.parentSessionId) session = this.store.session(session.parentSessionId);
        const live = this.runs.get(session.id);
        if (live && command.type === "DecideApproval") requireCapability(live.runtime, "permissionRequest", live.native);
        if (!live?.active) fail("NotPending", "No pending request");
        return live.active.dialogs.answer(request, command);
      }
      case "SteerTurn":
      case "CancelTurn": {
        const { sessionId, turnId } = command;
        const live = this.runs.get(sessionId);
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

  private async open(session: Session, signal: AbortSignal, previous?: Run): Promise<LiveRun> {
    const { runtime, driver } = this.registry.get(session.runtimeId);
    const project = this.getProjects().find(item => item.id === session.projectId);
    if (!project) fail("ProjectNotFound", `Unknown project: ${session.projectId}`);
    if (Object.keys(session.config).length) await this.registry.discover(runtime.id);
    requireConfig(runtime, session.config);
    checkCancelled(signal);
    const input = { session, project, signal };
    if (previous) requireCapability(runtime, "resume");
    const native = previous
      ? await driver.resumeSession!(input, previous.nativeSessionId)
      : await driver.startSession(input);
    if (signal.aborted || !native.nativeSessionId || (previous && previous.nativeSessionId !== native.nativeSessionId)) {
      await native.close();
      checkCancelled(signal);
      fail("InvalidRuntime", "Missing or changed native session ID");
    }
    try {
      requireConfig(runtime, session.config, native);
    } catch (error) {
      await native.close();
      throw error;
    }
    const run: Run = {
      type: "Run", id: randomUUID(), sessionId: session.id, runtimeId: runtime.id,
      nativeSessionId: native.nativeSessionId, status: "running",
    };
    return { run, runtime, native };
  }

  private async create(request: Request, command: CreateSession, signal: AbortSignal) {
    const { projectId, runtimeId, title } = command;
    const session: Session = {
      type: "Session", id: randomUUID(), projectId, runtimeId, title,
      kind: "main", readOnly: false, config: command.config ?? {},
    };
    const live = await this.open(session, signal);
    try {
      checkCancelled(signal);
      this.store.commit(session.id, [
        { type: "SessionCreated", session }, { type: "RunStarted", run: live.run },
      ], { request, result: session });
      this.runs.set(session.id, live);
      return session;
    } catch (error) {
      await live.native.close();
      throw error;
    }
  }

  private async send(request: Request, command: SendTurn, signal: AbortSignal) {
    const { sessionId, text } = command;
    const current = this.runs.get(sessionId);
    if (current?.active || this.opening.has(sessionId)) fail("TurnBusy", "A turn is already running");
    this.opening.add(sessionId);
    let live = current;
    try {
      const events: NewEvent[] = [];
      const session = this.store.session(sessionId);
      const config = command.config ?? session.config;
      if (!live) {
        live = await this.open({ ...session, config }, signal, this.store.lastRun(sessionId));
        events.push({ type: "RunStarted", run: live.run });
      } else {
        if (Object.keys(config).length) await this.registry.discover(live.runtime.id);
        requireConfig(live.runtime, config, live.native);
        checkCancelled(signal);
        await live.native.configure?.(config, signal);
      }
      checkCancelled(signal);
      const turn: Turn = { type: "Turn", id: randomUUID(), runId: live.run.id, text, config, status: "running" };
      this.store.commit(sessionId, [...events, ...startTurn(turn)], { request, result: turn });
      this.runs.set(sessionId, live);
      const timeline = new Timeline(this.store, live.run, turn);
      const dialogs = new Dialogs(this.store, timeline, live.runtime, live.native);
      live.active = { turn, dialogs, timeline };
      void this.consume(live, live.active).catch(() => this.logger.error({ sessionId }, "Turn failed"));
      return turn;
    } catch (error) {
      if (live && !current) await live.native.close();
      throw error;
    } finally {
      this.opening.delete(sessionId);
    }
  }

  private async consume(live: LiveRun, active: ActiveTurn) {
    const { run, native, runtime } = live;
    const { turn, dialogs, timeline } = active;
    const turnId = turn.id;
    let end: Extract<RuntimeEvent, { type: "TurnEnded" }> = {
      type: "TurnEnded", status: "failed", reason: "Runtime stream ended without a terminal event",
    };
    try {
      for await (const event of native.sendTurn(turn, dialogs.callbacks)) {
        if (live.active !== active) return;
        if (event.type === "TurnEnded") {
          end = event;
          break;
        }
        if (event.type === "UsageUpdated") requireCapability(runtime, "usageReport", native);
        if (event.type === "ChildStarted") requireCapability(runtime, "subagents", native);
        timeline.accept(event, id => dialogs.closeTool(id));
      }
      if (live.active !== active) return;
      end = timeline.redact(end);
      timeline.close(end.status);
      this.recordEnd(run, turnId, end);
    } catch {
      if (live.active !== active) return;
      if (dialogs.callbacks.signal.aborted) {
        end = { type: "TurnEnded", status: "cancelled" };
      } else {
        this.logger.warn({ turnId }, "Runtime stream failed");
        end = { type: "TurnEnded", status: "failed", reason: "Runtime stream failed" };
      }
      timeline.close(end.status);
      this.recordEnd(run, turnId, end);
    }
    live.active = undefined;
    dialogs.close();
    if (end.status === "failed") {
      this.runs.delete(run.sessionId);
      await native.close();
    }
  }

  private recordEnd(run: Run, turnId: string, end: Extract<RuntimeEvent, { type: "TurnEnded" }>) {
    const events: NewEvent[] = [{ ...end, turnId }];
    if (end.status === "failed") {
      events.push({ type: "RunEnded", runId: run.id, status: "failed", reason: end.reason });
    }
    this.store.commit(run.sessionId, events);
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled(Array.from(this.pending.values(), item => item.result));
    const closing: Promise<void>[] = [];
    for (const live of this.runs.values()) {
      const { run, native, active } = live;
      const events: NewEvent[] = [];
      if (active) {
        live.active = undefined;
        active.dialogs.close();
        active.timeline.close("cancelled");
        events.push({ type: "TurnEnded", turnId: active.turn.id, status: "cancelled" });
      }
      events.push({ type: "RunEnded", runId: run.id, status: "completed" });
      this.store.commit(run.sessionId, events);
      closing.push(native.close());
    }
    this.runs.clear();
    await Promise.all(closing);
  }
}
