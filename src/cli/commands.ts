import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import { Command, Option } from "commander";
import type { ApprovalDecision, DelegationBase, StreamData, StreamEnd } from "@tenonade/protocol";
import { Client } from "../api/client.js";
import { isFrameTooLarge, RequestError } from "../core/errors.js";
import { addProject, paths, readLan, readProjects, setLan } from "../paths.js";
import { answerInput, configurable, pairingInput, repeat, selection } from "./input.js";
import { service } from "./service.js";
import { startDetached, startForeground, status, stop } from "./daemon.js";

function print(value: unknown) {
  console.log(JSON.stringify(value));
}

async function withClient(use: (client: Client) => Promise<unknown>) {
  const client = await Client.connect(paths().socket);
  try {
    const result = await use(client);
    if (result !== undefined) print(result);
  } finally {
    client.close();
  }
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

function remoteOptions(command: Command) {
  return command.option("--peer <peerId>", "运行机 ID，与 --workspace-provider 同用")
    .option("--workspace-provider <pluginId>", "工作区提供者插件 ID，与 --peer 同用");
}

function remoteTarget({ peer, workspaceProvider }: { peer?: string; workspaceProvider?: string }) {
  if (peer === undefined && workspaceProvider === undefined) return;
  if (!peer || !workspaceProvider) throw new Error("--peer 和 --workspace-provider 必须同时指定");
  return { peerId: peer, workspaceProvider };
}

export function program() {
  const cli = new Command().name("tenon");
  const daemon = cli.command("daemon");
  daemon.command("start").option("--detach", "在后台运行").action(async ({ detach }) => {
    if (detach) print(await startDetached());
    else await startForeground();
  });
  daemon.command("status").action(async () => print(await status()));
  daemon.command("stop").action(async () => print(await stop()));

  const services = cli.command("service");
  for (const action of ["install", "status", "uninstall"] as const) {
    services.command(action).action(async () => print(await service(action)));
  }

  const lan = cli.command("lan");
  const configure = (enabled: boolean, port?: string) => {
    if (port !== undefined && !/^\d+$/.test(port)) throw new Error("Expected a numeric port");
    const config = setLan(paths().config, enabled, port === undefined ? undefined : Number(port));
    print({ ...config, message: "重启 daemon 后生效" });
  };
  lan.command("enable").option("--port <N>", "监听端口").action(({ port }) => configure(true, port));
  lan.command("disable").action(() => configure(false));
  lan.command("status").action(() => print(readLan(paths().config)));
  cli.command("pair").action(() => withClient(async client => {
    const { link, expiresAt } = await client.request({ type: "CreatePairingOffer" });
    return { link, expiresAt: new Date(expiresAt).toISOString() };
  }));
  const clients = cli.command("clients");
  clients.command("list").action(() => withClient(client => client.request({ type: "ListTrustedClients" })));
  clients.command("revoke <clientId>").action((clientId: string) =>
    withClient(client => client.request({ type: "RevokeTrustedClient", clientId })));

  const peer = cli.command("peer");
  peer.command("identity").action(() => withClient(client => client.request({ type: "GetPeerIdentity" })));
  peer.command("pair").requiredOption("--stdin", "从标准输入读取一次性邀请").action(async () => {
    const link = await pairingInput();
    return withClient(client => client.request({ type: "PairPeer", link }));
  });
  peer.command("list").action(() => withClient(client => client.request({ type: "ListPeers" })));
  for (const action of ["enable", "disable"]) {
    peer.command(action + " <peerId>").action(peerId =>
      withClient(client => client.request({ type: "SetPeerEnabled", peerId, enabled: action === "enable" })));
  }
  peer.command("grant <peerId>").description("查看或修改本机给来源机器的授权")
    .addOption(new Option("--enabled <boolean>", "开启或关闭入站授权").choices(["true", "false"]))
    .addOption(new Option("--access <level>").choices(["read-only", "collaborate", "full"]))
    .option("--project <id>", "只调整此项目的档位")
    .action((peerId, { enabled, access, project }) => withClient(async client => {
      if (project !== undefined) {
        if (!project || !access || enabled !== undefined) throw new Error("--project 需单独搭配 --access");
        const { projectOverrides } = await client.request({ type: "GetPeerGrant", peerId });
        return client.request({ type: "SetPeerGrant", peerId, projectOverrides: [
          ...projectOverrides.filter(item => item.projectId !== project), { projectId: project, access },
        ] });
      }
      if (enabled === undefined && !access) return client.request({ type: "GetPeerGrant", peerId });
      return client.request({ type: "SetPeerGrant", peerId, access, enabled: enabled !== "false" });
    }));
  peer.command("forget <peerId>").action(peerId => withClient(client => client.request({ type: "ForgetPeer", peerId })));

  const plugin = cli.command("plugin");
  plugin.command("inspect <dir>").action(dir =>
    withClient(client => client.request({ type: "InspectPlugin", path: resolve(dir) })));
  plugin.command("install <dir>").option("--link", "链接到源目录，修改源文件会影响下次启动")
    .option("-y, --yes", "信任此目录，跳过确认").action((dir, { link, yes }) => withClient(async client => {
      const path = resolve(dir);
      const preview = await client.request({ type: "InspectPlugin", path });
      console.error(JSON.stringify(preview, null, 2));
      if (!yes) {
        const reader = createInterface({ input: process.stdin, output: process.stderr });
        try {
          process.stderr.write("插件将以当前用户身份运行，信任并安装？[y/N] ");
          const answer = await reader[Symbol.asyncIterator]().next();
          if (answer.done || !/^y(es)?$/i.test(answer.value.trim())) throw new Error("已取消安装");
        } finally {
          reader.close();
        }
      }
      return client.request({ type: "InstallPlugin", path, digest: preview.digest, link });
    }));
  plugin.command("list").action(() => withClient(client => client.request({ type: "ListPlugins" })));
  for (const action of ["enable", "disable"]) {
    plugin.command(action + " <pluginId>").addOption(new Option("--peer <enabled>", "跨机开关").choices(["true", "false"]))
      .action((pluginId, { peer }) => withClient(client => client.request({
        type: "SetPluginEnabled", pluginId, enabled: action === "enable", peer: peer === undefined ? undefined : peer === "true",
      })));
  }
  plugin.command("remove <pluginId>").action(pluginId =>
    withClient(client => client.request({ type: "RemovePlugin", pluginId })));
  plugin.command("run <pluginId> <actionId>").option("--values <json>", "按字段 ID 传入 JSON 对象", "{}")
    .action((pluginId, actionId, { values }) => withClient(client =>
      client.request({ type: "InvokePluginAction", pluginId, actionId, values: JSON.parse(values) })));

  const project = cli.command("project");
  project.command("add <path>").action((path: string) => print(addProject(paths().config, path)));
  project.command("list").action(async () => {
    try {
      return await withClient(client => client.request({ type: "ListProjects" }));
    } catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      print({ type: "ListProjectsResult", projects: readProjects(paths().config) });
    }
  });

  const session = cli.command("session");
  session.command("fork <sessionId>").option("--turn <id>").option("--item <id>").option("--title <title>")
    .option("--budget <tokens>").action((sessionId, args) => {
      if (!!args.turn === !!args.item) throw new Error("请选择 --turn 或 --item 之一");
      return withClient(client => client.request({ type: "ForkSession", sessionId, title: args.title,
        at: args.turn ? { kind: "turn", id: args.turn } : { kind: "item", id: args.item },
        replayBudgetTokens: args.budget === undefined ? undefined : Number(args.budget) }));
    });
  session.command("unattended <sessionId> <state>").action((sessionId, state) => {
    if (state !== "on" && state !== "off") throw new Error("Expected on or off");
    return withClient(client => client.request({ type: "SetUnattended", sessionId, enabled: state === "on" }));
  });
  session.command("cancel <sessionId>").action(sessionId =>
    withClient(client => client.request({ type: "CancelSession", sessionId })));
  session.command("list").option("--project <id>").action(({ project }) =>
    withClient(client => client.request({ type: "ListSessions", projectId: project })));
  const runtime = cli.command("runtime");
  runtime.command("check-update <runtimeId>").action(runtimeId =>
    withClient(client => client.request({ type: "CheckRuntimeUpdate", runtimeId })));
  runtime.command("update <runtimeId>").action(runtimeId =>
    withClient(client => client.request({ type: "UpdateRuntime", runtimeId })));
  runtime.command("quota <runtimeId>").action(runtimeId => withClient(client => client.request({ type: "RefreshQuota", runtimeId })));
  runtime.command("refresh <runtimeId>").action(runtimeId => withClient(client => client.request({ type: "RefreshRuntime", runtimeId })));
  for (const list of [runtime.command("list"), cli.command("runtimes")]) {
    list.option("--include-remote").option("--from <sessionId>").action(({ includeRemote, from }) => {
      if (includeRemote && !from) throw new Error("--include-remote 需要 --from");
      return withClient(client => includeRemote ? client.request({ type: "ListDelegationTargets", sessionId: from })
        : client.request({ type: "ListRuntimes" }));
    });
  }
  const create = session.command("create").option("--project <id>", "省略时创建独立的私有工作区").requiredOption("--runtime <id>")
    .addOption(new Option("--can-delegate <boolean>").choices(["true", "false"]))
    .option("--unattended", "自动批准本次或本会话许可，子会话继承")
    .option("--no-delegation-tools", "不注入委派工具");
  remoteOptions(configurable(create)).action(args => {
    const remote = remoteTarget(args);
    return withClient(client => client.request({
      type: "CreateSession", projectId: args.project, runtimeId: args.runtime, config: selection(args), remote,
      unattended: args.unattended, canDelegate: args.canDelegate !== "false", delegationTools: args.delegationTools,
    }));
  });
  configurable(cli.command("send <sessionId> <text>")).action((sessionId, text, args) =>
    withClient(client => client.request({ type: "SendTurn", sessionId, text, config: selection(args) })));
  configurable(cli.command("delegate").requiredOption("--from <sessionId>").requiredOption("--runtime <id>")
    .option("--device <deviceId>").option("--peer <peerId>", "按固定公钥选择目标机")
    .addOption(new Option("--branch <name>").conflicts("commit")).option("--commit <id>")
    .option("--fetch", "允许目标机从已配置的 remote 拉取缺失的基线")
    .addOption(new Option("--can-delegate <boolean>", "允许子会话继续委派").choices(["true", "false"]).default("false"))
    .option("--id <delegationId>", "重试时传相同 ID").option("--project <id>").option("--task <text>")
    .option("--stdin", "从标准输入读任务原文")
    .addOption(new Option("--notify <mode>").choices(["after_turn", "steer", "none"])))
    .action(async args => {
      if (args.task !== undefined && args.stdin) throw new Error("--task 与 --stdin 只能选一个");
      const remote = args.peer !== undefined || args.device !== undefined;
      const base: DelegationBase | undefined = args.branch !== undefined ? { type: "Branch", value: args.branch }
        : args.commit !== undefined ? { type: "Commit", value: args.commit } : undefined;
      if (!remote && (base || args.fetch)) throw new Error("跨机基线和拉取需要 --peer 或 --device");
      if (args.task === undefined && !args.stdin && process.stdin.isTTY) throw new Error("需要 --task 或标准输入");
      const task = args.task ?? await text(process.stdin);
      if (!task) throw new Error("任务不能为空");
      return withClient(client => client.request({
        type: "Delegate", sessionId: args.from, canDelegate: args.canDelegate === "true", targetRuntimeId: args.runtime, projectId: args.project,
        targetPeerId: args.peer, targetDeviceId: args.device, base, fetch: remote ? !!args.fetch : undefined,
        delegationId: args.id ?? randomUUID(), task, notification: args.notify, config: selection(args),
      })).catch(error => {
        if (!args.fetch && error instanceof RequestError && error.detail.type === "CommandError" &&
            ["RemoteCommitMissing", "RemoteBranchMissing"].includes(error.detail.code)) {
          throw new RequestError({ ...error.detail, message: "目标机缺少基线，请先推送，再加 --fetch 拉取后重试，或用 remote hand 同步" });
        }
        throw error;
      });
    });
  const approval = cli.command("agent-approval");
  approval.command("status").action(() => withClient(client => client.request({ type: "GetAgentApproval" })));
  approval.command("set").requiredOption("--sessions <state>").requiredOption("--super-agent <state>")
    .action(({ sessions, superAgent }) => {
      if (![sessions, superAgent].every(value => value === "on" || value === "off")) throw new Error("Expected on or off");
      return withClient(client => client.request({ type: "SetAgentApproval", sessions: sessions === "on", superAgent: superAgent === "on" }));
    });
  const delegation = cli.command("delegation");
  delegation.command("targets").requiredOption("--from <sessionId>").option("--peer <peerId>").action(({ from, peer }) =>
    withClient(client => client.request({ type: "ListDelegationTargets", sessionId: from, peerId: peer })));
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
  delegation.command("status").action(() => withClient(client => client.request({ type: "GetGlobalDelegationTools" })));
  cli.command("injections <sessionId>").action(sessionId =>
    withClient(client => client.request({ type: "GetSessionInjections", sessionId })));
  remoteOptions(cli.command("handoff <sessionId>").requiredOption("--runtime <id>").option("--budget <tokens>"))
    .action((sessionId, args) => {
      const remote = remoteTarget(args);
      return withClient(client => client.request({
        type: "Handoff", sessionId, toRuntimeId: args.runtime, remote,
        replayBudgetTokens: args.budget === undefined ? undefined : Number(args.budget),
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
    .option("--select <optionId>", "选择选项，可重复", repeat)
    .option("--text <text>", "补充非密文答案")
    .option("--stdin", "从标准输入读取文本")
    .option("--stdin-json", "从标准输入读取包含 selected 和 text 的 JSON")
    .action(async (questionId: string, args) => {
      const [sessionId, id] = questionId.split(":");
      if (!sessionId || !id) throw new Error("Invalid question ID");
      const answer = await answerInput(questionId, args);
      return withClient(client => client.request({ type: "AnswerQuestion", sessionId, questionId, answer }));
    });
  return cli;
}
