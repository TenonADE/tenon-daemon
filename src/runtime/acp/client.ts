import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeCapabilities, RuntimeModel, SessionConfig } from "@tenonade/protocol";
import { fail, RequestError } from "../../core/errors.js";
import type { NativeCommand, NativeFork, OpenSession, RemoteHost, RuntimeDriver, RuntimeEvent, RuntimeImage, RuntimeSession, RuntimeTool, RuntimeTurn, TurnCallbacks } from "../driver.js";
import { turnError } from "../failure.js";
import type { Continuations } from "../continuations.js";
import { agentEnv, probeEnv } from "../discovery.js";
import { encodeImages } from "../images.js";
import { object, Stdio, string, TurnInbox, untilAbort, type Fields, type Launch } from "../stdio.js";
import { externalSessions, externalTurns, type SessionLog } from "./external.js";
import { AcpPrompts, type ReadInputs } from "./prompts.js";
import { AcpConfig, type AcpAccess } from "./config.js";
import { elicit } from "../elicitation.js";
import { allowedNames } from "../tenon-tools.js";
import { approve, cancelled } from "./dialogs.js";
import { AcpItems, AcpUsage, endOfPrompt, type End } from "./events.js";

export interface TurnLog {
  readInputs: ReadInputs;
  observe(update: Fields): boolean;
  read(): AsyncIterable<RuntimeEvent>;
  finish(status: End["status"], items: AcpItems): AsyncIterable<RuntimeEvent>;
  forkPoint(): Promise<string | undefined>;
}

interface Background {
  readonly next: Continuations<Fields>;
  readonly backgroundTasks: RuntimeSession["backgroundTasks"];
  readonly running: boolean;
  receive(frame: Fields, active?: TurnInbox): boolean;
  rememberTask(update: Fields, items: AcpItems): void;
  notification(update: Fields): Iterable<RuntimeEvent> | undefined;
  watchCommands(items: AcpItems, callbacks: TurnCallbacks): Iterable<RuntimeEvent>;
  close(cancelled?: boolean): void;
}

interface Features {
  version?: string;
  access?: AcpAccess;
  meta?: Fields;
  subagents?: boolean;
  steer?: boolean;
  contextCompaction?: boolean;
  forkBoundary?(id: string): Promise<string | undefined>;
  startLog?(id: string, input: string): Promise<TurnLog>;
  background?: new (changed: () => void) => Background;
}

export interface AcpRemote {
  readonly cwd: string;
  prepare(place: string): void;
  setConfig(config: SessionConfig): void;
  approve(params: Fields, call: RuntimeTool, callbacks: TurnCallbacks, signal: AbortSignal): Promise<Fields | undefined>;
  tool(id: string, update: Fields, before?: RuntimeTool): RuntimeTool | undefined;
  images(images: RuntimeImage[]): Promise<{ mimeType: string; data: string }[]>;
  cancelTurn(): void;
  endTurn(): void;
  close(): Promise<void>;
}

interface Options {
  harness: string;
  command: string;
  args: string[] | ((tools?: string[], remote?: boolean, full?: boolean) => string[]);
  launch?: Launch;
  fullAccessFlag?: string;
  capabilities?: Partial<RuntimeCapabilities>;
  clientMeta?: Fields;
  catalog?: { method: string; models(result: Fields): RuntimeModel[] };
  turnUsage?(meta: Fields): unknown;
  toolMeta?: string;
  sessionLog?: SessionLog;
  importArgs?: string[];
  systemInstructions?: boolean;
  refreshQuota?: RuntimeDriver["refreshQuota"];
  remoteCapabilities?: RuntimeDriver["remoteCapabilities"];
  listRemoteCommands?: RuntimeDriver["listRemoteCommands"];
  listHostedCommands?: RuntimeDriver["listHostedCommands"];
  openRemote?(input: OpenSession, host: RemoteHost): Promise<AcpRemote>;
  allowTenon?(params: Fields, tools: string[]): Fields | undefined;
  initialize?(info: Fields, config: SessionConfig, tenonTools?: string[], remote?: boolean): Features;
  notifications?: {
    method: string;
    status: Set<string>;
    updates: Set<string>;
    title: string;
    readTitle(cwd: string, id: string): Promise<string | undefined>;
  };
}

