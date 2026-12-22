import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { delegationToolsEnabled } from "@tenonade/protocol";
import type { PluginManifest, Project, Run, Runtime, Session, SessionInjections } from "@tenonade/protocol";
import { definitions, injections } from "../mcp/tools.js";
import type { PluginHost } from "../plugins/host.js";
import { checkTools, pluginInjections } from "../plugins/tools.js";
import { agentApproval, paths, checkScratch, readDelegation, setDelegation } from "../paths.js";
import { requireMode } from "../peers/authorization.js";
import { permission } from "./delegation.js";
import { RemoteDriver } from "../runtime/remote.js";
import type { PeerPlugins } from "../peers/plugins.js";
import type { NativeFork, OpenSession, RuntimeDriver, RuntimeSession, RuntimeTurn } from "../runtime/driver.js";
import { requireCapability, requireConfig, type RuntimeRegistry } from "../runtime/registry.js";
import { untilAbort } from "../runtime/stdio.js";
import type { Replay } from "../storage/collaboration.js";
import type { Store } from "../storage/store.js";
import type { WorkspaceResolver } from "../workspaces/index.js";
import { workspace } from "../workspaces/metadata.js";
import type { Dialogs } from "./dialogs.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import type { Timeline } from "./timeline.js";
import type { startTitle } from "./titles.js";

export interface ActiveTurn {
  turn: RuntimeTurn;
  dialogs: Dialogs;
  timeline: Timeline;
  title?: ReturnType<typeof startTitle>;
  hook?: AbortController;
  cancel?: Promise<void>;
  mute?: boolean;
  replies?: Set<string>;
}

export interface LiveRun {
  run: Run;
  runtime: Runtime;
  native: RuntimeSession;
  // 同一 Run 已确认不可用时，不随每次发送重新等待清单。
  tools: "on" | "off" | "unavailable";
  pluginTools: PluginManifest[];
  approval: boolean;
  coordinator: boolean;
  references: boolean;
  approvalSent?: boolean;
  active?: ActiveTurn;
  remoteDelegations: Set<string>;
}

type OpenOptions = {
  runtime?: Runtime; project?: Project; previous?: Run; preference?: boolean; replay?: Omit<Replay, "runId">;
  requireTools?: boolean; references?: boolean;
};

export class Runs {
  readonly live = new Map<string, LiveRun>();
  // 初始化期间 harness 可能已经请求 tools/list。只能读工具清单，尚不能执行。
  readonly preparing = new Map<string, { catalog: () => SessionInjections; pluginTools: PluginManifest[]; ready: () => void }>();

  constructor(
    readonly store: Store,
    private readonly configuredProjects: () => Project[],
    readonly registry: RuntimeRegistry,
    readonly config: string,
    readonly plugins: PluginHost,
    public resolveWorkspace?: WorkspaceResolver,
    readonly channels?: PeerPlugins,
  ) {}

  private remoteEnabled() {
    return !!this.channels?.peers.list().some(peer => peer.outboundEnabled);
  }

  async target(remote: NonNullable<Session["remote"]>, runtimeId: string, signal: AbortSignal) {
    if (!this.channels) fail("PeerUnsupported", "Remote Runs unavailable");
    return this.channels.target(remote, runtimeId, signal);
  }

  checkMirror(session: Session, runtime: Runtime, native?: RuntimeSession) {
    if (!session.remote || !session.delegatedFrom) return;
    const parent = this.store.session(session.delegatedFrom.sessionId);
    const origin = this.live.get(parent.id);
    const parentMode = origin ? permission(origin.runtime, parent.config, origin.native) :
      parent.remote ? parent.config.permissionMode ?? "runtime-default" :
      permission(this.registry.get(parent.runtimeId).runtime, parent.config);
    const ceiling = session.delegatedFrom.authorizedMode ?? parentMode;
    requireMode("full", ceiling, permission(runtime, session.config, native), !!session.unattended, runtime);
    return ceiling;
  }

  async discover(session: Session, signal: AbortSignal) {
    if (session.remote) return (await this.target(session.remote, session.runtimeId, signal)).runtime;
    return untilAbort(this.registry.discover(session.runtimeId), signal);
  }

  private workspacePath(session: Session) {
    if (session.workspaceId === undefined) return;
    const path = this.resolveWorkspace?.(session.workspaceId, session.projectId);
    if (!path) fail("WorkspaceUnavailable", "Session workspace is unavailable");
    return path;
  }

  projectRoot(session: Session) {
    return this.workspacePath(session) ?? this.projects().find(item => item.id === session.projectId)?.path ??
      fail("ProjectNotFound", "Missing plugin project");
  }

  scope(session: Session) {
    const coordinator = this.plugins.enabled(session).find(p => p.manifest.contributes.coordinator);
    const projects = session.plugins?.find(p => p.pluginId === coordinator?.manifest.id)?.projectIds;
    const projectIds = projects ? this.projects().filter(p => p.kind !== "scratch" && projects.includes(p.id)).map(p => p.id)
      : [session.projectId];
    return { projectId: session.projectId, projectIds, coordinator: !!coordinator };
  }

