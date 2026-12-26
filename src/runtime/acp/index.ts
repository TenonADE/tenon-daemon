import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeCapabilities, SessionConfig } from "@tenonade/protocol";
import { fail, RequestError } from "../../core/errors.js";
import type { NativeCommand, NativeFork, OpenSession, RuntimeDriver, RuntimeEvent, RuntimeImage, RuntimeSession, RuntimeTurn, TurnCallbacks } from "../driver.js";
import { turnError } from "../failure.js";
import { agyQuota } from "../quota.js";
import { localDriver, probeEnv, runCli } from "../discovery.js";
import { object, Stdio, string, TurnInbox, untilAbort, type Fields, type Launch } from "../stdio.js";
import { AgyChildren } from "./children.js";
import { GrokBackground } from "./grok.js";
import { AcpPrompts } from "./prompts.js";
import { agyLog, AgyReader } from "./agy-log.js";
import { AcpConfig } from "./config.js";
import { elicit } from "../elicitation.js";
import { approve, cancelled } from "./dialogs.js";
import { AcpItems, AcpUsage, endOfPrompt, type End } from "./events.js";

interface Options {
  harness: string;
  command: string;
  args: string[];
  launch?: Launch;
}

const initialize = {
  protocolVersion: 1,
  clientInfo: { name: "tenon-daemon", version: "0.1.0" },
  clientCapabilities: {
    elicitation: { form: {}, url: {} }, session: { compaction: {}, notices: {}, configOptions: { boolean: {} } }, plan: {},
  },
};

function fullAccess(options: Options, config: SessionConfig) {
  return options.harness === "agy" && config.permissionMode === "full-access" && !config.planMode;
}

// Grok 的 session_summary 是摘要，标题单独保存在当前会话的 summary.json。
async function grokTitle(cwd: string, id: string) {
  if (!/^[\w-]+$/.test(id)) return;
  const root = join(process.env.GROK_HOME || join(homedir(), ".grok"), "sessions");
  let group = encodeURIComponent(cwd);
  if (group.length > 255) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && (await readFile(join(root, entry.name, ".cwd"), "utf8").catch(() => "")).trimEnd() === cwd) {
        group = entry.name;
        break;
      }
    }
  }
  const summary = JSON.parse(await readFile(join(root, group, id, "summary.json"), "utf8"));
  return string(summary.generated_title);
}

function atLeast(version: unknown, minor: number, patch: number) {
  const [a, b = 0, c = 0] = String(version).split(".").map(Number);
  return a === 1 && (b > minor || b === minor && c >= patch);
}

// Grok 同时发送协议事件和宿主状态。初始化清单、队列长度及重复的结算信号都不属于会话正文。
const grokStatus = new Set([
  "_x.ai/session/setup", "_x.ai/queue/changed", "_x.ai/mcp/server_status", "_x.ai/mcp/init_progress",
  "_x.ai/mcp_initialized", "_x.ai/session/prompt_complete", "_x.ai/mcp/servers_updated",
  "_x.ai/models/update", "_x.ai/settings/update", "_x.ai/announcements/update",
]);
const grokUpdates = new Set([
  "hook_execution", "hook_run_started", "response_completed", "tool_call_delta_chunk", "turn_completed",
  "background_tasks", "subagent_progress", "last_turn_summary",
  "session_summary_generated", "pending_interaction", "interaction_resolved", "model_changed",
]);

