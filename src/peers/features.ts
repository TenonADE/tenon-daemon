import { isSharedCommand, supportsRemoteDelegation, type Command, type PeerFeatures } from "@tenonade/protocol";
import { fail } from "../core/errors.js";

// 仅给 Agent 查目录时的请求 ID 加前缀。旧端照常回传 ID 和已有额度，授权仍按原命令检查。
export const quotaPrefix = "list_runtimes:";

export const peerFeatures: Required<PeerFeatures> = {
  sessionWorktree: false,
  peerBinding: true, remoteDelegation: true, delegationSync: true, remoteAttention: true, plugins: false,
  backgroundTasks: true, remoteRun: true, agentApproval: true, sessionCollaboration: true, attachments: false, sessionImages: false, artifactFiles: false, unifiedWorkbench: true, resourceAccess: true,
  sessionManagement: false, lanControl: false, projectDirectories: false, projectSetup: false, avatarNoBackground: false, assistSettings: false, inputSuggestions: false,
  builtinPlugins: false, resultSubmission: false, inputCommands: false, fileSearch: false, messageSearch: false, projectRemoval: false,
  daemonControl: false, pluginPanels: false, usageHistory: false, contextRefresh: false, remoteProjects: true,
  instructionSettings: false, questionCards: false, steerReferences: false, displaySettings: false, logManagement: false, logExport: false, superAgentSettings: false,
  topics: false, questionBatches: false, questionSkipping: false, remoteMessages: true, sessionActivity: false, sessionOverview: false, sessionImport: false,
  snapshotPaging: false, heartbeat: true, relayControl: false, relayService: true, relayEnrollment: false, hostRoutes: true,
  directChannel: false, directAssist: false, remoteUpdate: false, peerRelay: false, sessionOrganization: false, readSync: false, delegationGroups: true, projectAvatars: false, partners: false, favoriteModels: false, projectPlugins: false, proxySettings: false, sessionDeletion: false,
};

// CLI 和测试客户端也用它发 Hello。CLI 不需要活动摘要、分页快照、心跳、主机地址、WebRTC 直连和远程更新，所以关掉 sessionActivity、snapshotPaging、heartbeat、hostRoutes、directChannel 和 remoteUpdate，由连接按来源开放。
export const clientFeatures = { ...peerFeatures, heartbeat: false, hostRoutes: false, plugins: true, attachments: true, sessionManagement: true, sessionImport: true,
  sessionWorktree: true, artifactFiles: true, relayEnrollment: true,
  lanControl: true, projectDirectories: true, projectSetup: true, avatarNoBackground: true, assistSettings: true, inputSuggestions: true, builtinPlugins: true,
  resultSubmission: true, inputCommands: true, fileSearch: true, messageSearch: true, projectRemoval: true, daemonControl: true,
  pluginPanels: true, usageHistory: true, contextRefresh: true, instructionSettings: true, questionCards: true, steerReferences: true,
  displaySettings: true, logManagement: true, logExport: true, superAgentSettings: true, topics: true, questionBatches: true, questionSkipping: true, relayControl: true, directAssist: true, peerRelay: true, sessionOrganization: true, readSync: true,
  projectAvatars: true, partners: true, favoriteModels: true, projectPlugins: true, proxySettings: true, sessionDeletion: true };

export function remoteIntent(command: Command, deviceId?: string) {
  return command.type === "Delegate" && (command.targetPeerId !== undefined || command.base !== undefined ||
    command.fetch !== undefined || (command.targetDeviceId !== undefined && command.targetDeviceId !== deviceId));
}

