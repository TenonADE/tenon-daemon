import { on } from "node:events";
import { Command, Option } from "commander";
import type { ApprovalDecision, StreamData, StreamEnd } from "@tenonade/protocol";
import { Client } from "../api/client.js";
import { isFrameTooLarge } from "../core/errors.js";
import { addProject, paths, readLan, readProjects, setLan } from "../paths.js";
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
      for (const event of current.events) if (event.seq > cursor) print(event);
      cursor = current.cursor;
    } catch (error) {
      if (!isFrameTooLarge(error)) throw error;
    }
  }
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

  const project = cli.command("project");
  project.command("add <path>").action((path: string) => print(addProject(paths().config, path)));
  project.command("list").action(() => print({ type: "ListProjectsResult", projects: readProjects(paths().config) }));

  const session = cli.command("session");
  session.command("list").option("--project <id>").action(({ project }) =>
    withClient(client => client.request({ type: "ListSessions", projectId: project })));
  session.command("create").requiredOption("--project <id>").requiredOption("--runtime <id>")
    .action(({ project, runtime }) => withClient(client =>
      client.request({ type: "CreateSession", projectId: project, runtimeId: runtime })));
  cli.command("send <sessionId> <text>").action((sessionId, text) =>
    withClient(client => client.request({ type: "SendTurn", sessionId, text })));
  cli.command("watch <sessionId>").addOption(new Option("--cursor <seq>").default("0"))
    .action((sessionId, { cursor }) => withClient(client => watch(client, sessionId, Number(cursor))));
  cli.command("approve <approvalId> <decision>").action((approvalId: string, decision: ApprovalDecision) => {
    if (!["allow", "deny"].includes(decision)) throw new Error("Expected allow or deny");
    const [sessionId, id] = approvalId.split(":");
    if (!sessionId || !id) throw new Error("Invalid approval ID");
    return withClient(client => client.request({ type: "DecideApproval", sessionId, approvalId, decision }));
  });
  return cli;
}