function idle(frame: Fields, rpc: Stdio) {
  if (frame.id !== undefined) {
    rpc.write({ id: frame.id, error: { code: -32601, message: "No matching ACP turn" } });
    return;
  }
  const method = String(frame.method);
  const update = String(object(object(frame.params).update).sessionUpdate);
  if (grokStatus.has(method) || method === "_x.ai/session_notification" && grokUpdates.has(update)) return;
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

async function connect(options: Options, cwd: string, runtimeId: string, config: SessionConfig, signal: AbortSignal,
  { resume, fork, discover, mcpServers, instructions, additionalDirectories, questionTools }: Partial<Pick<OpenSession, "instructions" | "mcpServers" | "additionalDirectories" | "questionTools">> &
    { resume?: string; fork?: NativeFork; discover?: boolean } = {}) {
  signal.throwIfAborted();
  const { harness, command, args, launch } = options;
  const full = fullAccess(options, config);
  const argv = [...args];
  if (full) argv.push("--dangerously-skip-permissions");
  if (questionTools && mcpServers?.tenon) {
    if (harness === "grok") {
      // --allow 必须放在 agent 前。共享进程不接受本次启动的权限规则。
      argv.splice(1, 0, "--no-leader");
      argv.unshift(...questionTools.flatMap(name => ["--allow", `MCPTool(tenon__${name})`]));
    } else if (harness === "agy") {
      const allow = questionTools.map(name => `mcp(tenon/${name})`);
      argv.unshift("--settings", JSON.stringify({ permissions: { allow } }));
    }
  }
  const env = discover ? probeEnv(harness) : undefined;
  const rpc = new Stdio(launch ? launch(cwd, argv, env) : spawn(command, argv, { cwd, env, detached: true }), "ACP", harness);
  let commands: NativeCommand[] | undefined;
  // load 期间重放的原生历史已在 Tenon 日志中。未交付会话前不接受交互请求。
  rpc.incoming = frame => {
    commands = readCommands(frame) ?? commands;
    idle(frame, rpc);
  };
  try {
    const info = await untilAbort(rpc.request("initialize", initialize, 60_000), signal);
    if (info.protocolVersion !== 1) throw new Error("Unsupported ACP protocol version");
    const agent = object(info.agentCapabilities);
    const sessions = object(agent.sessionCapabilities);
    const load = sessions.resume ? "session/resume" : agent.loadSession === true ? "session/load" : undefined;
    if (resume && !load) throw new RequestError({ type: "UnsupportedCapability", runtimeId, capability: "resume" });
    const catalog = discover && sessions.options;
    const agyNative = harness === "agy" && atLeast(object(info.agentInfo).version, 6, 1);
    const canFork = agyNative && !!sessions.fork;
    const method = catalog ? "session/options" : fork ? "session/fork" : resume ? load! : "session/new";
    const grok = harness === "grok" && atLeast(object(info._meta).agentVersion, 0, 92);
    const subagents = agyNative || harness === "grok" && atLeast(object(info._meta).agentVersion, 0, 116);
    const agy = harness === "agy" && atLeast(object(info.agentInfo).version, 5, 9);
    const servers = Object.entries(mcpServers ?? {}).map(([name, { command, args, env }]) => ({
      name, command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })),
    }));
    // Grok 的权限通知没有独立应答。首轮权限随新建或续接请求一起交给原生端。
    const access = grok && config.permissionMode && !config.planMode ? config.permissionMode : undefined;
    const params = catalog ? { cwd } : {
      cwd, mcpServers: servers, ...(resume || fork ? { sessionId: resume ?? fork?.nativeSessionId } : {}),
      ...(sessions.additionalDirectories && additionalDirectories?.length ? { additionalDirectories } : {}),
      // Grok 把 rules 随会话保存，续接时沿用。agent stdio 会忽略 --rules 参数。
      ...(access || instructions && !resume || grok && questionTools ? { _meta: {
        ...(grok && questionTools ? { askUserQuestion: false } : {}),
        ...(access ? { autoMode: access === "auto", yoloMode: access === "full-access" } : {}),
        ...(instructions && !resume ? { rules: instructions } : {}),
      } } : {}),
    };
    const version = string(harness === "grok" ? object(info._meta).agentVersion : object(info.agentInfo).version);
    if (fork && (!canFork || !fork.latest || (await agyLog(fork.nativeSessionId))?.stamp !== fork.boundaryId)) {
      throw new NoForkPoint();
    }
    signal.throwIfAborted();
    const result = await untilAbort(rpc.request(method, params, 60_000), signal).catch(error => {
      // ACP 的 authMethods 在已登录的 Grok 也存在，只有原生明确拒绝才能判定未登录。
      if (discover && /: (authentication required|not (authenticated|logged in)|unauthorized)\b/i.test(error.message)) {
        throw new LoginRequired(version);
      }
      throw error;
    });
    const id = string(result.sessionId) ?? resume;
    if (!catalog && (!id || resume && resume !== id || fork && fork.nativeSessionId === id)) throw new Error("Missing or changed ACP session ID");
    const settings = new AcpConfig(rpc, runtimeId, id ?? "", harness, result, grok, agy);
    await settings.apply(config, signal);
    signal.throwIfAborted();
    return { rpc, id: id ?? "", settings, commands, full, version, mcpServers, additionalDirectories, questionTools, close: Boolean(sessions.close),
      capabilities: { imageInput: object(agent.promptCapabilities).image === true, fork: canFork, resume: Boolean(load), steer: agyNative, contextCompaction: agyNative, subagents, subSessions: subagents } };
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
    quotaReport: false, refreshQuota: harness === "agy",
    resume: harness === "agy" || harness === "grok", steer: false, permissionRequest: true, usageReport: true,
    reasoning: true, plan: harness !== "agy" && harness !== "grok", planMode: false, sessionMcp: true, disableBuiltinTools: false,
    nativeRemoteExec: false, subSessions: false, subagents: false, fork: false, contextCompaction: harness !== "agy" && harness !== "grok",
    imageInput: false, permissionModes: [],
  };
  async function open({ project, session, questionTools, signal, mcpServers, instructions, additionalDirectories }: OpenSession, resume?: string, fork?: NativeFork) {
    const connection = await connect(options, project.path, session.runtimeId, session.config, signal, {
      resume, mcpServers, fork, instructions, additionalDirectories, questionTools,
    });
    return new AcpSession(connection, options, project.path, session.runtimeId);
  }
  return {
    harness, accountId: "default", capabilities, waitForMcpTools: true, systemInstructions: harness === "grok",
    async discover(signal) {
      const cwd = await mkdtemp(join(tmpdir(), "tenon-acp-"));
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        const connection = await connect(options, cwd, harness, {}, deadline, { discover: true });
        try {
          return { cliVersion: connection.version, models: connection.settings.models,
            defaultModelId: connection.settings.modelId, capabilities: {
            ...connection.capabilities, ...connection.settings.capabilities,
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
    refreshQuota: harness === "agy" ? async signal => {
      const { stdout } = await runCli(options.command, ["usage", "--json"], { signal, env: probeEnv(harness), timeout: 30_000 });
      return agyQuota(JSON.parse(stdout));
    } : undefined,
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

export function createAgyDriver(command = "agy", launch?: Launch) {
  return createAcpDriver({ harness: "agy", command, args: ["acp"], launch });
}

export function createGrokDriver(command = "grok", launch?: Launch) {
  return createAcpDriver({ harness: "grok", command, args: ["agent", "stdio"], launch });
}

export function localAcpDrivers(path?: string) {
  return [localDriver("agy", createAgyDriver, path), localDriver("grok", createGrokDriver, path)];
}

class AcpSession implements RuntimeSession {
  private active?: TurnInbox;
  private prompts?: AcpPrompts;
  private readonly pending = new Map<string | number, AbortController>();
  private readonly usage = new AcpUsage();
  private readonly title = Promise.withResolvers<string | undefined>();
  private closing?: Promise<void>;
  private readonly grok?: GrokBackground;
  onBackgroundChange?: () => void;
  get background() { return !!this.grok?.running; }
  get stoppableBackground() { return !!this.grok; }
  continued?: RuntimeSession["continued"];

  constructor(private connection: Connection, private options: Options, private cwd: string, private runtimeId: string) {
    if (options.harness === "grok" && connection.capabilities.subagents) {
      const grok = this.grok = new GrokBackground(() => this.onBackgroundChange?.());
      this.continued = () => grok.next.wait();
    }
    this.listen();
  }

  get nativeSessionId() { return this.connection.id; }
  async readTitle(signal: AbortSignal, duringTurn = false) {
    // 部分 ACP 宿主在 session/prompt 回执后才推送标题。
    const deadline = duringTurn ? signal : AbortSignal.any([signal, AbortSignal.timeout(1500)]);
    const title = await untilAbort(this.title.promise, deadline).catch(() => undefined);
    if (title || this.options.harness !== "grok" || signal.aborted) return title;
    return grokTitle(this.cwd, this.nativeSessionId).catch(() => undefined);
  }
  get alive() { return !this.closing && this.connection.rpc.alive; }
  get permissionMode(): RuntimeSession["permissionMode"] {
    return this.connection.full ? "full-access" : this.connection.settings.permissionMode;
  }
  get models() { return this.connection.settings.models; }
  get nativeCommands() { return this.connection.commands; }
  get capabilities() { return { ...this.connection.capabilities, ...this.connection.settings.capabilities }; }

  private listen() {
    const { rpc, settings, id } = this.connection;
    rpc.disconnected = error => {
      this.grok?.close();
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
        if (frame.method === "_x.ai/session_notification" && update.sessionUpdate === "session_summary_generated") {
          this.title.resolve(undefined);
          return;
        }
        if (frame.method === "session/update" &&
            (update.sessionUpdate === "config_option_update" || update.sessionUpdate === "current_mode_update")) {
          settings.update(update);
          return;
        }
        if (this.grok?.receive(frame, this.active)) return;
        if (this.active) return this.active.push(frame);
      }
      idle(frame, rpc);
    };
  }

  async configure(config: SessionConfig, signal: AbortSignal) {
    if (fullAccess(this.options, config) === this.connection.full) return this.connection.settings.apply(config, signal);
    // agy 只在启动时读取完全访问标志。先核对续接结果，失败时保留原进程。
    const previous = this.connection;
    this.connection = await connect(this.options, this.cwd, this.runtimeId, config, signal, {
      resume: previous.id, mcpServers: previous.mcpServers, additionalDirectories: previous.additionalDirectories, questionTools: previous.questionTools,
    });
    this.listen();
    await disconnect(previous);
  }

  async *sendTurn(turn: RuntimeTurn, callbacks: TurnCallbacks): AsyncGenerator<RuntimeEvent> {
    if (this.closing || this.active) throw new Error("ACP session closed or busy");
    const active = this.active = new TurnInbox(turn.id);
    const { rpc, id: sessionId } = this.connection;
    const items = new AcpItems();
    const initial = this.connection.capabilities.steer ? await agyLog(sessionId) : undefined;
    const signal = AbortSignal.any([callbacks.signal, active.done.signal, active.interrupt.signal]);
    const pending = this.pending;
    const children = this.options.harness === "agy" && this.connection.capabilities.subagents && new AgyChildren(sessionId, initial?.size ?? 0);
    let monitor: NodeJS.Timeout | undefined;
    let end: End = { type: "TurnEnded", status: "failed", reason: "ACP disconnected" };
    try {
      signal.throwIfAborted();
      const next = this.grok?.next.take(turn.continues);
      for (const frame of next?.frames ?? []) active.push(frame);
      const prompts = this.prompts = next ? undefined : new AcpPrompts(rpc, sessionId, active, turn,
        this.connection.capabilities.steer ? initial?.size ?? 0 : undefined);
      let terminal: End | undefined;
      for await (const frame of active.events) {
        if (frame instanceof Error) throw frame;
        if (frame.checkChildren && children) {
          yield* children.read();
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
          if (prompts && !await prompts.settled(frame.rejected)) continue;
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
            const work = permission ? approve(params, call, callbacks, request) : elicit(params, call, callbacks, request,
              { source: this.options.harness, synthetic: !params.toolCallId });
            void work.then(reply, cancel);
          }
        } else if (method === "session/update") {
          if (update.sessionUpdate === "usage_update") yield* this.usage.window(update);
          else if (update.sessionUpdate === "user_message_chunk") prompts?.echoInput(update);
          else {
            if (children && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
              children.observe(update);
              if (children.watching) monitor ??= setInterval(() => active.push({ checkChildren: true }), 250);
            }
            this.grok?.rememberTask(update, items);
            yield* items.read(update);
          }
        } else if (method === "_x.ai/session_notification") {
          if (this.grok && update.sessionUpdate === "subagent_spawned") yield* this.grok.spawn(update);
          else if (!grokUpdates.has(String(update.sessionUpdate))) {
            yield* items.unrecognized(`${method}/${update.sessionUpdate}`);
          }
        } else if (!grokStatus.has(String(method))) yield* items.unrecognized(String(method));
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
    }
    if (active.cancelled) end = { type: "TurnEnded", status: "cancelled" };
    if (children) {
      yield* children.finish(end.status);
      // agy 压缩时不发 ACP 通知，只在自己的记录里写 CHECKPOINT。
      const compactions: RuntimeEvent[] = [];
      await new AgyReader(sessionId, initial?.size).read(row => {
        if (row.type === "CHECKPOINT" && row.source === "SYSTEM") {
          compactions.push(items.put({ type: "compaction", id: "compaction:" + row.step_index, status: "completed" }));
        }
      });
      yield* compactions;
    }
    if (this.grok && end.status === "completed") yield* this.grok.watchCommands(items, callbacks);
    yield* items.finish(end.status);
    if (end.status === "completed" && this.connection.capabilities.fork) {
      const log = await agyLog(sessionId);
      if (log?.size && log.stamp !== initial?.stamp) callbacks.forkPoint?.(log.stamp);
    }
    yield { ...end, finalText: end.status === "completed" ? items.finalText : "" };
  }

  async steerTurn(turnId: string, text: string, signal: AbortSignal, images?: RuntimeImage[]) {
    if (!this.connection.capabilities.steer) throw new RequestError({ type: "UnsupportedCapability", runtimeId: this.runtimeId, capability: "steer" });
    if (this.active?.id !== turnId) fail("TurnNotActive", "No matching ACP turn");
    if (!this.prompts || this.pending.size) fail("SessionBusy", "ACP is waiting for input");
    await this.prompts.steer(text, signal, images);
  }

  async cancelTurn(turnId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.active || this.active.id !== turnId) throw new Error("No matching ACP turn");
    if (this.active.cancelled) return;
    this.connection.rpc.write({ method: "session/cancel", params: { sessionId: this.nativeSessionId } });
    this.active.cancel(this.connection.rpc);
  }

  close() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    if (this.active) {
      await this.cancelTurn(this.active.id, new AbortController().signal);
      this.active?.push(new Error("ACP closed"));
    }
    this.grok?.close(true);
    await disconnect(this.connection);
  }
}