const initialize = {
  protocolVersion: 1,
  clientInfo: { name: "tenon-daemon", version: "0.1.0" },
  clientCapabilities: {
    elicitation: { form: {}, url: {} }, session: { compaction: {}, notices: {}, configOptions: { boolean: {} } }, plan: {},
  },
};

function fullAccess(options: Options, config: SessionConfig) {
  return !!options.fullAccessFlag && config.permissionMode === "full-access" && !config.planMode;
}

export function atLeast(version: unknown, minor: number, patch: number) {
  const [a, b = 0, c = 0] = String(version).split(".").map(Number);
  return a === 1 && (b > minor || b === minor && c >= patch);
}

function idle(frame: Fields, rpc: Stdio, notifications: Options["notifications"]) {
  if (frame.id !== undefined) {
    rpc.write({ id: frame.id, error: { code: -32601, message: "No matching ACP turn" } });
    return;
  }
  const method = String(frame.method);
  const update = String(object(object(frame.params).update).sessionUpdate);
  if (notifications && (notifications.status.has(method) || method === notifications.method && notifications.updates.has(update))) return;
  if (method === "session/update" && ["available_commands_update", "session_info_update", "config_option_update",
    "current_mode_update", "usage_update", "user_message_chunk", "agent_message_chunk", "agent_thought_chunk",
    "tool_call", "tool_call_update", "plan", "plan_update", "plan_removed", "compaction_update", "compaction_summary_chunk",
    "notice"].includes(update)) return;
  // 未交付会话时没有可写 notice 的轮次，日志只保留方法名和更新类型。
  console.warn("ACP notification outside turn", method.slice(0, 128), update.slice(0, 128));
}

type AcpCommand = { name: string; description?: string; input?: { hint?: string } | null };

// 绕过 Tenon 的权限选择、改写原生配置，或在轮次之外自行运行，Tenon 看不到结果。
const unsupported = /^(?:always-approve|feedback|loop|schedule|hooks-.+)$/;

/** 清单在新建会话前后随通知送达，没有单独的查询。 */
function readCommands(frame: Fields) {
  const update = object(object(frame.params).update);
  if (frame.method !== "session/update" || update.sessionUpdate !== "available_commands_update") return;
  return (update.availableCommands as AcpCommand[]).filter(({ name }) => !unsupported.test(name))
    .map(({ name, description, input }): NativeCommand => ({
      source: "runtime", name, text: "/" + name, description, argumentHint: input?.hint || undefined,
    }));
}

function start(options: Options, cwd: string, discover: boolean, tools?: string[], remote = false, full = false) {
  const { harness, command, args, launch } = options;
  const argv = Array.isArray(args) ? [...args] : args(tools, remote, full);
  if (full) argv.push(options.fullAccessFlag!);
  const env = agentEnv(harness, discover ? probeEnv(harness) : undefined);
  return new Stdio(launch ? launch(cwd, argv, env) : spawn(command, argv, { cwd, env, detached: true }), "ACP", harness);
}

async function handshake(rpc: Stdio, signal: AbortSignal, meta?: Fields) {
  const params = meta ? { ...initialize, clientCapabilities: { ...initialize.clientCapabilities, _meta: meta } } : initialize;
  const info = await untilAbort(rpc.request("initialize", params, 60_000), signal);
  if (info.protocolVersion !== 1) throw new Error("Unsupported ACP protocol version");
  const agent = object(info.agentCapabilities);
  const sessions = object(agent.sessionCapabilities);
  return { info, agent, sessions };
}

