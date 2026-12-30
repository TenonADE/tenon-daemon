import { randomUUID } from "node:crypto";
import type { CallPluginTool, CommandResult, McpContext, PluginManifest, PluginToolResult, ReadReference, Request, Session } from "@tenonade/protocol";
import { readDelegation } from "../mcp/read-session.js";
import type { Core } from "../core/core.js";
import { checkCancelled, fail, RequestError } from "../core/errors.js";
import { listRemoteProjects, requireComputer } from "../core/remote-projects.js";
import { remoteTargets } from "../core/remote-targets.js";
import { readPartners } from "../paths.js";
import { noteTool } from "../core/notes.js";
import { todoTool } from "../core/todos.js";
import { artifactTool } from "../core/artifacts.js";
import { workbench } from "../plugins/workbench.js";
import { argumentError } from "../plugins/tools.js";
import { quotaPrefix, remoteIntent } from "../peers/features.js";

function deny(): never {
  fail("PermissionDenied", "Tool or session outside the current MCP scope");
}

// Unix socket 是信任边界。身份来自进程启动时的连接，不能由模型在工具参数中指定。
export function bindMcp(core: Core, { sessionId, runId }: McpContext) {
  return { sessionId, runId: runId ?? core.store.lastRun(sessionId).id };
}

// v4 的注入明细只含工具名。门面只取本 Run 的工具清单，不订阅安装目录。
function pluginList(core: Core, tools: PluginManifest[]): CommandResult {
  if (!tools.length) deny();
  const plugins = core.plugins.list().filter(p => p.enabled && tools.includes(p.manifest));
  return { type: "PluginList", plugins };
}

async function callTool(core: Core, session: Session, tools: PluginManifest[], command: CallPluginTool, signal: AbortSignal) {
  for (const info of core.runs.toolPlugins(session)) {
    const { manifest } = info;
    if (!tools.includes(manifest)) continue;
    const tool = manifest.contributes.session?.tools?.find(tool => tool.name === command.name);
    if (!tool) continue;
    const wrong = argumentError(tool, command.arguments);
    if (wrong) fail("InvalidArguments", wrong);
    if (manifest === workbench) {
      const result = ["create_todos", "list_todos", "update_todo"].includes(tool.name)
        ? todoTool(core, session, tool.name, command.arguments)
        : ["save_note", "list_notes", "read_note"].includes(tool.name)
        ? await noteTool(core, session, tool.name, command.arguments, signal)
        : await artifactTool(core, session.id, tool.name, command.arguments, signal);
      return { type: "PluginToolResult", text: JSON.stringify(result) } satisfies PluginToolResult;
    }
    const { rpc } = core.plugins.running(manifest.id);
    const { source, scope } = core.runs.pluginCaller(session, info);
    const params = { sessionId: source.id, projectRoot: core.runs.projectRoot(source), name: tool.name,
      arguments: command.arguments, ...(scope && { scope }) };
    try {
      return await rpc.request({ method: "tool.call", params }, signal) as PluginToolResult;
    } catch (error) {
      fail("PluginError", (error as Error).message);
    }
  }
  return deny();
}

// 会话在哪台电脑由对方确认。只查负责的项目，已知离线或撤销的电脑也要说明，不能当成会话不存在。
async function readManaged(core: Core, parent: Session, { sessionId, cursor }: ReadReference, signal: AbortSignal) {
  const managed = Map.groupBy(core.runs.scope(parent).remoteProjects, p => p.peerId);
  let missing: unknown;
  for (const [peerId, projects] of managed) {
    const [first, ...rest] = projects.map(p => p.projectId);
    try {
      requireComputer(core.remote?.peers, peerId);
      return await core.remote!.peers.request(peerId, { type: "ReadPeerSession", sessionId, projectIds: [first!, ...rest], cursor });
    } catch (error) {
      checkCancelled(signal);
      if (!(error instanceof RequestError && error.detail.type === "CommandError")) throw error;
      if (error.detail.code === "InvalidHistoryCursor") throw error;
      if (error.detail.code !== "NotFound") missing ??= error;
    }
  }
  if (missing) throw missing;
  return deny();
}

