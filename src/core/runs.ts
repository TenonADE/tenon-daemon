import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { delegationToolsEnabled } from "@tenonade/protocol";
import type { PluginManifest, Project, Run, Runtime, Session, SessionInjections, Turn } from "@tenonade/protocol";
import { injections } from "../mcp/tools.js";
import type { PluginHost } from "../plugins/host.js";
import { pluginInjections } from "../plugins/tools.js";
import { checkScratch, readDelegation, setDelegation } from "../paths.js";
import type { NativeFork, OpenSession, RuntimeSession } from "../runtime/driver.js";
import { requireCapability, requireConfig, type RuntimeRegistry } from "../runtime/registry.js";
import { untilAbort } from "../runtime/stdio.js";
import type { Replay } from "../storage/collaboration.js";
import type { Store } from "../storage/store.js";
import type { WorkspaceResolver } from "../workspaces/index.js";
import type { Dialogs } from "./dialogs.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import { bound } from "./plugin-sessions.js";
import type { Timeline } from "./timeline.js";

export interface ActiveTurn {
  turn: Turn;
  dialogs: Dialogs;
  timeline: Timeline;
  hook?: AbortController;
  cancel?: Promise<void>;
  mute?: boolean;
}

export interface LiveRun {
  run: Run;
  runtime: Runtime;
  native: RuntimeSession;
  // 同一 Run 已确认不可用时，不随每次发送重新等待清单。
  tools: "on" | "off" | "unavailable";
  pluginTools: PluginManifest[];
  active?: ActiveTurn;
  remoteDelegations: Set<string>;
}

type OpenOptions = {
  runtime?: Runtime; project?: Project; previous?: Run; preference?: boolean; replay?: Omit<Replay, "runId">;
  requireTools?: boolean;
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
    private readonly remoteEnabled = () => false,
  ) {}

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

  pluginTools(session: Session) {
    return this.plugins.enabled(session).map(info => info.manifest).filter(m => m.contributes.session?.tools?.length);
  }

  toolsChanged(session: Session, live: LiveRun, previous = session) {
    const tools = this.pluginTools(session);
    return tools.length !== live.pluginTools.length || tools.some((m, i) => m !== live.pluginTools[i] ||
      bound(session, m.id)?.autoApprove !== bound(previous, m.id)?.autoApprove);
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
    return this.catalog(session, preference, live?.tools === "on" && live.native.alive !== false, replay, live?.pluginTools);
  }

  private catalog(session: Session, preference: boolean, loaded: boolean, replay?: Omit<Replay, "runId">,
    pluginTools?: PluginManifest[]): SessionInjections {
    const global = this.global().enabled;
    const enabled = loaded && delegationToolsEnabled(session, global, preference);
    const result = injections(session.id, enabled, !!replay?.omittedThrough, replay?.prompt, enabled && this.remoteEnabled());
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

  private servers(sessionId: string, runId: string): OpenSession["mcpServers"] {
    const entry = fileURLToPath(new URL("../cli.js", import.meta.url));
    const env: Record<string, string> = { TENON_HOME: dirname(this.config) };
    if (process.env.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = "1";
    return { tenon: { command: process.execPath, args: [entry, "mcp", "--session", sessionId, "--run", runId], env } };
  }

  open(session: Session, signal: AbortSignal, options?: OpenOptions): Promise<LiveRun>;
  open(session: Session, signal: AbortSignal, options: OpenOptions & { fork: NativeFork }): Promise<LiveRun | undefined>;
  async open(session: Session, signal: AbortSignal, options: OpenOptions & { fork?: NativeFork } = {}) {
    const { previous, fork, preference = this.preference(session.id), replay } = options;
    const requested = this.enabled(session, preference);
    const { driver } = this.registry.get(session.runtimeId);
    const path = this.workspacePath(session);
    const original = options.project ?? this.projects().find(item => item.id === session.projectId);
    if (!original) fail("ProjectNotFound", `Unknown project: ${session.projectId}`);
    const project = path ? { ...original, path } : original;
    if (!path && project.kind === "scratch") checkScratch(this.config, project);
    const pluginTools = this.pluginTools(session);
    const required = options.requireTools || !!replay?.omittedThrough || pluginTools.length > 0;
    // 委派和交接已经探测过目标，同一次操作即使失败也只探测一次。
    const runtime = options.runtime ?? await untilAbort(this.registry.discover(session.runtimeId), signal);
    requireConfig(runtime, session.config);
    checkCancelled(signal);
    if (previous) requireCapability(runtime, "resume");
    if (required) requireCapability(runtime, "sessionMcp");
    let available = runtime.capabilities.sessionMcp;
    const mcp = (requested || required) && available;
    const id = randomUUID();
    const prior = previous ?? this.live.get(session.id)?.run;
    const input: OpenSession = { session, project, signal, reportQuota: this.registry.quotaReporter(runtime.id), ...(mcp ? { mcpServers: this.servers(session.id, id) } : {}),
      ...(prior?.runtimeId === session.runtimeId && session.config.planMode && !session.config.permissionMode
        ? { permissionBeforePlan: this.store.permissionBeforePlan(prior) } : {}) };
    const listed = mcp && Promise.withResolvers<void>();
    if (listed) this.preparing.set(id, {
      pluginTools, catalog: () => this.catalog(session, preference, requested, replay, pluginTools), ready: listed.resolve,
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
        nativeSessionId: native.nativeSessionId, status: "running" };
      const tools: LiveRun["tools"] = !available ? "unavailable" : requested ? "on" : "off";
      return { run, runtime, native, tools, pluginTools, remoteDelegations: new Set() };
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