async function readOnly<T>(options: Options, cwd: string, signal: AbortSignal, read: (rpc: Stdio) => Promise<T[]>) {
  signal.throwIfAborted();
  const rpc = start({ ...options, args: options.importArgs ?? options.args }, cwd, true);
  rpc.incoming = frame => idle(frame, rpc, options.notifications);
  try {
    const { agent, sessions } = await handshake(rpc, signal, options.clientMeta);
    if (!sessions.list || options.sessionLog?.kind !== "updates" && agent.loadSession !== true) return [];
    return await read(rpc);
  } finally { await rpc.close(); }
}

async function connect(options: Options, cwd: string, runtimeId: string, config: SessionConfig, signal: AbortSignal,
  { resume, fork, discover, mcpServers, instructions, additionalDirectories, tenonTools, remote }: Partial<Pick<OpenSession, "instructions" | "mcpServers" | "additionalDirectories" | "tenonTools">> &
    { resume?: string; fork?: NativeFork; discover?: boolean; remote?: AcpRemote } = {}) {
  signal.throwIfAborted();
  remote?.prepare(cwd);
  const { harness } = options;
  const full = fullAccess(options, config);
  const rpc = start(options, cwd, !!discover, mcpServers?.tenon ? allowedNames(tenonTools) : undefined, !!remote, full);
  let commands: NativeCommand[] | undefined;
  // load 期间重放的原生历史已在 Tenon 日志中。未交付会话前不接受交互请求。
  rpc.incoming = frame => {
    commands = readCommands(frame) ?? commands;
    idle(frame, rpc, options.notifications);
  };
  try {
    const { info, agent, sessions } = await handshake(rpc, signal, options.clientMeta);
    const load = sessions.resume ? "session/resume" : agent.loadSession === true ? "session/load" : undefined;
    if (resume && !load) throw new RequestError({ type: "UnsupportedCapability", runtimeId, capability: "resume" });
    const extension = discover ? options.catalog : undefined;
    const catalog = extension || discover && sessions.options;
    const features: Features = options.initialize ? options.initialize(info, config, tenonTools, !!remote)
      : { version: string(object(info.agentInfo).version) };
    const { version, subagents = false, steer = false, contextCompaction = false } = features;
    const forkBoundary = sessions.fork ? features.forkBoundary : undefined;
    const method = extension ? extension.method : catalog ? "session/options" : fork ? "session/fork" : resume ? load! : "session/new";
    const servers = Object.entries(mcpServers ?? {}).map(([name, { command, args, env }]) => ({
      name, command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })),
    }));
    const meta = { ...features.meta, ...(instructions && !resume ? { rules: instructions } : {}) };
    const params = extension ? {} : catalog ? { cwd } : {
      cwd, mcpServers: servers, ...(resume || fork ? { sessionId: resume ?? fork?.nativeSessionId } : {}),
      ...(!remote && sessions.additionalDirectories && additionalDirectories?.length ? { additionalDirectories } : {}),
      ...(Object.keys(meta).length ? { _meta: meta } : {}),
    };
    if (fork && (!forkBoundary || !fork.latest || await forkBoundary(fork.nativeSessionId) !== fork.boundaryId)) {
      throw new NoForkPoint();
    }
    signal.throwIfAborted();
    const result = await untilAbort(rpc.request(method, params, 60_000), signal).catch(error => {
      // 已登录时也可能有 authMethods，只有原生明确拒绝才能判定未登录。
      if (discover && /: (authentication required|not (authenticated|logged in)|unauthorized)\b/i.test(error.message)) {
        throw new LoginRequired(version);
      }
      throw error;
    });
    const id = string(result.sessionId) ?? resume;
    if (!catalog && (!id || resume && resume !== id || fork && fork.nativeSessionId === id)) throw new Error("Missing or changed ACP session ID");
    const models = extension?.models(result);
    const settings = new AcpConfig(rpc, runtimeId, id ?? "", extension ? {} : result, features.access);
    await settings.apply(config, signal);
    remote?.setConfig({ ...config, permissionMode: config.permissionMode ?? settings.permissionMode });
    signal.throwIfAborted();
    return { rpc, id: id ?? "", settings, models, commands, full, features, mcpServers, additionalDirectories, tenonTools,
      close: Boolean(sessions.close), capabilities: {
        imageInput: object(agent.promptCapabilities).image === true, fork: !!forkBoundary, resume: Boolean(load),
        steer, contextCompaction, subagents, subSessions: subagents,
      } };
  } catch (error) {
    await rpc.close();
    signal.throwIfAborted();
    if (error instanceof RequestError || error instanceof LoginRequired || error instanceof NoForkPoint) throw error;
    fail(resume ? "AcpResumeFailed" : "AcpStartFailed", `${harness}: ${(error as Error).message}`);
  }
}

