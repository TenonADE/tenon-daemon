import { hash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  CallPluginTool, CommandResult, OpenRemoteRun, RemoteRunEvent, Runtime, Session, SessionConfig,
} from "@tenonade/protocol";
import type { FrameSink } from "../api/frames.js";
import type { LanAccess } from "../api/lan-access.js";
import type { Subscriptions } from "../api/subscriptions.js";
import type { PeerHandler } from "../peers/manager.js";
import { HostProxy } from "../peers/remote-host.js";
import type { OpenSession, RuntimeDriver, RuntimeSession } from "../runtime/driver.js";
import { trustedTools } from "../runtime/tenon-tools.js";
import { requireCapability, requireConfig } from "../runtime/registry.js";
import { untilAbort } from "../runtime/stdio.js";
import type { HostedRecord } from "../storage/store.js";
import { permission } from "./delegation.js";
import { clipTasks, stopBackgroundTask } from "../runtime/background.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import { HostedTurn, type Pending } from "./hosted-turn.js";
import type { Runs } from "./runs.js";

interface Hosted {
  source: string;
  command: OpenRemoteRun;
  record: HostedRecord;
  native: RuntimeSession;
  runtime: Runtime;
  streams: Subscriptions;
  sink: FrameSink;
  disconnected: () => void;
  lifetime: AbortController;
  token: string;
  streamId?: string;
  active?: HostedTurn;
  latest?: HostedTurn;
  pending: Map<string, Pending>;
  /** 仍在观察的原生子 agent，父轮结束后可能还在跑。 */
  watching: Set<string>;
  configuring?: boolean;
  /** 原生端已开始续写，等 A 接着读。 */
  continuing?: boolean;
}

function key(source: string, id: string) {
  return JSON.stringify([source, id]);
}

export class HostedRuns {
  private readonly live = new Map<string, Hosted>();
  // openRemote 里已经可以向 A 取项目规则，先于原生会话和 WatchRemoteRun。
  private readonly hosts = new Map<string, { streams: Subscriptions; host: HostProxy; source: string }>();
  private readonly opening = new Map<string, Promise<CommandResult>>();
  private readonly closing = new Set<Promise<void>>();
  private readonly mcp = new Map<string, { tools: OpenRemoteRun["tools"]; ready: () => void; run?: Hosted }>();

  constructor(private readonly runs: Runs, private readonly lan: LanAccess) {}

  get busy() {
    return !!this.opening.size || [...this.live.values()].some(run =>
      run.active || run.configuring || run.continuing || run.watching.size || run.native.background);
  }

  private authorize(run: Hosted) {
    this.lan.authorize(run.source, run.command);
    if (run.lifetime.signal.aborted) fail("Cancelled", "Remote Run closed");
  }

  recheck(source: string) {
    // 关闭授权可能发生在驱动还在等待项目规则时，此时尚无 live 记录。
    if (!this.lan.grant(source).enabled) {
      for (const entry of this.hosts.values()) if (entry.source === source) entry.host.close();
    }
    for (const run of this.live.values()) {
      if (run.source !== source) continue;
      try { this.authorize(run); } catch { void this.stop(run); }
    }
  }

  private closeHost(id: string) {
    this.hosts.get(id)?.host.close();
    this.hosts.delete(id);
  }

  private stop(run: Hosted) {
    const { command, source, native, streamId, streams, sink, disconnected, lifetime } = run;
    if (lifetime.signal.aborted) return;
    this.live.delete(key(source, command.runId));
    this.closeHost(key(source, command.runId));
    this.mcp.delete(run.token);
    sink.output.off("close", disconnected);
    lifetime.abort();
    const active = run.active;
    active?.cancel();
    if (streamId && sink.output.writable) streams.end(streamId);
    const close = async () => {
      try {
        if (active) await native.cancelTurn(active.turn.id, new AbortController().signal);
      } finally {
        await native.close();
      }
    };
    const job = close().finally(() => {
      rmSync(run.record.cwd, { recursive: true, force: true });
    }).catch(() => {}).finally(() => this.closing.delete(job));
    this.closing.add(job);
    return job;
  }

