// app-server 和 thread 路由参考 t3code CodexAdapter.ts，按 Tenon 契约重写。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { codexQuota } from "../quota.js";
import { agentEnv, localDriver, probeEnv } from "../discovery.js";
import type { BackgroundTask, SessionConfig } from "@tenonade/protocol";
import { fail, RequestError } from "../../core/errors.js";
import type { NativeFork, OpenSession, RuntimeDriver, RuntimeImage, RuntimeSession, RuntimeTurn, TurnCallbacks } from "../driver.js";
import { allowedNames } from "../tenon-tools.js";
import { object, Stdio, string } from "../stdio.js";
import { definitions } from "./context.js";
import { generateAssist } from "./assist.js";
import { AppServer, fields, idOf, untilAbort, type Fields, type Incoming } from "./rpc.js";
import { checkSettings, contextLimit, discover, permissionModes, ThreadConfig, threadOptions } from "./config.js";
import { Continuations } from "../continuations.js";
import { BackgroundChildren, receivers } from "./children.js";
import { CodexTurn } from "./turn.js";
import { CodexRemote, codexProgram, remoteCommands } from "./remote.js";
import { Commands } from "./commands.js";
import { childHistory } from "./history.js";
import { externalSessions, externalTurns } from "./external.js";

type SkillsList = { skills: { name: string; description: string; shortDescription?: string | null; path: string; enabled: boolean;
  interface?: { shortDescription?: string | null } | null }[] }[];

// skills/list 不含由 app-server 单独启动的命令。
const compact = { source: "runtime", name: "compact", text: "/compact" } as const;
const review = { source: "runtime", name: "review", text: "/review", argumentHint: "[instructions]" } as const;

interface Options {
  binary?: string;
  launch?: (env?: NodeJS.ProcessEnv, cwd?: string) => ChildProcessWithoutNullStreams;
}

function launchCodex(env?: NodeJS.ProcessEnv, cwd?: string, binary = "codex") {
  // visualize 的私有标记只能在 Codex App 里渲染。只覆盖本进程，不改用户配置。
  const args = ["app-server", "--stdio", "-c", "plugins.visualize@openai-bundled.enabled=false"];
  if (cwd) {
    // 用户配置里的 sqlite_home 优先于环境变量，建空索引和实际调用都要显式覆盖。
    args.push("--disable", "hooks", "-c", "mcp_servers={}", "-c", "project_root_markers=[]",
      "-c", "sqlite_home=" + JSON.stringify(cwd), "--log-dir", cwd);
    env = { ...env, CODEX_SQLITE_HOME: cwd };
  }
  return spawn(binary, args, { env: agentEnv("codex", env), cwd, windowsHide: true });
}

export function localCodexDrivers(path?: string): RuntimeDriver[] {
  return [localDriver("codex", binary => createCodexDriver({ binary, launch: (env, cwd) => launchCodex(env, cwd, binary) }), path)];
}