  memoryScope(session: Session) {
    const scope = this.scope(session);
    // 停用协调插件只收回跨项目访问。不能把原本私有的默认写入悄悄转到项目共享区。
    const bound = this.plugins.list().some(({ manifest }) => manifest.contributes.coordinator &&
      session.plugins?.some(binding => binding.pluginId === manifest.id));
    return { ...scope, coordinator: bound };
  }

  pluginTools(session: Session) {
    return this.plugins.enabled(session).map(info => info.manifest).filter(m => m.contributes.session?.tools?.length);
  }

  approvalEnabled(session: Session) {
    const config = agentApproval(this.config);
    const coordinator = this.plugins.enabled(session).some(({ manifest }) => manifest.contributes.coordinator);
    return coordinator ? config.superAgent : config.sessions;
  }

  toolsChanged(session: Session, live: LiveRun) {
    const tools = this.pluginTools(session);
    return live.coordinator !== this.scope(session).coordinator ||
      (live.tools === "on" && live.approval !== this.approvalEnabled(session)) ||
      tools.length !== live.pluginTools.length || tools.some((m, i) => m !== live.pluginTools[i]);
  }

  projects() {
    const projects = this.configuredProjects();
    const scratch = this.store.scratchProjects();
    const ids = new Set(scratch.map(p => p.id));
    return [...projects.filter(p => !ids.has(p.id)), ...scratch];
  }

  global(enabled?: boolean) {
    const { tools } = enabled === undefined ? readDelegation(this.config) : setDelegation(this.config, { tools: enabled });
    return { type: "GlobalDelegationTools" as const, enabled: tools };
  }

  preference(id: string) {
    return this.store.work.override(id) ?? true;
  }

  enabled(session: Session, preference = this.preference(session.id)) {
    // 续聊复用存活的 Run 时不会经过 open，在轮次开始前同样检查工作区。
    if (this.live.has(session.id)) this.workspacePath(session);
    return delegationToolsEnabled(session, this.global().enabled, preference);
  }

  replay(id: string) {
    const context = this.store.work.replay(id);
    if (context && context.runId === this.live.get(id)?.run.id) return context;
  }

  injections(session: Session, preference = this.preference(session.id), live = this.live.get(session.id),
    replay: Omit<Replay, "runId"> | undefined = this.replay(session.id)) {
    return this.catalog(session, preference, live?.tools === "on" && live.native.alive !== false, replay, live?.pluginTools, live?.references);
  }

  private catalog(session: Session, preference: boolean, loaded: boolean, replay?: Omit<Replay, "runId">,
    pluginTools?: PluginManifest[], references = false): SessionInjections {
    const global = this.global().enabled;
    const enabled = loaded && delegationToolsEnabled(session, global, preference);
    const result = injections(session.id, enabled, !!replay?.omittedThrough, replay?.prompt,
      enabled && this.remoteEnabled(), enabled && this.channels?.available(), enabled && this.approvalEnabled(session),
      this.scope(session).coordinator, references);
    for (const { manifest } of this.plugins.enabled(session)) {
      for (const item of pluginInjections(manifest)) {
        // 启用发生在 Run 打开后时，新工具要等到下一次换 Run 才能调用。
        if (item.kind === "mcpTool" && pluginTools && !pluginTools.includes(manifest)) continue;
        result.items.push(item);
        result.totalEstimatedTokens += item.estimatedTokens;
      }
    }
    return { ...result, sessionDelegationTools: preference, globalDelegationTools: global };
  }