  async close() {
    for (const { host } of this.hosts.values()) host.close();
    for (const run of this.live.values()) void this.stop(run);
    await Promise.allSettled([...this.opening.values(), ...this.closing]);
  }

  // 本机 stdio 门面只持有 B 生成的句柄，不以 A 传入的 runId 作为授权凭据。
  async call(token: string, command: CallPluginTool, signal: AbortSignal): Promise<CommandResult> {
    const entry = this.mcp.get(token) ?? fail("PermissionDenied", "Unknown remote Run");
    if (command.name === "tools/list") {
      entry.ready();
      return { type: "PluginToolResult", text: JSON.stringify(entry.tools) };
    }
    const { run } = entry;
    const tool = entry.tools.find(t => "call:" + t.name === command.name);
    if (!run?.latest || !tool) fail("PermissionDenied", "Tool unavailable on this Run");
    this.authorize(run);
    const result = await run.latest.tool(tool.name, command.arguments, signal);
    return { type: "PluginToolResult", text: JSON.stringify(result) };
  }

  private remoteRuntime(runtime: Runtime, driver: RuntimeDriver): Runtime | undefined {
    if (!driver.openRemote) return;
    const override = driver.remoteCapabilities?.(runtime);
    if (override === false) return;
    return override ? { ...runtime, capabilities: { ...runtime.capabilities, ...override } } : runtime;
  }

  private async open(source: string, command: OpenRemoteRun, signal: AbortSignal, sink: FrameSink, streams: Subscriptions, backgroundTasks?: boolean) {
    const { store, registry } = this.runs;
    const { runId, sessionId, runtimeId, config, unattended, tools, resumeRunId } = command;
    const id = key(source, runId);
    const previous = resumeRunId ? store.hosted(source, resumeRunId) : undefined;
    if (resumeRunId && (!previous || previous.sessionId !== sessionId || previous.runtimeId !== runtimeId)) {
      fail("PermissionDenied", "Invalid Run to resume");
    }
    const token = randomUUID();
    let native: RuntimeSession | undefined;
    let placeholder: string | undefined;
    try {
      const discovered = await untilAbort(registry.discover(runtimeId), signal);
      const { driver } = registry.get(runtimeId);
      const runtime = this.remoteRuntime(discovered, driver);
      if (!runtime || !driver.openRemote) fail("RemoteRuntimeUnavailable", "Remote execution unavailable");
      requireConfig(runtime, config);
      const mcp = !!tools.length;
      if (mcp) requireCapability(runtime, "sessionMcp");
      if (previous) requireCapability(runtime, "resume");
      const root = join(dirname(this.runs.config), "remote-runs");
      mkdirSync(root, { recursive: true });
      // 原生历史可能按 cwd 归档。只重建本机记录里已清理的目录，不复用仍被占用的目录。
      if (previous && !existsSync(previous.cwd)) {
        mkdirSync(previous.cwd, { mode: 0o700 });
        placeholder = previous.cwd;
      } else placeholder = mkdtempSync(join(root, "session-"));
      const cwd = placeholder;
      checkCancelled(signal);
      // 探测 Runtime 期间可能关闭授权。
      this.lan.authorize(source, command);
      const project = { type: "Project" as const, id: token, name: "Remote", path: cwd, deviceId: runtime.deviceId };
      const session: Session = { type: "Session", kind: "main", id: sessionId, projectId: token, runtimeId,
        config, unattended, readOnly: false, canDelegate: false };
      const beforePlan = previous?.permissionMode;
      const input: OpenSession = { session, signal, project,
        remoteModel: runtime.defaultModelId, remoteHome: join(dirname(this.runs.config),
          "remote-history", hash("sha256", JSON.stringify([source, sessionId, runtimeId]))),
        tenonTools: trustedTools(tools, command.builtinPluginTools),
        permissionBeforePlan: config.planMode && !config.permissionMode && beforePlan !== "runtime-default" ? beforePlan : undefined,
        attachments: command.attachments,
        mcpServers: mcp ? this.runs.servers(["--remote-run", token]) : undefined,
        reportQuota: registry.quotaReporter(runtimeId) };
      const listed = Promise.withResolvers<void>();
      this.mcp.set(token, { tools, ready: listed.resolve });
      const host = new HostProxy(runId, call => {
        this.lan.authorize(source, command);
        if (!sink.output.writable) throw new Error("Remote Run disconnected");
        sink.send(call);
      });
      this.hosts.set(id, { streams, host, source });
      const abort = () => host.close();
      signal.addEventListener("abort", abort, { once: true });
      try { native = await driver.openRemote(input, host, previous?.nativeSessionId); }
      finally { signal.removeEventListener("abort", abort); }
      if (!native.nativeSessionId || (previous && previous.nativeSessionId !== native.nativeSessionId)) {
        fail("InvalidRuntime", "Missing or changed native session ID");
      }
      requireConfig(runtime, config, native);
      if (mcp) requireCapability(runtime, "sessionMcp", native);
      if (mcp && driver.waitForMcpTools) {
        try { await untilAbort(listed.promise, AbortSignal.any([signal, AbortSignal.timeout(10_000)])); }
        catch {
          checkCancelled(signal);
          throw new RequestError({ type: "UnsupportedCapability", runtimeId, capability: "sessionMcp" });
        }
      }
      checkCancelled(signal);
      const nativeSessionId = native.nativeSessionId;
      const permissionMode = permission(runtime, config, native);
      const record = { sessionId, runtimeId, cwd, config, unattended, nativeSessionId, permissionMode };
      const run: Hosted = { command, source, record, runtime, native, token, streams, sink, watching: new Set(), pending: new Map(),
        lifetime: new AbortController(), disconnected: () => { void this.stop(run); } };
      this.authorize(run);
      store.saveHosted(source, runId, record);
      this.live.set(id, run);
      this.mcp.get(token)!.run = run;
      native.onBackgroundChange = () => run.latest?.emit({
        type: "BackgroundChanged", running: !!run.native.background,
        tasks: backgroundTasks && run.native.backgroundTasks ? clipTasks(run.native.backgroundTasks) : undefined,
      });
      sink.output.once("close", run.disconnected);
      return { type: "RemoteRun" as const, runId, nativeSessionId, permissionMode, stoppableBackground: native.stoppableBackground };
    } catch (error) {
      this.mcp.delete(token);
      this.closeHost(id);
      try { await native?.close(); }
      finally { if (placeholder) rmSync(placeholder, { recursive: true, force: true }); }
      throw error;
    }
  }

