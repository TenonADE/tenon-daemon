import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import { Command, Option } from "commander";
import type { ApprovalDecision, DelegationBase, DelegationDecision, SessionPlugin, SetRelay, StreamData, StreamEnd } from "@tenonade/protocol";
import { parseRelayCredential, relayBackup, sharePairingLink } from "@tenonade/protocol/connection";
import { Client } from "../api/client.js";
import { isFrameTooLarge, RequestError } from "../core/errors.js";
import { findPartner, sameName } from "../core/partners.js";
import { parseRemoteProject } from "../core/remote-projects.js";
import { addProject, baseInstructions, paths, proxySettings, readDirectAssist, readLan, readProjects, readRelay, setDirectAssist, setLan, setRelay } from "../paths.js";
import { attachmentChunk } from "../storage/attachments.js";
import { projectList, repository, withRepositoryKey } from "../workspaces/metadata.js";
import { answerInput, configurable, pairingInput, repeat, selection, tokenInput } from "./input.js";
import { service } from "./service.js";
import { startDetached, startForeground, status, stop } from "./daemon.js";
import { runUpdate } from "../update/worker.js";

function print(value: unknown) {
  console.log(JSON.stringify(value));
}

const offline = (error: unknown) => ["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "");

async function withClient(use: (client: Client) => Promise<unknown>) {
  const client = await Client.connect(paths().socket);
  try {
    const result = await use(client);
    if (result !== undefined) print(result);
  } finally {
    client.close();
  }
}

async function upload(client: Client, files: string[]) {
  const ids: string[] = [];
  for (const file of files) {
    const content = await readFile(file);
    const attachmentId = randomUUID();
    let received = 0;
    do {
      const data = content.subarray(received, received + attachmentChunk).toString("base64");
      ({ received } = await client.request({ type: "UploadAttachment", attachmentId, name: basename(file),
        size: content.length, offset: received, data }));
    } while (received < content.length);
    ids.push(attachmentId);
  }
  return ids as [string, ...string[]];
}

async function watch(client: Client, sessionId: string, cursor: number) {
  for (;;) {
    const { streamId } = await client.request({ type: "Subscribe", sessionId, cursor });
    const messages = on(client, "stream", { close: ["close"] });
    client.credit(streamId, 32);
    let snapshot = false;
    for await (const [message] of messages as AsyncIterable<[StreamData | StreamEnd]>) {
      if (message.streamId !== streamId) continue;
      if (message.type === "StreamEnd") break;
      const { event } = message;
      if (event.type === "SnapshotRequired") {
        snapshot = true;
        continue;
      }
      print(event);
      cursor = event.seq;
      client.credit(streamId, 1);
    }
    if (!snapshot) return;
    try {
      const current = await client.request({ type: "GetSnapshot", sessionId });
      print(current);
      cursor = current.cursor;
    } catch (error) {
      if (!isFrameTooLarge(error)) throw error;
    }
  }
}

function bindingOptions(command: Command) {
  return command.option("--plugin <id>", "Bind a session plugin (repeatable)", repeat)
    .option("--managed-project <id>", "Add a Domo project (repeatable)", repeat)
    .option("--remote-project <peerId:projectId>", "Add a Domo project on a connected computer (repeatable)", repeat);
}

// 远端的项目和会话都写作 <peerId>:<id>。
function remoteId(value: string) {
  const { peerId, projectId: id } = parseRemoteProject(value) ?? {};
  if (!peerId || !id) throw new Error("Expected <peerId>:<id>");
  return { peerId, id };
}

type BindingArgs = { plugin?: string[]; managedProject?: string[]; remoteProject?: string[] };

function bindings(args: BindingArgs, current?: SessionPlugin): SessionPlugin[] {
  const ids = new Set(args.plugin);
  if (!args.managedProject && !args.remoteProject) return [...ids].map(pluginId => ({ pluginId }));
  ids.delete("super-agent");
  const projectIds = args.managedProject ? [...new Set(args.managedProject)] : current?.projectIds;
  const remote = args.remoteProject?.map(remoteId).map(({ peerId, id }) => ({ peerId, projectId: id })) ?? current?.remoteProjects;
  return [{ pluginId: "super-agent", ...(projectIds && { projectIds: projectIds as SessionPlugin["projectIds"] }),
    ...(remote && { remoteProjects: remote as SessionPlugin["remoteProjects"] }) }, ...[...ids].map(pluginId => ({ pluginId }))];
}

const remoteOption = () => new Option("--peer <peerId>", "Computer to run the assistant on. Its tools still run on this computer");

function remoteTarget(peerId?: string) {
  return peerId === undefined ? undefined : { peerId };
}

export function program() {
  const cli = new Command().name("tenon");
  const daemon = cli.command("daemon");
  daemon.command("start").option("--detach", "Run in the background")
    .option("--shell-env", "Load environment variables from the login shell")
    .addOption(new Option("--updating").hideHelp()).action(async ({ detach, shellEnv, updating }) => {
    if (detach) print(await startDetached(shellEnv, updating));
    else await startForeground(shellEnv);
  });
  daemon.command("status").action(async () => print(await status()));
  daemon.command("stop").option("--force", "Stop even when installed as a service, until the next login")
    .option("--if-idle", "Stop only when no work is running, otherwise leave it running and print its status")
    .addOption(new Option("--expected-pid <pid>").hideHelp())
    .action(async ({ force, ifIdle, expectedPid }) => {
      const pid = expectedPid === undefined ? 0 : Number(expectedPid);
      if (expectedPid !== undefined && (!Number.isSafeInteger(pid) || pid < 2)) throw new Error("Invalid daemon PID");
      print(await stop({ force, idle: ifIdle, expectedPid: pid }));
    });

  // 由系统的一次性任务运行，执行 daemon 已受理的更新。
  cli.command("update-worker", { hidden: true }).action(runUpdate);

  const services = cli.command("service");
  services.command("status").action(async () => print(await service("status")));
  for (const action of ["install", "uninstall"] as const) {
    services.command(action).option("--next-login", "Only change the login item and leave the running daemon alone (macOS)")
      .action(async ({ nextLogin }) => print(await service(action, undefined, nextLogin)));
  }

  const lan = cli.command("lan");
  const configure = async (enabled?: boolean, value?: string) => {
    const port = value === undefined ? undefined : Number(value);
    if (port !== undefined && (!/^\d+$/.test(value!) || port < 1 || port > 65535)) throw new Error("Expected a port from 1 to 65535");
    try {
      return await withClient(async client => {
        const result = enabled === undefined ? await client.request({ type: "GetLanStatus" })
          : await client.request({ type: "SetLanEnabled", enabled, port });
        return { enabled: result.enabled, port: result.port };
      });
    } catch (error) {
      if (!offline(error)) throw error;
      print(enabled === undefined ? readLan(paths().config) : setLan(paths().config, enabled, port));
    }
  };
  lan.command("enable").option("--port <N>", "Listening port").action(({ port }) => configure(true, port));
  lan.command("disable").action(() => configure(false));
  lan.command("status").action(() => configure());

  const directAssist = cli.command("direct-assist");
  for (const op of ["status", "enable", "disable"]) {
    directAssist.command(op).action(async () => {
      const enabled = op === "enable";
      try {
        return await withClient(async client => {
          const { type: _type, ...status } = await client.request(op === "status"
            ? { type: "GetDirectAssist" } : { type: "SetDirectAssist", enabled });
          return status;
        });
      } catch (error) {
        if (!offline(error)) throw error;
        print({ enabled: op === "status" ? readDirectAssist(paths().config) : setDirectAssist(paths().config, enabled) });
      }
    });
  }

  const relay = cli.command("relay").description("Choose the relay for incoming connections to this computer");
  const configureRelay = async (change?: Omit<SetRelay, "type">) => {
    try {
      return await withClient(async client => {
        const { type: _type, ...status } = await client.request(change ? { type: "SetRelay", ...change } : { type: "GetRelayStatus" });
        return status;
      });
    } catch (error) {
      if (!offline(error)) throw error;
      print(change ? setRelay(paths(), change) : readRelay(paths().config));
    }
  };
  relay.command("enable").option("--url <url>", "Relay address, such as wss://relay.example.com")
    .option("--stdin", "Read a relay key, one-time credential or backup from stdin")
    .option("--ordinary", "Use text-only fallback without a key (defaults to relay.tenon.fans)")
    .option("--auto", "Use the saved key or request one, otherwise use basic relay")
    .action(async ({ url, stdin, ordinary, auto }) => {
      if ([auto, ordinary, stdin].filter(Boolean).length > 1) throw new Error("Use --auto, --ordinary or --stdin");
      const token = stdin ? await tokenInput() : undefined;
      if (token?.startsWith("tenon-relay:")) {
        if (url) throw new Error("The credential already contains a relay URL");
        const command = parseRelayCredential(token);
        if (command.accessToken) return configureRelay(command);
        return withClient(client => client.request(command));
      }
      return configureRelay({ enabled: true, url, ...(auto ? { autoIssue: true } : ordinary || (url && !stdin) ? { full: false } : {}), accessToken: token });
    });
  relay.command("backup <file>").description("Save this relay key privately, without pairing identities").action((file: string) =>
    withClient(async client => {
      const backup = await client.request({ type: "ExportRelayKey" });
      await writeFile(file, relayBackup(backup) + "\n", { flag: "wx", mode: 0o600 });
      return { saved: true };
    }));
  relay.command("disable").action(() => configureRelay({ enabled: false }));
  relay.command("status").action(() => configureRelay());

  cli.command("pair").description("Prepare remote access and invite one device for five minutes")
    .option("--lan-only", "Enable LAN access and issue a local-only invitation")
    .option("--configured", "Use only existing settings and return the original native link")
    .action(({ lanOnly, configured }) => withClient(async client => {
      if (lanOnly && configured) throw new Error("Use --lan-only or --configured");
      const { link, expiresAt } = await client.request({ type: "CreatePairingOffer", ...(!configured && { crossNetwork: !lanOnly }) });
      return { name: client.device?.name, link: configured ? link : sharePairingLink(link), expiresAt: new Date(expiresAt).toISOString() };
    }));
  const clients = cli.command("clients");
  clients.command("list").action(() => withClient(client => client.request({ type: "ListTrustedClients" })));
  clients.command("revoke <clientId>").action((clientId: string) =>
    withClient(client => client.request({ type: "RevokeTrustedClient", clientId })));

  const peer = cli.command("peer");
  peer.command("identity").action(() => withClient(client => client.request({ type: "GetPeerIdentity" })));
  peer.command("pair").requiredOption("--stdin", "Read a single-use invitation from stdin").action(async () => {
    const link = await pairingInput();
    return withClient(client => client.request({ type: "PairPeer", link }));
  });
  peer.command("list").action(() => withClient(client => client.request({ type: "ListPeers" })));
  for (const action of ["enable", "disable"]) {
    peer.command(action + " <peerId>").action(peerId =>
      withClient(client => client.request({ type: "SetPeerEnabled", peerId, enabled: action === "enable" })));
  }
  peer.command("grant <peerId>").description("View or change access granted to a peer")
    .addOption(new Option("--enabled <boolean>", "Enable or disable inbound access").choices(["true", "false"]))
    .action((peerId, { enabled }) => withClient(client => client.request(enabled === undefined ? { type: "GetPeerGrant", peerId }
      : { type: "SetPeerGrant", peerId, enabled: enabled === "true" })));
  peer.command("forget <peerId>").action(peerId => withClient(client => client.request({ type: "ForgetPeer", peerId })));

  const plugin = cli.command("plugin");
  plugin.command("inspect <dir>").action(dir =>
    withClient(client => client.request({ type: "InspectPlugin", path: resolve(dir) })));
  plugin.command("install <dir>").option("--link", "Link the source directory to pick up changes on restart")
    .option("-y, --yes", "Trust this directory and skip confirmation").action((dir, { link, yes }) => withClient(async client => {
      const path = resolve(dir);
      const preview = await client.request({ type: "InspectPlugin", path });
      console.error(JSON.stringify(preview, null, 2));
      if (!yes) {
        const reader = createInterface({ input: process.stdin, output: process.stderr });
        try {
          process.stderr.write("This plugin will run as your user. Trust and install it? [y/N] ");
          const answer = await reader[Symbol.asyncIterator]().next();
          if (answer.done || !/^y(es)?$/i.test(answer.value.trim())) throw new Error("Installation cancelled");
        } finally {
          reader.close();
        }
      }
      return client.request({ type: "InstallPlugin", path, digest: preview.digest, link });
    }));
  plugin.command("list").action(() => withClient(client => client.request({ type: "ListPlugins" })));
  for (const action of ["enable", "disable"]) {
    const toggle = plugin.command(action + " <pluginId>");
    if (action === "enable") {
      toggle.addOption(new Option("--all-sessions <enabled>").choices(["true", "false"]).hideHelp());
    }
    toggle.action((pluginId, { allSessions }) => withClient(client => client.request({
      type: "SetPluginEnabled", pluginId, enabled: action === "enable",
      autoBind: allSessions === undefined ? undefined : allSessions === "true",
    })));
  }
  plugin.command("remove <pluginId>").action(pluginId =>
    withClient(client => client.request({ type: "RemovePlugin", pluginId })));
  plugin.command("view <pluginId> <viewId>").description("Read a native panel, card or page")
    .option("--session <sessionId>").option("--project <projectId>")
    .action((pluginId, viewId, { session, project }) => withClient(client =>
      client.request({ type: "GetPluginView", pluginId, viewId, sessionId: session, projectId: project })));
  plugin.command("run <pluginId> <actionId>").option("--values <json>", "JSON object keyed by field ID", "{}")
    .option("--view <viewId>").option("--item <itemId>").option("--session <sessionId>").option("--project <projectId>")
    .action((pluginId, actionId, { values, view, item, session, project }) => withClient(client =>
      client.request({ type: "InvokePluginAction", pluginId, actionId, viewId: view, itemId: item, sessionId: session, projectId: project,
        values: JSON.parse(values) })));

  const project = cli.command("project");
  project.command("add <path>").action(async (path: string) => {
    try {
      return await withClient(client => client.request({ type: "AddProject", path: resolve(path) }));
    } catch (error) {
      if (!offline(error)) throw error;
      const project = addProject(paths().config, path);
      print(await withRepositoryKey({ ...project, repository: repository(project.path) }));
    }
  });
  // 移除前要核对运行中的任务和 Super Agent，只能由 daemon 执行。
  project.command("remove <projectId>").description("Unregister a project. Files and task history are kept.").action(projectId =>
    withClient(client => client.request({ type: "RemoveProject", projectId })));
  project.command("search <projectId> [query]").description("Find project files, skipping ignored ones")
    .option("--limit <count>", "Maximum number of files", "20").action((projectId, query = "", { limit }) =>
      withClient(client => client.request({ type: "SearchFiles", projectId, query, limit: Number(limit) })));
  project.command("list").option("--remote", "List projects on connected computers").action(async ({ remote }) => {
    if (remote) return withClient(client => client.request({ type: "ListRemoteProjects" }));
    try {
      return await withClient(client => client.request({ type: "ListProjects" }));
    } catch (error) {
      if (!offline(error)) throw error;
      print({ type: "ListProjectsResult", projects: await Promise.all(projectList(readProjects(paths().config)).map(withRepositoryKey)) });
    }
  });

  cli.command("commands").description("List slash commands for a session, or for a new session")
    .option("--session <id>").option("--project <id>").option("--runtime <id>").action(({ session, project, runtime }) =>
      withClient(client => client.request({ type: "ListCommands", sessionId: session, projectId: project, runtimeId: runtime })));

  const session = cli.command("session");
  session.command("search <query>").description("Search user messages and assistant replies, including archived sessions")
    .option("--session <id>", "Search only this session")
    .option("--limit <count>", "Maximum number of messages", "20").action((query, { limit, session }) =>
      withClient(client => client.request({ type: "SearchMessages", sessionId: session, query, limit: Number(limit) })));
  session.command("files <sessionId> [query]").description("Find files in the directory a session works in, skipping ignored ones")
    .option("--limit <count>", "Maximum number of files", "20").action((sessionId, query = "", { limit }) =>
      withClient(client => client.request({ type: "SearchFiles", sessionId, query, limit: Number(limit) })));
  session.command("fork <sessionId>").option("--turn <id>").option("--item <id>").option("--title <title>")
    .option("--budget <tokens>").action((sessionId, args) => {
      if (!!args.turn === !!args.item) throw new Error("Specify either --turn or --item");
      return withClient(client => client.request({ type: "ForkSession", sessionId, title: args.title,
        at: args.turn ? { kind: "turn", id: args.turn } : { kind: "item", id: args.item },
        replayBudgetTokens: args.budget === undefined ? undefined : Number(args.budget) }));
    });
  const topic = cli.command("topic").description("Side conversations of a Domo");
  topic.command("list <superAgentId>").option("--archived", "Include archived topics").action((superAgentId, { archived }) =>
    withClient(async client => {
      const { sessions } = await client.request({ type: "ListSessions", includeArchived: archived });
      return sessions.filter(s => s.topicOf === superAgentId);
    }));
  topic.command("questions <sessionId>").description("List pending questions").action(sessionId =>
    withClient(async client => {
      const { sessionItems } = await import("../mcp/server.js");
      return (await sessionItems(client, sessionId)).filter(item => item.type === "questionBatch" && item.status === "pending");
    }));
  topic.command("answer <sessionId> <itemId> <results> [text]")
    .description('Send a JSON array in question order, e.g. [{"option":0},{},{"text":"Other"}], with an optional message')
    .action((sessionId, itemId, results, text = "") => withClient(client =>
      client.request({ type: "SendTurn", sessionId, answers: { itemId, results: JSON.parse(results) }, text })));
  configurable(topic.command("open <superAgentId>").option("--runtime <id>", "Defaults to the Domo's runtime")
    .addOption(new Option("--turn <id>", "Start from this point of the main conversation").conflicts(["item", "continue", "proposal"]))
    .addOption(new Option("--item <id>", "Start from this message of the main conversation").conflicts(["continue", "proposal"]))
    .addOption(new Option("--continue <topicId>", "Carry over a compact context from this topic").conflicts("proposal"))
    .option("--archive-previous", "Archive the topic given to --continue")
    .addOption(new Option("--proposal <itemId:topicId>", "Start a topic the Domo suggested").conflicts(["title", "message"]))
    .option("--title <title>").option("--message <text>", "Send this first message")).action((sessionId, args) => {
      const [itemId, topicId] = args.proposal?.split(":") ?? [];
      if (args.proposal !== undefined && !(itemId && topicId)) throw new Error("Expected <itemId:topicId>");
      return withClient(client => client.request({ type: "OpenTopic", sessionId, runtimeId: args.runtime, config: selection(args), title: args.title,
        at: args.turn ? { kind: "turn", id: args.turn } : args.item ? { kind: "item", id: args.item } : undefined,
        continueFrom: args.continue, archivePrevious: args.archivePrevious, proposal: itemId && topicId ? { itemId, topicId } : undefined,
        message: args.message === undefined ? undefined : { text: args.message } }));
    });
  session.command("unattended <sessionId> <state>").action((sessionId, state) => {
    if (state !== "on" && state !== "off") throw new Error("Expected on or off");
    return withClient(client => client.request({ type: "SetUnattended", sessionId, enabled: state === "on" }));
  });
  session.command("super-agent <sessionId>").description("View or change Domo settings")
    .addOption(new Option("--role <text>").conflicts(["roleFile", "clearRole"]))
    .addOption(new Option("--role-file <path>").conflicts("clearRole"))
    .option("--clear-role", "Remove the custom role instructions")
    .action((sessionId, { role, roleFile, clearRole }) => withClient(async client => {
      const roleInstructions = clearRole ? null : roleFile === undefined ? role : await readFile(roleFile, "utf8");
      if (roleInstructions === undefined) {
        const { sessions } = await client.request({ type: "ListSessions", includeArchived: true });
        const session = sessions.find(s => s.id === sessionId);
        if (!session) throw new Error("Unknown session: " + sessionId);
        return session;
      }
      return client.request({ type: "SetSuperAgentSettings", sessionId, roleInstructions });
    }));
  session.command("cancel <sessionId>").action(sessionId =>
    withClient(client => client.request({ type: "CancelSession", sessionId })));
  session.command("list").option("--project <id>").option("--archived", "Include archived sessions").action(({ project, archived }) =>
    withClient(client => client.request({ type: "ListSessions", projectId: project, includeArchived: archived })));
  session.command("rename <sessionId> <title>").action((sessionId, title) =>
    withClient(client => client.request({ type: "UpdateSession", sessionId, title })));
  for (const [action, change] of Object.entries({ archive: { archived: true }, unarchive: { archived: false }, pin: { pinned: true }, unpin: { pinned: false } })) {
    session.command(action + " <sessionId>").action(sessionId =>
      withClient(client => client.request({ type: "UpdateSession", sessionId, ...change })));
  }
  const runtime = cli.command("runtime");
  runtime.command("check-update <runtimeId>").action(runtimeId =>
    withClient(client => client.request({ type: "CheckRuntimeUpdate", runtimeId })));
  runtime.command("update <runtimeId>").action(runtimeId =>
    withClient(client => client.request({ type: "UpdateRuntime", runtimeId })));
  runtime.command("quota <runtimeId>").action(runtimeId => withClient(client => client.request({ type: "RefreshQuota", runtimeId })));
  runtime.command("refresh <runtimeId>").action(runtimeId => withClient(client => client.request({ type: "RefreshRuntime", runtimeId })));
  for (const list of [runtime.command("list"), cli.command("runtimes")]) {
    list.option("--include-remote").option("--from <sessionId>").action(({ includeRemote, from }) => {
      if (includeRemote && !from) throw new Error("--include-remote requires --from");
      return withClient(client => includeRemote ? client.request({ type: "ListDelegationTargets", sessionId: from })
        : client.request({ type: "ListRuntimes" }));
    });
  }
  const create = session.command("create").option("--project <id>", "Omit for a Domo or a private workspace").requiredOption("--runtime <id>")
    .option("--worktree", "Start in a new Git worktree")
    .option("--base-branch <name>", "Local starting branch for --worktree (default: current commit)")
    .option("--branch <name>", "Create a branch in the new worktree (default: detached)")
    .addOption(new Option("--can-delegate <boolean>").choices(["true", "false"]))
    .option("--unattended", "Auto-approve one-time or session permissions, including in child sessions")
    .option("--no-delegation-tools", "Skip delegation tools");
  bindingOptions(configurable(create).addOption(remoteOption())).option("--title <text>").action(args => {
    if (args.worktree && !args.project || !args.worktree && (args.baseBranch || args.branch)) {
      throw new Error("Use --project and --worktree together for a new worktree");
    }
    const remote = remoteTarget(args.peer);
    return withClient(client => client.request({
      type: "CreateSession", projectId: args.project, runtimeId: args.runtime, config: selection(args), remote, title: args.title,
      ...(args.worktree && { worktree: { baseBranch: args.baseBranch, branchName: args.branch?.trim() || undefined } }),
      ...((args.plugin || args.managedProject || args.remoteProject) && { plugins: bindings(args) }),
      unattended: args.unattended, canDelegate: args.canDelegate !== "false", delegationTools: args.delegationTools,
    }));
  });
  bindingOptions(session.command("plugins <sessionId>")).option("--clear", "Unbind all session plugins")
    .action((sessionId, args) => withClient(async client => {
      if (!!args.clear === !!(args.plugin || args.managedProject || args.remoteProject)) throw new Error("Specify bindings or --clear");
      const { sessions } = await client.request({ type: "ListSessions", includeArchived: true });
      const session = sessions.find(s => s.id === sessionId);
      // 只改负责的项目时保留其他绑定，避免顺手关掉记忆。
      const plugin = args.plugin ?? ((args.managedProject || args.remoteProject) && session?.plugins?.map(p => p.pluginId));
      return client.request({ type: "SetSessionPlugins", sessionId, plugins: bindings({ ...args, plugin },
        session?.plugins?.find(p => p.pluginId === "super-agent")) });
    }));
  configurable(cli.command("send <sessionId> <text>")).option("--reference <sessionId>", "Mention a session (repeatable)", repeat)
    .option("--remote-reference <peerId:sessionId>", "Mention a session on a connected computer, read-only (repeatable)", repeat)
    .option("--attach <file>", "Attach a file or image (repeatable)", repeat)
    .action((sessionId, text, args) => withClient(async client => client.request({
      type: "SendTurn", sessionId, text, config: selection(args), references: args.reference,
      remoteReferences: args.remoteReference?.map(remoteId).map(({ peerId, id }: ReturnType<typeof remoteId>) => ({ peerId, sessionId: id })),
      attachments: args.attach && await upload(client, args.attach),
    })));
  configurable(cli.command("delegate").requiredOption("--from <sessionId>").option("--runtime <id>")
    .option("--partner <name>", "Use a partner's agent, model and instructions")
    .option("--device <deviceId>").option("--peer <peerId>", "Select a peer by pinned public key")
    .option("--source-project <id>", "Managed source project for remote delegation")
    .addOption(new Option("--branch <name>").conflicts("commit")).option("--commit <id>")
    .option("--fetch", "Let the peer fetch a missing base from a configured remote")
    .addOption(new Option("--can-delegate <boolean>", "Allow the child session to delegate").choices(["true", "false"]).default("false"))
    .option("--id <delegationId>", "Reuse this ID on retry").option("--project <id>").option("--task <text>")
    .option("--stdin", "Read the task verbatim from stdin")
    .addOption(new Option("--notify <mode>").choices(["after_turn", "steer", "none"])))
    .action(async args => {
      if (args.task !== undefined && args.stdin) throw new Error("Cannot combine --task and --stdin");
      const remote = args.peer !== undefined || args.device !== undefined;
      const base: DelegationBase | undefined = args.branch !== undefined ? { type: "Branch", value: args.branch }
        : args.commit !== undefined ? { type: "Commit", value: args.commit } : undefined;
      if (!remote && (base || args.fetch)) throw new Error("Remote base and fetch require --peer or --device");
      if (args.task === undefined && !args.stdin && process.stdin.isTTY) throw new Error("Provide a task via --task or stdin");
      const task = args.task ?? await text(process.stdin);
      if (!task) throw new Error("Task cannot be empty");
      if ((args.partner === undefined) === (args.runtime === undefined)) throw new Error("Provide either --partner or --runtime");
      if (args.partner !== undefined && remote) throw new Error("Partners run on this computer only");
      return withClient(async client => {
        const partner = args.partner === undefined ? undefined
          : findPartner((await client.request({ type: "ListPartners" })).partners, args.partner);
        return client.request({
          type: "Delegate", sessionId: args.from, canDelegate: args.canDelegate === "true",
          targetRuntimeId: partner?.runtimeId ?? args.runtime, partnerId: partner?.id, projectId: args.project,
          targetPeerId: args.peer, targetDeviceId: args.device, sourceProjectId: args.sourceProject, base, fetch: remote ? !!args.fetch : undefined,
          delegationId: args.id ?? randomUUID(), task, notification: args.notify, config: selection(args),
        });
      }).catch(error => {
        if (!args.fetch && error instanceof RequestError && error.detail.type === "CommandError" &&
            ["RemoteCommitMissing", "RemoteBranchMissing"].includes(error.detail.code)) {
          throw new RequestError({ ...error.detail, message: "Peer lacks the base commit. Push it and retry with --fetch" });
        }
        throw error;
      });
    });
  const assist = cli.command("assist");
  assist.command("status").action(() => withClient(client => client.request({ type: "GetAssistSettings" })));
  assist.command("set").addOption(new Option("--title <mode>").choices(["auto", "model", "off"]))
    .addOption(new Option("--suggestion <mode>").choices(["auto", "model", "off"]))
    .option("--runtime <id>").option("--model <id>")
    .action(({ title, suggestion, runtime, model }) => {
      if (!title && !suggestion) throw new Error("Provide --title or --suggestion");
      const specified = title === "model" || suggestion === "model";
      if (specified ? !runtime || !model : runtime !== undefined || model !== undefined) {
        throw new Error("Use --runtime and --model together with --title model or --suggestion model");
      }
      const choice = (mode: "auto" | "model" | "off") => mode === "model" ? { mode, runtimeId: runtime, model } : { mode };
      return withClient(client => client.request({ type: "SetAssistSettings",
        ...(title && { title: choice(title) }), ...(suggestion && { suggestion: choice(suggestion) }),
      }));
    });
  const context = cli.command("context").description("Refresh a Domo's context and set when it happens automatically");
  context.command("status <sessionId>").action(sessionId =>
    withClient(client => client.request({ type: "GetContextStatus", sessionId })));
  context.command("refresh <sessionId>").action(sessionId =>
    withClient(client => client.request({ type: "RefreshContext", sessionId })));
  context.command("settings").option("--auto <percent>", "50-100, 100 turns it off").action(({ auto }) =>
    withClient(client => client.request(auto === undefined ? { type: "GetContextSettings" }
      : { type: "SetContextSettings", autoRefreshPercent: Number(auto) })));
  const usage = cli.command("usage").description("View recorded model requests");
  const usageRange = (command: Command) => command.option("--session <id>").option("--since <ms>").option("--until <ms>");
  const readRange = ({ session, since, until }: Record<string, string | undefined>) => ({ sessionId: session,
    since: since === undefined ? undefined : Number(since), until: until === undefined ? undefined : Number(until) });
  usageRange(usage.command("list").option("--limit <count>").option("--cursor <cursor>")).action(({ limit, cursor, ...range }) =>
    withClient(client => client.request({ type: "ListUsageRequests", ...readRange(range), cursor,
      limit: limit === undefined ? undefined : Number(limit) })));
  usageRange(usage.command("summary").addOption(new Option("--by <group>").choices(["session", "runtime", "model"])))
    .action(({ by, ...range }) => withClient(client => client.request({ type: "SummarizeUsage", ...readRange(range), groupBy: by })));
  const partner = cli.command("partner").description("Manage partners: preset agents for delegated tasks");
  partner.command("list").action(() => withClient(client => client.request({ type: "ListPartners" })));
  configurable(partner.command("save <name>").description("Create a partner, or replace the one with this name")
    .requiredOption("--runtime <id>").option("--rename <name>").option("--description <text>")
    .addOption(new Option("--instructions <text>").conflicts("instructionsFile")).option("--instructions-file <path>"))
    .action((name, args) => withClient(async client => {
      const { partners } = await client.request({ type: "ListPartners" });
      const instructions = args.instructionsFile === undefined ? args.instructions : await readFile(args.instructionsFile, "utf8");
      return client.request({ type: "SavePartner", partner: {
        id: partners.find(p => sameName(p, name))?.id ?? randomUUID(), name: args.rename ?? name, runtimeId: args.runtime,
        config: selection(args) ?? {}, ...(args.description && { description: args.description }), ...(instructions && { instructions }),
      } });
    }));
  partner.command("remove <name>").action(name => withClient(async client =>
    client.request({ type: "RemovePartner", partnerId: findPartner((await client.request({ type: "ListPartners" })).partners, name).id })));
  const instructions = cli.command("instructions").description("View or change the built-in instructions added to new sessions");
  instructions.command("status").action(() => print({ base: baseInstructions(paths().config) }));
  instructions.command("set").requiredOption("--base <state>").action(({ base }) => {
    if (base !== "on" && base !== "off") throw new Error("Expected on or off");
    print({ base: baseInstructions(paths().config, base === "on") });
  });
  const proxy = cli.command("proxy").description("View or change whether agents use the macOS system proxy");
  proxy.command("status").action(() => print({ system: proxySettings(paths().config).system }));
  proxy.command("set").requiredOption("--system <state>").action(({ system }) => {
    if (system !== "on" && system !== "off") throw new Error("Expected on or off");
    print({ system: proxySettings(paths().config, { system: system === "on" }).system });
  });
  const delegation = cli.command("delegation");
  delegation.command("targets").requiredOption("--from <sessionId>").option("--peer <peerId>").option("--source-project <id>")
    .action(({ from, peer, sourceProject }) => withClient(client => client.request({
      type: "ListDelegationTargets", sessionId: from, peerId: peer, sourceProjectId: sourceProject,
    })));
  delegation.command("decide <sessionId> <delegationId> <decision>")
    .action((sessionId, delegationId, decision: DelegationDecision) => {
      if (!["allowOnce", "allowSession", "deny"].includes(decision)) throw new Error("Expected allowOnce, allowSession or deny");
      return withClient(client => client.request({ type: "DecideDelegation", sessionId, delegationId, decision }));
    });
  delegation.command("tree <sessionId>").action(sessionId =>
    withClient(client => client.request({ type: "GetDelegationTree", sessionId })));
  delegation.command("cancel <sessionId> <delegationId>").action((sessionId, delegationId) =>
    withClient(client => client.request({ type: "CancelDelegation", sessionId, delegationId })));
  delegation.command("tools <state>").option("--session <id>").action((state, { session }) => {
    if (state !== "on" && state !== "off") throw new Error("Expected on or off");
    const enabled = state === "on";
    if (!session) return withClient(client => client.request({ type: "SetGlobalDelegationTools", enabled }));
    return withClient(client => client.request({ type: "SetDelegationTools", sessionId: session, enabled }));
  });
  delegation.command("approval <state>").description("Ask the user before sessions delegate or message each other").action(state => {
    if (state !== "on" && state !== "off") throw new Error("Expected on or off");
    return withClient(async client => {
      const { enabled } = await client.request({ type: "GetGlobalDelegationTools" });
      return client.request({ type: "SetGlobalDelegationTools", enabled, requireApproval: state === "on" });
    });
  });
  delegation.command("status").action(() => withClient(client => client.request({ type: "GetGlobalDelegationTools" })));
  cli.command("injections <sessionId>").action(sessionId =>
    withClient(client => client.request({ type: "GetSessionInjections", sessionId })));
  configurable(cli.command("handoff <sessionId>").option("--runtime <id>").addOption(remoteOption()).option("--preview"))
    .action((sessionId, args) => {
      if (args.preview) return withClient(client => client.request({ type: "PreviewHandoff", sessionId }));
      if (!args.runtime) throw new Error("Expected --runtime or --preview");
      const remote = remoteTarget(args.peer);
      return withClient(client => client.request({
        type: "Handoff", sessionId, toRuntimeId: args.runtime, remote, config: selection(args),
      }));
    });
  cli.command("mcp").option("--session <id>").option("--run <id>").option("--remote-run <id>")
    .action(async args => {
      const { serveMcp } = await import("../mcp/server.js");
      if (!args.session && !args.remoteRun) throw new Error("Expected --session or --remote-run");
      await serveMcp(paths().socket, args.remoteRun ? "remote-run" : args.session, args.remoteRun ?? args.run);
    });
  cli.command("watch <sessionId>").addOption(new Option("--cursor <seq>").default("0"))
    .action((sessionId, { cursor }) => withClient(client => watch(client, sessionId, Number(cursor))));
  cli.command("approve <approvalId> <decision>").action((approvalId: string, decision: ApprovalDecision) => {
    if (!["allowOnce", "allowSession", "allowAlways", "deny", "cancel"].includes(decision)) {
      throw new Error("Expected allowOnce, allowSession, allowAlways, deny or cancel");
    }
    const [sessionId, id] = approvalId.split(":");
    if (!sessionId || !id) throw new Error("Invalid approval ID");
    return withClient(client => client.request({ type: "DecideApproval", sessionId, approvalId, decision }));
  });
  cli.command("answer <questionId>")
    .option("--select <optionId>", "Select an option (repeatable)", repeat)
    .option("--text <text>", "Add a non-secret answer")
    .option("--stdin", "Read text from stdin")
    .option("--stdin-json", "Read JSON with selected and text from stdin")
    .action(async (questionId: string, args) => {
      const [sessionId, id] = questionId.split(":");
      if (!sessionId || !id) throw new Error("Invalid question ID");
      const answer = await answerInput(questionId, args);
      return withClient(client => client.request({ type: "AnswerQuestion", sessionId, questionId, answer }));
    });
  return cli;
}