export function createCodexDriver(options: Options = {}): RuntimeDriver {
  // 探测留下的就绪进程，交给下一个打开的会话。
  let spare: { runtime: CodexRuntime; env: NodeJS.ProcessEnv } | undefined;
  const sessions = new Map<string, CodexSession>();
  const create = (env?: NodeJS.ProcessEnv) => new CodexRuntime(options, env);
  async function readHistory<T>(signal: AbortSignal, read: (server: AppServer) => Promise<T>) {
    signal.throwIfAborted();
    const server = new AppServer((options.launch ?? launchCodex)(probeEnv("codex")), () => {}, () => {});
    try {
      await untilAbort(server.ready, signal);
      return await untilAbort(read(server), signal);
    } finally {
      await server.close();
    }
  }

  function register(session: CodexSession) {
    sessions.set(session.nativeSessionId, session);
    session.closed = () => { sessions.delete(session.nativeSessionId); };
    return session;
  }
  async function open(input: OpenSession, threadId?: string) {
    input.signal.throwIfAborted();
    // 0.179.0 只允许一个进程写同一线程，取消订阅后仍不释放，要等旧进程退出。
    // 新进程打开失败时旧会话已标为断开，下一条消息会自动续接。
    if (threadId) await sessions.get(threadId)?.close();
    input.signal.throwIfAborted();
    // 探测之后系统代理可能变了，旧环境的进程不用，闲置到期自行退出。
    const env = agentEnv("codex");
    const runtime = spare?.runtime.alive && isDeepStrictEqual(spare.env, env) ? spare.runtime : create(env);
    spare = undefined;
    return register(await runtime.open(input, threadId));
  }

  return {
    harness: "codex", accountId: "default", systemInstructions: true, childHistory,
    listExternalSessions: (cwd, signal) => readHistory(signal, server => externalSessions(server, cwd)),
    readExternalSession: (_cwd, id, signal) => readHistory(signal, server => externalTurns(server, id)),
    async generateAssist(input) {
      const launch = options.launch ?? launchCodex;
      const env = probeEnv("codex");
      // Codex 初始化新索引时会回填历史会话。先用空目录建库，不发请求，实际调用仍沿用用户配置和认证。
      const init = launch({ ...env, CODEX_HOME: input.cwd }, input.cwd);
      await new Stdio(init, "Codex").close();
      input.signal.throwIfAborted();
      if (init.exitCode !== 0) return { kind: "isolation_failed" };
      return generateAssist(launch(env, input.cwd), input);
    },
    capabilities: {
      quotaReport: true, refreshQuota: true,
      resume: true, steer: true, permissionRequest: true, usageReport: true,
      sessionMcp: true, disableBuiltinTools: false, nativeRemoteExec: false, subSessions: true,
      reasoning: true, plan: true, planMode: true, subagents: true, fork: true, contextCompaction: true, imageInput: true,
      permissionModes,
    },
    async discover(signal) {
      // 刷新总是启动新进程。只有环境与真实会话一致时，才可把初次探测的进程留给首个线程。
      const old = spare;
      spare = undefined;
      await old?.runtime.closeIfIdle();
      signal.throwIfAborted();
      const env = probeEnv("codex");
      if (env !== process.env) return create(env).discover(signal);
      const current = agentEnv("codex");
      const runtime = create(current);
      const result = await runtime.discover(signal, true);
      if (runtime.alive) spare = { runtime, env: current };
      return result;
    },
    async refreshQuota(signal) {
      const server = new AppServer((options.launch ?? launchCodex)(probeEnv("codex")), () => {}, () => {});
      try {
        await untilAbort(server.ready, signal);
        const result = await untilAbort(server.request("account/rateLimits/read", {}), signal);
        return codexQuota(result, "query");
      } finally {
        await server.close();
      }
    },
    async listCommands(cwd, signal) {
      const server = new AppServer((options.launch ?? launchCodex)(probeEnv("codex")), () => {}, () => {});
      try {
        await untilAbort(server.ready, signal);
        const result = await untilAbort(server.request("skills/list", { cwds: [cwd] }), signal);
        const skills = (result.data as SkillsList).flatMap(entry => entry.skills).filter(skill => skill.enabled);
        return [compact, review, ...skills.map(({ name, description, shortDescription, interface: ui, path }) => ({
          source: "skill" as const, name, description: ui?.shortDescription ?? shortDescription ?? description,
          // 同名技能只写名字时 Codex 都不会加载，须带上路径。
          text: skills.filter(skill => skill.name === name).length > 1 ? `[$${name}](${path})` : "$" + name,
        }))];
      } finally {
        await server.close();
      }
    },
    async forkSession(input, point) {
      const session = await create().open(input, undefined, point);
      return session && register(session);
    },
    hostProgram: codexProgram(options.binary),
    async listRemoteCommands(cwd, signal, query) {
      // 让实际运行 Codex 的电脑报告它支持的命令，技能仍只取项目所在电脑的。
      const [commands, skills] = await Promise.all([query([]), cwd ? remoteCommands(options.binary ?? "codex", cwd, signal) : []]);
      return [...commands, ...skills];
    },
    async listHostedCommands() { return [compact]; },
    async openRemote(input, host, threadId) {
      if (threadId) await sessions.get(threadId)?.close();
      const deadline = AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]);
      let remote: CodexRemote | undefined;
      try {
        remote = await CodexRemote.open({ ...input, signal: deadline }, host, options.binary ?? "codex");
        const signal = AbortSignal.any([deadline, remote.signal]);
        const runtime = new CodexRuntime(options, undefined, { remote, cwd: input.project.path });
        return register(await runtime.open({ ...input, signal }, threadId));
      } catch (error) {
        remote?.close();
        input.signal.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        if (deadline.aborted || message.endsWith(": timed out")) {
          fail("CodexRemoteStartTimeout", "Remote Codex startup timed out. Check the connection and both Codex CLI installations.");
        }
        // RemoteHostReply 只传消息。仅还原驱动声明的错误码，其他错误保留原文。
        const tagged = /^(CodexRemoteCliMissing|CodexRemoteAuthStorageUnsupported|CodexRemotePermissionUnsupported): (.+)$/s.exec(message);
        fail(tagged?.[1] ?? "CodexRemoteFailed", tagged?.[2] ?? message);
      }
    },
    startSession: input => open(input),
    async resumeSession(input, threadId) {
      try {
        return await open(input, threadId);
      } catch (error) {
        input.signal.throwIfAborted();
        if (error instanceof RequestError) throw error;
        // API 只会向客户端透传 RequestError。
        fail("CodexResumeFailed", `Codex thread/resume failed: ${(error as Error).message}`);
      }
    },
  };
}

