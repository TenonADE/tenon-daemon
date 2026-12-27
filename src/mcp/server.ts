import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  applyItemDelta, decodeCommand, type Command, type PluginTool, type PluginToolArguments, type RemoteToolResult, type SessionEvent, type SessionItem, type StreamData, type StreamEnd,
} from "@tenonade/protocol";
import { Client } from "../api/client.js";
import { fail, isFrameTooLarge, RequestError } from "../core/errors.js";
import { findPartner } from "../core/partners.js";
import { parseRemoteProject, remoteProjectId } from "../core/remote-projects.js";
import { mainline, sessionEntries, sessionPage } from "./read-session.js";
import { definitions, mainSource, questionLimits, remoteSource } from "./tools.js";

export async function sessionItems(client: Client, sessionId: string): Promise<SessionItem[]> {
  try {
    return (await client.request({ type: "GetSnapshot", sessionId })).items;
  } catch (error) {
    if (!isFrameTooLarge(error)) throw error;
  }
  return replay(client, sessionId);
}

// 从头回放到订阅时的水位。
async function* events(client: Client, sessionId: string): AsyncGenerator<SessionEvent> {
  const { streamId, highWater } = await client.request({ type: "Subscribe", sessionId, cursor: 0 });
  let ended = false;
  try {
    if (!highWater) throw new Error("Missing replay high water");
    const messages = on(client, "stream", { close: ["close"] });
    client.credit(streamId, Math.min(highWater, 32));
    for await (const [frame] of messages as AsyncIterable<[StreamData | StreamEnd]>) {
      if (frame.streamId !== streamId) continue;
      if (frame.type === "StreamEnd") { ended = true; break; }
      const { event } = frame;
      yield event;
      if (event.seq === highWater) return;
      if (event.seq + 32 <= highWater) client.credit(streamId, 1);
    }
    throw new Error("Incomplete session replay");
  } finally {
    if (!ended) await client.request({ type: "Unsubscribe", streamId });
  }
}

async function replay(client: Client, sessionId: string): Promise<SessionItem[]> {
  const items = new Map<string, SessionItem>();
  for await (const event of events(client, sessionId)) {
    let item = "item" in event && mainline(event.item) ? event.item : undefined;
    if (event.type === "ItemDelta") {
      const before = items.get(event.itemId);
      if (before) item = applyItemDelta(before, event);
    }
    if (item) items.set(item.id, item);
  }
  return [...items.values()];
}

async function activeTurn(client: Client, sessionId: string) {
  try {
    const { entities } = await client.request({ type: "GetSnapshot", sessionId });
    return entities.find(entity => entity.type === "Turn" && entity.status === "running")?.id;
  } catch (error) {
    if (!isFrameTooLarge(error)) throw error;
  }
  let active: string | undefined;
  for await (const event of events(client, sessionId)) {
    if (event.type === "TurnStarted") active = event.turn.id;
    else if (event.type === "TurnEnded") active = undefined;
  }
  return active;
}

const refused = (error: unknown, code: string) => error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === code;

// 空闲时新开一轮，正在执行就插话。只在明确没送达时换另一种方式，送达不明的不重发。
async function sendMessage(client: Client, sessionId: string, text: string) {
  const start = () => client.request({ type: "SendTurn", sessionId, text });
  try {
    return await start();
  } catch (error) {
    if (!refused(error, "TurnBusy")) throw error;
    let turnId: string | undefined;
    try {
      turnId = await activeTurn(client, sessionId);
    } catch {
      // 本轮引用的会话只能回复一次，不能插话。
      throw error;
    }
    if (!turnId) return start();
    try {
      return await client.request({ type: "SteerTurn", sessionId, turnId, text });
    } catch (error) {
      if (!refused(error, "TurnNotActive")) throw error;
      return start();
    }
  }
}

async function catalog(client: Client, sessionId: string) {
  const { delegationToolsEnabled, partnerToolsEnabled = false, items } = await client.request({ type: "GetSessionInjections", sessionId });
  const { topics } = client.features;
  const main = topics ? items.find(item => item.source.startsWith(mainSource))?.source.slice(mainSource.length) : undefined;
  const builtins = definitions(delegationToolsEnabled || partnerToolsEnabled, items.some(item => item.name === "read_history"),
    items.some(item => item.source === remoteSource),
    client.features.agentApproval && items.some(item => item.source === "tenon" && item.name === "approve"),
    items.some(item => item.source === "tenon" && item.name === "list_projects"),
    items.some(item => item.source === "tenon" && item.name === "session_reference"),
    client.features.resultSubmission && items.some(item => item.source === "tenon" && item.name === "submit_result"),
    topics && items.some(item => item.source === "tenon" && item.name === "propose_topics"), !!main,
    client.features.questionBatches && items.some(item => item.source === "tenon" && item.name === "ask_questions"));
  const tools = items.filter(item => item.kind === "mcpTool" && item.source.startsWith("plugin:"));
  return { builtins, tools, main };
}