export function peerCommand(command: Command) {
  if (isSharedCommand(command)) return command.type !== "UpdateTodo" && command.type !== "UploadArtifactFile";
  switch (command.type) {
    case "PeerReply":
    case "ListRemoteCommands": case "RemoteHostReply": case "OpenRemoteRun": case "WatchRemoteRun": case "RemoteRunInput": case "ResolveRemoteCallback":
    case "ResolveDelegationTarget": case "AcceptRemoteDelegation": case "WatchRemoteDelegation":
    case "GetRemoteDelegation": case "AckRemoteReceipt": case "CancelRemoteDelegation":
    case "DecideRemoteApproval": case "GetRemoteDelegationTree": case "SendRemoteMessage":
    case "ListPeerProjects": case "ListPeerSessions": case "ListPeerGroups": return true;
    default: return false;
  }
}

export function requireFeatures(command: Command, features: PeerFeatures, deviceId?: string, peer = false) {
  if (command.type === "ReadPeerSession") {
    if (!features.remoteProjects) fail("PeerUnsupported", "Remote sessions unavailable");
    return;
  }
  if (command.type === "PeerReply" || isSharedCommand(command) && (peer || peerCommand(command)) ||
      command.type === "ListRemoteProjects" && command.linked) {
    if (isSharedCommand(command) && !features.unifiedWorkbench) fail("PeerUnsupported", "Workbench unavailable");
    if (!features.resourceAccess) fail("PeerUnsupported", "Resource access unavailable");
    return;
  }
  if (!features.sessionWorktree && (command.type === "ListWorktreeBranches" || command.type === "CreateSession" && command.worktree)) {
    fail("PeerUnsupported", "Upgrade the daemon to start a session in a new worktree");
  }
  if (!features.backgroundTasks && (command.type === "StopBackgroundTask" ||
      command.type === "RemoteRunInput" && command.input.type === "stopBackgroundTask")) {
    fail("PeerUnsupported", "Upgrade the daemon to stop individual background tasks");
  }
  // 话题的第一条消息与发送同样的内容需要同样的能力。
  const message = command.type === "OpenTopic" ? command.message : command.type === "SendTurn" || command.type === "SteerTurn" ? command : undefined;
  if (["GetLogStatus", "SetTestLogging", "ClearLogs"].includes(command.type) && !features.logManagement) {
    fail("PeerUnsupported", "Log management unavailable");
  }
  if (command.type === "ReadLogs" && !features.logExport) fail("PeerUnsupported", "Log export unavailable");
  if (command.type === "GetSnapshot" && command.limit !== undefined && !features.snapshotPaging) {
    fail("PeerUnsupported", "Upgrade the daemon to load sessions in pages");
  }
  if (command.type === "SetLanEnabled" && !features.lanControl) fail("PeerUnsupported", "Upgrade the daemon to control LAN access");
  if ((command.type === "GetDirectAssist" || command.type === "SetDirectAssist") && !features.directAssist) {
    fail("PeerUnsupported", "Upgrade the daemon to manage direct assist");
  }
  if ((command.type === "ExportRelayKey" || command.type === "CreatePairingOffer" && command.crossNetwork !== undefined ||
      command.type === "SetRelay" && (command.autoIssue !== undefined || command.claimCode !== undefined))
    && (!features.relayEnrollment || !features.relayControl)) {
    fail("PeerUnsupported", "Upgrade the local daemon to manage relay credentials");
  }
  if (command.type === "SetRelay" && command.full !== undefined && !features.relayService) {
    fail("PeerUnsupported", "Upgrade the daemon to select the relay tier");
  }
  if ((command.type === "GetRelayStatus" || command.type === "SetRelay") && !features.relayControl) {
    fail("PeerUnsupported", "Upgrade the daemon to use a relay");
  }
  if (command.type === "RegisterPeerTarget" && (command.relay || !command.addresses.length) && !features.peerRelay) {
    fail("PeerUnsupported", "Upgrade the daemon to reach other computers through a relay");
  }
  if (command.type === "OpenDirectChannel" && !features.directChannel) {
    fail("PeerUnsupported", "Upgrade the daemon to open direct channels");
  }
  if ((command.type === "GetUpdateStatus" || command.type === "StartUpdate") && !features.remoteUpdate) {
    fail("PeerUnsupported", "Upgrade the daemon to update it remotely");
  }
  const settings = command.type === "AddProject" ? command.settings : command.type === "UpdateProject" ? command : undefined;
  if (settings?.avatarNoBackground !== undefined &&
      (!features.avatarNoBackground || !features.projectSetup || !features.projectDirectories || !features.projectAvatars || !features.displaySettings)) {
    fail("PeerUnsupported", "Upgrade the client and daemon to configure iconless backgrounds");
  }
  if ((command.type === "CreateDirectory" || command.type === "PreviewProject" || command.type === "AddProject" && settings ||
      command.type === "UpdateProject" && command.expectedAvatarId ||
      settings?.avatarSource || settings?.avatarShape || settings?.letterColor !== undefined || settings?.imageBackground !== undefined) &&
      (!features.projectSetup || !features.projectDirectories || !features.projectAvatars || !features.displaySettings)) {
    fail("PeerUnsupported", "Upgrade the client and daemon to set up projects");
  }
  if (command.type === "ListDirectory" && !features.projectDirectories) fail("PeerUnsupported", "Upgrade the daemon to browse directories");
  if ((command.type === "GetAssistSettings" || command.type === "SetAssistSettings") && !features.assistSettings) {
    fail("PeerUnsupported", "Upgrade the daemon to configure automatic titles");
  }
  if (!features.inputSuggestions && (command.type === "SuggestInput" || command.type === "SetAssistSettings" && command.suggestion)) {
    fail("PeerUnsupported", "Upgrade the daemon to support input suggestions");
  }
  if ((command.type === "GetInstructionSettings" || command.type === "SetInstructionSettings") && !features.instructionSettings) {
    fail("PeerUnsupported", "Upgrade the daemon to change its instructions");
  }
  if (!features.partners && (["ListPartners", "SavePartner", "RemovePartner"].includes(command.type) ||
      command.type === "Delegate" && command.partnerId !== undefined || message?.partners)) {
    fail("PeerUnsupported", "Upgrade the daemon to use partners");
  }
  if (command.type === "SetFavoriteModels" && !features.favoriteModels) fail("PeerUnsupported", "Upgrade the daemon to choose favorite models");
  if ((command.type === "GetProxySettings" || command.type === "SetProxySettings") && !features.proxySettings) {
    fail("PeerUnsupported", "Upgrade the daemon to change its proxy settings");
  }
  if (command.type === "SetInstructionSettings" && command.questionCards !== undefined && !features.questionCards) {
    fail("PeerUnsupported", "Upgrade the daemon to configure question cards");
  }
  if (command.type === "SteerTurn" && (command.references || command.remoteReferences) && !features.steerReferences) {
    fail("PeerUnsupported", "Upgrade the daemon to mention sessions while a turn is running");
  }
  if (command.type === "SetPluginEnabled" && command.autoBind !== undefined && !features.builtinPlugins) {
    fail("PeerUnsupported", "Upgrade the daemon to choose which sessions use a plugin");
  }
  if (["ListUsageRequests", "SummarizeUsage"].includes(command.type) && !features.usageHistory) {
    fail("PeerUnsupported", "Upgrade the daemon to view usage history");
  }
  if (["RefreshContext", "GetContextStatus", "GetContextSettings", "SetContextSettings"].includes(command.type) && !features.contextRefresh) {
    fail("PeerUnsupported", "Upgrade the daemon to refresh context");
  }
  if (command.type === "SubmitResult" && !features.resultSubmission) fail("PeerUnsupported", "Upgrade the daemon to submit results");
  if (command.type === "ListCommands" && !features.inputCommands || command.type === "SearchFiles" && !features.fileSearch ||
      command.type === "SearchMessages" && !features.messageSearch ||
      (command.type === "UpdateDevice" || command.type === "UpdateProject") && !features.displaySettings ||
      (command.type === "ListImportableSessions" || command.type === "ImportSession") && !features.sessionImport ||
      command.type === "RemoveProject" && !features.projectRemoval ||
      (command.type === "GetDaemonStatus" || command.type === "StopDaemon") && !features.daemonControl) {
    fail("PeerUnsupported", "Upgrade the daemon to support " + command.type);
  }
  if (!features.sessionCollaboration && (
    ["ReadReference", "SendSessionMessage", "DecideDelegation"].includes(command.type) ||
    message?.references ||
    (command.type === "Delegate" || command.type === "ListDelegationTargets") && command.sourceProjectId ||
    (command.type === "CreateSession" || command.type === "SetSessionPlugins") && command.plugins?.some(p => p.projectIds) ||
    command.type === "AcceptRemoteDelegation" && command.parentContext.authorizedMode
  )) fail("PeerUnsupported", "Upgrade the daemon to support session collaboration");
  if (!features.remoteProjects && (
    ["ListRemoteProjects", "ListPeerProjects", "ListPeerSessions"].includes(command.type) ||
    message?.remoteReferences || command.type === "ListDelegationTargets" && command.projectId ||
    command.type === "ResolveDelegationTarget" && command.head ||
    (command.type === "CreateSession" || command.type === "SetSessionPlugins") && command.plugins?.some(p => p.remoteProjects)
  )) fail("PeerUnsupported", "Upgrade the daemon to use projects and tasks on other computers");
  const resources = command.type === "RemoteRunInput" && command.input.type === "send"
    ? command.input.turn.resourceReferences : message?.resourceReferences;
  if (!features.resourceAccess && (["GetTodo", "ImportTodo"].includes(command.type) ||
      resources?.some(ref => ref.source))) fail("PeerUnsupported", "Resource access unavailable");
  if (!features.unifiedWorkbench && (["ListTodos", "GetTodo", "ImportTodo", "CreateTodo", "UpdateTodo", "DeleteTodo",
      "ListArtifacts", "GetArtifact", "UploadArtifactFile", "ImportArtifact", "UpdateArtifact", "DeleteArtifact", "FetchNote", "SaveNote"].includes(command.type) ||
      command.type === "ReadArtifactFile" && command.source === "artifact" ||
      resources?.some(ref => ref.pluginId === "workbench"))) {
    fail("PeerUnsupported", "Workbench unavailable");
  }
  if (!features.artifactFiles && command.type === "ReadArtifactFile") fail("PeerUnsupported", "Artifact files unavailable");
  if (!features.sessionImages && command.type === "ReadSessionImage") fail("PeerUnsupported", "Session images unavailable");
  if (!features.attachments && (command.type === "UploadAttachment" || command.type === "ReadAttachment" ||
      message?.attachments)) {
    fail("PeerUnsupported", "Upgrade the daemon to support attachments");
  }
  if (!features.sessionManagement && (command.type === "UpdateSession" || command.type === "AddProject" ||
      command.type === "ListSessions" && (command.includeArchived || command.subscribe) ||
      command.type === "ListProjects" && command.subscribe)) {
    fail("PeerUnsupported", "Upgrade the daemon to support session management");
  }
  if (command.type === "DeleteSession" && !features.sessionDeletion) {
    fail("PeerUnsupported", "Upgrade the daemon to delete Domo sessions");
  }
  if (!features.readSync && command.type === "UpdateSession" && command.readSeq !== undefined) {
    fail("PeerUnsupported", "Upgrade the daemon to sync read status");
  }
  if (!features.sessionOrganization && (command.type === "UpdateGroup" ||
      command.type === "UpdateSession" && (command.pin !== undefined || command.snoozedUntil !== undefined || command.group !== undefined) ||
      command.type === "UpdateProject" && command.group !== undefined)) {
    fail("PeerUnsupported", "Upgrade the daemon to pin to a computer or project, snooze or group");
  }
  if (!features.sessionOrganization && (command.type === "ReadAvatar" ||
      command.type === "SetSuperAgentSettings" && command.avatar !== undefined)) {
    fail("PeerUnsupported", "Upgrade the daemon to use Domo avatars");
  }
  if (!features.projectAvatars && (command.type === "ReadProjectAvatar" ||
      command.type === "UpdateProject" && (command.avatar !== undefined || command.color !== undefined))) {
    fail("PeerUnsupported", "Upgrade the daemon to use project avatars");
  }
  if (settings?.pluginIds && !(features.plugins && features.projectPlugins)) {
    fail("PeerUnsupported", "Upgrade the daemon to choose plugins for a project");
  }
  if (!features.delegationGroups && (command.type === "ListPeerGroups" ||
      (command.type === "Delegate" || command.type === "AcceptRemoteDelegation") && command.group !== undefined)) {
    fail("PeerUnsupported", "Upgrade the daemon to choose a group for tasks");
  }
  if (["GetAgentApproval", "SetAgentApproval", "DecideAgentApproval", "DecideRemoteApproval"].includes(command.type)
      && !features.agentApproval) fail("PeerUnsupported", "Upgrade the daemon to support agent approval");
  if (command.type === "SendRemoteMessage" && !features.remoteMessages) {
    fail("PeerUnsupported", "Upgrade the daemon to message tasks on other computers");
  }
  if (["OpenTopic", "ProposeTopics", "SubmitTopic"].includes(command.type) && !features.topics) {
    fail("PeerUnsupported", "Upgrade the daemon to use topics");
  }
  if (!features.questionSkipping && (command.type === "SkipQuestion" ||
      (command.type === "SendTurn" || command.type === "SteerTurn") && command.skipQuestions)) {
    fail("PeerUnsupported", "Upgrade the daemon to skip questions");
  }
  if (!features.questionBatches && (command.type === "AskQuestions" ||
      (command.type === "SendTurn" || command.type === "SteerTurn") && command.answers)) {
    fail("PeerUnsupported", "Upgrade the daemon to use question batches");
  }
  if (command.type === "SetSuperAgentSettings" && !features.superAgentSettings) {
    fail("PeerUnsupported", "Upgrade the daemon to configure Domo sessions");
  }
  if (["GetPluginAsset", "OpenPluginPanel", "PluginPanelMessage", "ClosePluginPanel"].includes(command.type)) {
    if (!features.pluginPanels) fail("PeerUnsupported", "Upgrade the daemon to support plugin panels");
    return;
  }
  if (["GetRemoteExecution", "SetRemoteExecution", "RemoteHostReply", "ListRemoteRuntimes", "ListRemoteCommands", "OpenRemoteRun", "WatchRemoteRun", "RemoteRunInput", "ResolveRemoteCallback"].includes(command.type)
      || ((command.type === "CreateSession" || command.type === "Handoff" || command.type === "ListCommands") && command.remote)) {
    if (!features.remoteRun) fail("PeerUnsupported", "Remote Runs unavailable");
    if (command.type !== "CreateSession") return;
  }
  if ((command.type === "CreateSession" && command.plugins !== undefined) || [
    "InspectPlugin", "InstallPlugin", "ListPlugins", "SetPluginEnabled", "RemovePlugin",
    "GetPluginView", "InvokePluginAction", "SetSessionPlugins", "CallPluginTool",
  ].includes(command.type)) {
    if (!features.plugins) fail("PeerUnsupported", "Upgrade the daemon to support plugins");
    return;
  }
  switch (command.type) {
    case "GetPeerIdentity": case "PairPeer": case "RegisterPeerTarget": case "ListPeers":
    case "SetPeerEnabled": case "GetPeerGrant": case "SetPeerGrant": case "ForgetPeer": case "BindDelegationPeer":
      if (!features.peerBinding) fail("PeerUnsupported", "Upgrade the daemon to support peer binding");
      return;
  }
  if ((peerCommand(command) || command.type === "ListDelegationTargets" || remoteIntent(command, deviceId)) &&
      !supportsRemoteDelegation(features)) fail("PeerUnsupported", "Upgrade the daemon to support remote delegation");
}