// 每个会话独占一个进程，关闭会话就能释放线程的写入权。
class CodexRuntime {
  private readonly server: AppServer;
  private session?: CodexSession;
  private readonly children = new Set<string>();
  private readonly totals = new Map<string, string>();
  private opening = 0;
  /** 打开会话时读到的用户设置，已合并项目里的。 */
  private config: Fields = {};

  private readonly remote?: CodexRemote;

  constructor(options: Options, env?: NodeJS.ProcessEnv, binding?: { remote: CodexRemote; cwd: string }) {
    this.remote = binding?.remote;
    const child = binding ? binding.remote.launch(binding.cwd) : (options.launch ?? launchCodex)(env);
    this.server = new AppServer(child, message => {
      const { params, method } = message;
      const { session } = this;
      // 额度回报属于整个 app-server，原生通知没有 threadId。
      if (method === "account/rateLimits/updated") {
        session?.reportQuota?.(codexQuota(params, "response"));
        return;
      }
      let id = String(params.threadId);
      if (method === "thread/tokenUsage/updated") {
        // 续接和开轮时会重发旧的累计。累计变化才说明有新的请求。
        const usage = object(params.tokenUsage);
        usage.modelContextWindow = contextLimit(this.config, usage.modelContextWindow);
        const compact = this.config.model_auto_compact_token_limit;
        if (typeof compact === "number" && Number.isSafeInteger(compact) && compact > 0 && compact === usage.modelContextWindow) params.compactAt = compact;
        const total = JSON.stringify(usage.total);
        params.fresh = this.totals.get(id) !== total;
        if (id === session?.nativeSessionId) params.model = session.model;
        this.totals.set(id, total);
      }
      if (method === "thread/started") {
        const thread = fields(params.thread);
        const source = thread.source as { subagent?: { thread_spawn?: { parent_thread_id?: string } } } | undefined;
        const parent = thread.parentThreadId ?? source?.subagent?.thread_spawn?.parent_thread_id;
        if (!parent) return;
        id = String(parent);
        params.parentThreadId = id;
      }
      if (session && (id === session.nativeSessionId || this.children.has(id))) {
        const ids = method === "thread/started" ? [String(fields(params.thread).id)] :
          (method === "item/started" || method === "item/completed") && params.item ? receivers(fields(params.item)) : [];
        for (const child of ids) if (child !== session.nativeSessionId) this.children.add(child);
        session.receive(message);
      } else if (message.id !== undefined) this.server.reject(message.id, "Unknown Codex thread");
    }, error => {
      this.session?.receive(error);
      this.remote?.close();
    });
    this.remote?.signal.addEventListener("abort", () => this.server.terminate(), { once: true });
  }

  get alive() { return this.server.alive; }

  async closeIfIdle() {
    if (!this.session && this.opening === 0) await this.server.close();
  }