export function authorizeMcp(core: Core, caller: Required<McpContext>, request: Request, signal: AbortSignal):
  CommandResult | Promise<CommandResult> | undefined {
  const { command } = request;
  const { store, runs } = core;
  const { sessionId, runId } = caller;
  if (sessionId === "remote-run") {
    if (command.type !== "CallPluginTool" || !core.hosted) deny();
    return core.hosted.call(runId, command, signal);
  }
  const catalog = command.type === "GetSessionInjections" && !command.includeContext && command.sessionId === sessionId;
  const list = command.type === "ListPlugins" && command.subscribe === undefined;
  const preparing = runs.preparing.get(runId);
  if (preparing) {
    const current = preparing.catalog();
    if (current.sessionId !== sessionId) deny();
    if (list) return pluginList(core, preparing.pluginTools);
    if (catalog) {
      preparing.ready();
      return current;
    }
    return deny();
  }
  const live = runs.live.get(sessionId);
  if (live?.run.id !== runId || live.native.alive === false) deny();
  const parent = store.session(sessionId);
  if (parent.readOnly) deny();
  if (catalog) return runs.injections(parent);
  if (list) return pluginList(core, live.pluginTools);
  if (command.type === "CallPluginTool") return callTool(core, parent, live.pluginTools, command, signal);
  if (command.type === "ReadHistory") {
    if (command.sessionId !== sessionId || runs.replay(sessionId)?.runId !== runId) deny();
    return;
  }
  const { references, remoteReferences } = live.active?.turn ?? {};
  const elsewhere = (id: string) => remoteReferences?.some(ref => ref.sessionId === id);
  const mentioned = (id: string) => references?.includes(id) || elsewhere(id);
  if (command.type === "ReadReference") {
    const tools = runs.available(parent, live);
    if ((live.references || tools !== "off") && mentioned(command.sessionId)) {
      return core.reference(live, command);
    }
    if (tools !== "on") deny();
    return readManaged(core, parent, command, signal);
  }
  if (command.type === "SubmitResult") {
    if (command.sessionId !== sessionId || !live.submits) deny();
    return core.submitResult(live, command);
  }
  const scope = runs.scope(parent);
  const coordinator = live.coordinator && scope.coordinator;
  if (command.type === "ProposeTopics") {
    if (command.sessionId !== sessionId || !coordinator) deny();
    return;
  }
  if (command.type === "AskQuestions") {
    if (command.sessionId !== sessionId || !live.questionCards) deny();
    return;
  }
  if (parent.topicOf && (command.type === "SubmitTopic" ? command.sessionId === sessionId
    : command.type === "Unsubscribe" || (command.type === "GetSnapshot" || command.type === "Subscribe") && command.sessionId === parent.topicOf)) return;
  const tools = runs.available(parent, live);
  // 话题派活须指明主对话负责的项目。
  const managing = coordinator || !!parent.topicOf && tools !== "off";
  const allowed = (id: string) => scope.projectIds.includes(id);
  if (command.type === "ListProjects") {
    if (!managing) deny();
    return { type: "ListProjectsResult", projects: runs.projects().filter(p => allowed(p.id)) };
  }
  const manages = (peerId?: string, projectId?: string) =>
    scope.remoteProjects.some(p => p.peerId === peerId && p.projectId === projectId);
  if (command.type === "ListRemoteProjects") {
    if (!managing) deny();
    if (!scope.remoteProjects.length) return { type: "RemoteProjects", computers: [] };
    return listRemoteProjects(core.remote?.peers, scope.remoteProjects).then(result => ({ ...result,
      computers: result.computers.map(computer => ({ ...computer,
        projects: computer.projects.filter(({ id }) => manages(computer.peerId, id)) })).filter(c => c.projects.length) }));
  }
  const inside = (session: Session, explain = false) => {
    // 总管自己的目录不算负责的项目，但它可以读自己。
    if (session.projectId !== parent.projectId && !allowed(session.projectId)) return false;
    while (session.parentSessionId) session = store.session(session.parentSessionId);
    const path = store.delegationPath(session, true, explain ? sessionId : undefined);
    // 话题是独立委派树的根，主对话通过 topicOf 管理这棵树。
    return path.includes(sessionId) || coordinator && store.session(path[0]!).topicOf === sessionId;
  };
  // 自己和派活给自己的各级会话，含换 Agent 前后的。
  const above = (id: string) => store.delegationPath(parent, true).includes(id) || core.links.path(parent).includes(id);
  if (command.type === "SendSessionMessage") {
    const { sessionId: target } = command;
    if (elsewhere(target)) fail("ReadOnlySession", "This session is on another computer and is read-only. Ask the user to reply there.");
    if (above(target)) {
      fail("DelegationCycle", "That is you or the session that gave you this work. Put your questions and results in your final reply");
    }
    if (tools !== "off" && inside(store.session(target), true)) return;
    if (!runs.canMessage(parent, live)) deny();
    const recipient = runs.recipient(parent, target) ??
      fail("PermissionDenied", "You can only message sessions the user mentioned, that messaged you, or that you delegated to");
    command.sessionId = recipient;
    return;
  }
  if (tools === "off") deny();
  if (command.type === "DecideAgentApproval") {
    if (!live.approval || runs.asks(parent)) deny();
    return core.approvals.decide(parent, command);
  }
  const quotaRequestId = command.type === "ListDelegationTargets" ? quotaPrefix + randomUUID() : undefined;
  const matches = async (peerId?: string, sourceProjectId?: string) => {
    if (sourceProjectId && !allowed(sourceProjectId)) deny();
    const result = await remoteTargets(core, { type: "ListDelegationTargets", sessionId, peerId, sourceProjectId }, signal, true, quotaRequestId);
    if (runs.live.get(sessionId) !== live || live.native.alive === false || !runs.enabled(parent)) deny();
    return result;
  };
  switch (command.type) {
    case "ListDelegationTargets": {
      if (command.sessionId !== sessionId || tools !== "on") deny();
      if (command.projectId) {
        if (!manages(command.peerId, command.projectId)) deny();
        return remoteTargets(core, command, signal, false, quotaRequestId);
      }
      const directory = async () => {
        const result = await matches(command.peerId, command.sourceProjectId);
        // 在线匹配看不出目标为何缺席。Super Agent 另需知道每台已登记电脑的连接状态。
        if (scope.coordinator) result.peers = core.remote?.peers.list().filter(p => p.outboundRegistered)
          .map(({ peerId, deviceId, name, state, error }) => ({ peerId, deviceId, name, state, error }));
        return result;
      };
      return directory();
    }
    case "ListRuntimes":
      return core.registry.listForDelegation().then(runtimes => ({ type: "ListRuntimesResult", runtimes }));
    case "ListPartners":
      return { type: "PartnerList", partners: tools === "on" ? readPartners(runs.config) : runs.mentioned(parent) };
    case "Unsubscribe": return;
    case "ListPeerSessions": {
      const { peerId, projectId } = command;
      if (!peerId || tools !== "on" || !manages(peerId, projectId)) deny();
      requireComputer(core.remote?.peers, peerId);
      return core.remote!.peers.request(peerId, { type: "ListPeerSessions", projectId });
    }
    case "ListSessions":
      if (command.projectId && !allowed(command.projectId)) deny();
      // 同一搭档可能派过多次，列表里不重复带提示词，要看用 ListPartners。
      return { type: "ListSessionsResult", sessions: store.listSessions(command.projectId ?? (scope.coordinator || parent.topicOf ? undefined : parent.projectId))
        .filter(session => inside(session)).map(({ partner, ...session }) => ({ ...session, ...(partner && { partner: { id: partner.id, name: partner.name } }) })) };
    case "ReadDelegation": return readDelegation(store, sessionId, command, ({ targetPeerId, childSessionId, projectId }, cursor) => {
      requireComputer(core.remote?.peers, targetPeerId!);
      return core.remote!.peers.request(targetPeerId!, { type: "ReadPeerSession", sessionId: childSessionId!, projectIds: [projectId], cursor });
    });
    case "Delegate": {
      if (command.sessionId !== sessionId) deny();
      if (tools !== "on") runs.requirePartner(parent, command);
      store.work.resolve(sessionId, command.delegationId);
      if (command.sourceProjectId && !allowed(command.sourceProjectId)) deny();
      if (remoteIntent(command, core.deviceId)) {
        if (command.fetch || !(command.targetDeviceId || command.targetPeerId)) deny();
        const { delegationId, projectId, targetDeviceId, targetRuntimeId } = command;
        // 本 Run 已派出的键直接走内核查重，离线重试也不再解析项目或基线。
        if (live.remoteDelegations.has(delegationId)) return;
        const dispatch = async () => {
          // 省略项目时 launch 自行按来源仓库解析。显式项目须先验证匹配。
          const target = projectId && core.remote?.target(command);
          if (target && !(manages(target.peerId, projectId) && !command.sourceProjectId)) {
            const { targets } = await matches(command.targetPeerId, command.sourceProjectId);
            if (!targets.some(t => (!targetDeviceId || t.deviceId === targetDeviceId) &&
              t.runtime.id === targetRuntimeId && t.projectId === projectId)) deny();
          }
          // 项目查询期间可能已有并发重试，不能认领用户或其他 Run 的键。
          if (live.remoteDelegations.has(delegationId)) return core.request(request, signal);
          if (store.work.find(sessionId, delegationId) || core.pendingDelegation(sessionId, delegationId)) deny();
          live.remoteDelegations.add(delegationId);
          try {
            return await core.request(request, signal);
          } catch (error) {
            if (!store.work.find(sessionId, delegationId)) live.remoteDelegations.delete(delegationId);
            throw error;
          }
        };
        return dispatch();
      }
      if (command.projectId && !allowed(command.projectId)) deny();
      return;
    }
    case "CancelDelegation": {
      if (command.sessionId !== sessionId) deny();
      const item = store.work.resolve(sessionId, command.delegationId);
      if (!item?.takenOverBy && !live.remoteDelegations.has(command.delegationId)) {
        const pending = core.pendingDelegation(sessionId, command.delegationId);
        if (item?.delegation.targetPeerId || (pending && remoteIntent(pending, core.deviceId))) deny();
      }
      return;
    }
    case "GetDelegationTree": {
      if (command.sessionId !== sessionId) deny();
      const tree = core.links.tree(parent, core.deviceId);
      tree.delegations = tree.delegations.filter(d => !d.targetPeerId ||
        (d.parentSessionId === sessionId && (live.remoteDelegations.has(d.id) || !!store.work.inherited(sessionId, d.id))));
      return core.remote ? core.remote.merge(tree) : tree;
    }
    case "SendRemoteMessage": {
      if (command.key.parentSessionId !== sessionId) deny();
      const item = store.work.resolve(sessionId, command.key.delegationId);
      if (item) command.key.parentSessionId = item.delegation.parentSessionId;
      return;
    }
    case "GetSnapshot":
    case "Subscribe":
      if (!inside(store.session(command.sessionId), true)) deny();
      return;
    case "CancelSession":
      if (above(command.sessionId)) deny();
      if (!inside(store.session(command.sessionId), true)) deny();
      return;
    default: deny();
  }
}
