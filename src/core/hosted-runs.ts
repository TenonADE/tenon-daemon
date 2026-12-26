import { hash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, realpathSync, statSync } from "node:fs";
import { dirname, join, isAbsolute, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  CallPluginTool, CommandResult, OpenRemoteRun, RemoteRunEvent, Runtime, Session, SessionConfig,
} from "@tenonade/protocol";
import type { WorkspaceResolveResult } from "@tenonade/protocol/plugin-rpc";
import type { FrameSink } from "../api/frames.js";
import type { Subscriptions } from "../api/subscriptions.js";
import { requireMode } from "../peers/authorization.js";
import { quotaPrefix } from "../peers/features.js";
import type { PeerHandler } from "../peers/manager.js";
import { HostProxy } from "../peers/remote-host.js";
import type { PeerPlugins } from "../peers/plugins.js";
import type { OpenSession, RuntimeSession } from "../runtime/driver.js";
import { requireCapability, requireConfig } from "../runtime/registry.js";
import { untilAbort } from "../runtime/stdio.js";
import type { HostedRecord } from "../storage/store.js";
import { permission } from "./delegation.js";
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

  constructor(private readonly runs: Runs, private readonly plugins: PeerPlugins) {}

  get busy() {
    return !!this.opening.size || [...this.live.values()].some(run => run.active || run.configuring || run.watching.size);
  }

  private authorize(run: Hosted) {
    const { source, command, native, record, runtime } = run;
    const access = this.plugins.peers.lan.authorize(source, { type: "WatchRemoteRun", runId: command.runId });
    requireMode(access, "full-access", record.permissionMode, record.unattended, runtime);
    requireMode(access, "full-access", permission(runtime, record.config, native), record.unattended, runtime);
    if (!record.workspaceProvider && access !== "full") fail("RemoteFullAccessRequired", "Remote execution requires full access");
    if (record.workspaceProvider && !this.plugins.providers().includes(record.workspaceProvider)) fail("PluginUnavailable", "Provider disabled");
    if (run.lifetime.signal.aborted) fail("Cancelled", "Remote Run closed");
  }

  recheck(source?: string) {
    // 降权可能发生在驱动还在等待项目规则时，此时尚无 live 记录。
    if (source && this.plugins.peers.lan.grant(source).access !== "full") {
      for (const entry of this.hosts.values()) if (entry.source === source) entry.host.close();
    }
    for (const run of this.live.values()) {
      if (source && run.source !== source) continue;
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
      if (!command.workspaceProvider) rmSync(run.record.cwd, { recursive: true, force: true });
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

  private async resolve(sourcePeerId: string, { workspaceKey, workspaceProvider }: OpenRemoteRun, signal: AbortSignal) {
    if (!workspaceProvider || !workspaceKey || isAbsolute(workspaceKey)) fail("PermissionDenied", "Expected a workspace key");
    const { rpc, manifest, dataDir } = this.runs.plugins.running(workspaceProvider);
    if (!manifest.contributes.workspaceProvider) fail("PermissionDenied", "Not a workspace provider");
    try {
      const { cwd } = await rpc.request({ method: "workspace.resolve", params: { sourcePeerId, workspaceKey } }, signal) as WorkspaceResolveResult;
      const path = realpathSync(cwd);
      const rel = relative(realpathSync(dataDir), path);
      if (isAbsolute(cwd) && rel && rel !== ".." && !rel.startsWith(".." + sep) && statSync(path).isDirectory()) return path;
    } catch {
      checkCancelled(signal);
      fail("WorkspaceUnavailable", "Cannot resolve remote workspace");
    }
    fail("PermissionDenied", "Workspace outside provider data directory");
  }

  private async open(source: string, command: OpenRemoteRun, signal: AbortSignal, sink: FrameSink, streams: Subscriptions) {
    const { store, registry } = this.runs;
    const { runId, sessionId, runtimeId, workspaceKey, workspaceProvider, config, unattended, tools, resumeRunId } = command;
    const id = key(source, runId);
    if (workspaceProvider && command.attachments) fail("AttachmentUnsupported", "Attachments unavailable for mirrored runs");
    const previous = resumeRunId ? store.hosted(source, resumeRunId) : undefined;
    if (resumeRunId && (!previous || previous.sessionId !== sessionId || previous.runtimeId !== runtimeId ||
        previous.workspaceProvider !== workspaceProvider || previous.workspaceKey !== workspaceKey)) {
      fail("PermissionDenied", "Invalid Run to resume");
    }
    const { lan } = this.plugins.peers;
    const token = randomUUID();
    let native: RuntimeSession | undefined;
    let placeholder: string | undefined;
    try {
      const runtime = await untilAbort(registry.discover(runtimeId), signal);
      const { driver } = registry.get(runtimeId);
      requireConfig(runtime, config);
      const mcp = !!workspaceProvider || !!tools.length;
      if (mcp) requireCapability(runtime, "sessionMcp");
      if (previous) requireCapability(runtime, "resume");
      if (!workspaceProvider) {
        if (!driver.openRemote) fail("RemoteRuntimeUnavailable", "Remote execution unavailable");
        const root = join(dirname(this.runs.config), "remote-runs");
        mkdirSync(root, { recursive: true });
        // 原生历史可能按 cwd 归档。只重建本机记录里已清理的目录，不复用仍被占用的目录。
        if (previous && !existsSync(previous.cwd)) {
          mkdirSync(previous.cwd, { mode: 0o700 });
          placeholder = previous.cwd;
        } else placeholder = mkdtempSync(join(root, "session-"));
      }
      const cwd = placeholder ?? await this.resolve(source, command, signal);
      if (workspaceProvider && previous && previous.cwd !== cwd) fail("PermissionDenied", "Workspace changed");
      checkCancelled(signal);
      // 工作区解析期间可能降权。启动前按最新机器档核对原生默认值和续接记录。
      const access = lan.authorize(source, command);
      requireMode(access, "full-access", permission(runtime, config), unattended, runtime);
      if (previous) requireMode(access, "full-access", previous.permissionMode, previous.unattended, runtime);
      const project = { type: "Project" as const, id: token, name: workspaceProvider ?? "Remote", path: cwd, deviceId: runtime.deviceId };
      const session: Session = { type: "Session", kind: "main", id: sessionId, projectId: token, runtimeId,
        config, unattended, readOnly: false, canDelegate: false };
      const beforePlan = previous?.permissionMode;
      const input: OpenSession = { session, signal, project,
        ...(!workspaceProvider && { remoteModel: runtime.defaultModelId, remoteHome: join(dirname(this.runs.config),
          "remote-history", hash("sha256", JSON.stringify([source, sessionId, runtimeId]))) }),
        questionTools: tools.some(tool => tool.name === "ask_questions")
          ? tools.filter(tool => tool.name === "ask_questions" || tool.name === "submit_topic").map(tool => tool.name) : undefined,
        permissionBeforePlan: config.planMode && !config.permissionMode && beforePlan !== "runtime-default" ? beforePlan : undefined,
        attachments: command.attachments,
        mcpServers: mcp ? this.runs.servers(["--remote-run", token]) : undefined,
        reportQuota: registry.quotaReporter(runtimeId) };
      const listed = Promise.withResolvers<void>();
      this.mcp.set(token, { tools, ready: listed.resolve });
      if (workspaceProvider) {
        native = previous ? await driver.resumeSession!(input, previous.nativeSessionId) : await driver.startSession(input);
      } else {
        const host = new HostProxy(runId, call => {
          lan.authorize(source, command);
          if (!sink.output.writable) throw new Error("Remote Run disconnected");
          sink.send(call);
        });
        this.hosts.set(id, { streams, host, source });
        const abort = () => host.close();
        signal.addEventListener("abort", abort, { once: true });
        try { native = await driver.openRemote!(input, host, previous?.nativeSessionId); }
        finally { signal.removeEventListener("abort", abort); }
      }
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
      const record = { sessionId, runtimeId, workspaceProvider, workspaceKey, cwd, config, unattended, nativeSessionId, permissionMode };
      const run: Hosted = { command, source, record, runtime, native, token, streams, sink, watching: new Set(), pending: new Map(),
        lifetime: new AbortController(), disconnected: () => { void this.stop(run); } };
      this.authorize(run);
      store.saveHosted(source, runId, record);
      this.live.set(id, run);
      this.mcp.get(token)!.run = run;
      sink.output.once("close", run.disconnected);
      return { type: "RemoteRun" as const, runId, nativeSessionId, permissionMode };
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

  readonly handle: PeerHandler = async ({ sourcePeerId: source, access }, { command, requestId }, signal, sink, streams) => {
    const { plugins } = this;
    switch (command.type) {
      case "ListRemoteRuntimes": {
        const { registry } = this.runs;
        const listed = requestId.startsWith(quotaPrefix) ? await registry.listForDelegation() : registry.list();
        const peerId = plugins.peers.lan.identity.peerId;
        const workspaceProviders = plugins.providers();
        const runtimes = listed.map(runtime => ({ runtime, access, peerId,
          remoteExecution: !!registry.get(runtime.id).driver.openRemote,
          workspaceProviders: access === "read-only" || !runtime.capabilities.sessionMcp ? [] : workspaceProviders }));
        return { type: "RemoteRuntimes", runtimes };
      }
      case "PluginRequest": {
        try {
          const { payload } = await plugins.request(command.pluginId, source, command.payload, signal, true);
          return { type: "PluginResponse", payload };
        } catch (error) {
          if (error instanceof RequestError) throw error;
          fail("PluginError", (error as Error).message);
        }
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
        const opening = this.open(source, command, signal, sink, streams);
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
    // 镜像会话没有 host，A 的路径会被当成本机文件。
    if ("images" in input && input.images && run.record.workspaceProvider) fail("AttachmentUnsupported", "Attachments unavailable for mirrored runs");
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
        const { turn } = input;
        if (native.alive === false) {
          await this.stop(run);
          fail("TargetOffline", "Native session disconnected");
        }
        if (!isDeepStrictEqual(turn.config, run.record.config)) fail("InvalidConfig", "Configure before sending");
        const push = (event: RemoteRunEvent) => {
          if (run.streamId && !run.lifetime.signal.aborted) streams.pushRun(run.streamId, event);
        };
        const current = run.latest = run.active = new HostedTurn({ ...turn, images: input.images }, push, run.lifetime.signal, run.watching, run.pending);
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
        }).catch(() => this.stop(run));
      }
    } else {
      if (active?.turn.id !== input.turnId) fail("TurnNotActive", "Unknown active turn");
      if (input.type === "steer") {
        requireCapability(runtime, "steer", native);
        await native.steerTurn!(input.turnId, input.text, signal, input.images);
      } else {
        await native.cancelTurn(input.turnId, signal);
        active.cancel();
      }
    }
    return { type: "Ok" };
  };
}