export async function call(client: Client, sessionId: string, name: string, args: Record<string, unknown>) {
  const { builtins, tools, main } = await catalog(client, sessionId);
  if (tools.some(tool => tool.name === name)) return send({ type: "CallPluginTool", name, arguments: args });
  const definition = builtins.find(tool => tool.name === name);
  if (!definition) fail("PermissionDenied", "Tool disabled for this session");
  const { properties, required } = definition.inputSchema;
  const missing = required.filter(key => !Object.hasOwn(args, key));
  const unexpected = Object.keys(args).filter(key => !Object.hasOwn(properties, key));
  if (missing.length || unexpected.length) {
    fail("InvalidArguments", name === "ask_questions" ? questionLimits
      : [missing.length && `Missing: ${missing.join(", ")}`, unexpected.length && `Unexpected: ${unexpected.join(", ")}`,
        `Allowed: ${Object.keys(properties).join(", ") || "none"}`].filter(Boolean).join(". "));
  }
  if (name === "read_session" || name === "send_message") {
    // 有的模型会给用不到的可选参数填空白，按没填处理。
    args = Object.fromEntries(Object.entries(args).filter(([key, value]) => key === "text" || typeof value !== "string" || value.trim()));
  }
  function send(value: unknown) {
    const command = decodeCommand(value);
    if (!command) fail("InvalidArguments", "Invalid tool parameters");
    return client.request(command);
  }
  // 校验原文很长，只告诉模型限制。
  function limited(value: unknown, limits: string) {
    let command: Command | undefined;
    try {
      command = decodeCommand(value);
    } catch { /* 统一在下面报错 */ }
    if (!command) fail("InvalidArguments", limits);
    return client.request(command);
  }
  switch (name) {
    case "approve":
    case "escalate":
      if (typeof args.approvalId !== "string" || !args.approvalId ||
          (args.reason !== undefined && (typeof args.reason !== "string" || !args.reason.trim()))) {
        fail("InvalidArguments", "Expected an approval ID and a nonblank reason when provided");
      }
      return send({ type: "DecideAgentApproval", decision: name === "approve" ? "allowOnce" : "escalate", ...args });
    case "delegate": {
      const { baseRef, partner: name, ...fields } = args;
      if ((name === undefined) === (args.targetRuntimeId === undefined)) fail("InvalidArguments", "Set either partner or targetRuntimeId");
      // 省略时内核会用总管自己的目录，那里没有代码。
      if (args.projectId === undefined && args.sourceProjectId === undefined && builtins.some(t => t.name === "list_projects")) {
        fail("InvalidArguments", "Name the project: set projectId, or sourceProjectId for a match on another computer");
      }
      const elsewhere = parseRemoteProject(args.projectId);
      if (elsewhere) {
        if (args.targetPeerId !== undefined && args.targetPeerId !== elsewhere.peerId) {
          fail("InvalidArguments", "This project is on another computer. Omit targetPeerId");
        }
        Object.assign(fields, { targetPeerId: elsewhere.peerId, projectId: elsewhere.projectId });
      }
      const remote = !!elsewhere || args.targetDeviceId !== undefined || args.targetPeerId !== undefined;
      if (name !== undefined) {
        if (remote) fail("InvalidArguments", "Partners run on this computer only");
        const partner = findPartner((await client.request({ type: "ListPartners" })).partners, String(name));
        Object.assign(fields, { partnerId: partner.id, targetRuntimeId: partner.runtimeId });
      }
      const command = { type: "Delegate", sessionId, ...fields, ...(remote && { fetch: false }) };
      // 界面把这种链接显示成带实时状态的标签。
      const delegate = async (value: unknown) => ({ ...await send(value), link: "tenon://delegation/" + encodeURIComponent(String(args.delegationId)) });
      if (baseRef === undefined) return delegate(command);
      const match = typeof baseRef === "string" && /^(branch|commit):(.+)$/.exec(baseRef);
      if (!match || !remote) fail("InvalidArguments", "Expected remote target and branch:… or commit:…");
      return delegate({ ...command, base: { type: match[1] === "branch" ? "Branch" : "Commit", value: match[2] } });
    }
    case "session_reference":
      if (args.cursor !== undefined && args.text !== undefined) fail("InvalidArguments", "Choose read or reply");
      return send({ type: args.text === undefined ? "ReadReference" : "ReplyToReference", ...args });
    case "list_projects": {
      const { projects } = await client.request({ type: "ListProjects" });
      const local = projects.map(({ id, name, path }) => ({ id, name, path }));
      if (!client.features.remoteProjects) return local;
      const { computers } = await client.request({ type: "ListRemoteProjects" });
      return [...local, ...computers.flatMap(({ peerId, name: computer, projects }) => projects.map(({ id, ...project }) =>
        ({ id: remoteProjectId({ peerId, projectId: id }), ...project, computer })))];
    }
    case "list_runtimes": {
      if (args.projectId !== undefined) {
        const project = parseRemoteProject(args.projectId) ?? fail("InvalidArguments", "Expected a project on another computer");
        return send({ type: "ListDelegationTargets", sessionId, ...project });
      }
      if (args.sourceProjectId !== undefined && (typeof args.sourceProjectId !== "string" || !args.includeRemote)) {
        fail("InvalidArguments", "Expected a remote source project");
      }
      const targets = { type: "ListDelegationTargets", sessionId, sourceProjectId: args.sourceProjectId } as const;
      if (args.includeRemote !== undefined && typeof args.includeRemote !== "boolean") fail("InvalidArguments", "Expected boolean");
      const { partners } = await client.request({ type: "ListPartners" });
      return { ...await send(args.includeRemote ? targets : { type: "ListRuntimes" }),
        ...(partners.length && { partners: partners.map(({ id: _id, ...partner }) => partner) }) };
    }
    case "list_sessions": {
      const project = parseRemoteProject(args.projectId);
      if (!project) return send({ type: "ListSessions", ...args });
      const { sessions, truncated } = await client.request({ type: "ListPeerSessions", ...project });
      return { readOnly: true, sessions: sessions.map(({ id, title, runtimeId, updatedAt }) => ({ id, title, runtimeId, updatedAt })),
        ...(truncated && { note: "Only the most recent sessions are listed." }) };
    }
    case "read_session": {
      if (main && args.sessionId === undefined && args.delegationId === undefined) {
        const { cursor, query } = args;
        if (Object.values(args).some(value => typeof value !== "string")) fail("InvalidArguments", "Expected cursor or query text");
        return sessionPage(sessionEntries(await sessionItems(client, main)), cursor as string, query as string);
      }
      const { revision, ...ids } = args;
      const { delegationId, cursor, query } = ids;
      if (Object.values(ids).some(value => typeof value !== "string") || (args.sessionId === undefined) === (delegationId === undefined) ||
          (revision !== undefined && (!Number.isSafeInteger(revision) || delegationId === undefined))) {
        fail("InvalidArguments", "Specify either sessionId or delegationId. revision is an integer and needs delegationId");
      }
      if (delegationId !== undefined) {
        const { type: _type, localSessionId: _local, ...page } = await client.request({
          type: "ReadDelegation", delegationId: delegationId as string, revision: revision as number,
          cursor: cursor as string, query: query as string,
        });
        return page;
      }
      let items: SessionItem[];
      try {
        items = await sessionItems(client, (args.sessionId ?? sessionId) as string);
      } catch (error) {
        // 下级之外的会话，再按本轮的引用和负责的远端项目找。
        if (!args.sessionId || !(error instanceof RequestError && error.detail.type === "CommandError" && !error.detail.sessionId &&
            ["SessionNotFound", "NotFound", "PermissionDenied"].includes(error.detail.code))) throw error;
        const page = await client.request({ type: "ReadReference", sessionId: args.sessionId as string, cursor: cursor as string });
        if (query !== undefined) fail("InvalidArguments", "Search is unavailable for this session. Omit query and page with cursor");
        // 本机有却不在授权范围内的才是本机引用，其余都在别的电脑上，只能读。
        return error.detail.code === "PermissionDenied" ? page : { readOnly: true, ...page };
      }
      return sessionPage(sessionEntries(items), cursor as string, query as string);
    }
    case "submit_result": {
      return limited({ type: "SubmitResult", sessionId, ...args },
        "Limits: summary 1200 characters, openIssues 5 items of 200, decision 300. outcome: done, partial or blocked");
    }
    case "propose_topics": return limited({ type: "ProposeTopics", sessionId, ...args },
      "Give 1 to 5 topics. Limits: title 80 characters, message 2000, toDecide 300. None may be blank");
    case "ask_questions":
      await limited({ type: "AskQuestions", sessionId, ...args }, questionLimits);
      return { type: "Ok" as const, message: "The card is your entire reply. End your turn immediately with no further text, including acknowledgments or summaries." };
    case "submit_topic": {
      const { evidence, noEvidenceReason, ...fields } = args;
      // 两项都填时以证据为准，空数组不算证据。
      const empty = evidence === undefined || Array.isArray(evidence) && !evidence.length;
      return limited({ type: "SubmitTopic", sessionId, ...fields, ...(empty ? { noEvidenceReason } : { evidence }) },
        "Give a conclusion (4000 characters) and either evidence (1 to 20 items of 1000) or noEvidenceReason (300). Limits: openIssues 5 items of 200, files 50 unique paths of 1024");
    }
    case "send_message": {
      const { delegationId, messageId = randomUUID(), text } = args;
      if ((delegationId === undefined) === (args.sessionId === undefined) || delegationId === undefined && args.messageId !== undefined ||
          Object.values(args).some(value => typeof value !== "string" || !value)) {
        fail("InvalidArguments", "Use text with sessionId, or with delegationId and optional messageId");
      }
      const remote = (steer: boolean) =>
        send({ type: "SendRemoteMessage", key: { parentSessionId: sessionId, delegationId }, messageId, steer, text });
      try {
        if (delegationId === undefined) return await sendMessage(client, args.sessionId as string, text as string);
        const { localSessionId } = await client.request({ type: "ReadDelegation", delegationId: delegationId as string });
        if (localSessionId) return await sendMessage(client, localSessionId, text as string);
        return await remote(true).catch(error => {
          // 同一 messageId 上次可能已改为新开一轮送达，再核对一次。内容真的不同时仍会报 RequestConflict。
          if (refused(error, "TurnNotActive") || refused(error, "RequestConflict")) return remote(false);
          throw error;
        });
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        const { detail } = error;
        if (detail.type === "UnsupportedCapability" && detail.capability === "steer") {
          throw new RequestError({ ...detail, message: "Not delivered: this agent cannot take messages while working. Wait for its result, or cancel and delegate again." });
        }
        if (delegationId === undefined || detail.type !== "CommandError") throw error;
        // 换新的 messageId 会变成另一条消息，重试要用原来的。
        throw new RequestError({ ...detail, message: `${detail.message}. messageId: ${messageId}` });
      }
    }
    case "cancel":
      if ((args.delegationId === undefined) === (args.sessionId === undefined)) {
        fail("InvalidArguments", "Specify either delegationId or sessionId");
      }
      return args.delegationId !== undefined ? send({ type: "CancelDelegation", sessionId, ...args })
        : send({ type: "CancelSession", ...args });
    case "get_delegation_tree": return send({ type: "GetDelegationTree", sessionId });
    case "read_history": return send({ type: "ReadHistory", sessionId, ...args });
    default: fail("InvalidArguments", "Unknown tool");
  }
}

