import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clipText, delegationToolsEnabled } from "@tenonade/protocol";
import type { Delegate, ManagedRemoteProject, PluginInfo, PluginManifest, Project, Run, Runtime, Session, SessionInjections } from "@tenonade/protocol";
import { approvalPrompt, definitions, injections } from "../mcp/tools.js";
import { workbench } from "../plugins/workbench.js";
import type { PluginHost } from "../plugins/host.js";
import { checkTools, pluginInjections } from "../plugins/tools.js";
import { baseInstructions, instructionSettings, paths, checkScratch, readDelegation, readPartners, setDelegation } from "../paths.js";
import { collaborationTools, trustedTools } from "../runtime/tenon-tools.js";
import { RemoteDriver } from "../runtime/remote.js";
import type { PeerRuntimes } from "../peers/runtimes.js";
import type { NativeFork, OpenSession, RuntimeDriver, RuntimeSession, RuntimeTurn } from "../runtime/driver.js";
import { requireCapability, requireConfig, type RuntimeRegistry } from "../runtime/registry.js";
import { untilAbort } from "../runtime/stdio.js";
import type { Notification, Replay, SessionMessage } from "../storage/collaboration.js";
import type { Store } from "../storage/store.js";
import type { WorkspaceResolver } from "../workspaces/index.js";
import { workspace } from "../workspaces/metadata.js";
import { concrete, withoutAuto } from "./delegation.js";
import type { Dialogs } from "./dialogs.js";
import { nodeEnv } from "../node.js";
import { checkCancelled, fail, RequestError } from "./errors.js";
import { remoteProjectId } from "./remote-projects.js";
import { estimate, tenonEvent } from "./history.js";
import { basePrompt, domoDelegation, join, missing, partnerPrompt, questionPrompt, resultPrompt, same, topicPrompt, type Instruction, type Instructions } from "./instructions.js";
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
  /** 发卡当轮收到的用户回答，轮末优先放行。 */
  resumeReply?: () => void;
  // 由用户直接发起，或本身就是提醒轮，结束时不再提醒补交结果。
  skipReminder: boolean;
  // 唤醒这一轮的回执或提醒，交给原生端时才算送出。
  delivery?: { notices: Notification[]; text: string } | SessionMessage;
  /** 提议话题的主对话和首句回执。只有明确接收或拒收才更新原卡。 */
  opener?: { sessionId: string; settled: (accepted: boolean) => void };
  // 原生端已确认接收本轮输入，或已有回应。
  answered?: boolean;
  // 原生端明确拒收，或驱动没有给出终态就报错。
  broken?: boolean;
  refused?: boolean;
}

/** 会话的委派工具。partners 只能派给用户 @ 过的搭档。 */
type DelegationMode = "on" | "partners" | "off";

export interface LiveRun {
  run: Run;
  runtime: Runtime;
  native: RuntimeSession;
  // 同一 Run 已确认不可用时，不随每次发送重新等待清单。
  tools: DelegationMode | "unavailable";
  /** 用户在这个会话里 @ 过的搭档 ID。 */
  partners: string[];
  pluginTools: PluginManifest[];
  /** 打开时已确定要给工作台工具。原生端可能在消息保存前就来取清单。 */
  withWorkbench?: boolean;
  approval: boolean;
  /** 打开时协作是否要用户审批。 */
  asks: boolean;
  /** 没有委派工具时单独给的发消息工具，只能发给互相认识的会话。 */
  messages: boolean;
  guide: boolean;
  coordinator: boolean;
  references: boolean;
  instructions: Instructions;
  submits: boolean;
  questionCards: boolean;
  active?: ActiveTurn;
  backgroundDialogs?: Map<string, Dialogs>;
  /** 后台任务由哪一轮发起。密文和子会话都只登记在那一轮。 */
  backgroundOwners?: Map<string, Timeline>;
  /** 原生端已自己开始续写，还没为它开新一轮。 */
  continued?: string;
  remoteDelegations: Set<string>;
}

