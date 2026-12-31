import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeModel, SessionConfig } from "@tenonade/protocol";
import { fail, RequestError } from "../../core/errors.js";
import type { NativeFork, OpenSession, RemoteHost, RuntimeDriver, RuntimeEvent, RuntimeImage, RuntimeSession, RuntimeTurn, AssistResult, TurnCallbacks } from "../driver.js";
import { turnError } from "../failure.js";
import { encodeImages } from "../images.js";
import { choices, tool } from "../items.js";
import { agentEnv, cliVersion, localDriver, probeEnv, runCli } from "../discovery.js";
import { object, Stdio, string, TurnInbox, untilAbort, type Fields, type Launch } from "../stdio.js";
import { agentDir, catalog, modelId, PiConfig } from "./config.js";
import { Continuations } from "../continuations.js";
import { PiItems, PiUsage } from "./events.js";
import { listExternalSessions, readExternalSession } from "./external.js";
import { forkPi } from "./fork.js";
import { hasSubagents, PiChildren } from "./children.js";
import { projectFiles } from "../../peers/host-executor.js";
import { projectSkills } from "./skills.js";
import { serveHost } from "./remote.js";

const extension = (name: string) => ["--extension", fileURLToPath(new URL(`./${name}.js`, import.meta.url))];
const compact = { source: "runtime", name: "compact", text: "/compact", argumentHint: "[instructions]" } as const;

/** 远程会话记录的目录，也是 Pi 的工作目录。Pi 续接时要求记录里的工作目录还在，占位目录会随 Run 删除，不能用。 */
const remoteSessions = () => join(agentDir(), "sessions", "--tenon-remote--");

/** B 用户的规则、扩展、技能、模板和 MCP 都不加载，工具只留列出的。Pi 以后新增的工具默认不可用。 */
function remoteArgs(mcp: boolean, instructions = "", resume?: string) {
  const sessions = remoteSessions();
  mkdirSync(sessions, { recursive: true });
  const file = resume && readdirSync(sessions).find(name => name.endsWith(`_${resume}.jsonl`));
  if (resume && !file) fail("PiResumeFailed", "Pi session file not found");
  return ["--session-dir", sessions, ...(file ? ["--session", join(sessions, file)] : []),
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-approve",
    // 不加载扩展时，Pi 启动仍会安装 B 用户设置里缺少的包，离线模式才会跳过。登录刷新和模型请求不受影响。
    "--offline",
    "--tools", ["read", "bash", "edit", "write", ...(mcp ? ["tool_search"] : [])].join(),
    // 空值也要传，否则 Pi 会读 B 用户的 APPEND_SYSTEM.md。
    "--append-system-prompt", instructions, ...extension("remote-extension")];
}

function dialog(frame: Fields) {
  return frame.type === "extension_ui_request" && ["select", "input", "editor", "confirm"].includes(String(frame.method));
}