  async discover(signal: AbortSignal, reuse = false) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    this.opening++;
    let keep = false;
    try {
      await untilAbort(this.server.ready, deadline);
      const result = await untilAbort(discover(this.server), deadline);
      if (reuse && !result.status && !signal.aborted) {
        // 仅浏览目录时及时释放，不能中断已经交给会话的进程。
        const idle = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
        idle.addEventListener("abort", () => void this.closeIfIdle(), { once: true });
        keep = true;
      }
      return result;
    } finally {
      this.opening--;
      if (!keep) await this.closeIfIdle();
    }
  }

  open(input: OpenSession, resumeId?: string): Promise<CodexSession>;
  open(input: OpenSession, resumeId: undefined, fork: NativeFork): Promise<CodexSession | undefined>;
  async open(input: OpenSession, resumeId?: string, fork?: NativeFork) {
    const { signal, project, additionalDirectories, mcpServers, reportQuota, instructions, tenonTools, session: { config, runtimeId } } = input;
    const { remote } = this;
    this.opening++;
    try {
      await untilAbort(this.server.ready, signal);
      signal.throwIfAborted();
      if (remote) await untilAbort(remote.attach(this.server, signal), signal);
      // 请求参数会整个替换用户配置里的 developer_instructions，合并后再传。
      const native = this.config = remote?.params.config ?? fields((await untilAbort(this.server.request("config/read",
        { cwd: project.path, includeLayers: false }), signal)).config);
      const allow = mcpServers?.tenon ? allowedNames(tenonTools) : undefined;
      const servers = allow?.length && mcpServers?.tenon ? {
        ...mcpServers, tenon: { ...mcpServers.tenon, tools: Object.fromEntries(
          allow.map(name => [name, { approval_mode: "approve" }]),
        ) },
      } : mcpServers;
      const params = {
        cwd: project.path,
        ...(instructions ? { developerInstructions: [string(native.developer_instructions), instructions].filter(Boolean).join("\n\n") } : {}),
        ...remote?.params,
        ...(remote || servers ? { config: {
          ...remote?.params.config,
          ...(servers && { mcp_servers: servers }),
          ...(allow?.includes("ask_questions") && { "tools.experimental_request_user_input.enabled": false, "features.default_mode_request_user_input": false }),
        } } : {}),
        ...threadOptions(config),
      };
      if (fork) {
        const source = await untilAbort(this.server.request("thread/read", {
          threadId: fork.nativeSessionId, includeTurns: true,
        }), signal).catch(() => undefined);
        signal.throwIfAborted();
        if (!source?.thread) return;
        const thread = fields(source.thread);
        if (thread.id !== fork.nativeSessionId || !Array.isArray(thread.turns) ||
          !thread.turns.some(t => t.id === fork.boundaryId && t.status !== "inProgress")) return;
      }
      // 0.177.4 的 start_listener 在 macOS 上同步注册技能目录监听，可能卡住 thread/start 十几秒。
      // 仅新建时延后选择环境。ThreadSettingsUpdateParams 只给 cwd 会选回该目录的默认环境。
      const deferEnvironment = !remote && !fork && resumeId === undefined && this.server.slowSkillsWatcher;
      const environments = remote?.environments ?? (deferEnvironment ? [] : undefined);
      const request = fork ? this.server.request("thread/fork", {
        ...params, threadId: fork.nativeSessionId, lastTurnId: fork.boundaryId, deferGoalContinuation: true,
      }) : resumeId === undefined
        ? this.server.request("thread/start", { ...params, environments })
        : this.server.resume({ ...params, threadId: resumeId, excludeTurns: true });
      const result = await untilAbort(request, signal);
      const id = idOf(fields(result.thread).id);
      if (fork) {
        const { turns } = fields(result.thread);
        if (id === fork.nativeSessionId || !Array.isArray(turns) || turns.at(-1)?.id !== fork.boundaryId) {
          throw new Error("Codex fork did not confirm the requested boundary");
        }
      }
      if (resumeId !== undefined && id !== resumeId) throw new Error("Codex thread/resume returned a different thread ID");
      if (remote) await untilAbort(remote.verify(this.server, result, input, !!resumeId), signal);
      const settings = new ThreadConfig(this.server, runtimeId, id, project.path, result, config, additionalDirectories, remote?.defaults,
        // 能不能联网沿用用户自己的 Codex 配置，默认不能。
        object(native.sandbox_workspace_write).network_access === true);
      checkSettings(runtimeId, config, result);
      if (deferEnvironment) {
        await untilAbort(this.server.request("thread/settings/update", { threadId: id, cwd: project.path }), signal);
        const snapshot = await untilAbort(this.server.request("thread/read", { threadId: id, includeTurns: false }), signal);
        const { id: actual, environments } = fields(snapshot.thread);
        if (actual !== id || !Array.isArray(environments) || environments.length !== 1 || environments[0]?.cwd !== project.path) {
          throw new Error("Codex did not restore the project environment");
        }
      }
      await settings.apply(config, signal);
      signal.throwIfAborted();
      const session = new CodexSession(this.server, id, settings, reportQuota, remote);
      session.title = string(fields(result.thread).name);
      return this.session = session;
    } finally {
      this.opening--;
      await this.closeIfIdle();
    }
  }
}

class CodexSession implements RuntimeSession {
  title?: string;
  closed?: () => void;
  private readonly renamed = Promise.withResolvers<string>();
  private readonly commands: Commands;
  private readonly next = new Continuations<Incoming>();
  private readonly children = new BackgroundChildren(() => this.changed());
  private retired = false;
  private active?: CodexTurn;
  private closing?: Promise<void>;
  readonly stoppableBackground = true;
  backgroundTasks: BackgroundTask[] = [];
  get background() { return this.backgroundTasks.length > 0; }
  onBackgroundChange?: () => void;