export type TurnTools = {
  references?: boolean;
  withWorkbench?: boolean;
  /** 即将发出的消息里新 @ 的搭档 ID，还没有保存。 */
  partners?: string[];
  /** 即将发出的消息 @ 了本机会话，或本身就是另一个会话写来的。 */
  addressed?: boolean;
};

type OpenOptions = TurnTools & {
  runtime?: Runtime; project?: Project; previous?: Run; preference?: boolean; replay?: Omit<Replay, "runId">;
  requireTools?: boolean;
};

/** agent 提交的内容会存进其他会话。屏蔽密文可能让文字变长，重新截到协议上限。 */
export function redacted(store: Store, { turn, timeline }: ActiveTurn) {
  return (text: string, limit: number) => clipText(store.remote.redact(turn.id, timeline.redact(text)), limit);
}

/** 话题向主对话借用的插件：内置记忆和总管的任务清单。 */
const shared = ({ builtin, manifest }: PluginInfo) => builtin && (manifest.id === "memory" || manifest.contributes.coordinator);

/** 交给原生端的斜杠命令。附加内容会变成它的参数。 */
export const isCommand = (text: string) => /^\/[\w:.-]+(?:\s|$)/.test(text);

export class Runs {
  readonly live = new Map<string, LiveRun>();
  // 初始化期间 harness 可能已经请求 tools/list。只能读工具清单，尚不能执行。
  readonly preparing = new Map<string, { catalog: () => SessionInjections; plugins: PluginInfo[]; ready: () => void }>();

  constructor(
    readonly store: Store,
    private readonly configuredProjects: () => Project[],
    readonly registry: RuntimeRegistry,
    readonly config: string,
    readonly plugins: PluginHost,
    public resolveWorkspace?: WorkspaceResolver,
    readonly remotes?: PeerRuntimes,
  ) {}

  private remoteEnabled() {
    return !!this.remotes?.peers.list().some(peer => peer.outboundEnabled);
  }