export async function serveMcp(socket: string, sessionId: string, runId?: string, transport = new StdioServerTransport()) {
  const client = await Client.connect(socket, { sessionId, runId });
  // 使用同一份 JSON Schema 向 harness 披露工具和估算注入量，避免二次转换改变定义。
  const server = new Server({ name: "tenon", version: "0.1.0" }, { capabilities: { tools: {} } });
  const remote = async (name: string, args: PluginToolArguments) => {
    const result = await client.request({ type: "CallPluginTool", name, arguments: args });
    return JSON.parse(result.text);
  };
  server.setRequestHandler("tools/list", async () => {
    if (sessionId === "remote-run") return { tools: await remote("tools/list", {}) as PluginTool[] };
    const { builtins, tools } = await catalog(client, sessionId);
    if (!tools.length) return { tools: builtins };
    const { plugins } = await client.request({ type: "ListPlugins" });
    const pluginTools = tools.flatMap(({ source, name }) => {
      const plugin = plugins.find(p => source === "plugin:" + p.manifest.id);
      return plugin?.manifest.contributes.session?.tools?.filter(tool => tool.name === name) ?? [];
    });
    return { tools: [...builtins, ...pluginTools] };
  });
  server.setRequestHandler("tools/call", async ({ params }) => {
    try {
      if (sessionId === "remote-run") {
        const result: RemoteToolResult = await remote("call:" + params.name, (params.arguments ?? {}) as PluginToolArguments);
        return { isError: result.isError, content: [{ type: "text", text: result.text }] };
      }
      const result = await call(client, sessionId, params.name, params.arguments ?? {});
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      const detail = error instanceof RequestError ? error.detail : { code: "ToolError", message: (error as Error).message };
      return { isError: true, content: [{ type: "text", text: JSON.stringify(detail) }] };
    }
  });
  server.onclose = () => client.close();
  client.once("close", () => void server.close());
  try {
    await server.connect(transport);
    return server;
  } catch (error) {
    client.close();
    throw error;
  }
}