export function createPiDriver(command = "pi", launch?: Launch): RuntimeDriver {
  function start(cwd: string, args: string[], env?: NodeJS.ProcessEnv, connect?: (child: ChildProcess) => void) {
    const argv = ["--mode", "rpc", ...args];
    const child = launch ? launch(cwd, argv, env) : spawn(command, argv, { cwd, env: agentEnv("pi", env), detached: true,
      stdio: ["pipe", "pipe", "pipe", ...(connect ? ["ipc" as const] : [])] }) as ChildProcessWithoutNullStreams;
    connect?.(child);
    const rpc = new Stdio(child, "Pi");
    rpc.incoming = frame => {
      if (dialog(frame)) rpc.write({ type: "extension_ui_response", id: frame.id, cancelled: true });
    };
    return rpc;
  }

  function open(input: OpenSession, resume?: string, fork?: undefined, host?: RemoteHost): Promise<PiSession>;
  function open(input: OpenSession, resume: string, fork: NativeFork): Promise<PiSession | undefined>;
  async function open({ project, session, signal, mcpServers, instructions, skipUserRules }: OpenSession, resume?: string, fork?: NativeFork, host?: RemoteHost) {
    signal.throwIfAborted();
    // --session-id 在找不到旧记录时会创建同 ID 的空会话，不能用来续接。
    const args = host ? remoteArgs(!!mcpServers, instructions, resume) : resume ? ["--session", resume] : [];
    if (instructions && !host) {
      // 传参后 Pi 不再自动读取用户的 APPEND_SYSTEM.md，需要一并带上。
      const user = join(agentDir(), "APPEND_SYSTEM.md");
      if (existsSync(user)) args.push("--append-system-prompt", user);
      args.push("--append-system-prompt", instructions);
    }
    if (skipUserRules && !host) args.push("--no-context-files");
    if (mcpServers) args.push(...extension("mcp"));
    const env = mcpServers ? { ...process.env, TENON_PI_MCP_SERVERS: JSON.stringify(mcpServers) } : undefined;
    let remote: ReturnType<typeof serveHost> | undefined;
    const rpc = start(host ? remoteSessions() : project.path, args, env, host && (child => { remote = serveHost(child, host); }));
    try {
      const state = fork ? await forkPi(rpc, signal, fork) : await untilAbort(rpc.request("get_state"), signal);
      if (!state) {
        await rpc.close();
        return;
      }
      const id = string(state.sessionId);
      if (!id || !fork && resume && id !== resume) throw new Error("Missing or changed Pi session ID");
      // 扩展没有加载时，同名工具会是在 B 上执行的内置工具。
      if (host && !remote?.cwd) throw new Error("Pi did not load the remote tools");
      const settings = new PiConfig(rpc, session.runtimeId, state);
      const models = catalog(await untilAbort(rpc.request("get_available_models"), signal));
      await settings.apply(session.config, signal);
      const file = string(state.sessionFile);
      const children = file && await hasSubagents(rpc, signal) ? new PiChildren(file) : undefined;
      return new PiSession(rpc, id, remote?.cwd ?? project.path, settings, models, !!file, children, host);
    } catch (error) {
      await rpc.close();
      signal.throwIfAborted();
      if (error instanceof RequestError) throw error;
      fail(resume ? "PiResumeFailed" : "PiStartFailed", (error as Error).message);
    }
  }

  return {
    harness: "pi", accountId: "default", waitForMcpTools: true, systemInstructions: true,
    listExternalSessions, readExternalSession,
    canUseAssistModel(modelId, currentModelId) {
      // 同一 Runtime 可以有多个 provider，自动模式不能换来源。
      const provider = currentModelId?.split("/")[0];
      return !!provider && modelId.startsWith(provider + "/");
    },
    async generateAssist({ model, instructions, data, cwd, signal }) {
      const rpc = start(cwd, ["--no-session", "--no-tools", "--no-extensions", "--no-mcp", "--no-skills",
        "--no-prompt-templates", "--no-context-files", "--no-approve", "--no-themes", "--offline",
        "--model", model, "--system-prompt", instructions], probeEnv("pi"));
      const result = Promise.withResolvers<AssistResult>();
      rpc.disconnected = () => result.resolve({ kind: "transport" });
      rpc.incoming = frame => {
        const message = object(frame.message);
        if (frame.type === "message_end" && message.role === "assistant") {
          if (message.stopReason !== "stop") return result.resolve(turnError(string(message.errorMessage) ?? "", message.error));
          const text = Array.isArray(message.content) &&
            message.content.find(block => block.type === "text")?.text;
          result.resolve(string(text));
        }
      };
      try {
        const state = await untilAbort(rpc.request("get_state"), signal);
        const actual = object(state.model);
        // --model 支持模糊匹配，发出正文前复核实际选择和无持久化状态。
        if (state.sessionFile || `${actual.provider}/${actual.id}` !== model) return { kind: "isolation_failed" };
        await untilAbort(rpc.request("prompt", { message: data }), signal);
        return await untilAbort(result.promise, signal);
      } finally {
        await rpc.close();
      }
    },
    capabilities: {
      quotaReport: false, refreshQuota: false,
      resume: true, steer: true, permissionRequest: false, usageReport: true,
      sessionMcp: true, disableBuiltinTools: false, nativeRemoteExec: false, subSessions: false,
      reasoning: true, plan: false, planMode: false, subagents: false, fork: false, contextCompaction: true,
      imageInput: true, permissionModes: ["full-access"], defaultPermissionMode: "full-access",
    },
    async discover(signal) {
      const cwd = await mkdtemp(join(tmpdir(), "tenon-pi-"));
      let rpc: Stdio | undefined;
      try {
        signal.throwIfAborted();
        rpc = start(cwd, ["--no-session"], probeEnv("pi"));
        // 新会话实际会用的模型和强度由 Pi 报告，设置里没写时它会按可用账号挑选。
        const state = await untilAbort(rpc.request("get_state", {}, 10000), signal);
        const model = object(state.model);
        const models = catalog(await untilAbort(rpc.request("get_available_models", {}, 10000), signal), state.thinkingLevel);
        if (!launch && !models.length) {
          const provider = string(model.provider);
          if (provider && provider !== "unknown" && await missingLogin(command, provider, signal)) return { status: "not-logged-in", models };
        }
        const version = launch ? undefined : await cliVersion(command, "pi", signal);
        const [major, minor = 0] = (version ?? "").split(".").map(Number);
        const subagents = await hasSubagents(rpc, signal);
        return { models, defaultModelId: modelId(model), cliVersion: version, capabilities: { fork: major === 1 && minor >= 10, subagents, subSessions: subagents } };
      } finally {
        await rpc?.close();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    async listCommands(cwd, signal) {
      // 用户只是打开菜单，不能因此运行项目里的扩展。
      const rpc = start(cwd, ["--no-session", "--no-extensions", "--no-mcp"], probeEnv("pi"));
      try {
        const { commands } = await untilAbort(rpc.request("get_commands", {}, 30_000), signal);
        // 扩展命令大多依赖终端界面，RPC 也不说明哪些能用，只列会展开成消息的技能和模板。
        const skills = (commands as { name: string; description?: string; source: string }[])
          .filter(command => (command.source === "skill" || command.source === "prompt") && command.name !== compact.name)
          .map(({ name, description }) => ({ source: "skill" as const, name, text: "/" + name, description }));
        return [compact, ...skills];
      } finally {
        await rpc.close();
      }
    },
    async listRemoteCommands(cwd, signal, query) {
      if (!cwd) return query([]);
      const { entries } = await projectSkills(cwd, async (rules, skillDirs) => ({ files: await projectFiles(cwd, { rules, skillDirs }, signal) }));
      const headers = entries.flatMap(({ path, text }) => {
        const header = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").match(/^---\n[^]*?\n---/)?.[0];
        return header ? [{ name: basename(dirname(path)), header }] : [];
      });
      return query(headers);
    },
    async listHostedCommands(skills, signal) {
      if (!skills.length) return [compact];
      const cwd = await mkdtemp(join(tmpdir(), "tenon-pi-"));
      let rpc: Stdio | undefined;
      try {
        const listed = Promise.withResolvers<{ name: string; description: string }[]>();
        rpc = start(cwd, ["--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
          "--no-context-files", "--no-themes", "--offline", ...extension("remote-extension")],
        { ...probeEnv("pi"), TENON_PI_LIST_COMMANDS: "1" }, child => {
          child.on("message", result => {
            if (result === "ready") child.send(skills, err => { if (err) listed.reject(err); });
            else if (Array.isArray(result)) listed.resolve(result);
          });
        });
        rpc.disconnected = () => listed.reject(new Error("Pi failed to list skills"));
        const commands = await untilAbort(listed.promise, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        return [compact, ...commands.filter(({ name }) => /^\S+$/.test(name)).map(({ name, description }) => ({
          source: "skill" as const, name: "skill:" + name, text: "/skill:" + name, description,
        }))];
      } finally {
        await rpc?.close();
        await rm(cwd, { recursive: true, force: true });
      }
    },
    forkSession: (input, point) => open(input, point.nativeSessionId, point),
    startSession: input => open(input), resumeSession: open,
    openRemote: (input, host, resumeId) => open(input, resumeId, undefined, host),
  };
}

export function localPiDrivers(path?: string) {
  return [localDriver("pi", createPiDriver, path)];
}

// 空模型目录本身不说明认证状态。只查原生就绪信息，不取凭据或刷新令牌。
async function missingLogin(binary: string, provider: string, signal: AbortSignal) {
  try {
    await runCli("pi", binary, ["auth", "check", "--provider", provider, "--json", "--no-refresh"], { signal, timeout: 10_000 });
    return false;
  } catch (error) {
    const { code, stdout } = error as { code?: number; stdout?: string };
    if (code !== 1 || !stdout) throw new Error("Pi auth check failed");
    const result = JSON.parse(stdout);
    return result.status === "not_ready" && result.reason === "credentials_not_configured";
  }
}

interface Steering {
  text: string;
  receipt: PromiseWithResolvers<boolean>;
}

class PiSession implements RuntimeSession {
  readonly permissionMode = "full-access";
  private active?: TurnInbox;
  private cancelling?: Promise<void>;
  private readonly usage = new PiUsage();
  private readonly pending = new Set<Steering>();
  private closed = false;
  private leaf?: string;
  private readonly next = new Continuations<Fields>();
  private settled = false;
  private compacting = false;
  onBackgroundChange?: () => void;

  get backgroundTasks() { return this.children?.backgroundTasks; }
  get background() { return !!this.children?.background; }
  continued() { return this.next.wait(); }

  constructor(private rpc: Stdio, readonly nativeSessionId: string, private cwd: string,
    private settings: PiConfig, readonly models: RuntimeModel[], private readonly persisted: boolean,
    private readonly children?: PiChildren, private readonly host?: RemoteHost) {
    const idle = rpc.incoming;
    if (children) children.onBackgroundChange = () => this.onBackgroundChange?.();
    rpc.incoming = frame => {
      // agent_end 后可能还会重试。只有 agent_settled 之后的 agent_start 才是新一轮。
      if (frame.type === "agent_start" && this.settled) {
        this.next.start("");
        this.settled = false;
      }
      if (this.next.pending) this.next.pending.frames.push(frame);
      else if (this.active && !this.settled) this.active.push(frame);
      else idle(frame);
      if (frame.type === "agent_settled" || this.compacting && frame.type === "compaction_end") this.settled = true;
    };
    rpc.disconnected = error => {
      this.next.close();
      children?.close();
      this.active?.push(error);
    };
  }

  get capabilities() { return { subagents: !!this.children, subSessions: !!this.children }; }
  get alive() { return !this.closed && this.rpc.alive; }
  get modelId() { return this.settings.modelId; }

  async readTitle(signal: AbortSignal) {
    const state = await untilAbort(this.rpc.request("get_state", {}, 2000), signal);
    if (state.sessionId === this.nativeSessionId) return string(state.sessionName);
  }

  private async images(images: RuntimeImage[] | undefined, signal: AbortSignal) {
    if (!images) return;
    const { host } = this;
    const encoded = host ? await untilAbort(Promise.all(images.map(async ({ path, mimeType }) =>
      ({ mimeType, data: (await host.readBinary(path)).toString("base64") }))), signal) : encodeImages(images);
    return encoded.map(image => ({ type: "image", ...image }));
  }

  configure(config: SessionConfig, signal: AbortSignal) {
    return this.settings.apply(config, signal);
  }

  // 只转交用户已安装的扩展主动发来的 UI 表单，不加载扩展或把问答模拟成权限拦截。
  private *ask(frame: Fields, active: TurnInbox, items: PiItems, callbacks: TurnCallbacks) {
    const { method, id, timeout } = frame;
    const options = method === "confirm" ? choices(["Yes", "No"]) : choices(frame.options);
    const prompt = [string(frame.title), string(frame.message)].filter(Boolean).join("\n") || String(method);
    const parent = tool("ui:" + id, "other", String(method), null, "pending");
    yield items.put(parent);
    const signals = [active.done.signal, active.interrupt.signal, callbacks.signal];
    if (typeof timeout === "number" && timeout > 0) signals.push(AbortSignal.timeout(timeout));
    const signal = AbortSignal.any(signals);
    if (signal.aborted) {
      this.rpc.write({ type: "extension_ui_response", id, cancelled: true });
      return;
    }
    const result = callbacks.askQuestion({
      tool: parent, signal, prompt, options, multiSelect: false, canSkip: true,
      allowFreeText: method === "input" || method === "editor", secret: frame.secret === true,
    });
    void untilAbort(result, signal).then(answer => {
      if ("type" in answer) return { cancelled: true };
      const selected = options.find(option => option.id === answer.selected[0]);
      return method === "confirm" ? { confirmed: selected === options[0] } : { value: selected?.label ?? answer.text };
    }, () => ({ cancelled: true })).then(reply => {
      if (active.done.signal.aborted) return;
      this.rpc.write({ type: "extension_ui_response", id, ...reply });
      active.push({ type: "ui_answer", id: parent.id, cancelled: "cancelled" in reply });
    });
  }

  async *sendTurn(turn: RuntimeTurn, callbacks: TurnCallbacks): AsyncGenerator<RuntimeEvent> {
    if (this.active || this.closed) throw new Error("Pi session closed or busy");
    const active = this.active = new TurnInbox(turn.id);
    const items = new PiItems(this.cwd, this.usage, this.settings.limit);
    const next = this.next.take(turn.continues);
    this.compacting = !next && /^\/compact(?:\s|$)/.test(turn.text);
    let initial = !turn.continues;
    let failure: string | undefined;
    try {
      if (!next) this.settled = false;
      if (next) {
        for (const frame of next.frames) active.push(frame);
      } else if (this.compacting) {
        if (turn.images?.length) throw new Error("Pi /compact does not accept images.");
        // 手动压缩只有 compaction_start/end 和 RPC 回执，没有 agent_settled。
        const customInstructions = turn.text.slice(compact.text.length).trim() || undefined;
        void this.rpc.request("compact", { customInstructions }, 0).then(() => active.push({ type: "agent_settled" }), active.push);
      } else {
        const images = await this.images(turn.images, active.interrupt.signal);
        active.interrupt.signal.throwIfAborted();
        void this.rpc.request("prompt", { message: turn.text, images }, 0).then(result => {
          if (result.disposition === "handled") active.push({ type: "agent_settled" });
        }, active.push);
      }
      for await (const frame of active.events) {
        if (frame instanceof Error) {
          // Pi 只在 prompt 预检失败时回 success: false，执行错误另走消息流。
          const response = frame.cause instanceof Error ? object(frame.cause.cause) : {};
          if (initial && response.command === "prompt" && response.success === false) callbacks.inputAccepted?.(false);
          throw frame;
        }
        if (this.compacting && frame.type === "compaction_start") {
          callbacks.inputAccepted?.(true);
          initial = false;
        }
        if (this.compacting && frame.type === "compaction_end" && frame.aborted) active.interrupt.abort();
        if (frame.type === "agent_settled") {
          if (frame.aborted || items.aborted) active.interrupt.abort();
          failure = items.failure;
          break;
        }
        if (dialog(frame)) {
          yield* this.ask(frame, active, items, callbacks);
          continue;
        }
        if (frame.type === "ui_answer") {
          const parent = items.items.get(String(frame.id));
          if (parent?.type === "tool") yield items.put({ ...parent, status: frame.cancelled ? "cancelled" : "completed" });
          continue;
        }
        const message = object(frame.message);
        if (frame.type === "message_end" && message.role === "user") {
          const text = Array.isArray(message.content) ? message.content.map(block => block.text).join("") : message.content;
          if (!initial) {
            const match = [...this.pending].find(row => row.text === text);
            match?.receipt.resolve(true);
            if (match) this.pending.delete(match);
          } else callbacks.inputAccepted?.(true);
          initial = false;
        }
        if (this.children) yield* this.children.read(frame);
        yield* items.read(frame);
      }
    } catch (error) {
      failure = (error as Error).message || "Pi disconnected";
    } finally {
      active.stop();
      await this.cancelling;
      this.cancelling = undefined;
      this.compacting = false;
      this.active = undefined;
      for (const message of this.pending) message.receipt.resolve(false);
      this.pending.clear();
    }
    const status = active.cancelled ? "cancelled" : failure ? "failed" : "completed";
    yield* items.finish(status);
    if (status === "completed" && !initial && this.persisted && callbacks.forkPoint) {
      const history = await this.rpc.request("get_entries", { since: this.leaf }, 3000).catch(() => undefined);
      const leaf = string(history?.leafId);
      if (leaf && Array.isArray(history?.entries) && history.entries.some(e => e.id === leaf)) {
        this.leaf = leaf;
        callbacks.forkPoint(leaf);
      }
    }
    yield { type: "TurnEnded", status, finalText: items.finalText,
      ...(status === "failed" ? { reason: failure!.slice(0, 65536), error: items.failure === failure ? items.error : turnError(failure!) } : {}) };
  }

  private current(turnId: string) {
    if (this.closed || !this.active || turnId !== this.active.id) fail("TurnNotActive", "No matching Pi turn");
    return this.active;
  }

  async steerTurn(turnId: string, text: string, signal: AbortSignal, images?: RuntimeImage[], queued?: () => void) {
    signal.throwIfAborted();
    // 手动压缩不消费 steer 队列，让客户端留到下一轮再发。
    if (this.compacting) fail("SessionBusy", "Cannot steer a compact turn");
    const encoded = await this.images(images, signal);
    if (this.current(turnId).cancelled) fail("TurnNotActive", "Pi turn is stopping");
    const message = { text, receipt: Promise.withResolvers<boolean>() };
    this.pending.add(message);
    try {
      const result = await untilAbort(this.rpc.request("steer", { message: text, images: encoded }), signal);
      if (result.disposition === "handled") fail("SteerHandled", "Pi steer consumed by input handler");
      queued?.();
      if (!await untilAbort(message.receipt.promise, signal)) throw new Error("Pi steer was not delivered");
    } catch (error) {
      // Pi 在调用输入处理器和入队之前拒绝扩展命令。其他扩展错误不能证明输入未被消费。
      if (text.startsWith("/") && error instanceof Error && error.cause instanceof Error &&
          error.cause.message.startsWith(`Extension command "${text.split(" ", 1)[0]}" cannot be queued.`)) {
        fail("SessionBusy", "Pi cannot queue an extension command");
      }
      throw error;
    } finally {
      this.pending.delete(message);
    }
  }

  async cancelTurn(turnId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const active = this.current(turnId);
    this.cancelling ??= this.interrupt(active);
    await untilAbort(this.cancelling, signal);
  }

  private async interrupt(active: TurnInbox) {
    active.cancel(this.rpc);
    // 清队列卡住也要留时间发 abort。清队列失败的进程可能继续执行旧引导，不能复用。
    const cleared = await this.rpc.request("clear_queue", {}, 500).catch(() => undefined);
    await this.rpc.request("abort", {}, 1000).catch(() => {});
    if (!cleared) this.rpc.terminate();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.children?.close();
    if (this.active) {
      this.active.interrupt.abort();
      this.active.push(new Error("Pi closed"));
      this.rpc.write({ type: "clear_queue" });
      this.rpc.write({ type: "abort" });
    }
    await this.rpc.close();
  }
}