  async target(remote: NonNullable<Session["remote"]>, runtimeId: string, signal: AbortSignal) {
    if (!this.remotes) fail("PeerUnsupported", "Remote Runs unavailable");
    return this.remotes.target(remote, runtimeId, signal);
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

  /** 创建时就绑定协调插件的会话有自己的 agents 目录，解绑后仍可重新绑定。 */
  superAgent(session: Session) {
    return session.projectId === "scratch:" + session.id &&
      dirname(this.projectRoot(session)) === resolve(dirname(this.config), "agents");
  }

  scope(session: Session): { projectId: string; projectIds: string[]; remoteProjects: ManagedRemoteProject[]; coordinator: boolean } {
    // 话题只借用主对话负责的本机项目。
    if (session.topicOf) {
      const { projectIds } = this.scope(this.store.session(session.topicOf));
      return { projectId: session.projectId, projectIds, remoteProjects: [], coordinator: false };
    }
    const coordinator = this.plugins.enabled(session).find(p => p.manifest.contributes.coordinator);
    const binding = session.plugins?.find(p => p.pluginId === coordinator?.manifest.id);
    const { projectIds: projects, remoteProjects = [] } = binding ?? {};
    const projectIds = projects ? this.projects().filter(p => p.kind !== "scratch" && projects.includes(p.id)).map(p => p.id)
      : [session.projectId];
    return { projectId: session.projectId, projectIds, remoteProjects, coordinator: !!binding };
  }

  memoryScope(session: Session) {
    const { projectId, projectIds, remoteProjects } = this.scope(session);
    // 其他电脑上项目的记忆也存在本机。不同电脑的项目 ID 可能相同，须带上电脑。
    // 停用协调插件只收回跨项目访问。不能把原本私有的默认写入悄悄转到项目共享区。
    return { projectId, projectIds: [...projectIds, ...remoteProjects.map(remoteProjectId)],
      coordinator: this.plugins.coordinates(session.plugins) };
  }

  /** 会话能调用工具的插件。话题的记忆和任务清单以主对话的绑定为准。 */
  toolPlugins(session: Session, withWorkbench = false) {
    const own = this.plugins.enabled(session);
    if (!session.readOnly && !own.some(p => p.manifest === workbench) &&
        (withWorkbench || this.store.work.mentionedWorkbench(session.id))) {
      own.push({ type: "PluginInfo", manifest: workbench, builtin: true, enabled: true, status: "running" });
    }
    if (!session.topicOf) return own;
    return [...own.filter(info => !shared(info)), ...this.plugins.enabled(this.store.session(session.topicOf)).filter(shared)];
  }

  // Run 打开后开关可能变化。只给当前仍可用、且这个 Run 注册过的工具。
  runPlugins(session: Session, { pluginTools, withWorkbench }: LiveRun) {
    return this.toolPlugins(session, withWorkbench).filter(info => pluginTools.includes(info.manifest));
  }

  /** 以哪个会话的身份调用插件。话题只读主对话的数据。 */
  pluginCaller(session: Session, info: PluginInfo) {
    const borrowed = session.topicOf && shared(info);
    const source = borrowed ? this.store.session(session.topicOf!) : session;
    return { source, scope: info.builtin ? { ...this.memoryScope(source), ...(borrowed && { readOnly: true }) } : undefined };
  }

  pluginTools(session: Session, withWorkbench?: boolean) {
    return this.toolPlugins(session, withWorkbench).map(info => info.manifest).filter(m => m.contributes.session?.tools?.length);
  }

  /** 协作要不要用户审批。总管派活不用问用户，协作关闭时这个开关不生效。 */
  asks(session: Session) {
    const { enabled, requireApproval } = this.global();
    return enabled && requireApproval && !this.scope(session).coordinator;
  }

  private questionCards(session: Session) {
    return !!session.topicOf || !session.readOnly && !session.delegatedFrom && instructionSettings(this.config).questionCards;
  }

  private toolsChanged(session: Session, live: LiveRun, withWorkbench?: boolean) {
    const tools = this.pluginTools(session, withWorkbench);
    return (live.tools !== "unavailable" && (live.questionCards !== this.questionCards(session) ||
      live.guide !== (!session.readOnly && baseInstructions(this.config)))) ||
      live.coordinator !== this.scope(session).coordinator ||
      ((live.tools === "on" || live.tools === "partners" || live.messages) && live.asks !== this.asks(session)) ||
      tools.length !== live.pluginTools.length || tools.some((m, i) => m !== live.pluginTools[i]);
  }

  projects() {
    const projects = this.configuredProjects();
    const scratch = this.store.scratchProjects();
    const ids = new Set(scratch.map(p => p.id));
    return [...projects.filter(p => !ids.has(p.id)), ...scratch];
  }

  global(change?: { enabled?: boolean; requireApproval?: boolean }) {
    const { tools, requireApproval } = change ? setDelegation(this.config, { tools: change.enabled, requireApproval: change.requireApproval })
      : readDelegation(this.config);
    return { type: "GlobalDelegationTools" as const, enabled: tools, requireApproval };
  }

  preference(id: string) {
    return this.store.work.override(id) ?? true;
  }

  enabled(session: Session, preference = this.preference(session.id)) {
    // 续聊复用存活的 Run 时不会经过 open，在轮次开始前同样检查工作区。
    if (this.live.has(session.id)) this.workspacePath(session);
    return delegationToolsEnabled(session, this.collaborates(session), preference);
  }

  /** 总管就是用来派活的，不受总开关影响。 */
  private collaborates(session: Session) {
    return this.global().enabled || this.scope(session).coordinator;
  }

  /** 能和这个会话互发消息的本机会话。派活给它的上级只看结果，不在其中。 */
  private correspondents(session: Session) {
    const known = this.store.work.correspondents(session.id);
    // 刚派出的会话还没登记到上级的卡片上，也还没有来信。
    if (!known.size) return known;
    const path = this.store.delegationPath(session, true);
    return new Map([...known].filter(([id]) => !path.includes(id)));
  }

  /** 收信的会话。对方换过 Agent 时跟到新会话，不认识的返回空。 */
  recipient(session: Session, id: string) {
    const known = this.correspondents(session).get(id);
    return known === undefined ? undefined : this.store.work.successor(id, known);
  }

  private messages(session: Session, tools: DelegationMode, preference: boolean, addressed = false) {
    return tools === "off" && !session.readOnly && preference && this.collaborates(session) &&
      (addressed || this.correspondents(session).size > 0);
  }

  /** 这个 Run 能不能给互相认识的会话发消息。 */
  canMessage(session: Session, live: Pick<LiveRun, "tools" | "partners" | "messages">) {
    return this.collaborates(session) && this.preference(session.id) &&
      (live.messages && live.tools !== "unavailable" || this.available(session, live) !== "off");
  }

  /** 发送前要不要换一套工具。 */
  outdated(session: Session, live: LiveRun, tools: DelegationMode, options: TurnTools & { required?: boolean; preference?: boolean } = {}) {
    const { references, required, addressed, preference = this.preference(session.id) } = options;
    return !!references && !live.references || this.toolsChanged(session, live, options.withWorkbench) ||
      (required || live.tools !== "unavailable") && (live.tools !== tools || live.messages !== this.messages(session, tools, preference, addressed));
  }

  /** 用户在这个会话里 @ 过、现在还在的搭档。added 是即将发出的消息里新 @ 的。 */
  mentioned(session: Session, added: string[] = []) {
    const ids = [...this.live.get(session.id)?.partners ?? this.store.work.mentionedPartners(session.id), ...added];
    return ids.length ? readPartners(this.config).filter(p => ids.includes(p.id)) : [];
  }

  /** 会话应有的委派工具。没有完整权限的，用户 @ 过搭档才给。 */
  delegation(session: Session, preference?: boolean, added?: string[]): DelegationMode {
    if (this.enabled(session, preference)) return "on";
    return !session.readOnly && this.mentioned(session, added).length ? "partners" : "off";
  }

  /** 这个 Run 现在能用的委派工具，不超过打开时注入的。 */
  available(session: Session, { tools, partners }: Pick<LiveRun, "tools" | "partners">, preference?: boolean): DelegationMode {
    if (tools !== "on" && tools !== "partners") return "off";
    const current = this.delegation(session, preference, partners);
    return current === "on" ? tools : current;
  }

  /** 没有完整权限的会话每次派活都在这里核对：只能派给用户 @ 过的搭档，子会话不能再派。 */
  requirePartner(session: Session, { partnerId, canDelegate }: Delegate) {
    const partners = this.mentioned(session);
    if (!partners.length) fail("DelegationNotAllowed", "Session cannot delegate");
    if (canDelegate || !partners.some(p => p.id === partnerId)) {
      fail("DelegationNotAllowed", "Set canDelegate to false and partner to one the user mentioned: " + partners.map(p => p.name).join(", "));
    }
  }

  replay(id: string) {
    const context = this.store.work.replay(id);
    // 没有打开的 Run 时看最后一个，重启后还没发出的回放仍会带上。
    if (context && context.runId === (this.live.get(id)?.run ?? this.store.lastRun(id)).id) return context;
  }

  private currentInstructions(session: Session, tools: LiveRun["tools"], approval: boolean, submits: boolean, questionCards: boolean, guide: boolean, partners?: string[]) {
    const items: Instruction[] = [];
    if (session.readOnly) return items;
    const domo = tools === "on" && !session.topicOf && this.scope(session).coordinator;
    if (baseInstructions(this.config)) items.push({ source: "tenon", name: "base", text: basePrompt(tools === "on" && !domo, guide) });
    // 单独一层，已有的主对话也能在下一条正常输入收到。
    if (domo) items.push({ source: "tenon", name: "domoDelegation", text: domoDelegation });
    if (submits) items.push({ source: "tenon", name: "submitResult", text: resultPrompt });
    if (approval) items.push({ source: "tenon", name: "agentApproval", text: approvalPrompt });
    if (session.topicOf) {
      items.push({ source: "tenon", name: "topic", text: topicPrompt(this.store.session(session.topicOf).title, !!session.forkedFrom) });
    } else if (questionCards) {
      items.push({ source: "tenon", name: "questionCards", text: questionPrompt });
    }
    if ((tools === "on" || tools === "partners") && this.mentioned(session, partners).length) {
      items.push({ source: "tenon", name: "partnerMentions", text: partnerPrompt });
    }
    if (session.partner?.instructions) items.push({ source: "tenon", name: "partner", text: session.partner.instructions });
    for (const { manifest: { id, contributes } } of this.plugins.enabled(session)) {
      const text = contributes.session?.instructions;
      if (text) items.push({ source: "plugin:" + id, name: "instructions", text });
      const role = session.superAgentSettings?.roleInstructions;
      if (role && contributes.coordinator && session.plugins?.some(p => p.pluginId === id)) {
        items.push({ source: "plugin:" + id, name: "roleInstructions", text: role });
      }
    }
    return items;
  }

  private openInstructions(session: Session, driver: RuntimeDriver, tools: DelegationMode, approval: boolean, submits: boolean, questionCards: boolean, guide: boolean,
    partners: string[], previous?: Run, fork?: NativeFork): Instructions {
    const saved = previous && this.store.work.instructions(session.id, previous.nativeSessionId);
    if (saved) {
      // 旧 Domo 的系统提示含有与派活职责冲突的普通会话规则。只替换该版本，保留其他层和原生历史。
      const old = (item: Instruction) => item.source === "tenon" && item.name === "base" && (item.text === basePrompt(true) || item.text === basePrompt(true, false));
      if (tools === "on" && !session.topicOf && this.scope(session).coordinator && saved.system.some(old)) {
        for (const item of [...saved.system, ...saved.known]) if (old(item)) item.text = basePrompt(false, guide);
        saved.system.push({ source: "tenon", name: "domoDelegation", text: domoDelegation });
        // 部分原生端会沿用此前的上下文。known 留待 withContext 补发一次。
      }
      return saved;
    }
    const current = this.currentInstructions(session, tools, approval, submits, questionCards, guide, partners);
    const system = driver.systemInstructions ? current : [];
    // 原生分叉和未登记过的旧会话沿用原有历史，压缩前不会采用新传的系统提示。
    // 分叉只认源会话系统提示里的内容，改过的层随下一条消息补上。
    const source = fork && this.store.work.instructions(session.forkedFrom!.sessionId, fork.nativeSessionId);
    if (source) return { system, known: source.system.filter(old => !current.some(item => same(old, item) && old.text !== item.text)) };
    return { system, known: previous || fork ? [] : [...system] };
  }

  /** 只在输入即将交给原生端时调用。补上还没进入上下文的说明和交接回放，并登记本原生会话的内容。 */
  withContext(live: LiveRun, text: string) {
    const { run: { sessionId, nativeSessionId }, instructions } = live;
    const session = this.store.session(sessionId);
    const pending = missing(this.currentInstructions(session, live.tools,
      live.approval && !this.asks(session), live.submits, live.questionCards, live.guide, live.partners), instructions.known);
    // 斜杠命令必须位于开头，有的不经过模型，附加内容留到下一条消息。
    const command = isCommand(text);
    if (!command) instructions.known.push(...pending);
    this.store.work.saveInstructions(sessionId, nativeSessionId, instructions);
    if (command) return text;
    const replay = this.replay(sessionId);
    if (replay && !replay.sent) {
      this.store.work.saveReplay(sessionId, { ...replay, sent: true });
      text = replay.prompt + text;
    }
    return pending.length ? tenonEvent("instructions", join(pending)) + "\n" + text : text;
  }

  /** 压缩后系统提示由原生端保留，随消息发送的说明需要重发。 */
  compacted({ run: { sessionId, nativeSessionId }, instructions }: LiveRun) {
    instructions.known = [...instructions.system];
    this.store.work.saveInstructions(sessionId, nativeSessionId, instructions);
  }

  injections(session: Session, preference = this.preference(session.id), live = this.live.get(session.id),
    replay: Omit<Replay, "runId"> | undefined = this.replay(session.id)) {
    const { known } = live?.instructions ?? this.store.work.instructions(session.id) ?? { known: [] };
    if (live && live.native.alive !== false) {
      return this.catalog(session, preference, live, known, replay, this.runPlugins(session, live), live.references, live.submits, live.questionCards);
    }
    const tools = this.delegation(session, preference);
    // 原生会话还没打开时，按下一条消息会注入的估算。
    const mcp = !!session.remote || this.registry.list().some(r => r.id === session.runtimeId && r.capabilities.sessionMcp);
    return this.catalog(session, preference, { tools: mcp ? tools : "off", guide: mcp && !session.readOnly, partners: [], messages: mcp && this.messages(session, tools, preference) }, known, replay, undefined,
      false, mcp && !!session.delegatedFrom?.submitResult, this.questionCards(session) && (!!session.topicOf || mcp));
  }

  private catalog(session: Session, preference: boolean, run: Pick<LiveRun, "tools" | "partners" | "messages" | "guide">, known: Instruction[], replay?: Omit<Replay, "runId">,
    plugins = this.toolPlugins(session), references = false, submits = false, questionCards = !!session.topicOf): SessionInjections {
    // 客户端按这一项判断会话有没有工具，总管不受总开关影响。
    const global = this.collaborates(session);
    const tools = this.available(session, run, preference);
    const enabled = tools !== "off";
    const approval = enabled && !this.asks(session);
    const guide = run.guide && baseInstructions(this.config);
    const result = injections(session.id, enabled, !!replay?.omittedThrough, replay?.prompt,
      tools === "on" && this.remoteEnabled(), enabled && approval,
      this.scope(session).coordinator, references, submits, session.topicOf, questionCards, !enabled && run.messages, guide);
    for (const { manifest } of plugins) {
      result.items.push(...pluginInjections(manifest).filter(item => item.kind === "mcpTool"));
    }
    for (const { source, name, text } of [...known, ...missing(this.currentInstructions(session, tools, approval, submits, questionCards, guide, run.partners), known)]) {
      result.items.push({ source, name, kind: "prompt", estimatedTokens: estimate(text) });
    }
    result.totalEstimatedTokens = result.items.reduce((sum, item) => sum + item.estimatedTokens, 0);
    return { ...result, delegationToolsEnabled: tools === "on", ...(tools === "partners" && { partnerToolsEnabled: true }), sessionDelegationTools: preference, globalDelegationTools: global };
  }

  servers(args: string[]): OpenSession["mcpServers"] {
    const entry = fileURLToPath(new URL("../cli.js", import.meta.url));
    const env = { TENON_HOME: dirname(this.config), ...nodeEnv };
    return { tenon: { command: process.execPath, args: [entry, "mcp", ...args], env } };
  }

  open(session: Session, signal: AbortSignal, options?: OpenOptions): Promise<LiveRun>;
  open(session: Session, signal: AbortSignal, options: OpenOptions & { fork: NativeFork }): Promise<LiveRun | undefined>;
  async open(session: Session, signal: AbortSignal, options: OpenOptions & { fork?: NativeFork } = {}) {
    const { previous, fork, preference = this.preference(session.id), replay } = options;
    const partners = [...new Set(this.mentioned(session, options.partners).map(p => p.id))];
    const tools = this.delegation(session, preference, partners);
    const requested = tools !== "off";
    const messages = this.messages(session, tools, preference, options.addressed);
    const remote = session.remote && await this.target(session.remote, session.runtimeId, signal);
    if (remote && !previous && !remote.remoteExecutionEnabled) {
      fail("RemoteExecutionDisabled", "Remote execution is disabled for this Runtime");
    }
    const path = this.workspacePath(session);
    const original = options.project ?? this.projects().find(item => item.id === session.projectId);
    if (!original) fail("ProjectNotFound", `Unknown project: ${session.projectId}`);
    const project = path ? { ...original, path } : original;
    if (!path && project.kind === "scratch") checkScratch(this.config, project);
    session.workspace = workspace(project.path, project.id);
    const { topicOf } = session;
    const managed = this.scope(topicOf ? this.store.session(topicOf) : session);
    const plugins = this.toolPlugins(session, options.withWorkbench).filter(p => p.manifest.contributes.session?.tools?.length);
    const pluginTools = plugins.map(p => p.manifest);
    const { coordinator } = this.scope(session);
    const references = !!options.references;
    if (pluginTools.length) checkTools(pluginTools);
    // 委派和交接已经探测过目标，同一次操作即使失败也只探测一次。
    const runtime = remote?.runtime ?? options.runtime ?? await untilAbort(this.registry.discover(session.runtimeId), signal);
    // 没选过权限的在这里定下具体一档，调用方随会话保存。
    const { config } = session;
    session.config = concrete(runtime, config);
    requireConfig(runtime, session.config);
    checkCancelled(signal);
    if (previous) requireCapability(runtime, "resume");
    let available = runtime.capabilities.sessionMcp;
    const questionCards = this.questionCards(session) && (!!topicOf || available);
    const required = options.requireTools || !!replay?.omittedThrough || pluginTools.length > 0 || coordinator || questionCards || references;
    if (required) requireCapability(runtime, "sessionMcp");
    // 不支持会话 MCP 的 Runtime 仍可受托，由内核截取最后回复。
    const submits = !!session.delegatedFrom?.submitResult;
    const guide = available && !session.readOnly && baseInstructions(this.config);
    const mcp = (requested || required || submits || messages || guide) && available;
    const id = randomUUID();
    const asks = this.asks(session);
    const approval = requested && !asks;
    const registered = mcp ? [
      ...definitions(requested, !!replay?.omittedThrough, tools !== "partners" && this.remoteEnabled(), approval, coordinator, references, submits, coordinator, !!topicOf, questionCards, messages, guide),
      ...pluginTools.flatMap(p => p.contributes.session!.tools!),
    ] : [];
    const builtinPluginTools = plugins.filter(info => info.builtin)
      .flatMap(info => info.manifest.contributes.session!.tools!.map(t => t.name));
    const trusted = asks ? builtinPluginTools : [...builtinPluginTools, ...collaborationTools];
    const driver: RuntimeDriver = remote ? new RemoteDriver(remote, this.remotes!.peers,
      paths(dirname(this.config)).socket, id, registered, trusted, previous?.id,
      this.registry.hostDriver(runtime.harness)?.hostProgram) : this.registry.get(session.runtimeId).driver;
    let instructions = this.openInstructions(session, driver, mcp ? tools : "off", approval && mcp, submits && mcp, questionCards, guide, partners, previous, fork);
    const input: OpenSession = { session, project, signal,
      tenonTools: trustedTools(registered, trusted),
      ...(!remote && managed.coordinator && { additionalDirectories: this.projects().filter(p => managed.projectIds.includes(p.id)).map(p => p.path) }),
      attachments: this.store.attachments.root,
      ...(coordinator && { skipUserRules: true }),
      reportQuota: remote ? undefined : this.registry.quotaReporter(runtime.id),
      instructions: join(instructions.system) || undefined,
      ...(!remote && mcp ? { mcpServers: this.servers(["--session", session.id, "--run", id]) } : {}) };
    const listed = !remote && mcp && Promise.withResolvers<void>();
    if (listed) this.preparing.set(id, {
      plugins, ready: listed.resolve,
      catalog: () => this.catalog(session, preference, { tools, partners, messages, guide }, instructions.known, replay, plugins, references, submits, questionCards),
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
          instructions = this.openInstructions(session, driver, "off", false, false, false, false, partners, previous);
          native = await open({ ...input, instructions: join(instructions.system) || undefined, mcpServers: undefined, tenonTools: undefined });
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
        peerId: session.remote?.peerId, nativeSessionId: native.nativeSessionId, status: "running" };
      return { run, runtime, native, tools: available ? tools : "unavailable", partners, approval: available && approval, asks, messages, pluginTools, withWorkbench: options.withWorkbench, coordinator, references, submits: available && submits,
        guide: available && guide, questionCards, instructions, remoteDelegations: new Set() };
    } catch (error) {
      await native?.close();
      const next = withoutAuto(runtime, config, error);
      if (next) {
        session.config = next;
        return this.open(session, signal, options);
      }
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
