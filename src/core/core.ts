import { rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { importSession, listImportableSessions } from "./session-import.js";
import { ResourceChannel } from "../peers/resources.js";
import { ResourceAccess } from "./resource-access.js";
import { Notes } from "./notes.js";
import { changeTodo, importTodo, notifyTodo, startTodo } from "./todos.js";
import { deleteArtifact, getArtifact } from "./artifacts.js";
import { readArtifactFile } from "./artifact-files.js";
import { readSessionImage } from "./session-images.js";
import { hash, randomUUID } from "node:crypto";
import { higherPermission, resolveDelegate } from "@tenonade/protocol";
import type {
  ActivitySummary, AnswerDevice, Attachment, CancelTurn, CommandResult, CreateSession, Delegate, Delegation, DelegationWorkspace, DeleteSession, GlobalDelegationTools, Handoff, PluginManifest, Project, Request, Run, SendTurn, Session, SessionDeleted, SessionItem,
  ProjectSettings, ProjectAvatarCandidate, ProjectAvatar, DecideDelegation, DelegationItem, ListSessions, ListUsageRequests, ManagedRemoteProject, ProjectRemoved, ReadReference, RefreshContext, ResultSummary, SendSessionMessage,
  SetDelegationTools, SetSessionPlugins, SteerTurn, SubmitResult, NoteSummary, TodoSummary, Turn, UpdateSession, UserMessageItem,
} from "@tenonade/protocol";
import type { Logger } from "pino";
import { createDirectory, prepareProject, assistSettings, instructionSettings, proxySettings, contextSettings, createScratch, listDirectory, readPartners, removePartner, removeProject, saveFavoriteModels, savePartner, updateProject, updateProjectGroup } from "../paths.js";
import { authorizeInbound } from "../peers/authorization.js";
import { remoteIntent } from "../peers/features.js";
import type { PeerManager } from "../peers/manager.js";
import { readSession, runHooks } from "./plugin-sessions.js";
import { HostedRuns } from "./hosted-runs.js";
import { PeerRuntimes } from "../peers/runtimes.js";
import { recordRemoteUses } from "./remote-resources.js";
import { workbench } from "../plugins/workbench.js";
import { PluginHost } from "../plugins/host.js";
import { archiveWorkspaces, workspaceRoot } from "../workspaces/archive.js";
import { removeWorkspace } from "../workspaces/remove.js";
import { createWorkspace, workspaceInfo, workspaceResolver, type WorkspaceRecord } from "../workspaces/index.js";
import { projectList, repository, sessionList, withRepositoryKey, workspace } from "../workspaces/metadata.js";
import { searchFiles } from "../workspaces/search.js";
import { createSessionWorktree, listWorktreeBranches } from "../workspaces/session.js";
import { listRemoteProjects, remoteProjectId, resolveBindings } from "./remote-projects.js";
import { remoteTargets } from "./remote-targets.js";
import { RemoteDelegations } from "./remote-delegation.js";
import { turnError } from "../runtime/failure.js";
import type { RuntimeEvent, RuntimeTurn } from "../runtime/driver.js";
import { requireCapability, requireConfig, requirePartnerConfig, type RuntimeRegistry } from "../runtime/registry.js";
import type { NewEvent, Store } from "../storage/store.js";
import { startTurn, Timeline } from "./timeline.js";
import { promptTitle, startTitle } from "./titles.js";
import { LedgerCheck } from "./ledger-check.js";
import { Suggestions } from "./suggestions.js";
import { InputCommands } from "./commands.js";
import { Approvals, type Review } from "./approvals.js";
import { collectContext, contextStatus, untouchedContext, type NewContext } from "./context.js";
import { untilAbort } from "../runtime/stdio.js";
import { Dialogs } from "./dialogs.js";
import { clipTasks, stopBackgroundTask } from "../runtime/background.js";
import { checkCancelled, fail, notDelivered, isNotLoggedIn, RequestError } from "./errors.js";
import { activityText } from "./activity-text.js";
import { TaskGroups } from "./task-groups.js";
import { ProjectIcons } from "./project-icons.js";
import { avatarText, decodeAvatar } from "../storage/avatars.js";
import { Delegations, checkCard, concrete, delegatedTitle, openDelegated, permission, transition, update, partnerConfig, withoutAuto } from "./delegation.js";
import { collectHandoff, handoffSession } from "./handoff.js";
import { forkSession } from "./fork.js";
import { agentEvent, askParent, readHistory, readReference, tenonEvent, type Sender } from "./history.js";
import { partnerPrompt, resultReminder, type Instruction } from "./instructions.js";
import { changeRun } from "./change-run.js";
import { isCommand, redacted, Runs, type ActiveTurn, type LiveRun, type TurnTools } from "./runs.js";
import { QuestionReplies, type BatchReply } from "./questions.js";
import { Topics } from "./topics.js";
import { checkRequest, type Replay, type SessionMessage } from "../storage/collaboration.js";

type End = Extract<RuntimeEvent, { type: "TurnEnded" }>;
type SendOptions = {
  /** 客户端命令，回执与 TurnStarted 一起提交。 */
  request?: Request;
  batch?: BatchReply;
  delivery?: ActiveTurn["delivery"] | Review;
  /** 由其他会话的 agent 发来。 */
  sender?: Sender;
  /** 话题的第一句话由总管写下时，它的主对话。 */
  opener?: ActiveTurn["opener"];
  persist?: () => void;
};
type SteerOptions = Pick<SendOptions, "request" | "sender" | "persist" | "batch"> & {
  /** 即将交给原生端。之后没有明确拒绝，就不能再投递同一条。 */
  handing?: () => void;
  refused?: () => void;
};

/** 旧客户端的审批开关。普通会话的一项和“协作需要审批”相反，总管始终能判断。 */
function approvalSetting({ requireApproval }: GlobalDelegationTools) {
  return { type: "AgentApproval" as const, sessions: !requireApproval, superAgent: true };
}

type Launch = { command: Delegate; controller: AbortController; result: Promise<Delegation> };

export class Core {
  readonly runs: Runs;
  readonly notes: Notes;
  readonly plugins: PluginHost;
  readonly links: Delegations;
  readonly approvals: Approvals;
  private readonly topics: Topics;
  private readonly questions: QuestionReplies;
  private readonly groups: TaskGroups;
  readonly remote?: RemoteDelegations;
  readonly resources?: ResourceChannel;
  readonly hosted?: HostedRuns;
  get deviceId() { return this.registry.deviceId; }
  private readonly opening = new Map<string, AbortController>();
  private readonly launching = new Map<string, Launch>();
  private readonly notifying = new Map<string, Promise<void>>();
  private readonly watching = new Set<Promise<void>>();
  private readonly titles = new Map<string, ReturnType<typeof startTitle>>();
  private readonly projectIcons = new ProjectIcons();
  private scanningIcons = false;
  private iconRefresh?: NodeJS.Timeout;
  private iconSubscribers = 0;
  private readonly suggestions: Suggestions;
  private readonly ledgerCheck: LedgerCheck;
  private readonly commands: InputCommands;
  private readonly cancelling = new Set<string>();
  private readonly shutdown = new AbortController();
  private readonly pending = new Map<string, { command: string; result: Promise<CommandResult> }>();

  constructor(
    readonly store: Store,
    getProjects: () => Project[],
    readonly registry: RuntimeRegistry,
    private readonly logger: Logger,
    config: string,
    peers?: PeerManager,
    builtins?: string,
  ) {
    this.notes = new Notes(this, dirname(config), logger);
    this.plugins = new PluginHost(dirname(config), logger, (source, id) => {
      switch (source) {
        case "project": return this.runs.projects().some(project => project.id === id && project.kind !== "scratch");
        case "session": return store.listSessions(undefined, true).some(session => session.id === id);
        case "peer": return !!peers?.list().some(peer => peer.peerId === id);
        default: return false;
      }
    }, projectId => getProjects().find(p => p.id === projectId)?.pluginIds ?? [], pluginId => async (request, signal) => {
      const { manifest } = this.plugins.running(pluginId);
      if (request.method === "host.request") {
        const { command } = request.params;
        if (command.type !== "ListUsageRequests" && command.type !== "SummarizeUsage") return readSession(this, pluginId, command, signal);
        if (!manifest.contributes.usageHistory) fail("PermissionDenied", "Plugin did not declare usageHistory");
        return command.type === "SummarizeUsage" ? store.requests.summary(command) : this.usageRequests(command);
      }
      const { sessionId, text, unknownDelegationId } = request.params;
      if (!manifest.contributes.sessionMessages || !this.plugins.bound(store.session(sessionId), pluginId)) {
        fail("PermissionDenied", "Session outside plugin scope");
      }
      const unknown = unknownDelegationId ? store.work.get(sessionId, unknownDelegationId).delegation : undefined;
      store.work.addMessage(sessionId, tenonEvent("plugin", text), pluginId, unknown);
      this.notify(sessionId);
      return null;
    }, builtins);
    this.plugins.on("ready", id => {
      const sessions = store.listSessions(undefined, true);
      const topics = Map.groupBy(sessions, session => session.topicOf);
      for (const session of sessions) if (this.plugins.bound(session, id)) this.sessionBound(session, id, topics.get(session.id));
    });
    // 重启后的补发要等会话绑定的插件就绪或确定启动失败。
    this.plugins.on("plugin", ({ plugin }) => {
      if (plugin && plugin.status !== "starting") this.notifyWaiting();
    });
    this.runs = new Runs(store, getProjects, registry, config, this.plugins, workspaceResolver(store),
      peers && new PeerRuntimes(peers, store));
    this.suggestions = new Suggestions(this.runs, logger);
    this.ledgerCheck = new LedgerCheck(this.runs, this.shutdown.signal, logger, (id, pluginId, text) => {
      store.work.addMessage(id, tenonEvent("ledger", text), pluginId);
      this.notify(id);
    });
    this.commands = new InputCommands(this.runs, this.shutdown.signal, logger);
    this.links = new Delegations(store);
    this.approvals = new Approvals(this.runs, id => this.notify(id), session => this.checkExecution(session), logger);
    this.plugins.on("plugin", () => this.approvals.recheck());
    this.questions = new QuestionReplies(store);
    this.groups = new TaskGroups(this.runs, peers);
    this.topics = new Topics(this.runs, {
      exclusive: this.exclusive.bind(this), waiting: id => this.waiting(id),
      opened: topic => {
        this.sessionBound(topic);
        const main = store.session(topic.topicOf!);
        const coordinator = this.plugins.enabled(main).find(p => p.manifest.contributes.coordinator);
        if (coordinator?.status === "running") void this.notifyBound(coordinator.manifest.id, topic, main.id);
      },
      send: (command, opener) => this.send(command, this.shutdown.signal, { opener }),
      release: ids => this.release(ids), notify: id => this.notify(id),
    });
    if (peers) {
      this.resources = peers.resources = new ResourceChannel(peers, new ResourceAccess(this));
      this.remote = new RemoteDelegations(this.runs, peers, this.shutdown.signal, (child, live, task) =>
        this.startChild(child, live, task), id => this.notify(id), this.links, this.approvals, (id, newer) => this.cancel(undefined, id, undefined, newer),
        (command, signal, options) => command.type === "SendTurn" ? this.send(command, signal, options) : this.steer(command, signal, options), this.groups);
      const hosted = this.hosted = new HostedRuns(this.runs, peers.lan);
      const remote = this.remote;
      peers.handleRequest = (...args) => {
        switch (args[1].command.type) {
          case "ListRemoteRuntimes": case "ListRemoteCommands": case "WatchRemoteRun":
          case "RemoteHostReply": case "OpenRemoteRun": case "RemoteRunInput": case "ResolveRemoteCallback": return hosted.handle(...args);
          default: return remote.handleRequest(...args);
        }
      };
    }
    store.recover(() => this.links.recover());
    this.remote?.recover();
    this.notifyWaiting();
  }

  private notifyWaiting() {
    for (const id of this.store.work.waitingSessions()) this.notify(id);
  }

  private sessionBound(session: Session, only?: string, topics: Session[] = []) {
    for (const { manifest, status } of this.plugins.enabled(session)) {
      if (manifest === workbench || status !== "running" || (only && manifest.id !== only)) continue;
      void this.notifyBound(manifest.id, session);
      if (manifest.contributes.coordinator) {
        for (const topic of topics) void this.notifyBound(manifest.id, topic, session.id);
      }
    }
  }

  private async notifyBound(pluginId: string, session: Session, topicOf?: string) {
    try {
      const { rpc } = this.plugins.running(pluginId);
      const params = { sessionId: session.id, projectRoot: this.runs.projectRoot(session), ...(topicOf && { topicOf }) };
      await rpc.request({ method: "session.bound", params });
    } catch (err) {
      this.logger.warn({ err, pluginId }, "Plugin binding notification failed");
    }
  }

  // caller 是发出命令的会话，来自它的 MCP 工具。其余都是用户在 device 上直接操作。
  async request(request: Request, signal: AbortSignal, caller?: string, device?: AnswerDevice): Promise<CommandResult> {
    try {
      return await this.dispatch(request, signal, caller, device);
    } catch (error) {
      // 协作和 v4 新增命令统一返回 NotFound。
      if (error instanceof RequestError && error.detail.type === "CommandError" &&
          ["SessionNotFound", "ProjectNotFound", "RuntimeNotFound"].includes(error.detail.code) &&
          ["ListDelegationTargets", "Delegate", "CancelDelegation", "CancelSession", "GetDelegationTree", "Handoff", "PreviewHandoff", "ReadHistory",
            "SetDelegationTools", "SetSessionPlugins", "SetSuperAgentSettings", "ReadAvatar", "ReadSessionImage", "ReadArtifactFile", "GetSessionInjections", "ForkSession", "SetUnattended", "RefreshRuntime",
            "RefreshQuota", "RefreshContext", "GetContextStatus", "UpdateSession", "DeleteSession", "OpenTopic", "ProposeTopics", "SubmitTopic", "AskQuestions", "CheckRuntimeUpdate", "UpdateRuntime", "ListCommands", "SearchFiles"].includes(request.command.type)) {
        fail("NotFound", error.message);
      }
      throw error;
    }
  }

  private async dispatch(request: Request, signal: AbortSignal, caller?: string, device?: AnswerDevice): Promise<CommandResult> {
    const { command, requestId } = request;
    checkCancelled(signal);
    if (command.type === "ReadArtifactFile" && command.source !== "file" ||
        ["ListNotes", "GetNote", "FetchNote", "SaveNote", "UpdateNote", "DeleteNote",
          "ListTodos", "GetTodo", "ImportTodo", "CreateTodo", "UpdateTodo", "DeleteTodo", "ListArtifacts", "GetArtifact", "DeleteArtifact"].includes(command.type)) {
      this.plugins.requireWorkbench();
    }
    switch (command.type) {
      case "ListRemoteRuntimes": return this.runs.remotes?.list(signal) ?? { type: "RemoteRuntimes", runtimes: [] };
      case "ListDelegationTargets": return remoteTargets(this, command, signal);
      case "ListRemoteProjects":
        if (command.linked) return { type: "RemoteProjects", computers: (this.resources?.linked() ?? [])
          .map(({ peerId, name }) => ({ peerId, name, state: "online", projects: [] })) };
        return listRemoteProjects(this.remote?.peers,
          command.sessionId ? this.runs.scope(this.store.session(command.sessionId)).remoteProjects : undefined);
      case "ListDirectory": return listDirectory(command.path);
      case "PreviewProject": {
        const { project, save } = this.prepareDirectory(command.path);
        const candidates = await this.projectIcons.candidates(project.path, this.shutdown.signal, project.avatarSource);
        checkCancelled(signal);
        return { type: "ProjectPreview", project, existing: !save, candidates };
      }
      case "UpdateProject": {
        const { projectId, pluginIds } = command;
        const before = this.runs.projects().find(item => item.id === projectId && item.kind !== "scratch") ?? fail("NotFound", "Unknown project");
        const { avatar, image } = this.projectSettings(command);
        const candidates = command.avatarSource ? await this.avatarOptions(before, command.avatarSource) : undefined;
        checkCancelled(signal);
        const project = updateProject(this.runs.config, this.deviceId, command, avatar);
        if (command.icon || command.avatar !== undefined || command.avatarSource) this.store.projectAvatars.save(projectId, image);
        const saved = this.projectIcons.apply(project, candidates);
        this.store.lists.emit("changed", "projects");
        if (pluginIds?.length) for (const session of this.store.listSessions(projectId, true)) {
          for (const id of pluginIds) this.sessionBound(session, id);
        }
        return withRepositoryKey(saved);
      }
      case "ListProjects": return this.listProjects(false);
      case "RefreshQuota": return this.registry.refreshQuota(command.runtimeId);
      case "RefreshRuntime": return this.registry.discover(command.runtimeId, true);
      case "ListRuntimes": return { type: "ListRuntimesResult", runtimes: this.registry.list() };
      case "ListImportableSessions": return listImportableSessions(this.runs, command.projectId, signal);
      case "ListWorktreeBranches": return listWorktreeBranches(this.runs.projects(), command.projectId);
      case "ListSessions": return { type: "ListSessionsResult", sessions: this.sessions(command) };
      case "GetSnapshot": {
        const { sessionId, limit, before } = command;
        return limit ? this.store.snapshotPage(sessionId, limit, before) : this.store.snapshot(sessionId);
      }
      case "GetDelegationTree": {
        const session = this.store.session(command.sessionId);
        const tree = this.links.tree(session, this.deviceId);
        return this.remote ? this.remote.merge(tree) : tree;
      }
      case "GetAgentApproval": return approvalSetting(this.runs.global());
      case "GetAssistSettings": return assistSettings(this.runs.config);
      case "GetContextSettings": return contextSettings(this.runs.config);
      case "GetInstructionSettings": return instructionSettings(this.runs.config);
      case "GetProxySettings": return proxySettings(this.runs.config);
      case "ListPartners": return { type: "PartnerList", partners: readPartners(this.runs.config) };
      case "PreviewHandoff": {
        const session = this.store.session(command.sessionId);
        if (session.readOnly) fail("ReadOnlySession", "Native subagent sessions are read-only");
        if (session.topicOf || this.runs.superAgent(session)) fail("Forbidden", "Domo switches runtime in place");
        return collectHandoff(this.store.work, session.id).preview;
      }
      case "GetContextStatus": return this.contextStatus(this.store.session(command.sessionId));
      case "ListUsageRequests": return this.usageRequests(command);
      case "SummarizeUsage": return this.store.requests.summary(command);
      case "SuggestInput": return this.suggestions.get(command.sessionId, command.turnId);
      case "ListCommands": return this.commands.list(command, signal);
      case "SearchMessages": return this.store.searchMessages(command, new Set(this.runs.projects().map(p => p.id)), signal);
      case "SearchFiles": {
        const path = command.sessionId ? this.runs.projectRoot(this.store.session(command.sessionId))
          : this.runs.projects().find(p => p.id === command.projectId)?.path ?? fail("NotFound", "Unknown project");
        return { type: "FileMatches", paths: await searchFiles(path, command.query, command.limit,
          join(dirname(this.runs.config), "run", "empty.git"), signal) };
      }
      case "GetGlobalDelegationTools": return this.runs.global();
      case "GetSessionInjections": {
        const catalog = this.runs.injections(this.store.session(command.sessionId));
        const live = this.runs.live.get(command.sessionId);
        if (command.includeContext && live && live.native.alive !== false && live.native.contextDetails) {
          const details = await live.native.contextDetails(signal);
          if (details && this.runs.live.get(command.sessionId) === live) catalog.contextDetails = details;
        }
        return catalog;
      }
      case "ReadHistory":
        this.store.session(command.sessionId);
        return readHistory(this.store.work, command.sessionId, this.runs.replay(command.sessionId), command.cursor);
      case "UploadAttachment": return this.store.attachments.upload(command);
      case "ReadAvatar":
        this.store.session(command.sessionId);
        return this.store.avatars.read(command.sessionId);
      case "ReadProjectAvatar": return this.projectIcons.read(command.projectId) ?? this.store.projectAvatars.read(command.projectId);
      case "ListNotes": return this.store.workbench.listNotes(requestId, command.cursor);
      case "GetNote": return { type: "NoteDetailResult", note: this.notes.detail(command.noteId) };
      case "GetTodo": return { type: "TodoResult", todo: this.store.workbench.get(command.todoId) };
      case "ListTodos": return this.store.workbench.list(requestId, command.cursor);
      case "ListArtifacts": return { type: "ArtifactList", artifacts: this.store.artifacts.list(command) };
      case "GetArtifact": return getArtifact(this, command);
      case "DeleteArtifact":
        deleteArtifact(this, command.artifactId);
        return { type: "Ok" };
      case "ReadArtifactFile": return readArtifactFile(this, command);
      case "ReadSessionImage": return readSessionImage(this, command, signal);
      case "ReadAttachment": return this.store.attachments.read(command.attachmentId, command.offset);
      case "SendRemoteMessage": return this.remote?.sendMessage(command) ?? fail("TargetOffline", "Peer is not connected");
      case "Delegate": return this.delegate(command, AbortSignal.any([signal, this.shutdown.signal]));
    }

    if (command.type === "AskQuestions" && caller !== command.sessionId) fail("PermissionDenied", "Only the current session can ask questions");
    // 异步打开原生会话时，跨连接重试也只能调用驱动一次。
    const existing = this.pending.get(requestId);
    const key = this.store.commandKey(command);
    if (existing) {
      if (existing.command !== key) fail("RequestConflict", "Request ID already in use");
      return existing.result;
    }
    const previous = this.store.receipt(request);
    if (previous) {
      if (command.type === "SaveNote" && previous.type === "NoteResult") {
        return { type: "NoteResult", note: this.store.workbench.findNote(command.noteId) ?? previous.note };
      }
      if (command.type === "ImportTodo" && previous.type === "TodoResult") {
        return { type: "TodoResult", todo: this.store.workbench.get(command.todo.id) };
      }
      if (command.type === "CreateTodo" && previous.type === "TodoResult") {
        return { type: "TodoResult", todo: this.store.workbench.find(command.todoId) ?? previous.todo };
      }
      if (command.type === "DecideDelegation") return this.store.work.get(command.sessionId, command.delegationId).delegation;
      return command.type === "OpenTopic" && command.proposal && previous.type === "Session" ? this.store.session(previous.id) : previous;
    }
    const input = command.type === "OpenTopic" ? command.message :
      command.type === "SendTurn" || command.type === "SteerTurn" ? command : undefined;
    if (input?.resourceReferences?.some(ref => !ref.source && ref.pluginId === workbench.id)) this.plugins.requireWorkbench();
    this.store.checkSteer(requestId, key);
    // 插话交给原生端后无法随客户端断线撤回。重连接续同一次确认，只有 daemon 关闭才中止。
    // 开始提议时别的客户端可能也在等同一次创建，同样不随一个客户端断线而中止。
    // 创建工作树一旦开始，重连后用相同请求 ID 接续，避免重复建目录或分支。
    const keep = command.type === "SteerTurn" || command.type === "SendSessionMessage" ||
      command.type === "OpenTopic" && command.proposal || command.type === "CreateSession" && command.worktree;
    const operation = keep ? this.shutdown.signal : AbortSignal.any([signal, this.shutdown.signal]);
    const result = this.execute(request, operation, caller, device).catch(error => {
      checkCancelled(operation);
      throw error;
    });
    this.pending.set(requestId, { command: key, result });
    try {
      return await result;
    } finally {
      this.pending.delete(requestId);
    }
  }

  private async execute(request: Request, signal: AbortSignal, caller?: string, device?: AnswerDevice): Promise<CommandResult> {
    const { command } = request;
    checkCancelled(signal);
    if ("sessionId" in command && command.sessionId && command.type !== "ListCommands" && command.type !== "DecideApproval" && command.type !== "AnswerQuestion" && command.type !== "SkipQuestion" &&
        this.store.session(command.sessionId).readOnly) {
      fail("ReadOnlySession", "Native subagent sessions are read-only");
    }
    switch (command.type) {
      case "FetchNote": return this.notes.fetch(command, signal);
      case "SaveNote": case "UpdateNote": case "DeleteNote": return this.notes.change(command, request);
      case "ImportTodo": return importTodo(this, request, command.todo);
      case "CreateTodo": case "UpdateTodo": case "DeleteTodo": return changeTodo(this, request, command);
      case "CreateDirectory": {
        // 换连接重试同一个请求时，复用首次创建的结果。另一次同名创建仍然报错。
        const result = await createDirectory(command.parent, command.name);
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "CheckRuntimeUpdate":
      case "UpdateRuntime": {
        const result = await this.registry.maintain(command.runtimeId, command.type === "UpdateRuntime", signal);
        if (command.type === "UpdateRuntime") this.store.commitBatch([], { request, result });
        return result;
      }
      case "SetUnattended": {
        const { sessionId, enabled } = command;
        const session = this.store.session(sessionId);
        if (enabled) this.checkExecution({ ...session, unattended: enabled });
        if (session.remote && enabled !== !!session.unattended) {
          const live = this.runs.live.get(sessionId);
          if (live?.native.alive) await live.native.configure!(session.config, signal, enabled);
          else await this.runs.target(session.remote, session.runtimeId, signal);
        }
        const latest = this.store.session(sessionId);
        if (latest.runtimeId !== session.runtimeId || latest.remote?.peerId !== session.remote?.peerId) {
          fail("SessionBusy", "Handoff during unattended mode change");
        }
        const result = { ...latest, unattended: enabled };
        this.store.commit(sessionId, (latest.unattended ?? false) === enabled ? [] :
          [{ type: "UnattendedChanged", enabled }, { type: "SessionUpdated", session: result }], { request, result });
        if (enabled) {
          const live = this.runs.live.get(sessionId);
          live?.active?.dialogs.approvePending();
          for (const dialogs of new Set(live?.backgroundDialogs?.values())) dialogs.approvePending();
        }
        return result;
      }
      case "UpdateSession": {
        const target = this.store.session(command.sessionId);
        if (command.archived === true && this.isSuperAgent(target)) {
          fail("Forbidden", "Domo sessions cannot be archived");
        }
        this.checkOrganize(target, command);
        let targets = command.archived && this.archiveTargets(command.sessionId, command.stopBackground);
        if (targets && command.stopBackground) {
          await Promise.all(targets.filter(id => this.runs.live.get(id)?.native.background).map(id =>
            this.exclusive(id, signal, async () => {
              const live = this.runs.live.get(id)!;
              await live.native.close();
              this.runs.live.delete(id);
              this.store.commit(id, [{ type: "RunEnded", runId: live.run.id, status: "completed" }]);
            }, "SessionBusy")));
          // 等待关闭期间可能有其他下级开始工作。
          targets = this.archiveTargets(command.sessionId);
        }
        const result = this.store.updateSession(request, command);
        if (command.title !== undefined) this.titles.get(command.sessionId)?.cancel();
        if (command.archived !== undefined) {
          const ids = targets || this.store.sessionTree(command.sessionId).map(row => row.id);
          // release 在第一次 await 前取走空闲 Run。清理期间阻止续聊或分叉重新占用目录。
          const closed = targets && this.release(targets);
          if (targets) for (const id of targets) this.opening.set(id, new AbortController());
          try {
            await closed;
            const notices = await archiveWorkspaces(this.store, ids, this.runs.config, command.archived);
            if (notices.length) return { ...result, workspaceNotices: notices };
          } finally {
            if (targets) for (const id of targets) {
              this.opening.delete(id);
              this.notify(id);
            }
          }
        }
        return result;
      }
      case "DeleteSession": return this.deleteSession(request, command);
      case "UpdateGroup": {
        if (command.list === "sessions") return this.store.updateGroup(request, command);
        const result = { type: "Ok" } as const;
        updateProjectGroup(this.runs.config, command);
        this.store.lists.emit("changed", "projects");
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "SetAssistSettings": {
        for (const setting of [command.title, command.suggestion]) {
          if (setting?.mode === "model" && !this.registry.get(setting.runtimeId!).driver.generateAssist) {
            fail("InvalidArguments", "This Runtime does not support isolated generation");
          }
        }
        const result = assistSettings(this.runs.config, command);
        if (command.title?.mode === "off") for (const task of this.titles.values()) task.disable();
        if (command.suggestion) this.suggestions.clear();
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "SetContextSettings": {
        const result = contextSettings(this.runs.config, command);
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "SetInstructionSettings": {
        const result = instructionSettings(this.runs.config, command);
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "SetProxySettings": {
        const result = proxySettings(this.runs.config, command);
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "SetFavoriteModels": {
        this.registry.get(command.runtimeId);
        saveFavoriteModels(this.runs.config, command.runtimeId, command.modelIds);
        const result = this.registry.setFavorites(command.runtimeId, command.modelIds);
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "SavePartner": case "RemovePartner": {
        if (command.type === "SavePartner") {
          requirePartnerConfig(this.registry.get(command.partner.runtimeId).runtime, command.partner.config);
        }
        const result = command.type === "SavePartner" ? savePartner(this.runs.config, command.partner)
          : removePartner(this.runs.config, command.partnerId);
        this.store.lists.emit("partners", result.partners);
        this.approvals.recheck();
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "RefreshContext":
        return this.exclusive(command.sessionId, signal, operation =>
          this.refresh(command, "manual", operation, request), "SessionBusy");
      case "SetSuperAgentSettings": {
        const { sessionId, agentApproval, roleInstructions, avatar } = command;
        const session = this.store.session(sessionId);
        if (caller || !this.plugins.coordinates(session.plugins)) {
          fail("Forbidden", "Only users can change settings on Domo sessions");
        }
        const settings = session.superAgentSettings ?? {};
        if (agentApproval === null) delete settings.agentApproval;
        else if (agentApproval !== undefined) settings.agentApproval = agentApproval;
        if (roleInstructions === null) delete settings.roleInstructions;
        else if (roleInstructions !== undefined) settings.roleInstructions = roleInstructions;
        const image = avatar?.type === "image" ? decodeAvatar(avatar.data) : undefined;
        if (avatar === null) delete settings.avatar;
        else if (avatar) settings.avatar = avatar.type === "image" ? { type: "image", id: image!.id } : avatar;
        if (Object.keys(settings).length) session.superAgentSettings = settings;
        else delete session.superAgentSettings;
        this.store.commitBatch([{ sessionId, drafts: [{ type: "SessionUpdated", session }] }], { request, result: session }, () => {
          if (avatar !== undefined) this.store.avatars.save(sessionId, image);
        });
        this.approvals.recheck();
        return session;
      }
      case "SetAgentApproval":
      case "SetGlobalDelegationTools": {
        const result = command.type === "SetAgentApproval" ? approvalSetting(this.runs.global({ requireApproval: !command.sessions }))
          : this.runs.global(command);
        this.approvals.recheck();
        this.store.commitBatch([], { request, result });
        return result;
      }
      case "ImportSession": return importSession(this.runs, request, command, signal);
      case "CreateSession": return this.create(request, command, signal);
      case "OpenTopic": return this.topics.open(request, command, signal);
      case "AskQuestions": return this.topics.ask(request, command);
      case "ProposeTopics":
      case "SubmitTopic":
        if (caller !== command.sessionId) fail("PermissionDenied", "Only the session itself can do this");
        return command.type === "ProposeTopics" ? this.topics.propose(request, command) : this.topics.submit(request, command);
      case "ForkSession": {
        const source = this.store.session(command.sessionId);
        if (source.topicOf) fail("Forbidden", "Topics cannot be forked");
        if (this.plugins.coordinates(source.plugins)) fail("Forbidden", "Open a topic from this message instead");
        this.checkExecution(source);
        return this.exclusive(command.sessionId, signal, operation =>
          forkSession(this.runs, request, command, operation), "SessionBusy");
      }
      case "SendTurn":
      case "SteerTurn":
      case "SkipQuestion": {
        if (command.type === "SkipQuestion" && this.store.item(command.sessionId, command.questionId)?.type !== "questionBatch") {
          const dialogs = this.dialogs(command.sessionId);
          const reply = dialogs.skip(command.sessionId, command.questionId, request);
          return reply instanceof Promise ? untilAbort(reply, this.shutdown.signal) : reply;
        }
        const deliver = async (input: SendTurn | SteerTurn, batch?: BatchReply) => {
          const active = batch && this.runs.live.get(input.sessionId)?.active;
          if (active && batch.item.turnId === active.turn.id) {
            if (input.type === "SteerTurn") this.activeTurn(input);
            // 同一张卡由 QuestionReplies 占住。等发卡轮真正收尾，不能把回答插回去。
            const ready = Promise.withResolvers<void>();
            active.resumeReply = () => ready.resolve();
            signal.addEventListener("abort", active.resumeReply, { once: true });
            await ready.promise;
            signal.removeEventListener("abort", active.resumeReply);
            active.resumeReply = undefined;
            checkCancelled(signal);
            const turn = await this.send({ ...input, type: "SendTurn" }, signal, { request, batch });
            return command.type !== "SendTurn" ? { type: "Ok" as const } : turn;
          }
          if (active && command.type === "SkipQuestion") {
            return this.steer({ ...input, type: "SteerTurn", turnId: active.turn.id }, signal, { request, batch });
          }
          const result = input.type === "SendTurn" ? await this.send(input, signal, { request, batch }) : await this.steer(input, signal, { request, batch });
          return command.type === "SkipQuestion" ? { type: "Ok" as const } : result;
        };
        return this.questions.send(command, deliver);
      }
      case "SendSessionMessage":
        return this.message(request, caller ?? fail("PermissionDenied", "Requires an MCP connection"), command, signal);
      case "DecideDelegation": return this.decideDelegation(request, command);
      case "CancelDelegation":
      case "CancelSession": return this.cancel(request, command.sessionId, command.type === "CancelDelegation" ? command.delegationId : undefined);
      case "Handoff":
        return this.exclusive(command.sessionId, signal, async operation => {
          const source = this.store.session(command.sessionId);
          if (source.runtimeId === command.toRuntimeId && source.remote?.peerId === command.remote?.peerId) {
            fail("InvalidHandoffTarget", "Choose a different runtime");
          }
          if (source.topicOf || this.runs.superAgent(source)) {
            const context = untouchedContext(this.runs, source.id) ?? await collectContext(this.runs, source, "manual", operation);
            return this.change(command, operation, request, context);
          }
          this.checkExecution(source);
          const session = await handoffSession(this.runs, this.approvals, request, source, command, operation);
          this.sessionBound(session);
          this.notify(session.id);
          return session;
        }, "SessionBusy");
      case "SetSessionPlugins":
      case "SetDelegationTools":
        if (command.type === "SetDelegationTools" && command.enabled && !this.store.session(command.sessionId).canDelegate) {
          fail("DelegationNotAllowed", "Session cannot delegate");
        }
        return this.exclusive(command.sessionId, signal, async operation =>
          this.change(command, operation, request), "SessionBusy");
      case "DecideApproval":
      case "AnswerQuestion": {
        const dialogs = this.dialogs(command.sessionId, command.type === "DecideApproval");
        const reply = dialogs.answer(command, request, undefined, device);
        // 关闭 daemon 时不能先等异步回答的回执，再关闭负责结算它的轮次。
        return reply instanceof Promise ? untilAbort(reply, this.shutdown.signal) : reply;
      }
      case "StopBackgroundTask": {
        this.store.session(command.sessionId);
        await stopBackgroundTask(this.runs.live.get(command.sessionId)?.native, command.taskId, signal);
        const result = { type: "Ok" } as const;
        this.store.commit(command.sessionId, [], { request, result });
        return result;
      }
      case "CancelTurn": {
        const { native, active } = this.activeTurn(command);
        const result = { type: "Ok" } as const;
        active.title?.cancel();
        if (active.hook) active.hook.abort();
        else await native.cancelTurn(command.turnId, signal);
        this.store.commit(command.sessionId, [], { request, result });
        active.dialogs.close();
        return result;
      }
      default: fail("UnsupportedCommand", `Unsupported command: ${command.type}`);
    }
  }

  private dialogs(sessionId: string, approval = false) {
    let session = this.store.session(sessionId);
    while (session.parentSessionId) session = this.store.session(session.parentSessionId);
    const live = this.runs.live.get(session.id);
    if (live && approval) requireCapability(live.runtime, "permissionRequest", live.native);
    const dialogs = live?.backgroundDialogs?.get(sessionId) ?? live?.active?.dialogs;
    if (!dialogs) fail("NotPending", "No pending request");
    this.checkExecution(session);
    return dialogs;
  }

  private isSuperAgent(session: Session) {
    if (session.topicOf || session.readOnly) return false;
    if (this.plugins.coordinates(session.plugins)) return true;
    try {
      return this.runs.superAgent(session);
    } catch {
      return false;
    }
  }

  /** 永久删除 Domo：停止本机进行中工作、原子删库并清理专属目录与内置插件数据。 */
  private async deleteSession(request: Request, { sessionId }: DeleteSession): Promise<SessionDeleted> {
    const target = this.store.session(sessionId);
    if (!this.isSuperAgent(target)) fail("Forbidden", "Only Domo sessions can be deleted");
    const home = dirname(this.runs.config);
    const agentRoot = resolve(home, "agents");
    const scratchPath = this.store.scratchProjects().find(project => project.id === "scratch:" + sessionId)?.path;
    const held = new Set<string>();
    const collectIds = () => this.store.sessionTree(sessionId).map(row => row.id);
    try {
      let ids: string[] = [];
      // 反复停止直到本机待删集合不再新增子会话，确保无残留轮次或后台进程。
      for (let round = 0; round < 4; round++) {
        ids = collectIds();
        const idSet = new Set(ids);
        const newlyHeld = ids.filter(id => !held.has(id));
        if (round > 0 && !newlyHeld.length) break;
        for (const id of newlyHeld) {
          this.opening.get(id)?.abort();
          this.opening.set(id, new AbortController());
          held.add(id);
          this.cancelling.add(id);
          this.store.work.mute(id);
          this.titles.get(id)?.cancel();
          const active = this.runs.live.get(id)?.active;
          if (active) active.mute = true;
        }
        const launches = [...this.launching.values()].filter(({ command }) => {
          const owner = this.store.work.find(command.sessionId, command.delegationId)?.takenOverBy ?? command.sessionId;
          return idSet.has(owner) || idSet.has(command.sessionId);
        });
        for (const launch of launches) launch.controller.abort();
        this.approvals.dropSessions(idSet);

        // 自底向上取消运行中的轮次与对话框，并关闭全部原生进程（含后台命令）。
        await Promise.allSettled([...ids].reverse().map(async id => {
          const live = this.runs.live.get(id);
          if (!live) return;
          const active = live.active;
          if (active) {
            if (active.hook) active.hook.abort();
            else {
              active.cancel ??= live.native.cancelTurn(active.turn.id, this.shutdown.signal);
              await active.cancel.catch(() => {});
            }
            active.dialogs.close();
          }
          if (live.backgroundDialogs) {
            for (const dialogs of new Set(live.backgroundDialogs.values())) dialogs.close();
          }
        }));
        await Promise.allSettled([
          ...launches.map(launch => launch.result),
          ...[...idSet].map(id => this.notifying.get(id)).filter((p): p is Promise<void> => !!p),
        ]);
        await Promise.allSettled(ids.map(async id => {
          const live = this.runs.live.get(id);
          if (!live) return;
          this.runs.live.delete(id);
          await live.native.close().catch(() => this.logger.warn({ sessionId: id }, "Close deleted session run failed"));
        }));
        // 停止后若本机集合无新增，则结束停止阶段。
        if (collectIds().every(id => idSet.has(id))) break;
      }

      const finalIds = collectIds();
      const { result, removedScratchIds } = this.store.deleteSessions(request, finalIds);

      const safeRemove = (path: string, label: string, recursive: boolean) => {
        try {
          rmSync(path, { recursive, force: true });
        } catch (err) {
          this.logger.warn({ err, sessionId, path }, `Remove deleted Domo ${label} failed`);
        }
      };

      // 先清理 Domo 的内置插件私有数据（私有记忆目录与任务账本文件），再按引用情况清理专属工作目录。
      // 三处各自独立容错，确保事务提交后不互相阻断，也不向客户端返回假失败。
      const memoryDir = join(home, "plugin-data", "memory", "agents", hash("sha256", JSON.stringify(sessionId)));
      safeRemove(memoryDir, "memory directory", true);
      const ledgerFile = join(home, "plugin-data", "super-agent", hash("sha256", sessionId) + ".json");
      safeRemove(ledgerFile, "ledger file", false);

      // 仅在确认不再被剩余会话（例如独立分叉对话）引用时删除 Domo 专属目录，绝不触碰任何 git 仓库或 worktree。
      if (removedScratchIds.has("scratch:" + sessionId)) {
        const agentDir = scratchPath && dirname(resolve(scratchPath)) === agentRoot
          ? resolve(scratchPath)
          : join(agentRoot, sessionId);
        if (dirname(agentDir) === agentRoot) {
          safeRemove(agentDir, "agent directory", true);
        }
      }

      return result;
    } finally {
      for (const id of held) {
        this.opening.delete(id);
        this.cancelling.delete(id);
      }
    }
  }

  private checkOrganize(session: Session, { pin, snoozedUntil, group }: UpdateSession) {
    if (pin === "project" && session.projectId.startsWith("scratch:")) fail("InvalidArguments", "This session has no project to be pinned in");
    if ((snoozedUntil != null || group) && (session.topicOf || this.plugins.coordinates(session.plugins))) {
      fail("Forbidden", "Domo sessions and topics cannot be snoozed or grouped");
    }
  }

  /** 给总管的摘要补上短文字，其他会话原样返回。 */
  describe(activity: ActivitySummary): ActivitySummary {
    const { sessionId, status } = activity;
    if (!this.plugins.coordinates(this.store.session(sessionId).plugins)) return activity;
    const waiting = activity.waitingCount ? this.store.waitingItem(sessionId) : undefined;
    const text = this.itemText(sessionId, waiting) || this.itemText(sessionId, this.latestItem(sessionId, status));
    return text ? { ...activity, text } : activity;
  }

  private latestItem(sessionId: string, status: ActivitySummary["status"]) {
    const { store } = this;
    switch (status) {
      // 模型自己说的话比工具调用好懂，后面又调了工具也继续用它。
      case "running": return store.latestItem(sessionId, "agentMessage", true) ?? store.latestItem(sessionId, "tool", true);
      case "failed": return store.latestItem(sessionId, "error", true);
      case undefined: return;
      default: return store.latestItem(sessionId, "agentMessage", false);
    }
  }

  private itemText(sessionId: string, item?: SessionItem) {
    switch (item?.type) {
      case "approval": {
        // 审批没有单独的标题。命令最清楚，没有命令时用说明的第一行。
        const tool = this.store.item(sessionId, item.parentItemId);
        return activityText(tool?.type === "tool" && tool.command || item.prompt.trimStart().split("\n", 1)[0]!, false);
      }
      case "question": return activityText(item.prompt, true);
      case "questionBatch": return activityText(item.questions[0].title, false);
      case "delegation": return activityText(delegatedTitle(item.task), true);
      case "agentMessage": return activityText(item.text, true);
      case "tool": {
        const { command, title, locations: [file] } = item;
        // 有些 harness 的标题已经带文件名，不再重复路径。
        return activityText(command || (file && !title.includes(basename(file.path)) ? `${title} ${file.path}` : title), false);
      }
      case "error": return activityText(item.message, false);
      default: return "";
    }
  }

  private activeTurn({ sessionId, turnId }: SteerTurn | CancelTurn) {
    const live = this.runs.live.get(sessionId);
    if (!live?.active || live.active.turn.id !== turnId) fail("TurnNotActive", "Turn is not active");
    return { ...live, live, active: live.active };
  }

  private async steer(command: SteerTurn, signal: AbortSignal, { request, sender, persist, handing, refused, batch }: SteerOptions) {
    const { sessionId, turnId, references, remoteReferences, resourceReferences } = command;
    const { live, native, runtime, active } = this.activeTurn(command);
    const result = { type: "Ok" } as const;
    const session = this.store.session(sessionId);
    this.checkExecution(session);
    if (active.hook) fail("TurnBusy", "Waiting for a plugin");
    requireCapability(runtime, "steer", native);
    const mentions = this.mentions(command);
    // 运行中不能更换工具清单。两类工具都没有时在送达前拒绝，客户端会排到下一轮。
    const byTools = this.runs.available(session, live) !== "off";
    if (mentions && !live.references && !byTools) fail("TurnBusy", "This turn cannot read mentioned sessions. Send it as the next turn");
    const { partners, details } = this.partnerMentions(command);
    if (partners && live.tools === "unavailable") {
      throw new RequestError({ type: "UnsupportedCapability", runtimeId: runtime.id, capability: "sessionMcp" });
    }
    if (partners && live.tools === "off") fail("TurnBusy", "This turn cannot delegate to partners. Send it as the next turn");
    if (resourceReferences?.some(r => r.source) && !live.pluginTools.includes(workbench)) {
      fail("TurnBusy", "This turn lacks the required workbench tools. Send it as the next turn");
    }
    const attachments = this.attached(sessionId, command.attachments);
    const input = sender ? this.incoming(session, live, sender, command.text) : this.commands.expand(command.text);
    const text = this.modelInput(input, attachments, sender ? undefined : this.ledgerNote(session, input, attachments),
      mentions && this.referencesEvent(session, live, mentions.sessions), this.resourcesEvent(command, live),
      partners && tenonEvent("partners", details, { reminder: "The user mentioned these partners in this message. " + partnerPrompt }));
    const images = this.images(live, attachments);
    if (resourceReferences?.some(r => r.source && r.kind === "note")) {
      await recordRemoteUses(this, session, command, signal);
      this.activeTurn(command);
    }
    // 模型可能在送达确认之前就来读取，先计入本轮。明确没送达时撤回。
    const { turn } = active;
    if (references) turn.references = [...turn.references ?? [], ...references] as typeof references;
    if (remoteReferences) turn.remoteReferences = [...turn.remoteReferences ?? [], ...remoteReferences] as typeof remoteReferences;
    if (partners) live.partners = [...live.partners, ...partners.map(p => p.id)];
    if (request) this.store.steering(request, true);
    handing?.();
    try {
      if (!sender && !command.answers && command.skipQuestions?.length) {
        await active.dialogs.steer(sessionId, command.skipQuestions, text,
          (input, queued) => native.steerTurn!(turnId, input, signal, images, queued));
      } else await native.steerTurn!(turnId, text, signal, images);
      // 原轮可能已经结束，迟到的确认仍属于提交时的那一轮。
      const id = randomUUID();
      const drafts: NewEvent[] = [];
      if (batch) drafts.push({ type: "ItemUpdated", item: batch.item });
      drafts.push({ type: "ItemAdded", item: { type: "userMessage", id, turnId,
        ...(sender && { origin: { kind: "session", ...sender } }),
        status: "completed", text: command.text, ...(references && { references }), ...(remoteReferences && { remoteReferences }),
        ...(mentions?.titles && { referenceTitles: mentions.titles }),
        ...(resourceReferences && { resourceReferences }), ...(partners && { partners }),
        ...(batch?.answersTo && { answersTo: batch.answersTo }), ...(attachments && { attachments }) } });
      if (request && !sender) drafts.push(...this.store.unsnooze(sessionId));
      let notes: NoteSummary[] = [];
      this.store.commitBatch([{ sessionId, drafts }], request && { request, result }, () => {
        if (!sender && resourceReferences) notes = this.notes.used(session, resourceReferences);
        if (request) this.store.steering(request, false);
        if (sender) this.store.work.markAgent(sessionId, id);
        persist?.();
      });
      for (const note of notes) this.notes.notify(note);
      return result;
    } catch (error) {
      const handled = error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "SteerHandled";
      if (handled || notDelivered(error)) {
        // 其他插话可能已经送达，每个引用只撤掉本次增加的一份。
        for (const id of references ?? []) turn.references!.splice(turn.references!.lastIndexOf(id), 1);
        for (const ref of remoteReferences ?? []) turn.remoteReferences!.splice(turn.remoteReferences!.indexOf(ref), 1);
        if (!turn.references?.length) delete turn.references;
        if (!turn.remoteReferences?.length) delete turn.remoteReferences;
        // 扩展已消费输入，仍需阻止客户端自动重发。
        if (!handled) {
          if (request) this.store.steering(request, false);
          refused?.();
          throw error;
        }
      }
      fail("SteerUnconfirmed", "Input delivery not confirmed");
    } finally {
      if (partners) live.partners = this.store.work.mentionedPartners(sessionId);
    }
  }

  private async create(request: Request, command: CreateSession, signal: AbortSignal) {
    const { runtimeId, title, canDelegate = true, delegationTools = true } = command;
    const superAgent = this.plugins.coordinates(command.plugins);
    if (command.worktree && (superAgent || !command.projectId)) {
      fail("InvalidArguments", "A worktree requires a regular project session");
    }
    if (superAgent && command.projectId !== undefined) {
      fail("InvalidArguments", "A Domo works in its own directory. Omit projectId and list its projects in projectIds");
    }
    if (command.plugins) this.plugins.validate(command.plugins);
    const bindings = command.plugins && await resolveBindings(this.remote?.peers, command.plugins);
    const id = randomUUID();
    const scratch = command.projectId === undefined
      ? createScratch(this.runs.config, id, this.deviceId, superAgent ? "agents" : "scratch") : undefined;
    const projectId = command.projectId ?? scratch!.id;
    const plugins = bindings && this.plugins.withProjects(bindings, projectId);
    const session: Session = {
      // Domo 不自动命名，没给名字时叫“Domo”。
      type: "Session", id, projectId, runtimeId, title: title ?? (superAgent ? "Domo" : undefined), titleSource: title ? "user" : undefined,
      remote: command.remote, ...(plugins && { plugins }),
      kind: "main", readOnly: false, canDelegate, unattended: command.unattended ?? false, config: command.config ?? {},
    };
    const worktree = command.worktree && await createSessionWorktree(this.store, this.runs.projects(), projectId,
      workspaceRoot(this.runs.config), command.worktree);
    if (worktree) session.workspaceId = worktree.record.id;
    let live: LiveRun | undefined;
    try {
      live = await this.runs.open(session, signal, { project: scratch, preference: delegationTools });
      checkCancelled(signal);
      this.store.commitBatch([{ sessionId: session.id, drafts: [
        { type: "SessionCreated", session }, { type: "RunStarted", run: live.run },
      ] }], { request, result: session }, () => {
        if (scratch) this.store.saveScratch(scratch);
        this.store.work.setTools(session.id, delegationTools);
      });
    } catch (error) {
      try { await live?.native.close(); } finally { await worktree?.rollback(); }
      throw error;
    }
    this.runs.live.set(session.id, live);
    this.sessionBound(session);
    return session;
  }

  private async exclusive<T>(id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>, code = "TurnBusy") {
    if (this.runs.live.get(id)?.active || this.opening.has(id) || this.cancelling.has(id)) {
      fail(code, "Session is busy");
    }
    const controller = new AbortController();
    this.opening.set(id, controller);
    try {
      return await work(AbortSignal.any([signal, controller.signal]));
    } finally {
      this.opening.delete(id);
      this.notify(id);
    }
  }

  private checkExecution(session: Session, live = this.runs.live.get(session.id), configuring = false) {
    if (!session.delegatedFrom && !session.forkedFrom) return;
    const { inbound } = this.links.ancestry(session, this.deviceId);
    if (session.remote && inbound) fail("PermissionDenied", "Cannot forward a remote delegation");
    if (!inbound) return;
    const runtime = this.registry.get(session.runtimeId).runtime;
    authorizeInbound(this.remote!.peers.lan, inbound, permission(runtime, session.config, configuring ? undefined : live?.native));
  }

  private waiting(sessionId: string) {
    return this.approvals.waiting(sessionId) || this.store.work.hasPendingWork(sessionId) || !!this.runs.live.get(sessionId)?.native.background;
  }

  private contextStatus(session: Session) {
    return contextStatus(this.runs, session, this.waiting(session.id));
  }

  // 须在 exclusive 内调用，此时没有进行中的轮次。失败时旧的原生会话继续使用。
  private async refresh(command: RefreshContext, trigger: "manual" | "auto", signal: AbortSignal, request?: Request) {
    const session = this.store.session(command.sessionId);
    if (!this.runs.scope(session).coordinator) fail("Forbidden", "Only Domo sessions can refresh context");
    if (this.waiting(session.id)) fail("SessionBusy", "Waiting for an approval or a native subtask");
    const context = await collectContext(this.runs, session, trigger, signal);
    try {
      return await this.change(command, signal, request, context);
    } catch (error) {
      checkCancelled(signal);
      const reason = (error instanceof RequestError ? error.message : "Runtime start failed").slice(0, 512);
      this.store.commit(session.id, [{ type: "ItemAdded", item: { type: "contextRefresh", id: randomUUID(), status: "failed",
        trigger, sections: [], estimatedTokens: 0, reason } }]);
      if (isNotLoggedIn(error)) throw error;
      fail("ContextRefreshFailed", reason);
    }
  }

  private async change(command: Handoff | RefreshContext | SetDelegationTools | SetSessionPlugins, signal: AbortSignal, request?: Request,
    context?: Partial<NewContext>, turn?: TurnTools) {
    const session = this.store.session(command.sessionId);
    if (command.type === "SetSessionPlugins") {
      if (this.plugins.coordinates(command.plugins) && !this.runs.superAgent(session)) {
        fail("Forbidden", "Create a new Domo instead. This session was not created as one");
      }
      this.plugins.validate(command.plugins, session.projectId);
      command = { ...command, plugins: this.plugins.withProjects(
        await resolveBindings(this.remote?.peers, command.plugins, session), session.projectId) };
    }
    const { result, replaced } = await changeRun(this.runs, this.links, session, command, signal, request, context, turn);
    this.approvals.recheck();
    if (result.type === "Session" && (command.type === "SetSessionPlugins" || result.remote)) {
      const topics = this.plugins.coordinates(result.plugins)
        ? this.store.listSessions(undefined, true).filter(topic => topic.topicOf === result.id) : [];
      this.sessionBound(result, undefined, topics);
      if (command.type === "SetSessionPlugins" && session.plugins?.some(p => p.projectIds)) this.cancelOutside(result, this.runs.scope(session).remoteProjects);
    }
    if (replaced) await replaced.native.close().catch(() => this.logger.warn({ sessionId: session.id }, "Close old run failed"));
    return result;
  }

  // 负责范围缩小后，撤回发往范围外项目、还在等授权的委派。
  private cancelOutside(session: Session, before: ManagedRemoteProject[] = []) {
    const { projectIds, remoteProjects } = this.runs.scope(session);
    const kept = new Set(remoteProjects.map(remoteProjectId));
    const removed = new Set(before.map(remoteProjectId).filter(id => !kept.has(id)));
    for (const edge of this.store.work.children(session.id)) {
      if (!edge.permissionRequest || edge.permissionRequest.decision || edge.state !== "queued") continue;
      const job = this.store.work.command(edge.parentSessionId, edge.id).command;
      if (edge.targetPeerId && !job.sourceProjectId && job.projectId) {
        const id = remoteProjectId({ peerId: edge.targetPeerId, projectId: job.projectId });
        if (removed.has(id)) this.cancelPending(edge);
        if (removed.has(id) || kept.has(id)) continue;
      }
      const projectId = edge.targetPeerId ? job.sourceProjectId ?? session.projectId : edge.projectId;
      if (projectId !== session.projectId && !projectIds.includes(projectId)) this.cancelPending(edge);
    }
  }

  // 已移除项目的会话仍在库里，重新添加后再列出。
  private usageRequests(command: ListUsageRequests) {
    const projects = this.runs.projects().filter(p => p.kind !== "scratch");
    return this.store.usageRequests(command, new Map(projects.map(p => [p.id, p.path])));
  }

  private sessions({ projectId, includeArchived }: ListSessions) {
    const projects = new Set(this.runs.projects().map(project => project.id));
    return sessionList(this.store.listSessions(projectId, includeArchived).filter(session => projects.has(session.projectId)));
  }

  private prepareDirectory(path: string) {
    if (!isAbsolute(path)) fail("InvalidArguments", "Project path must be absolute");
    try { return prepareProject(this.runs.config, path, this.deviceId); }
    catch (error) { fail("InvalidArguments", (error as Error).message); }
  }

  private projectSettings({ icon, avatar, avatarSource, pluginIds }: ProjectSettings) {
    if (icon && avatar || avatarSource && (icon || avatar)) fail("InvalidArguments", "Choose only one avatar source");
    const plugins = pluginIds?.map(pluginId => ({ pluginId })) ?? [];
    if (this.plugins.coordinates(plugins)) fail("InvalidPlugin", "Coordinators cannot apply to a project");
    this.plugins.validate(plugins);
    const image = avatar?.type === "image" ? decodeAvatar(avatar.data) : undefined;
    const value: ProjectAvatar | undefined = avatar?.type === "text" ? { type: "text", text: avatarText(avatar.text) }
      : image ? { type: "image", id: image.id } : undefined;
    return { avatar: value, image };
  }

  private async avatarOptions(project: Project, source: string) {
    if (source === "initials") return [];
    const candidates = await this.projectIcons.candidates(project.path, this.shutdown.signal, source);
    if (source !== "auto" && !candidates.some(option => option.source === source)) fail("InvalidArguments", "Unknown avatar source");
    return candidates;
  }

  async addProject(path: string, settings?: ProjectSettings, signal = this.shutdown.signal) {
    const first = this.prepareDirectory(path);
    if (!first.save) return withRepositoryKey(this.projectIcons.apply({ ...first.project, repository: repository(first.project.path) }));
    const { avatar, image } = this.projectSettings(settings ?? {});
    const candidates = settings && !settings.avatar && !settings.icon ?
      await this.avatarOptions(first.project, settings.avatarSource ?? "auto") : undefined;
    checkCancelled(signal);
    // 识别期间可能有另一个客户端添加项目或改了配置。写入前按实际路径重新去重。
    const pending = candidates ? this.prepareDirectory(first.project.path) : first;
    const project = pending.save?.(settings, avatar) ?? pending.project;
    if (pending.save) {
      if (image) this.store.projectAvatars.save(project.id, image);
      this.store.lists.emit("changed", "projects");
      this.store.lists.emit("changed", "sessions");
    }
    return withRepositoryKey(this.projectIcons.apply({ ...project, repository: repository(project.path) }, candidates));
  }

  // 先发列表，头像变化后再通知。只在有用户订阅项目时定期检查，断开后停止。
  watchProjectIcons() {
    this.iconSubscribers++;
    this.iconRefresh ??= setInterval(() => this.refreshIcons(), 60_000).unref();
    return () => {
      if (--this.iconSubscribers) return;
      clearInterval(this.iconRefresh);
      this.iconRefresh = undefined;
    };
  }

  async listProjects(icons = true) {
    const projects = projectList(this.runs.projects());
    if (icons) this.refreshIcons(projects);
    await Promise.all(projects.map(withRepositoryKey));
    return { type: "ListProjectsResult" as const, projects: icons ? projects.map(p => this.projectIcons.apply(p)) : projects };
  }

  private refreshIcons(projects?: Project[]) {
    if (this.scanningIcons) return;
    this.scanningIcons = true;
    const scan = async () => {
      const found = new Map<string, ProjectAvatarCandidate[]>();
      for (const project of projects ?? this.runs.projects()) {
        if (this.shutdown.signal.aborted) return;
        if (project.kind === "scratch" || project.avatar || project.icon || project.avatarSource === "initials") continue;
        found.set(project.id, await this.projectIcons.candidates(project.path, this.shutdown.signal, project.avatarSource));
      }
      if (this.shutdown.signal.aborted) return;
      let changed = false;
      for (const project of this.runs.projects()) {
        const candidates = found.get(project.id);
        if (!candidates) continue;
        const before = this.projectIcons.version(project.id);
        this.projectIcons.apply(project, candidates);
        if (before !== this.projectIcons.version(project.id)) changed = true;
      }
      if (changed) this.store.lists.emit("changed", "projects");
    };
    void scan().catch(err => this.logger.warn({ err }, "Cannot refresh project icons")).finally(() => { this.scanningIcons = false; });
  }

  async removeProject(projectId: string): Promise<ProjectRemoved> {
    const sessions = this.store.listSessions(undefined, true);
    const own = sessions.filter(session => session.projectId === projectId);
    const active = own.find(({ id, parentSessionId }) => !parentSessionId &&
      (this.opening.has(id) || this.runs.live.get(id)?.native.background || this.store.busy(id)));
    if (active) fail("SessionBusy", "A task in this project is still active: " + (active.title ?? active.id), active.id);
    removeProject(this.runs.config, projectId, this.deviceId);
    this.store.projectAvatars.save(projectId);
    this.projectIcons.forget(projectId);
    const superAgentIds = [];
    for (const session of sessions) {
      if (!session.plugins?.some(p => p.projectIds?.includes(projectId))) continue;
      for (const binding of session.plugins) {
        const [first = session.projectId, ...rest] = binding.projectIds?.filter(id => id !== projectId) ?? [];
        if (binding.projectIds) binding.projectIds = [first, ...rest];
      }
      this.store.commit(session.id, [{ type: "SessionUpdated", session }]);
      this.cancelOutside(session);
      superAgentIds.push(session.id);
    }
    for (const list of ["projects", "sessions"] as const) this.store.lists.emit("changed", list);
    await this.release(own.map(session => session.id));
    return { type: "ProjectRemoved", superAgentIds };
  }

  private archiveTargets(sessionId: string, stopBackground = false) {
    const stoppable = [...this.runs.live].filter(([, { native }]) =>
      native.background && native.stoppableBackground).map(([id]) => id);
    const tree = this.store.sessionTree(sessionId, stoppable);
    if (tree.some(({ id, busy }) => busy || this.opening.has(id))) fail("SessionBusy", "Session or a descendant is still active");
    const targets = tree.map(row => row.id);
    const background = targets.find(id => this.runs.live.get(id)?.native.background);
    if (background && !stopBackground) fail("BackgroundRunning", "Native background work is still running", background);
    return targets;
  }

  // 归档或移除项目后不再需要空闲的原生进程，下一条消息按原生 ID 续接。
  private async release(ids: (string | undefined)[]) {
    await Promise.all(ids.map(async id => {
      const live = id && this.runs.live.get(id);
      if (!live || live.active || this.opening.has(id)) return;
      this.runs.live.delete(id);
      this.store.commit(id, [{ type: "RunEnded", runId: live.run.id, status: "completed" }]);
      await live.native.close().catch(() => this.logger.warn({ sessionId: id }, "Close old run failed"));
    }));
  }

  pendingDelegation(sessionId: string, delegationId: string) {
    return this.launching.get(JSON.stringify([sessionId, delegationId]))?.command;
  }

  private async decideDelegation(request: Request, { sessionId, delegationId, decision }: DecideDelegation) {
    const { work } = this.store;
    const item = work.get(sessionId, delegationId);
    const ask = item.delegation.permissionRequest;
    if (!ask || ask.decision || item.delegation.state !== "queued") fail("NotPending", "No pending delegation authorization");
    const { command } = work.command(sessionId, delegationId);
    const next = transition(item, decision === "deny" ? "cancelled" : "queued", {
      permissionRequest: { ...ask, decision },
    });
    if (decision === "deny") next.reason = "User declined delegation";
    // 在任何异步打开之前领取这张卡。后续同意、拒绝或重试都不能再开一个会话。
    this.store.commit(sessionId, [update(next)], { request, result: next.delegation });
    this.links.treeChanged(sessionId);
    if (decision === "deny") {
      this.links.reportUnstarted(next);
      this.notify(next.takenOverBy ?? sessionId);
      return next.delegation;
    }
    try {
      return await this.delegate(command, this.shutdown.signal, next);
    } catch (error) {
      let failed = work.get(sessionId, delegationId);
      if (failed.delegation.state === "queued") {
        failed = { ...transition(failed, "failed"), reason: error instanceof RequestError ? error.message : "Delegation failed" };
        this.store.commit(sessionId, [update(failed)]);
      }
      this.links.reportUnstarted(failed);
      this.notify(failed.takenOverBy ?? sessionId);
      throw error;
    }
  }

  private async delegate(command: Delegate, signal: AbortSignal, prior?: DelegationItem) {
    const { sessionId, delegationId } = command;
    const parent = this.store.session(sessionId);
    if (parent.readOnly) fail("ReadOnlySession", "Native subagent sessions are read-only");
    if (this.store.work.inherited(sessionId, delegationId)) {
      fail("DelegationConflict", "Delegation ID reserved by a handed-off task. Choose a different ID");
    }
    const existing = this.store.work.find(sessionId, delegationId, command);
    if (existing && !prior) return existing.delegation;
    const key = JSON.stringify([sessionId, delegationId]);
    const pending = this.launching.get(key);
    if (pending) {
      checkRequest(pending.command, command);
      return pending.result;
    }
    if (this.cancelling.has(sessionId) || this.runs.live.get(sessionId)?.active?.cancel) {
      fail("SessionBusy", "Session is cancelling");
    }
    const controller = new AbortController();
    const result = this.launch(parent, command, AbortSignal.any([signal, controller.signal]), prior);
    this.launching.set(key, { controller, command, result });
    try {
      return await result;
    } finally {
      this.launching.delete(key);
      this.groups.release(key);
    }
  }

  private partner({ partnerId, targetRuntimeId }: Delegate) {
    if (partnerId === undefined) return;
    const partner = readPartners(this.runs.config).find(p => p.id === partnerId) ?? fail("NotFound", "Unknown partner");
    if (partner.runtimeId !== targetRuntimeId) fail("InvalidArguments", "This partner uses another agent");
    return partner;
  }

  private async launch(parent: Session, request: Delegate, signal: AbortSignal, prior?: DelegationItem) {
    // 用户授权后沿用派出时的搭档，之后修改或删除都不影响。
    const partner = prior ? this.store.work.command(request.sessionId, request.delegationId).partner : this.partner(request);
    const command = partner ? { ...request, config: partnerConfig(partner, request.config) } : request;
    const { targetRuntimeId, targetDeviceId, task } = command;
    if (!parent.canDelegate && !prior) this.runs.requirePartner(parent, request);
    const { path, inbound } = this.links.checkPath(parent, this.deviceId, true);
    const remote = remoteIntent(command, this.deviceId);
    if (remote && inbound) fail("PermissionDenied", "Cannot forward a remote delegation");
    if (command.sourceProjectId && (!remote || !this.runs.scope(parent).projectIds.includes(command.sourceProjectId))) {
      fail("PermissionDenied", "Invalid remote source project");
    }
    if (!remote && command.projectId && (parent.topicOf || parent.plugins?.some(p => p.projectIds)) &&
        !this.runs.scope(parent).projectIds.includes(command.projectId)) {
      fail("PermissionDenied", "Project outside coordinator scope");
    }
    const origin = this.runs.live.get(parent.id);
    const turnId = prior ? prior.turnId : origin?.active?.turn.id;
    if (remote) {
      if (!this.remote) fail("TargetOffline", "Peer is not connected");
      return this.remote.launch(parent, command, path, signal, turnId, prior);
    }
    const project = this.runs.projects().find(p => p.id === (command.projectId ?? parent.projectId));
    if (!project) {
      fail("NotFound", "Unknown target project");
    }
    const target = await this.registry.discover(targetRuntimeId);
    if (targetDeviceId && targetDeviceId !== target.deviceId) fail("TargetOffline", "Target device is not available");
    checkCancelled(signal);
    const checkChild = (config: Session["config"], live?: LiveRun) => {
      if (!inbound) return;
      authorizeInbound(this.remote!.peers.lan, inbound, permission(target, config, live?.native));
    };
    if (inbound) {
      this.checkExecution(parent);
      checkChild(resolveDelegate(command, parent, target).config);
    }
    const grouping = await this.groups.assign(command, parent, { projectId: command.projectId ?? parent.projectId }, prior);
    const current = this.store.session(parent.id);
    const source = this.runs.live.get(parent.id);
    const sourceRuntime = source?.runtime ?? await this.runs.discover(current, signal);
    checkCancelled(signal);
    const parentMode = permission(sourceRuntime, current.config, source?.native);
    const { config } = resolveDelegate(command, current, target);
    requireConfig(target, config);
    const mode = permission(target, config);
    // 用户 @ 的搭档是用户自己的选择，不再问一次。
    const mentioned = !!partner && this.runs.mentioned(current).some(p => p.id === partner.id);
    const gated = !!prior || this.runs.asks(current) && !mentioned;
    const ask = gated ? this.links.permissionRequest(parent.id, parentMode, target, mode, prior) : undefined;
    const { item, child } = this.links.queue(command, current, target, path, turnId, ask, prior, grouping, partner && { request, partner });
    if (ask && !ask.decision) return item.delegation;
    if (item.notification !== "none" && this.runs.scope(current).coordinator) child.delegatedFrom!.submitResult = true;
    let pending = item;
    let live: LiveRun | undefined;
    let created: WorkspaceRecord | undefined;
    const root = workspaceRoot(this.runs.config);
    try {
      if (command.worktree) {
        const inherited = child.workspaceId ? this.store.getWorkspace(child.workspaceId) : undefined;
        if (child.workspaceId && !inherited) fail("WorkspaceUnavailable", "Parent workspace is unavailable");
        created = await createWorkspace(this.store, project, undefined, root, inherited);
        child.workspaceId = created.id;
        checkCancelled(signal);
      }
      const workspace = child.workspaceId && this.store.getWorkspace(child.workspaceId);
      if (workspace) {
        pending = transition(pending, pending.delegation.state, { workspace: workspaceInfo(workspace) });
        checkCard(pending);
      }
      live = await openDelegated(this.runs, child, target, command, signal);
      checkCancelled(signal);
      checkChild(child.config, live);
      const actual = permission(target, child.config, live.native);
      if (gated && higherPermission(ask?.requestedMode ?? parentMode, actual)) {
        fail("PermissionDenied", "Runtime opened with higher permissions than authorized");
      }
      const accepted = transition(pending, "accepted", {
        childSessionId: child.id, permissionMode: actual,
      });
      const running = transition(accepted, "running");
      this.startChild(child, live, task, { sessionId: parent.id, drafts: [update(accepted), update(running)] });
      return running.delegation;
    } catch (error) {
      const stopped = signal.aborted;
      const reason = stopped ? "Delegation cancelled before start" : error instanceof RequestError ? error.message : "Runtime start failed";
      const failed = { ...transition(pending, stopped ? "cancelled" : "failed"), reason: reason.slice(0, 256) };
      this.store.commit(parent.id, [update(failed)]);
      this.links.treeChanged(parent.id);
      await live?.native.close();
      if (created) await removeWorkspace(created, root);
      if (stopped) return failed.delegation;
      throw error;
    }
  }

  private startChild(child: Session, live: LiveRun, task: string, parent?: { sessionId: string; drafts: NewEvent[] }) {
    const turn = this.turn(live.run, task, child.config);
    const itemId = randomUUID();
    const { sessionId, peerId } = child.delegatedFrom!;
    const record = child.workspaceId && this.store.getWorkspace(child.workspaceId);
    const workspace = record ? workspaceInfo(record) : undefined;
    const plugins = this.plugins.enabled(child).map(p => p.manifest);
    this.store.commitBatch([
      { sessionId: child.id, drafts: [{ type: "SessionCreated", session: child }, { type: "RunStarted", run: live.run },
        ...startTurn(turn, undefined, itemId)] },
      ...(parent ? [parent] : []),
    ], undefined, () => {
      this.store.work.markAgent(child.id, itemId);
      if (plugins.some(p => p.contributes.turnHooks?.includes("starting"))) this.store.work.markUnsent(turn.id);
      if (parent) this.links.treeChanged(parent.sessionId, child.id);
      if (child.delegatedFrom?.peerId) this.store.remote.change(child.id, {
        state: "running", permissionMode: permission(live.runtime, child.config, live.native), workspace,
      });
    });
    this.begin(live, { ...turn, text: this.incoming(child, live, { sessionId, remote: !!peerId }, task, "task", workspace) }, plugins);
  }

  private turn(run: Run, text: string, config: Session["config"]): Turn {
    return { type: "Turn", id: randomUUID(), runId: run.id, text, config, status: "running" };
  }

  async reference(live: LiveRun, command: ReadReference, signal: AbortSignal) {
    const { sessionId } = command;
    const active = live.active!;
    const remote = !active.turn.references?.includes(sessionId) &&
      active.turn.remoteReferences?.find(ref => ref.sessionId === sessionId);
    if (remote) {
      const { peerId } = this.resources!.sessionPeer(remote.peerId);
      return this.resources!.call(peerId, { type: "ReadPeerSession", sessionId, cursor: command.cursor }, signal);
    }
    // 游标只属于这次引用，分页回读主线原文，不包含工具输入、审批或隐藏推理。
    return readReference(this.store.work, sessionId, active.turn.id, command.cursor);
  }

  private steerable(live: LiveRun) {
    return live.runtime.capabilities.steer && live.native.capabilities?.steer !== false && !!live.native.steerTurn;
  }

  /** 给另一个会话发消息：空闲时开新一轮，忙时插话，插不进去就等它这一轮结束再送。 */
  private async message(request: Request, from: string, { sessionId, text }: SendSessionMessage, signal: AbortSignal) {
    const result = { type: "Ok" } as const;
    const sender = { sessionId: from };
    const session = this.store.session(sessionId);
    const live = this.runs.live.get(sessionId);
    const active = live?.active;
    try {
      if (!active) {
        await this.send({ type: "SendTurn", sessionId, text }, signal, { request, sender });
        return result;
      }
      // 停在审批或提问上时不插话，免得被当成用户的回答。没有回信工具的，下一轮换上工具再收。
      const answerable = this.links.relation(session, sender) === "parent" || this.runs.canMessage(session, live);
      if (this.steerable(live) && !active.hook && !active.cancel && !active.dialogs.blocked && answerable) {
        return await this.steer({ type: "SteerTurn", sessionId, turnId: active.turn.id, text }, signal, { request, sender });
      }
    } catch (error) {
      if (!notDelivered(error) && !(error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "TurnBusy")) throw error;
    }
    this.store.commitBatch([], { request, result }, () => this.store.work.addLetter(sessionId, from, text));
    this.notify(sessionId);
    return result;
  }

  /** 给 Domo 主对话记账的插件。 */
  private ledger(session: Session) {
    return session.topicOf ? undefined : this.runs.toolPlugins(session).find(({ manifest: { contributes } }) =>
      contributes.coordinator && contributes.session?.tools?.some(tool => tool.name === "task"))?.manifest.id;
  }

  /** 用户给 Domo 的每条消息都附上，插话也一样，结束后再核对有没有漏记。插话直接交给模型，不经过轮次开头。 */
  private ledgerNote(session: Session, text: string, attachments?: Attachment[]) {
    if (isCommand(text) || !this.ledger(session)) return;
    this.ledgerCheck.said(session.id, this.store.attachments.describe(text, attachments));
    return tenonEvent("ledger", "If this message adds, changes or drops a request, update the task ledger first.");
  }

  /** 给模型看的来信，写明是谁发的、该怎么处理。 */
  private incoming(session: Session, live: LiveRun, sender: Sender, text: string,
    kind: Parameters<typeof agentEvent>[0] = "message", workspace?: DelegationWorkspace) {
    return agentEvent(kind, { ...sender, title: sender.remote ? undefined : this.store.session(sender.sessionId).title, workspace,
      relation: this.links.relation(session, sender), silent: this.links.silent(session), canReply: this.runs.canMessage(session, live) }, text);
  }

  private resourcesEvent({ resourceReferences }: SendTurn | SteerTurn, live: LiveRun, started?: TodoSummary) {
    if (!resourceReferences) return;
    const tools = live.pluginTools.some(m => m.id === workbench.id);
    const hints = new Set<string>();
    const resources = resourceReferences.map(ref => {
      if (ref.pluginId !== workbench.id) return ref;
      const { pluginId, kind, id, title, source } = ref;
      const target = source && { computer: source.deviceId, computerName: source.name };
      if (target) hints.add("Pass computer as shown.");
      if (kind === "artifact") {
        if (tools) hints.add("Use read_artifact as needed.");
        return { pluginId, kind, ...target, artifactId: id, title };
      }
      if (kind === "note") {
        if (tools) hints.add("Use read_note as needed.");
        return { pluginId, kind, ...target, noteId: id, title };
      }
      if (kind === "todo" && ref.start && started) {
        hints.add("Work on this todo now. When actually done, mark it completed with update_todo.");
        return { pluginId, kind, ...target, todoId: id, title: started.title, description: started.description, note: started.note, start: true };
      }
      if (kind === "todo" && tools) hints.add("Use list_todos with todoId for details as needed.");
      return { pluginId, kind, ...target, id, title };
    });
    return tenonEvent("resources", JSON.stringify(resources), {
      reminder: ["The user mentioned these resources.", ...hints].join(" "),
    });
  }

  private referencesEvent(session: Session, live: LiveRun, mentions: object[]) {
    const reminder = `The user mentioned these sessions. Read them with ${live.references ? "session_reference" : "read_session"}.`
      + (this.runs.canMessage(session, live) ? " If the user wants you to talk to one, use send_message. Sessions marked readOnly cannot be messaged." : "");
    return tenonEvent("references", JSON.stringify(mentions), { reminder });
  }

  /** 本轮是上级派来的活时，模型的提问交回上级，不弹给用户。 */
  private redirectQuestion(sessionId: string, turnId: string) {
    const session = this.store.session(sessionId);
    const speaker = session.delegatedFrom && this.store.work.speaker(sessionId, turnId);
    if (speaker && this.links.relation(session, speaker) === "parent") return askParent(this.links.silent(session));
  }

  /** 普通输入最后放用户原话。原生斜杠命令必须占据开头，附加信息只能跟在参数后面。 */
  private modelInput(text: string, attachments: Attachment[] | undefined, ...events: (string | undefined)[]) {
    const files = this.store.attachments.describe("", attachments);
    return (isCommand(text) ? [text, files, ...events] : [...events, files, text]).filter(Boolean).join("\n\n");
  }

  private mentions({ sessionId, references, referenceTitles, remoteReferences }: SendTurn | SteerTurn) {
    if (!references && !remoteReferences) return;
    const local = (references ?? []).map(id => {
      if (id === sessionId) fail("InvalidArguments", "Cannot reference this session");
      // 即使传了标题也要按 ID 核对会话。已排队的引用保留选中时的名字。
      const session = this.store.session(id);
      return { id, title: referenceTitles?.[id] ?? session.title };
    });
    const titles = Object.fromEntries(local.flatMap(({ id, title }) => title ? [[id, title]] : []));
    const remote = (remoteReferences ?? []).map(({ peerId, sessionId: id, title }) => ({
      id, title, computer: this.resources?.sessionPeer(peerId).name ?? fail("TargetOffline", "This computer is not connected"), readOnly: true,
    }));
    return { sessions: [...local, ...remote], titles: Object.keys(titles).length ? titles : undefined };
  }

  /** 名字以本机保存的为准，不采用客户端传来的。 */
  private partnerMentions(command: SendTurn | SteerTurn): { partners?: Turn["partners"]; details: string } {
    if (!command.partners) return { details: "" };
    const saved = readPartners(this.runs.config);
    const mentioned = command.partners.map(({ id }) => saved.find(p => p.id === id) ?? fail("NotFound", "Unknown partner"));
    const [first, ...rest] = mentioned.map(({ id, name }) => ({ id, name }));
    // 描述和提示词只随这条消息给模型，不写进消息条目。
    return { partners: [first!, ...rest], details: JSON.stringify(mentioned.map(({ name, description, instructions }) => ({ name, description, instructions }))) };
  }

  // 同一轮可以多次提交，后一次整体覆盖前一次。
  submitResult({ active }: LiveRun, { outcome, summary, openIssues, decision }: SubmitResult) {
    if (!active) fail("TurnNotActive", "No active turn");
    const safe = redacted(this.store, active);
    this.store.work.submitResult(active.turn.id, { submitted: true, outcome, text: safe(summary, 1200),
      ...(openIssues && { openIssues: openIssues.map(text => safe(text, 200)) as ResultSummary["openIssues"] }),
      ...(decision && { decision: safe(decision, 300) }) });
    return { type: "Ok" as const };
  }

  private send(command: SendTurn, signal: AbortSignal, { request, delivery, sender, opener, persist, batch }: SendOptions) {
    const byUser = !delivery && !sender && !opener;
    const receipts = delivery && "notices" in delivery ? delivery : undefined;
    const message = delivery && "messageId" in delivery ? delivery : undefined;
    const pluginId = message?.pluginId;
    const { sessionId, text } = command;
    return this.exclusive(sessionId, signal, async operation => {
      const session = this.store.session(sessionId);
      const mentions = this.mentions(command);
      const { partners, details } = this.partnerMentions(command);
      const added = partners?.map(p => p.id);
      const peer = !!sender && this.links.relation(session, sender) !== "parent";
      const addressed = !!command.references || peer;
      const attachments = this.attached(sessionId, command.attachments);
      let config = command.config ?? session.config;
      if (command.config) this.checkExecution({ ...session, config }, undefined, true);
      if (this.contextStatus(session).autoRefresh) {
        // 失败原因已写入时间线，这条消息仍交给旧的原生会话。
        await this.refresh({ type: "RefreshContext", sessionId }, "auto", operation).catch(() => checkCancelled(operation));
      }
      const tools = this.runs.delegation(session, undefined, added);
      const refs = command.resourceReferences;
      if (refs?.some(ref => !ref.source && ref.pluginId === workbench.id)) this.plugins.requireWorkbench();
      // 先联系对方再打开 Run。原生端打开后马上来取工具，中间不能再等网络。
      const remoteTodo = refs?.some(r => r.source && (r.start || r.kind === "note"))
        ? await recordRemoteUses(this, this.store.session(sessionId), command, operation, attachments?.[0].name) : undefined;
      const turnTools = { references: !!mentions, partners: added, addressed, withWorkbench: refs?.some(r => !!r.source) };
      let current = this.runs.live.get(sessionId);
      if (current && this.runs.outdated(session, current, tools, { ...turnTools, required: !!added })) {
        await this.change({ type: "SetDelegationTools", sessionId, enabled: this.runs.preference(sessionId) }, operation, undefined, undefined, turnTools);
        current = this.runs.live.get(sessionId);
      }
      let live = current;
      let replay = this.runs.replay(sessionId);
      try {
        const events: NewEvent[] = [];
        const itemId = randomUUID();
        if (live && !session.remote && (command.config || Object.keys(config).length)) await this.registry.discover(live.runtime.id);
        if (live && live.native.alive !== false) {
          const { runtime, native } = live;
          const configure = async (next: Session["config"]) => {
            requireConfig(runtime, next, native);
            checkCancelled(operation);
            await native.configure?.(next, operation, session.unattended);
            config = next;
          };
          await configure(concrete(runtime, config)).catch(error => {
            const next = withoutAuto(runtime, config, error);
            if (!next) throw error;
            return configure(next);
          });
        }
        // 只在提交 TurnStarted 之前处理断线。输入一旦交给驱动，哪怕没有回执也不重发。
        if (!live || live.native.alive === false) {
          const previous = this.store.lastRun(sessionId);
          const saved = this.store.work.replay(sessionId);
          // 首次输入前退出的空会话可能还没有原生历史文件。
          const untouched = !this.store.work.hasHistory(sessionId, previous.nativeSessionId) &&
            ((saved?.runId === previous.id && !saved.sent) || current || session.remote ||
              this.registry.get(session.runtimeId).runtime.capabilities.resume);
          if (current) events.push({ type: "RunEnded", runId: previous.id, status: "failed", reason: "Runtime disconnected" });
          // 已发过的也要带到新 Run，只用来继续回读更早的历史，不会重发。
          const context = saved?.runId === previous.id ? saved : undefined;
          const opening = { ...session, config };
          live = await this.runs.open(opening, operation, {
            previous: untouched ? undefined : previous, replay: context, ...turnTools, requireTools: !!added,
          });
          config = opening.config;
          if (context) replay = { ...context, runId: live.run.id };
          events.push({ type: "RunStarted", run: live.run });
        }
        checkCancelled(operation);
        this.checkExecution({ ...session, config }, live);
        const turn = this.turn(live.run, text, config);
        if (command.references) turn.references = command.references;
        if (command.remoteReferences) turn.remoteReferences = command.remoteReferences;
        if (partners) turn.partners = partners;
        if (opener) turn.replyFrom = opener.sessionId;
        if (delivery && "approvalId" in delivery && (!live.approval || !this.approvals.valid(delivery))) {
          fail("NotPending", "Approval wake expired");
        }
        if (pluginId) {
          this.plugins.running(pluginId);
          if (!this.plugins.bound(session, pluginId)) fail("PermissionDenied", "Session outside plugin scope");
          turn.origin = { kind: "plugin", pluginId };
        }
        const start = refs?.find(ref => ref.start);
        const localTodo = start && !start.source ? this.store.workbench.get(start.id) : undefined;
        const todo = localTodo ?? remoteTodo;
        if (refs) turn.resourceReferences = refs.map(ref =>
          ref.start && todo ? { ...ref, title: todo.title } : ref) as Turn["resourceReferences"];
        const latest = this.store.session(sessionId);
        // 分叉的默认标题保留到自动命名完成，首句只触发一次命名。
        const first = byUser && !latest.titleSource && (!latest.title || !!latest.forkedFrom) && !latest.delegatedFrom;
        if (first) {
          latest.title ??= todo?.title ?? promptTitle(text) ?? attachments?.[0].name;
          latest.titleSource = "prompt";
        }
        const snoozed = byUser && latest.snoozedUntil !== undefined;
        if (snoozed) delete latest.snoozedUntil;
        if (config !== session.config || first || snoozed) events.push({ type: "SessionUpdated", session: { ...latest, config } });
        if (receipts || message && !pluginId && !sender) {
          // 未创建子会话时没有子轮次。把结果通知给上级，避免在界面伪造用户输入。
          events.push({ type: "TurnStarted", turn });
        } else {
          if (batch) events.push({ type: "ItemUpdated", item: batch.item });
          const origin: UserMessageItem["origin"] = delivery && "approvalId" in delivery
            ? { kind: "delegation", delegationId: delivery.delegationId }
            : sender && { kind: "session", ...sender };
          events.push(...startTurn(turn, attachments, itemId, batch?.answersTo, origin, mentions?.titles));
        }
        const running = this.delegateRunning(session, permission(live.runtime, config, live.native));
        const plugins = this.plugins.enabled(session).map(p => p.manifest);
        const starting = plugins.some(p => p.contributes.turnHooks?.includes("starting"));
        // 从插话排到下一轮的回答和会话间的消息，重试时仍按原命令返回 Ok。
        const result = request && request.command.type !== "SendTurn" ? { type: "Ok" as const } : turn;
        let notes: NoteSummary[] = [];
        this.store.commitBatch([{ sessionId, drafts: events }, ...running.groups], request && { request, result }, () => {
          running.persist();
          if (localTodo) startTodo(this, localTodo, latest);
          if (byUser && turn.resourceReferences) notes = this.notes.used(latest, turn.resourceReferences, turn.id);
          if (batch) this.store.work.trackQuestions(turn.id, batch.item.id);
          if (starting) this.store.work.markUnsent(turn.id);
          if (replay && live !== current) this.store.work.saveReplay(sessionId, replay);
          if (sender) this.store.work.markAgent(sessionId, itemId);
          persist?.();
        });
        if (localTodo) notifyTodo(this, localTodo);
        for (const note of notes) this.notes.notify(note);
        if (partners) live.partners = this.store.work.mentionedPartners(sessionId);
        const input = opener ? this.incoming(session, live, { sessionId: opener.sessionId }, text, "topic")
          : sender ? this.incoming(session, live, sender, text)
          : byUser ? this.commands.expand(text) : text;
        const prompt = this.modelInput(input, attachments, byUser ? this.ledgerNote(session, input, attachments) : undefined,
          mentions && this.referencesEvent(session, live, mentions.sessions), this.resourcesEvent(command, live, todo),
          partners && tenonEvent("partners", details));
        if (delivery && "approvalId" in delivery) delivery.turnId = turn.id;
        this.begin(live, { ...turn, text: prompt, images: this.images(live, attachments) }, plugins, first ? todo?.title ?? text : undefined,
          peer || byUser, receipts ?? message, opener);
        if (current && live !== current) {
          await current.native.close().catch(() => this.logger.warn({ sessionId }, "Close old run failed"));
        }
        return turn;
      } catch (error) {
        if (live && live !== current) await live.native.close();
        // 消息没有保存，换工具时带上的授权不留下。
        if (partners && current) current.partners = this.store.work.mentionedPartners(sessionId);
        throw error;
      }
    });
  }

  private attached(sessionId: string, ids?: string[]): UserMessageItem["attachments"] {
    if (!ids) return;
    const [first, ...rest] = this.store.attachments.resolve(ids);
    return [first!, ...rest];
  }

  private images({ runtime, native }: LiveRun, attachments?: Attachment[]) {
    if (!(native.capabilities?.imageInput ?? runtime.capabilities.imageInput)) return;
    const images = this.store.attachments.images(attachments);
    return images.length ? images : undefined;
  }

  private begin(live: LiveRun, turn: RuntimeTurn, plugins: PluginManifest[] = [], titleText?: string,
    skipReminder = false, delivery?: ActiveTurn["delivery"], opener?: ActiveTurn["opener"]) {
    const { sessionId } = live.run;
    this.suggestions.clear(sessionId);
    this.runs.live.set(sessionId, live);
    const timeline = new Timeline(this.store, live.run, turn, this.shutdown.signal, this.watching);
    live.native.onBackgroundChange = () => {
      if (this.runs.live.get(sessionId) !== live) return;
      const session = this.store.session(sessionId);
      this.updateBackground(session, live, timeline);
      this.store.commit(sessionId, [{ type: "SessionUpdated", session }]);
    };
    const dialogs = new Dialogs(this.store, timeline, live.runtime, live.native, this.approvals,
      waiting => this.links.waiting(sessionId, waiting), () => this.redirectQuestion(sessionId, turn.id));
    live.continued = undefined;
    const active: ActiveTurn = live.active = { turn, dialogs, timeline, skipReminder, delivery, opener };
    if (titleText !== undefined) {
      const title = active.title = startTitle(this.runs, live, titleText, this.shutdown.signal, this.logger);
      this.titles.set(sessionId, title);
      void title.done.then(() => this.titles.delete(sessionId));
    }
    void this.consume(live, active, plugins).catch(err => {
      active.title?.cancel();
      this.logger.error({ err, sessionId }, "Turn failed");
    });
  }

  private async consume(live: LiveRun, active: ActiveTurn, plugins: PluginManifest[]) {
    const { run, native } = live;
    const { turn, dialogs, timeline } = active;
    const turnId = turn.id;
    const starting = plugins.filter(p => p.contributes.turnHooks?.includes("starting"));
    const ending = plugins.filter(p => p.contributes.turnHooks?.includes("ending"));
    let end: End | undefined;
    if (starting.length) {
      end = await runHooks(this, active, starting);
      if (live.active !== active || this.shutdown.signal.aborted) return;
      if (!end) {
        active.hook = undefined;
        this.store.work.markSent(turnId);
      }
    }
    if (end) active.opener?.settled(false);
    let held = !!end && !!active.delivery;
    if (!end) {
      const known = [...live.instructions.known], replay = this.runs.replay(run.sessionId);
      end = await this.drive(live, active);
      if (live.active !== active) return;
      // 话题已交给驱动后，断线不能证明没收到。只有明确拒收才重新排队。
      const topic = active.delivery && "messageId" in active.delivery && active.delivery.topicItem;
      if (end.status === "failed" && (topic || active.opener ? active.refused : active.broken || native.alive === false) &&
          !active.answered && !active.cancel && !active.mute) {
        this.takeBack(live, active, known, replay);
        active.opener?.settled(false);
        held = !!active.delivery;
      } else if (active.delivery && "messageId" in active.delivery) this.store.work.finishMessage(active.delivery);
    }
    if (end.status !== "completed") active.title?.cancel();
    timeline.close(end.status);
    if (ending.length && !(run.peerId && native.alive === false)) {
      end = await runHooks(this, active, ending, end.status) ?? end;
      if (live.active !== active || this.shutdown.signal.aborted) return;
    }
    end = timeline.redact(end);
    const reminder = this.reminder(live, active, end);
    let parent: string | undefined;
    try {
      parent = this.recordEnd(live, active, end, false, reminder && { turn: reminder, plugins });
    } catch {
      // 驱动的终态也可能不符合协议。只重做落库，不能重复执行结束钩子。
      this.logger.warn({ turnId }, "Invalid turn result");
      end = { type: "TurnEnded", status: "failed", reason: "Runtime stream failed", error: { kind: "transport" } };
      parent = this.recordEnd(live, active, end);
    }
    live.active = undefined;
    this.approvals.finish(turnId);
    dialogs.finish(live);
    if (end.status === "completed") active.title?.complete();
    else active.title?.cancel();
    // 记录里已经开了提醒轮，中间不能有异步间隙。
    if (reminder && end.status === "completed") return this.begin(live, reminder, plugins, undefined, true);
    const session = this.store.session(run.sessionId);
    const ledger = this.ledger(session);
    if (ledger && end.status === "completed" && !native.background) void this.ledgerCheck.check(session, ledger, turnId);
    if (parent) this.notify(parent);
    if (end.status === "failed" || native.alive === false) {
      this.runs.live.delete(run.sessionId);
      await native.close();
    }
    active.resumeReply?.();
    if (native.continued && this.runs.live.get(run.sessionId) === live) void this.follow(live);
    // 没送到的内容等会话下次有动静再送。立刻重试多半再次失败，还会不停开新轮次。
    if (!held) this.notify(run.sessionId);
  }

  // 轮次结束后后台任务有了结果，原生端会自己继续，记为新一轮。
  private async follow(live: LiveRun) {
    const continued = await live.native.continued!();
    if (continued === undefined || live.active) return;
    live.continued = continued;
    this.notify(live.run.sessionId);
  }

  private continueTurn(live: LiveRun, text: string) {
    const { sessionId } = live.run;
    return this.exclusive(sessionId, this.shutdown.signal, async () => {
      const session = this.store.session(sessionId);
      const turn = this.turn(live.run, tenonEvent("background_task", text), session.config);
      const plugins = this.plugins.enabled(session).map(p => p.manifest);
      const { groups, persist } = this.delegateRunning(session, permission(live.runtime, session.config, live.native));
      this.store.commitBatch([{ sessionId, drafts: [{ type: "TurnStarted", turn }] }, ...groups], undefined, persist);
      this.begin(live, { ...turn, continues: true }, plugins);
    });
  }

  // 受托会话又开始一轮时，上级看到的状态也要回到运行中。
  private delegateRunning(session: Session, permissionMode?: ReturnType<typeof permission>) {
    const link = this.links.incoming(session.id);
    return {
      groups: link ? [{ sessionId: link.delegation.parentSessionId, drafts: [
        update({ ...transition(link, "running", { permissionMode }), reason: undefined }),
      ] }] : [],
      persist: () => {
        if (link) this.links.treeChanged(link.delegation.parentSessionId, session.id);
        if (session.delegatedFrom?.peerId) this.store.remote.change(session.id, { state: "running", permissionMode });
      },
    };
  }

  // 输入即将交给原生端。轮前插件失败或重启时走不到这里，回执和提醒仍是待送状态。
  private handOver({ turn, delivery }: ActiveTurn) {
    if (!delivery) return;
    if ("messageId" in delivery) this.store.work.steeringMessage(delivery, true);
    else this.links.acknowledge(delivery.notices, turn.id);
  }

  // Agent 没有任何回应就断开或拒绝了这一轮，按没收到处理。随这一轮附上的说明和整理过的上下文也要重发。
  private takeBack(live: LiveRun, { turn, delivery, opener }: ActiveTurn, known: Instruction[], replay?: Replay) {
    const { run: { sessionId, nativeSessionId }, instructions } = live;
    const { work } = this.store;
    const notices = delivery && "notices" in delivery ? delivery.notices : [];
    this.store.commitBatch(this.links.delivered(notices), undefined, () => {
      for (const notice of notices) work.reopen(notice.parentSessionId, notice, turn.id);
      if (delivery && "messageId" in delivery) work.steeringMessage(delivery, false);
      if (delivery || opener || replay && !replay.sent || work.hasTurnQuestions(turn.id)) work.markUnsent(turn.id);
      if (replay) work.saveReplay(sessionId, replay);
      instructions.known = known;
      work.saveInstructions(sessionId, nativeSessionId, instructions);
    });
  }

  private topicDelivered(sessionId: string, { topicItem }: SessionMessage, turnId: string) {
    const item = topicItem && this.store.item(sessionId, topicItem);
    if (item && item.type === "topicResult") {
      this.store.commit(sessionId, [{ type: "ItemUpdated", item: { ...item, deliveredToTurnId: turnId } }]);
    }
  }

  private async drive(live: LiveRun, active: ActiveTurn): Promise<End> {
    const { native, runtime } = live;
    const { turn, dialogs, timeline } = active;
    try {
      if (native.alive === false) {
        active.refused = true;
        throw new Error("Runtime disconnected");
      }
      this.handOver(active);
      const input = turn.continues ? turn : { ...turn, text: this.runs.withContext(live, turn.text) };
      dialogs.callbacks.backgroundTool = item => timeline.backgroundTool(item);
      dialogs.callbacks.inputAccepted = accepted => {
        if (!accepted) {
          active.refused = active.broken = true;
          return;
        }
        if (active.answered) return;
        active.answered = true;
        active.opener?.settled(true);
        const { delivery } = active;
        if (delivery && "messageId" in delivery && delivery.topicItem) this.topicDelivered(live.run.sessionId, delivery, turn.id);
      };
      for await (const event of native.sendTurn(input, dialogs.callbacks)) {
        if (live.active !== active) break;
        if (event.type === "TurnEnded") {
          if (event.status === "completed") dialogs.callbacks.inputAccepted(true);
          return event;
        }
        // 用量、重试提示和错误都可能先于输入接收，不能据此确认话题或回执。
        const confirm = active.opener || active.delivery && ("notices" in active.delivery || active.delivery.topicItem);
        if (!confirm || event.type !== "UsageUpdated" && !("item" in event && (event.item.type === "error" || event.item.type === "notice"))) {
          dialogs.callbacks.inputAccepted(true);
        }
        if (event.type === "UsageUpdated") requireCapability(runtime, "usageReport", native);
        // Pi 的扩展可能只安装在当前项目，临时目录探测不到。优先采用会话明确确认的子任务能力。
        if (event.type === "ChildStarted" && native.capabilities?.subagents !== true) {
          requireCapability(runtime, "subagents", native);
        }
        timeline.accept(event, (id, completed) => dialogs.closeTool(id, completed));
        if (event.type === "ChildStarted" && native.background) native.onBackgroundChange?.();
        if ((event.type === "ItemAdded" || event.type === "ItemUpdated") && !event.route &&
            event.item.type === "compaction" && event.item.status === "completed") this.runs.compacted(live);
        dialogs.observe(event);
      }
      return { type: "TurnEnded", status: "failed", reason: "Runtime stream ended without a terminal event", error: { kind: "transport" } };
    } catch {
      if (dialogs.callbacks.signal.aborted) return { type: "TurnEnded", status: "cancelled" };
      active.broken = true;
      this.logger.warn({ turnId: turn.id }, "Runtime stream failed");
      return { type: "TurnEnded", status: "failed", reason: "Runtime stream failed", error: { kind: "transport" } };
    }
  }

  // 正常结束却没提交结果时，在同一会话补开一轮。用户直接发起、取消、出错或稍后还会继续的轮次除外。
  private reminder({ submits, run, native }: LiveRun, active: ActiveTurn, { status }: End) {
    const { sessionId } = run;
    const { work } = this.store;
    if (!submits || status !== "completed" || active.skipReminder || active.mute || active.cancel || native.alive === false ||
        this.cancelling.has(sessionId) || this.shutdown.signal.aborted ||
        work.submitted(active.turn.id) || native.background || work.hasBackground(sessionId)) return;
    return this.turn(run, tenonEvent("result", resultReminder), this.store.session(sessionId).config);
  }

  private updateBackground(session: Session, live: LiveRun, timeline: Timeline) {
    const { native } = live;
    session.background = native.background || undefined;
    const tasks = session.background && native.backgroundTasks || [];
    const owners = live.backgroundOwners = new Map(tasks.map(({ id }) => [id, live.backgroundOwners?.get(id) ?? timeline]));
    session.backgroundTasks = tasks.length ? clipTasks(tasks.map(({ childRoute, ...task }) => {
      const owner = owners.get(task.id)!;
      const childSessionId = task.kind === "subagent" ? owner.childSessionId(childRoute ?? task.id) : undefined;
      return owner.redact({ ...task, childSessionId });
    })) : undefined;
  }

  private recordEnd(live: LiveRun, active: ActiveTurn, end: End, closing = false,
    reminder?: { turn: Turn; plugins: PluginManifest[] }) {
    const { run, native } = live;
    const { status, reason, finalText } = end;
    const turnId = active.turn.id;
    const error = status === "failed" ? end.error ?? turnError(reason ?? "") : undefined;
    const events: NewEvent[] = [{ type: "TurnEnded", turnId, status, reason, error }];
    const session = this.store.session(run.sessionId);
    const ended = closing || status === "failed" || native.alive === false;
    let changed = false;
    if (!ended && (session.background || native.background)) {
      this.updateBackground(session, live, active.timeline);
      changed = true;
    }
    if (!closing && session.workspace) {
      const next = workspace(session.workspace.path, session.projectId);
      if (next.branch !== session.workspace.branch || next.worktree !== session.workspace.worktree) {
        session.workspace = next;
        changed = true;
        this.store.lists.emit("changed", "projects");
      }
    }
    if (changed) events.push({ type: "SessionUpdated", session });
    if (ended) {
      events.push({ type: "RunEnded", runId: run.id, status: closing ? "completed" : status, reason });
    }
    if (reminder) {
      const text = this.store.remote.redact(turnId, finalText ?? this.store.work.finalReply(turnId));
      this.store.commitBatch([{ sessionId: run.sessionId, drafts: [...events, { type: "TurnStarted", turn: reminder.turn }],
        remoteResult: { deferred: true } }], undefined, () => {
        this.store.work.saveReminder(reminder.turn.id, turnId, text);
        if (reminder.plugins.some(p => p.contributes.turnHooks?.includes("starting"))) this.store.work.markUnsent(reminder.turn.id);
      });
      return;
    }
    // 退出时仍在运行的子任务也要让 Super Agent 知道，留到重启后送达。
    return this.links.finish(run.sessionId, turnId, status, reason, events,
      !!active.mute || (this.shutdown.signal.aborted && !this.links.supervised(run.sessionId)), finalText, native.permissionMode);
  }

  // 审批、回执与插件消息按目标会话串行投递。忙时由轮次结束或打开操作释放唤醒，不轮询。
  private notify(id: string) {
    if (this.shutdown.signal.aborted || this.notifying.has(id) || this.cancelling.has(id) || this.opening.has(id)) return;
    this.notifying.set(id, this.deliver(id));
  }

  private async deliver(id: string) {
    // 先登记任务。最后一次查空与释放占用之间不能有异步间隙。
    await Promise.resolve();
    let review: Review | undefined;
    let last: number | string | undefined;
    let waiting = false;
    try {
      while (!this.shutdown.signal.aborted && !this.cancelling.has(id) && !this.opening.has(id)) {
        const live = this.runs.live.get(id);
        const active = live?.active;
        if (live && !active && live.continued !== undefined) {
          await this.continueTurn(live, live.continued);
          continue;
        }
        review = this.approvals.next(id);
        if (review && (!this.approvals.valid(review) || active?.cancel)) {
          this.approvals.dismiss(review);
          continue;
        }
        if (live && active && (active.hook || !this.steerable(live))) {
          // 插不进去的审批等这一轮结束再交，期间用户也能先处理。
          waiting = true;
          return;
        }
        const { work } = this.store;
        const delivery = review ?? this.links.notifications(id, !!active) ?? work.nextMessage(id);
        if (!delivery) return;
        const notice = "notices" in delivery ? delivery.notices[0] : undefined;
        const message = "messageId" in delivery ? delivery : undefined;
        if (active && message && !message.pluginId && !message.topicItem) return;
        const session = this.store.session(id);
        if (!review && this.plugins.enabled(session).some(p => p.status === "starting")) return;
        if (message?.pluginId) {
          if (!this.plugins.enabled(session).some(p => p.manifest.id === message.pluginId &&
            p.status === "running" && p.manifest.contributes.sessionMessages)) {
            work.finishMessage(message);
            continue;
          }
          this.checkExecution(session);
        }
        const text = message?.topicItem ? this.topics.resultMessage(id, message.text, message.topicItem)
          : delivery.text;
        if (!live || !active) {
          const key = notice ? notice.id + ":" + notice.receipt.revision : message?.messageId;
          if (key !== undefined && key === last) return;
          last = key;
          await this.send({ type: "SendTurn", sessionId: id, text }, this.shutdown.signal,
            { delivery, ...(message?.sender && { sender: { sessionId: message.sender } }) });
        } else {
          // 插话确认可能晚于轮次结束，必须先记下接收轮次。
          if (review) review.turnId = active.turn.id;
          if (notice) this.store.remote.steering(notice.parentSessionId, notice, active.turn.id);
          if (message) work.steeringMessage(message, true);
          try {
            await live.native.steerTurn!(active.turn.id, text, this.shutdown.signal);
          } catch (error) {
            // 回执和话题交回只在明确没送达时重发。
            if (notice) {
              if (notDelivered(error)) {
                this.store.remote.steering(notice.parentSessionId, notice, null);
                const owner = work.get(notice.parentSessionId, notice.id).takenOverBy;
                if (owner && owner !== id) this.notify(owner);
              } else this.store.remote.unconfirmedReceipt(notice.parentSessionId, notice.id, notice.receipt.revision, active.turn.id);
            }
            if (error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "SteerUnconfirmed") {
              // 原生端已受理但回显超时。这一份不再排队，继续处理等待期间到达的消息。
              if (review) this.approvals.dismiss(review);
              this.logger.warn({ sessionId: id }, "Message delivery unconfirmed");
              continue;
            }
            if (message && (!message.topicItem || notDelivered(error))) work.steeringMessage(message, false);
            if (live.active !== active) continue;
            if (notice && error instanceof RequestError && error.detail.type === "UnsupportedCapability") return;
            throw error;
          }
          if (notice) {
            this.links.acknowledge([notice], active.turn.id);
          } else if (message?.topicItem) {
            this.topicDelivered(id, message, active.turn.id);
            work.finishMessage(message);
          } else {
            const origin: UserMessageItem["origin"] = review
              ? { kind: "delegation", delegationId: review.delegationId }
              : { kind: "plugin", pluginId: message!.pluginId! };
            this.store.commitBatch([{ sessionId: id, drafts: [{ type: "ItemAdded", item: { type: "userMessage", id: randomUUID(),
              turnId: active.turn.id, status: "completed", text, origin } }] }], undefined, () => message && work.finishMessage(message));
          }
        }
      }
    } catch {
      if (review) this.approvals.dismiss(review);
      if (!this.shutdown.signal.aborted) this.logger.warn({ sessionId: id }, "Message delivery failed");
    } finally {
      this.notifying.delete(id);
      if (!waiting && this.approvals.next(id)) this.notify(id);
    }
  }

  private cancelPending(edge: Delegation) {
    if (edge.state !== "queued" || !edge.permissionRequest || edge.permissionRequest.decision) return;
    const item = this.store.work.get(edge.parentSessionId, edge.id);
    this.store.commit(edge.parentSessionId, [update(transition(item, "cancelled"))]);
    this.links.treeChanged(edge.parentSessionId);
  }

  private async cancel(request: Request | undefined, sessionId: string, delegationId?: string, newer?: Set<string>) {
    const selected = delegationId ? this.store.work.find(sessionId, delegationId) ?? this.store.work.resolve(sessionId, delegationId) : undefined;
    const remote: Delegation[] = [];
    if (selected) this.cancelPending(selected.delegation);
    if (selected?.delegation.targetPeerId) remote.push(selected.delegation);
    const start = delegationId ? !remote.length && selected?.delegation.childSessionId : sessionId;
    const branch = new Set<string>();
    if (start) branch.add(start);
    for (const id of branch) {
      for (const child of this.store.work.children(id)) {
        this.cancelPending(child);
        if (child.targetPeerId) remote.push(child);
        else if (child.childSessionId) branch.add(child.childSessionId);
      }
    }
    if (newer) for (const id of newer) branch.delete(id);
    const launches = [...this.launching.values()].filter(({ command }) => {
      const owner = this.store.work.find(command.sessionId, command.delegationId)?.takenOverBy ?? command.sessionId;
      return branch.has(owner) || (command.sessionId === (selected?.delegation.parentSessionId ?? sessionId) &&
        command.delegationId === delegationId);
    });
    if (delegationId && !selected && !launches.length) fail("NotFound", "Unknown delegation");
    // 分支根的上级仍会继续工作。中断前只清这项任务的旧回执，让取消结果照常入队。
    if (request && start) {
      const link = selected ?? this.links.incoming(start);
      if (link) this.store.work.muteReports(link.delegation);
    }
    const stopping = [...branch].filter(id => !this.cancelling.has(id));
    for (const id of branch) {
      this.cancelling.add(id);
      this.opening.get(id)?.abort();
      this.store.work.mute(id);
      const active = this.runs.live.get(id)?.active;
      active?.title?.cancel();
      if (active && id !== start) active.mute = true;
    }
    for (const launch of launches) launch.controller.abort();
    try {
      if (request) for (const edge of remote) this.remote!.cancel(edge, request.requestId);
      // 先标记整条分支再自底向上中断，即使中间会话空闲也不截断传播。
      const stopped = await Promise.allSettled(stopping.reverse().map(async id => {
        const live = this.runs.live.get(id);
        if (!live?.active) return;
        const active = live.active;
        if (active.hook) {
          active.hook.abort();
          return;
        }
        active.cancel ??= live.native.cancelTurn(active.turn.id, this.shutdown.signal);
        try {
          await active.cancel;
          active.dialogs.close();
        } catch (error) {
          active.cancel = undefined;
          if (live.active === active) throw error;
        }
      }));
      await Promise.allSettled(launches.map(launch => launch.result));
      if (stopped.some(result => result.status === "rejected")) fail("CancelFailed", "Could not stop all active turns");
      const result = { type: "Ok" as const };
      if (request) this.store.commit(sessionId, [], { request, result });
      return result;
    } finally {
      for (const id of stopping) {
        this.cancelling.delete(id);
        // 轮次可能先于取消确认结束，轮末的唤醒已被挡下。话题的结论不随取消作废，在这里补发。
        if (!this.runs.live.get(id)?.active && this.store.work.hasTopicMessage(id)) this.notify(id);
      }
    }
  }

  /** 现在停止会打断工作。正在启动的轮次还没写入数据库，要看在途的操作。 */
  get busy() {
    return this.store.running || [...this.runs.live.values()].some(live => live.native.background) || !!this.opening.size || !!this.launching.size || !!this.notifying.size || !!this.pending.size ||
      !!this.remote?.accepting.size || !!this.hosted?.busy || this.plugins.busy;
  }

  async close() {
    clearInterval(this.iconRefresh);
    this.shutdown.abort();
    this.notes.close();
    await Promise.allSettled([this.suggestions.close(), this.hosted?.close(), this.plugins.close(), this.registry.close(), ...(this.remote?.accepting ?? []),
      ...Array.from(this.pending.values(), item => item.result),
      ...Array.from(this.launching.values(), item => item.result), ...this.notifying.values()]);
    const closing: Promise<void>[] = [];
    for (const live of this.runs.live.values()) {
      const { run, native, active } = live;
      if (active) {
        live.active = undefined;
        active.hook?.abort();
        active.dialogs.close();
        active.timeline.close("cancelled");
        this.recordEnd(live, active, { type: "TurnEnded", status: "cancelled",
          ...(this.links.supervised(run.sessionId) && { reason: "Daemon stopped" }) }, true);
      } else {
        this.store.commit(run.sessionId, [{ type: "RunEnded", runId: run.id, status: "completed" }]);
      }
      closing.push(native.close());
    }
    this.runs.live.clear();
    await Promise.all([...closing, ...this.watching, ...Array.from(this.titles.values(), task => task.done)]);
  }
}