  private changed() {
    const tasks = [...this.commands.tasks, ...this.children.tasks];
    if (isDeepStrictEqual(tasks, this.backgroundTasks)) return;
    this.backgroundTasks = tasks;
    this.onBackgroundChange?.();
  }

  stopBackgroundTask(id: string) {
    const task = this.backgroundTasks.find(task => task.id === id);
    return task?.kind === "subagent" ? this.children.stop(id, this.server) : this.commands.stop(id);
  }

  continued() { return this.next.wait(); }

  private clear(cancelled = false) {
    this.next.close();
    this.commands.close();
    this.children.close(cancelled);
    this.changed();
  }

  constructor(
    private server: AppServer,
    readonly nativeSessionId: string,
    private settings: ThreadConfig,
    readonly reportQuota: OpenSession["reportQuota"],
    private remote?: CodexRemote,
  ) {
    this.commands = new Commands(server, nativeSessionId, () => this.changed());
  }

  get alive() { return !this.closing && !this.retired && this.server.alive && this.settings.valid; }

  async contextDetails(signal: AbortSignal) {
    if (this.remote) return;
    return untilAbort(definitions(this.server, this.nativeSessionId, this.settings.cwd, signal), signal);
  }

  async readTitle(signal: AbortSignal, duringTurn = false) {
    if (this.title) return this.title;
    if (duringTurn) return untilAbort(this.renamed.promise, signal);
    const { thread } = await untilAbort(this.server.request("thread/read", {
      threadId: this.nativeSessionId, includeTurns: false,
    }, 2000), signal);
    if (object(thread).id === this.nativeSessionId) return this.title ?? string(object(thread).name);
  }

  configure(config: SessionConfig, signal: AbortSignal) {
    return this.settings.apply(config, signal);
  }

  get model() {
    return this.settings.model;
  }

  get permissionMode() {
    return this.settings.permissionMode;
  }

  receive(message: Incoming | Error) {
    if (!(message instanceof Error)) {
      if (message.method === "thread/name/updated") {
        if (message.params.threadId === this.nativeSessionId) {
          this.title = string(message.params.threadName);
          if (this.title) this.renamed.resolve(this.title);
        }
        return;
      }
      if (message.method === "thread/closed" && message.params.threadId === this.nativeSessionId) this.retired = true;
      if (this.children.receive(message)) return;
      this.commands.receive(message);
      if (!this.active && this.alive) {
        if (message.method === "turn/started" && message.params.threadId === this.nativeSessionId) {
          this.next.start(idOf(fields(message.params.turn).id));
        }
        if (this.next.pending) {
          this.next.pending.frames.push(message);
          return;
        }
      }
    }
    if (!this.alive || message instanceof Error) this.clear();
    if (this.active && !this.closing) this.active.receive(message);
    else if (!(message instanceof Error) && message.id !== undefined) this.server.reject(message.id, "No active turn");
  }

  async *sendTurn(turn: Readonly<RuntimeTurn>, callbacks: TurnCallbacks) {
    if (!this.alive || this.active) throw new Error("Codex session closed or busy");
    const next = this.next.take(turn.continues);
    const active = this.active = new CodexTurn(this.server, this.nativeSessionId, turn, callbacks,
      { ...this.settings.turnOptions, environments: this.remote?.environments },
      this.commands, () => { this.retired = true; }, this.children, next?.id, this.remote?.host);
    for (const message of next?.frames ?? []) active.receive(message);
    try {
      yield* active.events();
    } finally {
      this.active = undefined;
      // 收到 turn/completed 时，后续帧可能已经在同一批 stdout 里排队。
      if (this.alive) {
        for (const message of active.late) this.receive(message);
        this.changed();
      } else this.clear();
    }
  }

  private current(id: string) {
    if (this.closing || this.active?.turn.id !== id) fail("TurnNotActive", "No matching Codex turn");
    return this.active;
  }

  async steerTurn(turnId: string, text: string, signal: AbortSignal, images?: RuntimeImage[], queued?: () => void) {
    await this.current(turnId).steer(text, signal, images, queued);
  }

  async cancelTurn(turnId: string, signal: AbortSignal) {
    await this.current(turnId).interrupt(signal);
  }

  close() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    if (this.active) {
      const active = this.active;
      await active.interrupt(AbortSignal.timeout(2000)).catch(() => {});
      active.receive(new Error("Codex session closed"));
    }
    this.clear(true);
    this.remote?.close();
    await this.server.close();
    this.closed?.();
  }
}