class NoForkPoint extends Error {}

class LoginRequired extends Error {
  constructor(readonly cliVersion?: string) { super("Authentication required"); }
}

type Connection = Awaited<ReturnType<typeof connect>>;

async function disconnect(connection: Connection) {
  const { rpc, id, close } = connection;
  if (id && close) await rpc.request("session/close", { sessionId: id }, 1500).catch(() => {});
  await rpc.close();
}

export function createAcpDriver(options: Options): RuntimeDriver {
  const { harness } = options;
  const capabilities: RuntimeCapabilities = {
    quotaReport: false, refreshQuota: !!options.refreshQuota,
    resume: false, steer: false, permissionRequest: true, usageReport: true,
    reasoning: true, plan: true, planMode: false, sessionMcp: true, disableBuiltinTools: false,
    nativeRemoteExec: false, subSessions: false, subagents: false, fork: false, contextCompaction: true,
    imageInput: false, permissionModes: [], ...options.capabilities,
  };
  async function open({ project, session, tenonTools, signal, mcpServers, instructions, additionalDirectories }: OpenSession, resume?: string, fork?: NativeFork) {
    const connection = await connect(options, project.path, session.runtimeId, session.config, signal, {
      resume, mcpServers, fork, instructions, additionalDirectories, tenonTools,
    });
    return new AcpSession(connection, options, project.path, session.runtimeId);
  }
  return {
    harness, accountId: "default", capabilities, waitForMcpTools: true, systemInstructions: !!options.systemInstructions,
    listExternalSessions: (cwd, signal) => readOnly(options, cwd, signal,
      rpc => externalSessions(rpc, cwd, signal, options.sessionLog)),
    readExternalSession: (cwd, id, signal) => readOnly(options, cwd, signal,
      rpc => externalTurns(rpc, cwd, id, signal, options.toolMeta, options.sessionLog)),
    async discover(signal) {
      const cwd = await mkdtemp(join(tmpdir(), "tenon-acp-"));
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        const connection = await connect(options, cwd, harness, {}, deadline, { discover: true });
        try {
          return { cliVersion: connection.features.version, models: connection.models ?? connection.settings.models,
            defaultModelId: connection.settings.modelId, capabilities: {
              ...connection.capabilities, ...(!connection.models && connection.settings.capabilities),
            } };
        } finally {
          await disconnect(connection);
        }
      } catch (error) {
        if (error instanceof LoginRequired) return { status: "not-logged-in", cliVersion: error.cliVersion, models: [] };
        throw error;
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
    refreshQuota: options.refreshQuota,
    remoteCapabilities: options.remoteCapabilities,
    listRemoteCommands: options.listRemoteCommands,
    listHostedCommands: options.listHostedCommands,
    openRemote: options.openRemote && (async (input, host, resumeId) => {
      const remote = await options.openRemote!(input, host);
      try {
        const connection = await connect(options, input.project.path, input.session.runtimeId, input.session.config, input.signal, {
          resume: resumeId, mcpServers: input.mcpServers, tenonTools: input.tenonTools, remote,
        });
        return new AcpSession(connection, options, input.project.path, input.session.runtimeId, remote);
      } catch (error) {
        await remote.close();
        throw error;
      }
    }),
    async forkSession(input, point) {
      if (!point.latest) return;
      try {
        return await open(input, undefined, point);
      } catch (error) {
        if (!(error instanceof NoForkPoint)) throw error;
      }
    },
    startSession: input => open(input), resumeSession: open,
  };
}

class AcpSession implements RuntimeSession {
  private active?: TurnInbox;
  private prompts?: AcpPrompts;
  private readonly pending = new Map<string | number, AbortController>();
  private readonly usage: AcpUsage;
  private readonly title = Promise.withResolvers<string | undefined>();
  private closing?: Promise<void>;
  private readonly jobs?: Background;
  onBackgroundChange?: () => void;
  get backgroundTasks() { return this.jobs?.backgroundTasks; }
  get background() { return !!this.jobs?.running; }
  get stoppableBackground() { return !!this.jobs; }
  continued?: RuntimeSession["continued"];

  constructor(private connection: Connection, private options: Options, private cwd: string, private runtimeId: string,
    private remote?: AcpRemote) {
    this.usage = new AcpUsage(options.turnUsage);
    if (connection.features.background) {
      const jobs = this.jobs = new connection.features.background(() => this.onBackgroundChange?.());
      this.continued = () => jobs.next.wait();
    }
    this.listen();
  }

  get nativeSessionId() { return this.connection.id; }
  async readTitle(signal: AbortSignal, duringTurn = false) {
    // 部分 ACP 宿主在 session/prompt 回执后才推送标题。
    const deadline = duringTurn ? signal : AbortSignal.any([signal, AbortSignal.timeout(1500)]);
    const title = await untilAbort(this.title.promise, deadline).catch(() => undefined);
    if (title || !this.options.notifications || signal.aborted) return title;
    return this.options.notifications.readTitle(this.cwd, this.nativeSessionId).catch(() => undefined);
  }
  get alive() { return !this.closing && this.connection.rpc.alive; }
  get permissionMode(): RuntimeSession["permissionMode"] {
    return this.connection.full ? "full-access" : this.connection.settings.permissionMode;
  }
  // 扩展目录按模型给出参数，会话只报告当前模型的参数。其余模型由 Runtime 目录校验。
  get models() { return this.options.catalog ? undefined : this.connection.settings.models; }
  get nativeCommands() { return this.connection.commands; }
  get capabilities() { return { ...this.connection.capabilities, ...this.connection.settings.capabilities }; }

  private listen() {
    const { rpc, settings, id } = this.connection;
    const { notifications } = this.options;
    rpc.disconnected = error => {
      this.jobs?.close();
      this.active?.push(error);
    };
    rpc.incoming = frame => {
      const params = object(frame.params);
      if (frame.method === "$/cancel_request" && this.active) return this.active.push(frame);
      if (params.sessionId === id) {
        const update = object(params.update);
        const commands = readCommands(frame);
        if (commands) {
          this.connection.commands = commands;
          return;
        }
        if (frame.method === "session/update" && update.sessionUpdate === "session_info_update" && string(update.title)) {
          this.title.resolve(String(update.title));
          return;
        }
        if (notifications && frame.method === notifications.method && update.sessionUpdate === notifications.title) {
          this.title.resolve(undefined);
          return;
        }
        if (frame.method === "session/update" &&
            (update.sessionUpdate === "config_option_update" || update.sessionUpdate === "current_mode_update")) {
          settings.update(update);
          return;
        }
        if (this.jobs?.receive(frame, this.active)) return;
        if (this.active) return this.active.push(frame);
      }
      idle(frame, rpc, notifications);
    };
  }

  async configure(config: SessionConfig, signal: AbortSignal) {
    if (fullAccess(this.options, config) === this.connection.full) {
      await this.connection.settings.apply(config, signal);
      this.remote?.setConfig({ ...config, permissionMode: config.permissionMode ?? this.connection.settings.permissionMode });
      return;
    }
    // 完全访问标志只在启动时读取。先核对续接结果，失败时保留原进程。
    const previous = this.connection;
    this.connection = await connect(this.options, this.cwd, this.runtimeId, config, signal, {
      resume: previous.id, mcpServers: previous.mcpServers, additionalDirectories: previous.additionalDirectories,
      tenonTools: previous.tenonTools, remote: this.remote,
    });
    this.listen();
    await disconnect(previous);
  }

  async *sendTurn(turn: RuntimeTurn, callbacks: TurnCallbacks): AsyncGenerator<RuntimeEvent> {
    if (this.closing || this.active) throw new Error("ACP session closed or busy");
    const active = this.active = new TurnInbox(turn.id);
    const { rpc, id: sessionId } = this.connection;
    const items = new AcpItems(this.options.toolMeta, this.remote ? (id, update, before) => this.remote!.tool(id, update, before) : undefined);
    const { startLog } = this.connection.features;
    const log = startLog ? await startLog(sessionId, turn.text) : undefined;
    const { notifications } = this.options;
    const signal = AbortSignal.any([callbacks.signal, active.done.signal, active.interrupt.signal]);
    const pending = this.pending;
    let monitor: NodeJS.Timeout | undefined;
    let end: End = { type: "TurnEnded", status: "failed", reason: "ACP disconnected" };
    try {
      signal.throwIfAborted();
      const next = this.jobs?.next.take(turn.continues);
      for (const frame of next?.frames ?? []) active.push(frame);
      const encoded = !next && turn.images?.length
        ? (this.remote ? await untilAbort(this.remote.images(turn.images), signal) : encodeImages(turn.images))
        : undefined;
      signal.throwIfAborted();
      this.usage.begin(!!next);
      const prompts = this.prompts = next ? undefined : new AcpPrompts(rpc, sessionId, active, turn, log?.readInputs,
        encoded, this.remote ? images => this.remote!.images(images) : undefined);
      let terminal: End | undefined;
      for await (const frame of active.events) {
        if (frame instanceof Error) throw frame;
        if (frame.checkChildren && log) {
          yield* log.read();
          continue;
        }
        if (frame.checkDelivery) {
          await prompts?.checkDelivery();
          continue;
        }
        if (frame.result || frame.rejected) {
          if (frame.result) {
            const result = object(frame.result);
            yield* this.usage.prompt(result);
            if (!terminal || terminal.status === "completed") terminal = endOfPrompt(result);
          }
          if (prompts && !await prompts.settled(frame.rejected, callbacks.inputAccepted)) continue;
          if (terminal) end = terminal;
          break;
        }
        const { method, id } = frame;
        const params = object(frame.params);
        const update = object(params.update);
        if (method === "$/cancel_request") {
          const key = params.requestId;
          if (typeof key === "number" || typeof key === "string") pending.get(key)?.abort();
        } else if (id !== undefined) {
          if (typeof id !== "string" && typeof id !== "number" || pending.has(id)) {
            throw new Error("Invalid ACP request ID");
          }
          const permission = method === "session/request_permission";
          if (!permission && method !== "elicitation/create") {
            rpc.write({ id, error: { code: -32601, message: "Unsupported ACP method" } });
            yield* items.unrecognized(String(method));
            continue;
          }
          this.usage.discardTiming();
          const call = items.call(permission ? object(params.toolCall) : {
            toolCallId: params.toolCallId ?? "question:" + id, name: "elicitation",
          });
          if (permission || params.toolCallId) yield items.put(call);
          const controller = new AbortController();
          pending.set(id, controller);
          const request = AbortSignal.any([signal, controller.signal]);
          const reply = (result: Fields) => {
            if (pending.get(id) !== controller) return;
            pending.delete(id);
            request.removeEventListener("abort", cancel);
            if (controller.signal.aborted) rpc.write({ id, error: { code: -32800, message: "Request cancelled" } });
            else rpc.write({ id, result });
          };
          const cancel = () => reply(permission ? cancelled : { action: "cancel" });
          if (request.aborted) cancel();
          else {
            request.addEventListener("abort", cancel, { once: true });
            const work = permission
              ? (async () => (await this.remote?.approve(params, call, callbacks, request))
                ?? (this.connection.mcpServers?.tenon && this.connection.tenonTools && this.options.allowTenon?.(params, this.connection.tenonTools))
                ?? approve(params, call, callbacks, request))()
              : elicit(params, call, callbacks, request, { source: this.options.harness, synthetic: !params.toolCallId });
            void work.then(reply, cancel);
          }
        } else if (method === "session/update") {
          this.usage.observe(update);
          if (update.sessionUpdate === "usage_update") yield* this.usage.window(update);
          else if (update.sessionUpdate === "user_message_chunk") prompts?.echoInput(update);
          else {
            if (log && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && log.observe(update)) {
              monitor ??= setInterval(() => active.push({ checkChildren: true }), 250);
            }
            this.jobs?.rememberTask(update, items);
            yield* items.read(update);
          }
        } else if (notifications && method === notifications.method) {
          this.usage.observe(update);
          const events = this.jobs?.notification(update);
          if (events) yield* events;
          else if (!notifications.updates.has(String(update.sessionUpdate))) yield* items.unrecognized(`${method}/${update.sessionUpdate}`);
        } else if (!notifications?.status.has(String(method))) yield* items.unrecognized(String(method));
      }
    } catch (error) {
      const reason = (error as Error).message.slice(0, 65536) || "ACP failed";
      end = { type: "TurnEnded", status: "failed", reason, error: turnError(reason, (error as Error).cause) };
    } finally {
      active.stop();
      clearInterval(monitor);
      this.prompts?.close();
      this.prompts = undefined;
      this.active = undefined;
      this.remote?.endTurn();
    }
    if (active.cancelled) end = { type: "TurnEnded", status: "cancelled" };
    if (log) yield* log.finish(end.status, items);
    if (this.jobs && end.status === "completed") yield* this.jobs.watchCommands(items, callbacks);
    yield* items.finish(end.status);
    if (end.status === "completed" && log && this.connection.capabilities.fork) {
      const point = await log.forkPoint();
      if (point) callbacks.forkPoint?.(point);
    }
    yield { ...end, finalText: end.status === "completed" ? items.finalText : "" };
  }

  async steerTurn(turnId: string, text: string, signal: AbortSignal, images?: RuntimeImage[]) {
    if (!this.connection.capabilities.steer) throw new RequestError({ type: "UnsupportedCapability", runtimeId: this.runtimeId, capability: "steer" });
    if (this.active?.id !== turnId) fail("TurnNotActive", "No matching ACP turn");
    if (!this.prompts || this.pending.size) fail("SessionBusy", "ACP is waiting for input");
    this.usage.discardTiming();
    await this.prompts.steer(text, signal, images);
  }

  async cancelTurn(turnId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.active || this.active.id !== turnId) throw new Error("No matching ACP turn");
    if (this.active.cancelled) return;
    this.remote?.cancelTurn();
    this.connection.rpc.write({ method: "session/cancel", params: { sessionId: this.nativeSessionId } });
    this.active.cancel(this.connection.rpc);
  }

  close() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    try {
      if (this.active) {
        await this.cancelTurn(this.active.id, new AbortController().signal);
        this.active?.push(new Error("ACP closed"));
      }
      this.jobs?.close(true);
      await disconnect(this.connection);
    } finally {
      await this.remote?.close();
    }
  }
}
