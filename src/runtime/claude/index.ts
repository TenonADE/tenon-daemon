// 会话绑定、流式输入与引导确认参考 t3code ClaudeAdapter.ts，改写为普通 TypeScript。
// Copyright (c) 2026 T3 Tools Inc. · MIT，见 NOTICE。
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import type { EffortLevel, ModelInfo, Options, Query, SDKBackgroundTasksChangedMessage, SDKMessage, SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { commandName } from "../background.js";
import { object, string } from "../stdio.js";
import type { BackgroundTask, RuntimeModel, SessionConfig } from "@tenonade/protocol";
import { fail, RequestError } from "../../core/errors.js";
import { logging } from "../../logging/index.js";
import { CancelDeadline, killTree } from "../cancel.js";
import type { OpenSession, RemoteHost, RuntimeDriver, RuntimeEvent, RuntimeImage, RuntimeSession, RuntimeTurn, TurnCallbacks } from "../driver.js";
import { allowedNames, allowsTenonCall } from "../tenon-tools.js";
import { agentEnv, localDriver, probeEnv } from "../discovery.js";
import { elicit } from "../elicitation.js";
import { encodeImages } from "../images.js";
import { tool } from "../items.js";
import { turnError } from "../failure.js";
import { claudeQuota, unixMillis } from "../quota.js";
import { ClaudeUsage, endOfTurn, TurnOutput } from "./events.js";
import { requestTool, withSignal } from "./permissions.js";
import { projectFiles } from "../../peers/host-executor.js";
import { ClaudeRemote, remoteOptions, safeSkill, userSettings } from "./remote.js";
import { externalSessions, externalTurns } from "./history.js";
import { loadClaudeSdk, type ClaudeSdk } from "./sdk.js";

export function localClaudeDrivers(path?: string): RuntimeDriver[] {
  return [localDriver("claude", createClaudeDriver, path)];
}

const modes = {
  "approval-required": "default", "auto-accept-edits": "acceptEdits", auto: "auto", "full-access": "bypassPermissions",
} as const;

function permission(config: SessionConfig) {
  return config.planMode ? "plan" : config.permissionMode && modes[config.permissionMode];
}

/** 不指定强度时实际会用的一档。SDK 有这个方法，类型里没有声明。 */
async function defaultEffort(sdk: Query): Promise<string | undefined> {
  const settings = await (sdk as Query & { getSettings?(): Promise<{ applied?: { effort?: string | null } }> }).getSettings?.();
  return settings?.applied?.effort ?? undefined;
}

function catalog(models: ModelInfo[], fast: boolean, defaults: { modelId?: string; effort?: string } = {}): RuntimeModel[] {
  return models.map(model => {
    const optionDescriptors: RuntimeModel["optionDescriptors"] = [];
    const [first, ...rest] = model.supportedEffortLevels ?? [];
    if (model.supportsEffort !== false && first) optionDescriptors.push({
      type: "select", id: "effort", label: "Reasoning effort",
      options: [{ id: first, label: first }, ...rest.map(id => ({ id, label: id }))],
      // Claude 只报告默认模型的默认强度，其他模型不猜。
      ...(model.value === defaults.modelId && [first, ...rest].some(id => id === defaults.effort) ? { defaultValue: defaults.effort } : {}),
    });
    if (fast && model.supportsFastMode) optionDescriptors.push({ type: "boolean", id: "fast", label: "Fast mode" });
    return { id: model.value, label: model.displayName || model.value, optionDescriptors };
  });
}

/** 清单里的 default 行不看用户设置，设了模型时以设置为准。别名和完整 ID 都换成清单里的那一项。 */
function defaultModel(models: ModelInfo[]) {
  const settings = userSettings();
  const model = settings.env?.ANTHROPIC_MODEL ?? process.env.ANTHROPIC_MODEL ?? settings.model;
  const id = model && model !== "default" ? model : models.find(row => row.value === "default")?.resolvedModel;
  const rows = models.filter(row => row.value !== "default");
  return id && (rows.find(row => row.value === id) ?? rows.find(row => row.resolvedModel === id))?.value;
}

function rejectMode(runtimeId: string, config: SessionConfig): never {
  throw new RequestError(config.planMode
    ? { type: "UnsupportedCapability", runtimeId, capability: "planMode" }
    : { type: "UnsupportedCapability", runtimeId, capability: "permissionModes", permissionMode: config.permissionMode });
}

// initialize 回应后 CLI 仍可能在轮换 OAuth 凭据，结束输入，让它保存完后自然退出。
async function drainDiscovery(sdk: Query, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  try {
    for (;;) {
      const result = await withSignal(deadline, () => sdk.next());
      if (result.done) break;
      logging.getStore()?.frame("claude", result.value);
    }
  } catch {
    if (deadline.aborted) await sdk.return().catch(() => {});
  }
}

type ClaudeCommand = SlashCommand & { descriptionEnding?: string; menuDescription?: string };

// 其余内置命令依赖终端界面、改写 Claude 配置，或会绕过 Tenon 管理的会话、模型和权限。
const builtins = new Set(["compact", "context", "usage", "init", "code-review", "security-review", "simplify"]);

export function createClaudeDriver(pathToClaudeCodeExecutable = "claude"): RuntimeDriver {
  const sdkFor = (signal: AbortSignal) => withSignal(signal, () => loadClaudeSdk(pathToClaudeCodeExecutable));

  async function listCommands(cwd: string, signal: AbortSignal, remote = false) {
    const { query } = await sdkFor(signal);
    const prompt = new PassThrough({ objectMode: true });
    const options: Options = {
      pathToClaudeCodeExecutable, cwd, env: agentEnv("claude", probeEnv("claude")), persistSession: false,
      settingSources: ["user", "project", "local"], settings: { disableAllHooks: true }, settingsDelivery: "initialize",
    };
    const sdk = query({ prompt, options: remote ? remoteOptions(options) : options });
    try {
      const result = await withSignal(signal, () => sdk.initializationResult());
      logging.getStore()?.frame("claude", result);
      const { commands } = result;
      return (commands as ClaudeCommand[]).filter(({ name, builtin }) => !builtin || builtins.has(name))
        .map(({ name, builtin, description, descriptionEnding, menuDescription, argumentHint }) => ({
          source: builtin ? "runtime" as const : "skill" as const, name, text: "/" + name, argumentHint: argumentHint || undefined,
          // 结尾的“(user)”等来源标记已经由分组表示。
          description: menuDescription || (descriptionEnding && description.endsWith(descriptionEnding)
            ? description.slice(0, -descriptionEnding.length) : description),
        }));
    } finally {
      prompt.end();
      if (remote) await sdk.return();
      else void drainDiscovery(sdk, signal);
    }
  }

  async function open({ project, additionalDirectories, signal, session: requested, tenonTools, mcpServers, reportQuota, permissionBeforePlan, attachments, instructions, skipUserRules }: OpenSession, resume?: string, host?: RemoteHost) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    const cwd = project.path;
    const id = resume ?? randomUUID();
    let session: ClaudeSession | undefined;
    try {
      const api = await sdkFor(deadline);
      if (resume !== undefined) {
        const info = await withSignal(deadline, () => api.getSessionInfo(resume, { dir: cwd }));
        if (info?.sessionId !== resume) throw new Error("No Claude history for this project");
      }
      const remote = host && await withSignal(deadline, () => ClaudeRemote.open(host, cwd, attachments));
      session = new ClaudeSession(api, id, requested.runtimeId, cwd, pathToClaudeCodeExecutable, Boolean(resume), tenonTools,
        !requested.readOnly && !requested.delegatedFrom, mcpServers, reportQuota, attachments, instructions, additionalDirectories,
        requested.forkedFrom?.method === "native" && requested.titleSource !== "user", remote, skipUserRules);
      const config = permissionBeforePlan ? { ...requested.config, permissionMode: permissionBeforePlan } : requested.config;
      await session.initialize(config, deadline);
      return session;
    } catch (error) {
      await session?.close();
      signal.throwIfAborted();
      if (error instanceof RequestError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      if (resume !== undefined) fail("ClaudeResumeFailed", `Cannot resume Claude session ${id}: ${reason}`);
      fail("ClaudeStartFailed", `Cannot start Claude: ${reason}`);
    }
  }

  return {
    harness: "claude", accountId: "default", systemInstructions: true,
    nativeSuggestions: true,
    async generateAssist({ model, instructions, data, signal, cwd }) {
      const { query } = await sdkFor(signal);
      const abortController = new AbortController();
      const abort = () => abortController.abort();
      signal.throwIfAborted();
      signal.addEventListener("abort", abort, { once: true });
      try {
        const sdk = query({ prompt: data, options: {
          pathToClaudeCodeExecutable, cwd, env: agentEnv("claude", probeEnv("claude")), abortController,
          model, systemPrompt: instructions, maxTurns: 1, title: "Tenon Assist", persistSession: false,
          // 保留用户 env 和 apiKeyHelper 认证。安全模式关闭用户定制，正文不展开文件引用或命令。
          settingSources: ["user"], verbatimPrompts: true, tools: [], permissionMode: "dontAsk", strictMcpConfig: true,
          extraArgs: { "safe-mode": null, "disable-slash-commands": null },
          settings: { disableAllHooks: true }, settingsDelivery: "initialize",
        } });
        let code: string | undefined;
        for await (const frame of sdk) {
          logging.getStore()?.frame("claude", frame);
          if (frame.type === "assistant") code = frame.error;
          if (frame.type === "result") {
            if (frame.subtype === "success" && !frame.is_error) return frame.result;
            return endOfTurn(frame, code).error;
          }
        }
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
    capabilities: {
      quotaReport: true, refreshQuota: false,
      resume: true, steer: true, permissionRequest: true, usageReport: true,
      sessionMcp: true, disableBuiltinTools: false, nativeRemoteExec: false, subSessions: true,
      reasoning: true, plan: true, planMode: true, subagents: true, fork: true, contextCompaction: true, imageInput: true,
      permissionModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    },
    async discover(signal) {
      const { query } = await sdkFor(signal);
      const prompt = new PassThrough({ objectMode: true });
      const sdk = query({ prompt, options: {
        pathToClaudeCodeExecutable, env: agentEnv("claude", probeEnv("claude")), persistSession: false, settingSources: ["user"],
        systemPrompt: { type: "preset", preset: "claude_code" },
      } });
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
        const result = await withSignal(deadline, () => sdk.initializationResult());
        logging.getStore()?.frame("claude", result);
        const { models, account, claude_code_version: cliVersion } = result;
        if (account?.tokenSource === "none" && (!account.apiProvider || account.apiProvider === "firstParty") &&
            (!account.apiKeySource || account.apiKeySource === "none") && !account.email && !account.subscriptionType) {
          return { status: "not-logged-in", cliVersion, models: [] };
        }
        if (!Array.isArray(models)) throw new Error("Missing Claude initialize models");
        const auto = models.some(model => model.supportsAutoMode);
        const defaultModelId = defaultModel(models);
        const effort = await withSignal(deadline, () => defaultEffort(sdk)).catch(() => undefined);
        return { cliVersion, accountKey: account && JSON.stringify([account.email, account.organization, account.apiProvider,
          account.tokenSource, account.apiKeySource]), models: catalog(models, !result.fast_mode_disabled_reason, { modelId: defaultModelId, effort }),
          defaultModelId,
          capabilities: { permissionModes: this.capabilities.permissionModes.filter(mode => mode !== "auto" || auto) } };
      } finally {
        prompt.end();
        if (signal.aborted) await sdk.return();
        else void drainDiscovery(sdk, signal);
      }
    },
    async listExternalSessions(cwd, signal) {
      const sdk = await sdkFor(signal);
      return withSignal(signal, () => externalSessions(sdk, cwd));
    },
    async readExternalSession(cwd, id, signal) {
      return externalTurns(await sdkFor(signal), cwd, id, signal);
    },
    listCommands,
    async listRemoteCommands(cwd, signal, query) {
      const files = cwd ? await projectFiles(cwd, { rules: [], skillDirs: [".claude/skills"] }, signal) : {};
      return query(Object.entries(files).map(([path, text]) => ({
        name: basename(dirname(path)), header: safeSkill(text).match(/^---\n[^]*?\n---\n/)?.[0] ?? "",
      })));
    },
    async listHostedCommands(skills, signal) {
      const cwd = await mkdtemp(join(tmpdir(), "tenon-claude-"));
      try {
        for (const { name, header } of skills) {
          signal.throwIfAborted();
          if (name === "." || name === ".." || basename(name) !== name) continue;
          const dir = join(cwd, ".claude/skills", name);
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, "SKILL.md"), safeSkill(header) + "\n" + name);
        }
        return await listCommands(cwd, signal, true);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
    async forkSession(input, { nativeSessionId, boundaryId }) {
      const { project: { path: dir }, signal } = input;
      const { getSessionMessages, forkSession } = await sdkFor(signal);
      const messages = await withSignal(signal, () => getSessionMessages(nativeSessionId, { dir })).catch(() => []);
      signal.throwIfAborted();
      if (!messages.some(m => m.uuid === boundaryId && m.session_id === nativeSessionId)) return;
      const fork = await withSignal(signal, () => forkSession(nativeSessionId, {
        // SDK 会把传入的标题存为 customTitle，只有用户指定的名字才传。
        dir, upToMessageId: boundaryId, title: input.session.titleSource === "user" ? input.session.title : undefined,
      }));
      if (!fork.sessionId || fork.sessionId === nativeSessionId) throw new Error("Invalid Claude fork ID");
      return open(input, fork.sessionId);
    },
    startSession: input => open(input),
    resumeSession: (input, id) => open(input, id),
    openRemote: (input, host, resumeId) => open(input, resumeId, host),
  };
}

interface ActiveTurn {
  id: string;
  promptId: ReturnType<typeof randomUUID>;
  callbacks: TurnCallbacks;
  done: AbortController;
  deadline: CancelDeadline;
  output: TurnOutput;
  steers: Map<string, PromiseWithResolvers<void> & { confirmed?: boolean }>;
  steerWait?: AbortSignal;
  interrupt?: Promise<void>;
}

// Claude 的命令生命周期帧尚未列入 SDKMessage。排队和 completed 都不能证明已读取。
type CommandLifecycle = { type: "command_lifecycle"; command_uuid: string; state: string };

function acknowledge(active: ActiveTurn, frame: SDKMessage | CommandLifecycle) {
  const confirm = (id: string) => {
    if (id === active.promptId) active.callbacks.inputAccepted?.(true);
    const steer = active.steers.get(id);
    if (!steer) return;
    if (!steer.confirmed) {
      steer.confirmed = true;
      active.steerWait = undefined;
      steer.resolve();
    }
    // 保留到结果帧，以便判断是否还有下一段回复。
    if (frame.type === "result") active.steers.delete(id);
  };
  // 回显和 started 都可能早于撤销，只认已消费列表。
  // 中途并入的插话，回复帧不列，结果帧要等整轮结束。Claude 2.1.354 在并入后的 status 帧就会列出，SDK 尚未声明这个字段。
  if (frame.type === "system" && frame.subtype === "status") {
    for (const uuid of (frame as { user_message_uuids?: string[] }).user_message_uuids ?? []) confirm(uuid);
  }
  if (frame.type === "assistant" || frame.type === "stream_event" || frame.type === "result") {
    for (const uuid of frame.user_message_uuids ?? []) confirm(uuid);
    // 失败结果的单个 UUID 也可能只是投递失败的队列键。
    if (frame.user_message_uuid && (frame.type !== "result" || frame.subtype === "success" && !frame.is_error)) {
      confirm(frame.user_message_uuid);
    }
  }
  if (frame.type === "command_lifecycle") {
    const id = frame.command_uuid;
    if (frame.state === "cancelled" || frame.state === "discarded" || frame.state === "refused") {
      if (id === active.promptId) return frame.state;
      active.steers.get(id)?.reject(new RequestError({ type: "CommandError", code: "SessionBusy", message: `Claude steer ${frame.state}` }));
      active.steers.delete(id);
    }
  }
}

// SDK 0.3.353 支持 cancelQueued，但 Query 的声明只列出了无参形式。
interface ClaudeQuery extends Query {
  interrupt(options?: { cancelQueued: true }): ReturnType<Query["interrupt"]>;
}

function* converted(frameId: number | undefined, events: Iterable<RuntimeEvent>) {
  if (frameId === undefined) return yield* events;
  const summary = [];
  for (const event of events) {
    const item = "item" in event ? event.item : undefined;
    summary.push({ type: event.type, itemId: item?.id, itemType: item?.type, status: item?.status });
    yield event;
  }
  logging.getStore()?.detail("Converted events", { frameId, events: summary });
}

class ClaudeSession implements RuntimeSession {
  private child?: ChildProcess;
  private input!: PassThrough;
  private sdk!: ClaudeQuery;
  private pendingFrame?: ReturnType<ClaudeSession["readFrame"]>;

  private suggestion?: { turnId: string; text: Promise<string | undefined> };
  private idle?: { stop: AbortController; continued: Promise<string | undefined> };
  backgroundTasks: BackgroundTask[] = [];
  get background() { return this.backgroundTasks.length > 0; }
  private readonly tools = new Map<string, { command?: string; prompt?: string; startedAt: number }>();
  private readonly starts = new Map<string, string>();
  private tasks: SDKBackgroundTasksChangedMessage["tasks"] = [];
  onBackgroundChange?: () => void;

  private readonly usage = new ClaudeUsage();
  private active?: ActiveTurn;
  private config: SessionConfig = {};
  models?: RuntimeModel[];
  private nativeModels?: ModelInfo[];
  private originalMode?: Options["permissionMode"];
  private closed = false;
  private retired = false;

  constructor(
    private readonly api: ClaudeSdk, readonly nativeSessionId: string, private readonly runtimeId: string, private readonly cwd: string,
    private readonly binary: string, private hasHistory: boolean, private readonly tenonTools: string[] | undefined, private readonly promptSuggestions: boolean,
    private readonly servers?: OpenSession["mcpServers"],
    private readonly reportQuota?: OpenSession["reportQuota"], private readonly attachments?: string,
    private readonly instructions?: string, private readonly additionalDirectories?: string[],
    private readonly untitledFork = false, private readonly remote?: ClaudeRemote, private readonly skipUserRules = false,
  ) {}

  get alive() {
    return !this.closed && !this.retired && (!this.child || this.child.exitCode === null && this.child.signalCode === null);
  }

  async contextDetails() {
    return this.usage.details(this.cwd);
  }

  async readTitle() {
    const info = await this.api.getSessionInfo(this.nativeSessionId, { dir: this.cwd });
    if (info?.sessionId !== this.nativeSessionId) return;
    // SDK 将明确的人工和 AI 标题都放进 customTitle，summary 还会回退到最近或首条输入。
    const title = info.customTitle?.trim();
    if (!title) return;
    // 未指定标题的分叉会被 SDK 写入「原会话首句 (fork)」占位。
    if (this.untitledFork && title.endsWith(" (fork)")) return;
    return title;
  }

  private trackTasks(frame: SDKMessage) {
    if (frame.type === "assistant") {
      for (const block of frame.message.content) {
        if (block.type !== "tool_use") continue;
        const input = object(block.input);
        if (input.command || input.prompt) this.tools.set(block.id, {
          command: string(input.command), prompt: string(input.prompt), startedAt: Date.now(),
        });
      }
    } else if (frame.type === "system" && frame.subtype === "task_started" && frame.tool_use_id) {
      // CLI 会先报清单，随后才给 task_id 与工具的关联。
      this.starts.set(frame.task_id, frame.tool_use_id);
      if (this.tasks.some(task => task.task_id === frame.task_id)) this.setBackground(this.tasks);
    } else if (frame.type === "system" && frame.subtype === "background_tasks_changed") {
      this.setBackground(frame.tasks.filter(task => !task.ambient));
    } else if (frame.type === "result") {
      this.tools.clear();
      for (const id of this.starts.keys()) if (!this.tasks.some(task => task.task_id === id)) this.starts.delete(id);
    }
  }

  private setBackground(tasks: SDKBackgroundTasksChangedMessage["tasks"]) {
    this.tasks = tasks;
    const next = tasks.map((task): BackgroundTask => {
      const id = task.task_id;
      const toolId = this.starts.get(id);
      const tool = toolId ? this.tools.get(toolId) : undefined;
      const previous = this.backgroundTasks.find(item => item.id === id);
      const command = tool?.command ?? previous?.command;
      const kind = task.task_type === "local_agent" ? "subagent" : task.task_type?.includes("monitor") ? "watch"
        : command || task.task_type === "local_bash" ? "command" : "other";
      const name = task.description?.trim() || (command && commandName(command)) || tool?.prompt?.trim() || previous?.name || id;
      const start = object(task).start_time;
      const startedAt = previous?.startedAt ?? (typeof start === "number" && Number.isSafeInteger(start) && start >= 0
        ? start : tool?.startedAt ?? Date.now());
      return { id, kind, command, name, startedAt, stoppable: true, childRoute: kind === "subagent" ? toolId : undefined };
    });
    if (isDeepStrictEqual(next, this.backgroundTasks)) return;
    this.backgroundTasks = next;
    this.onBackgroundChange?.();
  }

  async stopBackgroundTask(id: string, signal: AbortSignal) {
    await withSignal(signal, () => this.sdk.stopTask(id));
  }

  private async readFrame() {
    const sdk = this.sdk;
    const result = await sdk.next().catch(error => {
      if (sdk === this.sdk) this.setBackground([]);
      throw error;
    });
    if (this.remote && !result.done) result.value = this.remote.frame(result.value);
    if (sdk === this.sdk) {
      if (result.done) this.setBackground([]);
      else if (this.alive) this.trackTasks(result.value);
    }
    const frameId = !result.done ? logging.getStore()?.frame("claude", result.value, this.active?.id) : undefined;
    return { ...result, frameId };
  }

  // SDK 的 next 没有单次取消。空闲读取停下后保留同一次读取，由下一轮接手，不能吞掉它的首帧。
  private peek() {
    return this.pendingFrame ??= this.readFrame();
  }

  async readSuggestion(turnId: string, signal: AbortSignal) {
    const current = this.suggestion;
    if (current?.turnId === turnId) return withSignal(signal, () => current.text);
  }

  async continued() {
    return this.idle?.continued;
  }

  // 两轮之间只由这里读取。遇到续写的首帧就停下，留给下一轮。
  private watch(turnId?: string) {
    const stop = new AbortController();
    const suggestion = Promise.withResolvers<string | undefined>();
    const read = async () => {
      const finished: string[] = [];
      for (;;) {
        const { done, value: frame } = await withSignal(stop.signal, () => this.peek());
        if (done || frame.type === "result") return;
        if (frame.type === "assistant" || frame.type === "stream_event" || frame.type === "user" ||
            (frame.type === "system" && frame.subtype === "init")) return finished.join("\n");
        if (frame.type === "prompt_suggestion") {
          suggestion.resolve(frame.session_id === this.nativeSessionId ? frame.suggestion : undefined);
        } else if (frame.type === "rate_limit_event") this.reportQuota?.(claudeQuota(frame.rate_limit_info));
        else if (frame.type === "system" && frame.subtype === "task_notification") finished.push(frame.summary);
        this.pendingFrame = undefined;
      }
    };
    // 读取出错时同样留给下一轮报告。
    const continued = read().catch(() => undefined).finally(() => suggestion.resolve(undefined));
    this.idle = { stop, continued };
    this.suggestion = turnId === undefined ? undefined : { turnId, text: suggestion.promise };
  }

  get permissionMode() {
    if (this.config.permissionMode) return this.config.permissionMode;
    return (Object.keys(modes) as (keyof typeof modes)[]).find(mode => modes[mode] === this.originalMode);
  }

  async initialize(config: SessionConfig, signal: AbortSignal) {
    // 开场即计划也要先取得原生默认档位。设置完成前不会发送输入。
    const mode = config.permissionMode && modes[config.permissionMode];
    const input = new PassThrough({ objectMode: true });
    let child: ChildProcess | undefined;
    const options: Options = {
      pathToClaudeCodeExecutable: this.binary, cwd: this.cwd, additionalDirectories: this.additionalDirectories,
      spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
        const subprocess = spawn(command, args, { cwd, env: agentEnv("claude", env), signal, windowsHide: true, detached: true, stdio: ["pipe", "pipe", "ignore"] });
        const logger = logging.getStore()?.logger;
        subprocess.once("error", err => logger?.error({ harness: "claude", err }, "Harness process error"));
        subprocess.once("exit", (code, signal) => {
          if (code || signal) logger?.warn({ harness: "claude", code, signal }, "Harness exited");
        });
        return child = subprocess;
      },
      ...(this.servers ? {
        mcpServers: Object.fromEntries(Object.entries(this.servers).map(([name, server]) =>
          [name, { ...server, alwaysLoad: false }])),
        mcpServersDelivery: "initialize",
      } : {}),
      ...(this.hasHistory ? { resume: this.nativeSessionId } : { sessionId: this.nativeSessionId }),
      settingSources: ["user", "project", "local"],
      ...(this.tenonTools?.includes("ask_questions") && { disallowedTools: ["AskUserQuestion"] }),
      // 是否实际给建议由 Claude 的用户设置、环境变量及额度决定。
      promptSuggestions: this.promptSuggestions,
      // 规则里以 // 开头表示绝对路径。只放行读取，不扩大可写范围。
      ...(this.attachments || this.servers ? { allowedTools: [
        ...(this.attachments ? [`Read(/${this.attachments}/**)`] : []),
        ...(this.servers?.tenon ? (allowedNames(this.tenonTools) ?? []).map(name => "mcp__tenon__" + name) : []),
      ] } : {}),
      systemPrompt: { type: "preset", preset: "claude_code", append: this.instructions },
      ...(mode ? { permissionMode: mode } : {}),
      ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      ...(config.modelId ? { model: config.modelId } : {}),
      ...(config.options?.effort ? { effort: config.options.effort as EffortLevel } : {}),
      ...(this.skipUserRules && { env: { ...process.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" } }),
      ...(typeof config.options?.fast === "boolean" || this.skipUserRules ? { settings: {
        ...(typeof config.options?.fast === "boolean" && { fastMode: config.options.fast }),
        ...(this.skipUserRules && { autoMemoryEnabled: false }),
      }, settingsDelivery: "initialize" } : {}),
      includePartialMessages: true,
      extraArgs: { "replay-user-messages": null },
      onElicitation: async (request, options) => {
        logging.getStore()?.frame("claude", { type: "elicitation", requestId: options.requestId, request }, this.active?.id);
        const active = this.active;
        if (!active || active.interrupt) return { action: "cancel" };
        const signal = AbortSignal.any([active.callbacks.signal, active.done.signal, options.signal]);
        const call = tool("elicitation:" + options.requestId, "other", "MCP · " + request.serverName, null, "pending");
        return elicit(request, call, active.callbacks, signal, { synthetic: true });
      },
      canUseTool: async (...args) => {
        logging.getStore()?.frame("claude", { type: "canUseTool", tool_name: args[0], input: args[1], toolUseID: args[2].toolUseID }, this.active?.id);
        const active = this.active;
        if (!active || active.interrupt) throw new Error("No active Claude turn");
        const { callbacks, done, output } = active;
        const signal = AbortSignal.any([callbacks.signal, done.signal, args[2].signal]);
        const prefix = "mcp__tenon__";
        if (!signal.aborted && this.servers?.tenon && args[0].startsWith(prefix) &&
          allowsTenonCall(this.tenonTools, args[0].slice(prefix.length), args[1])) {
          return { behavior: "allow", updatedInput: args[1] };
        }
        const route = output.routeFor(args[2].toolUseID, args[2].agentID);
        const ask = (...call: typeof args) => requestTool(callbacks, signal, call, this.remote?.cwd ?? this.cwd, route, this.remote?.preview);
        const result = await (this.remote ? this.remote.permit(args, ask) : ask(...args));
        if (args[0] === "ExitPlanMode" && !route && result.behavior === "allow") {
          await this.exitPlanMode(callbacks, signal);
        }
        return result;
      },
    };
    const sdk: ClaudeQuery = this.api.query({ prompt: input, options: this.remote?.options(options) ?? options });
    try {
      const init = await withSignal(signal, () => sdk.initializationResult());
      logging.getStore()?.frame("claude", init);
      if (this.servers && init.mcp_servers_applied !== true) {
        throw new RequestError({ type: "UnsupportedCapability", runtimeId: this.runtimeId, capability: "sessionMcp" });
      }
      // 2.1.353 的 initialize 实际回传此字段，SDK 的公开类型尚未列出。
      if (mode && "current_permission_mode" in init && init.current_permission_mode !== mode) {
        rejectMode(this.runtimeId, config);
      }
      this.checkModel(config, init.models);
      if (config.planMode) {
        const result = await withSignal(signal, () => sdk.setPermissionMode("plan"));
        if (result?.mode && result.mode !== "plan") rejectMode(this.runtimeId, config);
      }
      this.nativeModels = init.models;
      if (init.models) this.models = catalog(init.models, !init.fast_mode_disabled_reason);
      this.originalMode = "current_permission_mode" in init ? init.current_permission_mode as Options["permissionMode"] : undefined;
    } catch (error) {
      input.end();
      await sdk.return();
      throw error;
    }
    const previous = this.sdk;
    this.idle?.stop.abort();
    this.suggestion = undefined;
    this.setBackground([]);
    this.pendingFrame = undefined;
    this.input?.end();
    this.input = input;
    this.child = child;
    child?.once("exit", () => {
      if (this.child === child) this.setBackground([]);
    });
    this.sdk = sdk;
    this.config = config;
    await previous?.return();
  }

  private async exitPlanMode(callbacks: TurnCallbacks, signal: AbortSignal) {
    const mode = this.config.permissionMode ? modes[this.config.permissionMode] : this.originalMode;
    if (!mode || mode === "plan") throw new Error("Unknown Claude permission mode before plan");
    try {
      const result = await withSignal(signal, () => this.sdk.setPermissionMode(mode));
      if (result?.mode !== mode) throw new Error("Claude did not restore permission mode");
      if (this.config.planMode) {
        this.config = { ...this.config, planMode: false };
        callbacks.planModeExited?.(this.config.permissionMode);
      }
    } catch (error) {
      this.retired = true;
      throw error;
    }
  }

  private checkModel(config: SessionConfig, models?: ModelInfo[]) {
    const model = models?.find(model => model.value === (config.modelId ?? "default"));
    if (config.modelId && models?.length && !model) fail("InvalidSessionConfig", "Unknown Claude model");
    if (config.permissionMode === "auto" && model?.supportsAutoMode === false) rejectMode(this.runtimeId, config);
  }

  async configure(config: SessionConfig, signal: AbortSignal) {
    // 单独开计划时记住刚刚生效的选择，不能恢复到启动进程时可能更高的权限。
    if (config.planMode && !config.permissionMode && this.config.permissionMode) {
      config = { ...config, permissionMode: this.config.permissionMode };
    }
    if (isDeepStrictEqual(config, this.config)) return;
    this.checkModel(config, this.nativeModels);
    const mode = permission(config);
    const previous = permission(this.config);
    // 清空设置时重新装载项目原生默认值。未授予 bypass 的进程不能在原地提升权限。
    const reset = (!mode && previous) || (this.config.modelId && !config.modelId) ||
      Object.keys(this.config.options ?? {}).some(key => !Object.hasOwn(config.options ?? {}, key));
    if (reset || (config.permissionMode === "full-access" && this.config.permissionMode !== "full-access")) {
      await this.initialize(config, AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
      return;
    }
    if (mode && mode !== previous) {
      try {
        const result = await this.sdk.setPermissionMode(mode);
        if (result?.mode && result.mode !== mode) rejectMode(this.runtimeId, config);
      } catch {
        rejectMode(this.runtimeId, config);
      }
    }
    if (config.modelId !== this.config.modelId || !isDeepStrictEqual(config.options, this.config.options)) {
      try {
        await this.sdk.applyFlagSettings({
          model: config.modelId, effortLevel: config.options?.effort as EffortLevel | undefined,
          fastMode: typeof config.options?.fast === "boolean" ? config.options.fast : undefined,
        });
      } catch (error) {
        const rollback = previous ?? this.originalMode;
        if (rollback && previous !== mode) await this.sdk.setPermissionMode(rollback);
        fail("InvalidSessionConfig", (error as Error).message);
      }
    }
    this.config = config;
  }

  private encode(images?: RuntimeImage[]) {
    return this.remote && images ? this.remote.images(images) : images && encodeImages(images);
  }

  private send(text: string, uuid: ReturnType<typeof randomUUID>, images?: ReturnType<typeof encodeImages>, steer = false) {
    this.input.write({
      type: "user", uuid, session_id: this.nativeSessionId, parent_tool_use_id: null,
      message: { role: "user", content: images ? [{ type: "text", text }, ...images.map(({ mimeType, data }) => ({
        type: "image" as const, source: { type: "base64" as const, media_type: mimeType as "image/png", data },
      }))] : text },
      ...(steer ? { priority: "next" } : {}),
    } satisfies SDKUserMessage);
  }

  async *sendTurn(turn: RuntimeTurn, callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
    if (!this.alive || this.active) throw new Error("Claude session unavailable");
    this.idle?.stop.abort();
    this.suggestion = undefined;
    const output = new TurnOutput(this.api, this.nativeSessionId, this.cwd, callbacks.forkPoint, this.remote?.cwd);
    const active: ActiveTurn = {
      id: turn.id, promptId: randomUUID(), callbacks, output, done: new AbortController(), steers: new Map(),
      deadline: new CancelDeadline(),
    };
    this.active = active;
    this.hasHistory = true;
    let end: Extract<RuntimeEvent, { type: "TurnEnded" }> | undefined;
    let lastMessage: string | undefined;
    let code: string | undefined;
    let reset: number | undefined;
    try {
      if (!turn.continues) {
        this.send(turn.text, active.promptId, await this.encode(turn.images));
        callbacks.forkPoint?.(active.promptId, "input");
      }
      // 按轮读取，同一 query 留给下一轮。for-await 的 break 会关闭原生进程。
      for (;;) {
        const { done, value: frame, frameId } = await withSignal(active.steerWait ?? active.deadline.signal, () => this.peek());
        this.pendingFrame = undefined;
        if (done && end && output.waiting) break;
        if (done) throw new Error("Claude exited before returning a result");
        // 上一轮的迟到建议或同轮插话前一段的建议都不参与轮次判定。
        if (frame.type === "prompt_suggestion") continue;
        if ("parent_tool_use_id" in frame && frame.parent_tool_use_id) {
          yield* converted(frameId, output.read(frame));
          continue;
        }
        if ("session_id" in frame && frame.session_id && frame.session_id !== this.nativeSessionId) {
          throw new Error("Claude changed the native session ID");
        }
        if (frame.type === "rate_limit_event") {
          if (frame.rate_limit_info.status === "rejected") reset = unixMillis(frame.rate_limit_info.resetsAt);
          this.reportQuota?.(claudeQuota(frame.rate_limit_info));
          continue;
        }
        if (frame.type === "assistant") {
          code = frame.error;
          lastMessage = frame.uuid;
        }
        if (frame.type === "system" && frame.subtype === "api_retry" && frame.usage_limit) {
          code = "quota_exhausted";
          reset = unixMillis(frame.usage_limit.resets_at);
        }
        const dropped = acknowledge(active, frame);
        if (dropped) {
          callbacks.inputAccepted?.(false);
          end = { type: "TurnEnded", status: "failed", reason: `Claude prompt ${dropped}` };
          break;
        }
        if (frame.type !== "result") {
          yield* this.usage.observe(frame, this.sdk, active.steerWait ?? active.deadline.signal);
          // 上一段已经结束，排队的引导全被撤销，原生端不会再发结果。
          yield* converted(frameId, output.read(frame));
          if (end && !active.steers.size && !output.waiting) break;
          continue;
        }
        // 输入送达时续写可能已经开始，Claude 先结束续写再处理输入。续写的内容并入本轮，但它的结果不是本轮的结果。
        if (!turn.continues && !end && frame.origin?.kind === "task-notification" && !frame.user_message_uuids?.includes(active.promptId)) {
          code = undefined;
          yield* converted(frameId, output.read(frame));
          const usage = await withSignal(active.deadline.signal, () => this.usage.read(frame, this.sdk));
          if (usage) yield usage;
          continue;
        }
        end = endOfTurn(frame, code, reset);
        if (frame.subtype === "success" && !frame.is_error) end.finalText = frame.result;
        // Claude 2.1.354 可能先报队列为 0，再发插话的 started。只给未确认的插话限时等回显。
        if (end.status === "completed" && [...active.steers.values()].some(steer => !steer.confirmed)) {
          active.steerWait ??= AbortSignal.any([active.deadline.signal, AbortSignal.timeout(5000)]);
        }
        const queued = end.status === "completed" && (output.waiting || active.steerWait || (active.steers.size && frame.queued_turn_count));
        if (!queued) this.active = undefined;
        yield* converted(frameId, output.read(frame));
        const usage = await withSignal(active.steerWait ?? active.deadline.signal, () => this.usage.read(frame, this.sdk));
        if (usage) yield usage;
        if (!queued) break;
      }
      if (active.interrupt) await active.interrupt;
    } catch (error) {
      if (end && active.steerWait?.aborted && error === active.steerWait.reason) {
        // 保留已完成的回复。迟到的插话可能还会产生输出，不能让下一轮复用这条流。
        this.retired = true;
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        end = { type: "TurnEnded", status: "failed", reason: reason.slice(0, 65_536) || "Claude query failed" };
      }
    } finally {
      active.deadline.stop();
      this.usage.discardRequest();
      this.active = undefined;
      active.done.abort(new Error("Claude turn ended"));
    }
    if (active.interrupt) end = { type: "TurnEnded", status: "cancelled" };
    if (end.status === "failed") end.error ??= turnError(end.reason ?? "");
    yield* output.finish(end);
    if (end.status === "completed" && lastMessage) callbacks.forkPoint?.(lastMessage);
    this.watch(end.status === "completed" ? turn.id : undefined);
    yield end;
  }

  private current(turnId: string) {
    if (this.closed || !this.active || this.active.id !== turnId) fail("TurnNotActive", "Claude turn is not active");
    return this.active;
  }

  async steerTurn(turnId: string, text: string, signal: AbortSignal, images?: RuntimeImage[], queued?: () => void) {
    const active = this.current(turnId);
    if (active.interrupt) fail("TurnNotActive", "Claude turn is stopping");
    const uuid = randomUUID();
    await withSignal(AbortSignal.any([signal, active.done.signal]), async () => {
      const encoded = await this.encode(images);
      active.done.signal.throwIfAborted();
      const ack = Promise.withResolvers<void>();
      active.steers.set(uuid, ack);
      this.send(text, uuid, encoded, true);
      queued?.();
      return ack.promise;
    });
  }

  async cancelTurn(turnId: string, signal: AbortSignal) {
    const active = this.current(turnId);
    await withSignal(signal, () => {
      if (active.interrupt) return active.interrupt;
      active.deadline.start(() => {
        this.retired = true;
        if (this.child) killTree(this.child);
      });
      active.interrupt = withSignal(active.deadline.signal, () =>
        active.steers.size ? this.sdk.interrupt({ cancelQueued: true }) : this.sdk.interrupt()
      ).catch(() => {}).then(() => {
        active.done.abort(new Error("Claude turn cancelled"));
      });
      return active.interrupt;
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.setBackground([]);
    this.idle?.stop.abort();
    this.suggestion = undefined;
    this.active?.done.abort(new Error("Claude session closed"));
    this.input?.end();
    await this.sdk?.return();
  }
}