  servers(args: string[]): OpenSession["mcpServers"] {
    const entry = fileURLToPath(new URL("../cli.js", import.meta.url));
    const env: Record<string, string> = { TENON_HOME: dirname(this.config) };
    if (process.env.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = "1";
    return { tenon: { command: process.execPath, args: [entry, "mcp", ...args], env } };
  }

  open(session: Session, signal: AbortSignal, options?: OpenOptions): Promise<LiveRun>;
  open(session: Session, signal: AbortSignal, options: OpenOptions & { fork: NativeFork }): Promise<LiveRun | undefined>;
  async open(session: Session, signal: AbortSignal, options: OpenOptions & { fork?: NativeFork } = {}) {
    const { previous, fork, preference = this.preference(session.id), replay } = options;
    const requested = this.enabled(session, preference);
    const remote = session.remote && await this.target(session.remote, session.runtimeId, signal);
    if (requested && !remote && this.remoteEnabled() && this.channels?.providers().length) {
      await this.channels.list(signal);
    }
    const path = this.workspacePath(session);
    const original = options.project ?? this.projects().find(item => item.id === session.projectId);
    if (!original) fail("ProjectNotFound", `Unknown project: ${session.projectId}`);
    const project = path ? { ...original, path } : original;
    if (!path && project.kind === "scratch") checkScratch(this.config, project);
    session.workspace = workspace(project.path, project.id);
    const pluginTools = this.pluginTools(session);
    const { coordinator } = this.scope(session);
    const references = !!options.references;
    if (pluginTools.length) checkTools(pluginTools);
    const required = !!remote || options.requireTools || !!replay?.omittedThrough || pluginTools.length > 0 || coordinator || references;
    // 委派和交接已经探测过目标，同一次操作即使失败也只探测一次。
    const runtime = remote?.runtime ?? options.runtime ?? await untilAbort(this.registry.discover(session.runtimeId), signal);
    requireConfig(runtime, session.config);
    const ceiling = this.checkMirror(session, runtime);
    checkCancelled(signal);
    if (previous) requireCapability(runtime, "resume");
    if (required) requireCapability(runtime, "sessionMcp");
    let available = runtime.capabilities.sessionMcp;
    const mcp = (requested || required) && available;
    const id = randomUUID();
    const approval = requested && this.approvalEnabled(session);
    const driver: RuntimeDriver = remote ? new RemoteDriver(this.store, remote, this.channels!.peers, this.plugins,
      paths(dirname(this.config)).socket, id, [
        ...definitions(requested, !!replay?.omittedThrough, this.remoteEnabled(), this.channels?.available(), approval, coordinator, references),
        ...pluginTools.flatMap(p => p.contributes.session!.tools!),
      ], previous?.id, ceiling) : this.registry.get(session.runtimeId).driver;
    const prior = previous ?? this.live.get(session.id)?.run;
    const input: OpenSession = { session, project, signal, attachments: this.store.attachments.root,
      reportQuota: remote ? undefined : this.registry.quotaReporter(runtime.id),
      ...(!remote && mcp ? { mcpServers: this.servers(["--session", session.id, "--run", id]) } : {}),
      ...(prior?.runtimeId === session.runtimeId && session.config.planMode && !session.config.permissionMode
        ? { permissionBeforePlan: this.store.permissionBeforePlan(prior) } : {}) };
    const listed = !remote && mcp && Promise.withResolvers<void>();
    if (listed) this.preparing.set(id, {
      pluginTools, catalog: () => this.catalog(session, preference, requested, replay, pluginTools, references), ready: listed.resolve,
    });
    let native: RuntimeSession | undefined;
    try {
      if (fork) {
        if (!runtime.capabilities.fork) return;
        native = await driver.forkSession?.(input, fork);
        checkCancelled(signal);
        if (!native) return;
        if (native.nativeSessionId === fork.nativeSessionId) throw new Error("Fork returned the source session");
      } else {
        const open = (args: OpenSession) => previous ? driver.resumeSession!(args, previous.nativeSessionId) : driver.startSession(args);
        try {
          native = await open(input);
        } catch (error) {
          // 驱动在交付会话前明确拒绝 MCP。只重开尚未发送输入的普通连接，绝不重复原生分叉。
          if (!mcp || required || !(error instanceof RequestError && error.detail.type === "UnsupportedCapability" &&
              error.detail.capability === "sessionMcp")) throw error;
          checkCancelled(signal);
          this.preparing.delete(id);
          available = false;
          native = await open({ ...input, mcpServers: undefined });
        }
      }
      checkCancelled(signal);
      if (!native.nativeSessionId || (previous && previous.nativeSessionId !== native.nativeSessionId)) {
        fail("InvalidRuntime", "Missing or changed native session ID");
      }
      requireConfig(runtime, session.config, native);
      this.checkMirror(session, runtime, native);
      if (native.capabilities?.sessionMcp === false) available = false;
      if (available && listed && driver.waitForMcpTools) {
        // ACP 和 Pi 可能接受参数却忽略服务。只认当前 Run 的 stdio 门面实际请求过的清单。
        try {
          await untilAbort(listed.promise, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        } catch {
          checkCancelled(signal);
          available = false;
        }
      }
      if (required && !available) {
        throw new RequestError({ type: "UnsupportedCapability", runtimeId: runtime.id, capability: "sessionMcp" });
      }
      const run: Run = { type: "Run", id, sessionId: session.id, runtimeId: runtime.id,
        peerId: session.remote?.peerId, nativeSessionId: native.nativeSessionId, status: "running" };
      const tools: LiveRun["tools"] = !available ? "unavailable" : requested ? "on" : "off";
      return { run, runtime, native, tools, approval: available && approval, pluginTools, coordinator, references, remoteDelegations: new Set() };
    } catch (error) {
      await native?.close();
      if (fork) {
        checkCancelled(signal);
        fail("ForkFailed", error instanceof Error ? error.message : "Runtime fork failed");
      }
      throw error;
    } finally {
      this.preparing.delete(id);
    }
  }
}