  private save(run: Hosted, config: SessionConfig, unattended: boolean) {
    run.record = { ...run.record, config, unattended, permissionMode: permission(run.runtime, config, run.native) };
    this.authorize(run);
    this.runs.store.saveHosted(run.source, run.command.runId, run.record);
  }

  // 续写只报告给 A，由 A 开新一轮再接着读。A 先发了消息就不报告，留在原生端的会在那一轮之后再报。
  private async follow(run: Hosted, turn: HostedTurn) {
    const text = await run.native.continued?.();
    if (text === undefined || run.active || run.lifetime.signal.aborted) return;
    run.continuing = true;
    turn.emit({ type: "Continued", text });
  }

  readonly handle: PeerHandler = async ({ sourcePeerId: source, backgroundTasks }, { command }, signal, sink, streams) => {
    switch (command.type) {
      case "ListRemoteRuntimes": {
        const { registry } = this.runs;
        const { peerId, name } = this.lan.identity;
        const runtimes = registry.list().map(runtime => {
          const effective = this.remoteRuntime(runtime, registry.get(runtime.id).driver);
          return { runtime: effective ?? runtime, access: "full" as const, peerId, name, remoteExecution: !!effective };
        });
        return { type: "RemoteRuntimes", runtimes };
      }
      case "ListRemoteCommands": {
        const { driver, runtime } = this.runs.registry.get(command.runtimeId);
        if (!this.remoteRuntime(runtime, driver)) fail("RemoteRuntimeUnavailable", "Remote execution unavailable");
        const commands = await driver.listHostedCommands?.(command.skills, signal) ?? [];
        this.lan.authorize(source, command);
        return { type: "CommandList", commands };
      }
      case "RemoteHostReply": {
        const entry = this.hosts.get(key(source, command.runId));
        if (!entry || entry.streams !== streams) fail("NotFound", "Unknown Run on this connection");
        entry.host.receive(command.callId, command.data);
        return { type: "Ok" };
      }
      case "OpenRemoteRun": {
        const id = key(source, command.runId);
        if (this.opening.has(id) || this.runs.store.hosted(source, command.runId)) fail("RequestConflict", "Duplicate Run");
        const opening = this.open(source, command, signal, sink, streams, backgroundTasks);
        this.opening.set(id, opening);
        try { return await opening; } finally { this.opening.delete(id); }
      }
      case "RemoteRunInput": case "ResolveRemoteCallback": case "WatchRemoteRun": break;
      default: fail("PeerUnsupported", "Unknown Run command");
    }
    const { runId } = command;
    const run = this.live.get(key(source, runId));
    if (!run || run.streams !== streams) fail("NotFound", "Unknown Run on this connection");
    const { active, runtime, native } = run;
    this.authorize(run);
    if (command.type === "WatchRemoteRun") {
      if (run.streamId) fail("RequestConflict", "Already watching Run");
      run.streamId = streams.watchRun(() => {
        run.streamId = undefined;
        void this.stop(run);
      });
      return { type: "Subscribed", streamId: run.streamId };
    }
    if (command.type === "ResolveRemoteCallback") {
      if (!run.latest) fail("NotPending", "No pending callback");
      run.latest.resolve(command);
      return { type: "Ok" };
    }
    const { input } = command;
    if (input.type === "close") {
      await this.stop(run);
      return { type: "Ok" };
    }
    if (!run.streamId) fail("StreamNotFound", "Watch Run before sending input");
    if (input.type === "stopBackgroundTask") {
      await stopBackgroundTask(native, input.taskId, signal);
      return { type: "Ok" };
    }
    if (input.type === "configure" || input.type === "send") {
      if (active && input.type === "configure" && isDeepStrictEqual(input.config, run.record.config)) {
        this.save(run, input.config, input.unattended);
        return { type: "Ok" };
      }
      if (active || run.configuring) fail("TurnBusy", "Run is busy");
      if (input.type === "configure") {
        requireConfig(runtime, input.config, native);
        run.configuring = true;
        try {
          await native.configure?.(input.config, signal);
          checkCancelled(signal);
          this.save(run, input.config, input.unattended);
        } catch (error) {
          await this.stop(run);
          throw error;
        } finally {
          run.configuring = false;
        }
      } else {
        const { turn, continues, images } = input;
        if (native.alive === false) {
          await this.stop(run);
          fail("TargetOffline", "Native session disconnected");
        }
        if (!continues && !isDeepStrictEqual(turn.config, run.record.config)) fail("InvalidConfig", "Configure before sending");
        const push = (event: RemoteRunEvent) => {
          if (run.streamId && !run.lifetime.signal.aborted) streams.pushRun(run.streamId, event);
        };
        run.continuing = false;
        const current = run.latest = run.active = new HostedTurn({ ...turn, continues, images }, push, run.lifetime.signal, run.watching, run.pending);
        void current.drive(native, mode => {
          if (run.active !== current || run.lifetime.signal.aborted) return;
          const { config, unattended } = run.record;
          if (!config.planMode || (mode && mode !== run.record.permissionMode)) {
            fail("PermissionDenied", "Invalid permission after plan");
          }
          this.save(run, { ...config, planMode: false, permissionMode: mode ?? config.permissionMode }, unattended);
        }).then(data => {
          if (data.status === "completed") current.finish();
          else current.cancel();
          run.active = undefined;
          push({ type: "RemoteRunEvent", runId, turnId: turn.id, data });
          void this.follow(run, current);
        }).catch(() => this.stop(run));
      }
    } else {
      if (active?.turn.id !== input.turnId) fail("TurnNotActive", "Unknown active turn");
      if (input.type === "steer") {
        requireCapability(runtime, "steer", native);
        const { steerId } = input;
        // 原生端可能要等提问解除后才回显消息，先单独确认这条插话已入队。
        await native.steerTurn!(input.turnId, input.text, signal, input.images, steerId ? () => {
          if (run.active === active) active.emit({ type: "InputAccepted", accepted: true, steerId });
        } : undefined);
      } else {
        await native.cancelTurn(input.turnId, signal);
        active.cancel();
      }
    }
    return { type: "Ok" };
  };
}
