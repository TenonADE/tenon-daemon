// 每台机器一个进程。控制流走 stdin/stdout，委派只走 daemon 自己的加密连接。
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Command, Delegate, Turn } from "@tenonade/protocol";
import { call } from "../../src/mcp/server.js";
import { Client } from "../../src/api/client.js";
import { RequestError } from "../../src/core/errors.js";
import { paths, setLan, writePrivateJson } from "../../src/paths.js";
import type { OpenSession, RuntimeEvent, TurnCallbacks } from "../../src/runtime/driver.js";
import { elicit } from "../../src/runtime/elicitation.js";
import { tool } from "../../src/runtime/items.js";
import { Store } from "../../src/storage/store.js";
import { FakeRuntime } from "../fake-runtime.js";

// 不打开 Bonjour 的 UDP 监听器，也不广播测试设备。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "bonjour-service") return next(specifier, context);
    return { shortCircuit: true, url: "data:text/javascript,export default class {publish(){} unpublishAll(f){f()} destroy(f){f()}}" };
  },
});
const { startDaemon } = await import("../../src/api/server.js");
const [, , role, home, bind, mode, direct] = process.argv;
assert(home && (role === "A" || role === "B"));
process.env.TENON_HOME = home;
const files = paths(home);
const repo = join(home, "repo");
const journal = join(home, "calls");
const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
  { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
const read = (dir: string) => readFileSync(join(dir, "answer.txt"), "utf8").trim();
if (!existsSync(files.config)) {
  mkdirSync(repo);
  git("init", "-b", "main");
  git("remote", "add", "origin", role === "A" ? "git@host.test:team/app.git" : "https://host.test/team/app");
  writeFileSync(join(repo, "answer.txt"), randomUUID() + "\n");
  git("add", "answer.txt");
  git("-c", "user.name=E1", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false", "commit", "-m", role);
  writeFileSync(join(repo, "answer.txt"), role + "-dirty\n");
  writeFileSync(journal, "");
  writePrivateJson(files.config, { projects: [{ id: role, path: repo }] });
  if (role === "B") setLan(files.config, true);
}

async function* dialogs(callbacks: TurnCallbacks): AsyncIterable<RuntimeEvent> {
  const call = (id: string) => tool(id, "other", "E1", null);
  await callbacks.requestPermission({ tool: call("approve"), prompt: "Allow once?", options: ["allowOnce", "deny"] });
  await callbacks.askQuestion({ tool: call("ask"), prompt: "private-question", options: [],
    multiSelect: false, secret: false, allowFreeText: true });
  const form = await elicit({ serverName: "test", message: "private-form", requestedSchema: {
    type: "object", required: ["pin"], properties: { pin: { type: "string", format: "password" } },
  } }, call("form"), callbacks, callbacks.signal);
  await elicit({ serverName: "test", message: "private-link", mode: "url", url: "https://example.org/private-url" },
    call("link"), callbacks, callbacks.signal);
  yield { type: "TurnEnded", status: "completed", finalText: "pin " + form.content?.pin };
}

const fake = new FakeRuntime();
fake.capabilities.permissionModes.push("full-access");
// 模拟原生会话可跨进程恢复，把每次真正进入 sendTurn 的记录留到重启之后。
async function open(input: OpenSession, id?: string) {
  if (id) fake.started.push(id);
  const session = id ? await FakeRuntime.prototype.resumeSession.call(fake, input, id)
    : await FakeRuntime.prototype.startSession.call(fake, input);
  const send = session.sendTurn.bind(session);
  session.sendTurn = async function* (turn: Turn, callbacks: TurnCallbacks) {
    appendFileSync(journal, input.session.id + "\n");
    if (turn.text === "dialogs") yield* dialogs(callbacks);
    else yield* send(turn.text === "read" ? { ...turn, text: read(input.project.path) } : turn, callbacks);
  };
  return session;
}
fake.startSession = open;
fake.resumeSession = open;
const drivers = role === "B" && mode === "real" ? [
  ...(await import("../../src/runtime/claude/index.js")).localClaudeDrivers(),
  ...(await import("../../src/runtime/codex/index.js")).localCodexDrivers(),
  ...(await import("../../src/runtime/pi/index.js")).localPiDrivers(),
] : [fake];
const host = role === "B" && direct ? direct : "127.0.0.1";
let port = Number(bind);
const daemon = await startDaemon({ home, drivers, lanBind: { host, port } });
// SSH -R 只监听 A 私有目录下的 Unix socket。即使 sshd 启用了 GatewayPorts 也不会暴露测试端口。
const bridge = createServer(socket => {
  const ssh = connect(join(home, "tunnel"));
  socket.on("error", () => socket.destroy()).on("close", () => ssh.destroy());
  ssh.on("error", () => ssh.destroy()).on("close", () => socket.destroy());
  socket.pipe(ssh).pipe(socket);
});
if (role === "B") port = daemon.peers.lan.config.port;
else if (!direct) {
  bridge.listen(port, host);
  await once(bridge, "listening");
  const address = bridge.address();
  assert(address && typeof address !== "string");
  port = address.port;
}

const client = await Client.connect(files.socket);
const store = new Store(files.database);
const frames: string[] = [];
daemon.peers.on("stream", (_, frame) => frames.push(JSON.stringify(frame)));
let drop = "";
let accepted: string | undefined;
let lost = 0;
const handle = daemon.peers.handleRequest!;
daemon.peers.handleRequest = async (...args) => {
  const cmd = args[1].command;
  if (cmd.type === "AckRemoteReceipt" && drop === "ack" && cmd.key.delegationId === drop) {
    lost++;
    args[3].output.destroy();
    return { type: "Ok" };
  }
  const result = await handle(...args);
  if (cmd.type === "AcceptRemoteDelegation" && drop === "lost-response" && cmd.key.delegationId === drop && result.type === "RemoteDelegationStatus") {
    accepted = result.delegation.childSessionId;
    drop = "";
    args[3].output.destroy();
  }
  return result;
};

function stats() {
  return { calls: readFileSync(journal, "utf8").split("\n").filter(Boolean), sessions: store.listSessions().length,
    worktrees: git("worktree", "list", "--porcelain").split("\n").filter(l => l.startsWith("worktree ")).length,
    original: read(repo), accepted, lost };
}
export type Stats = ReturnType<typeof stats>;
export type Control =
  | { op: "request"; command: Command }
  | { op: "decide"; sessionId: string; approvalId: string; tool: "approve" | "escalate" }
  | { op: "race"; command: Delegate }
  | { op: "cli"; args: string[]; input?: string }
  | { op: "drop"; id: string }
  | { op: "delivery"; parentSessionId: string; delegationId: string }
  | { op: "stats" | "crash" | "privacy" };

async function execute(msg: Control) {
  switch (msg.op) {
    case "request": return client.request(msg.command);
    case "decide": {
      const mcp = await Client.connect(files.socket, { sessionId: msg.sessionId });
      try {
        return await call(mcp, msg.sessionId, msg.tool, { approvalId: msg.approvalId, reason: "Test read" });
      } finally { mcp.close(); }
    }
    case "race": return Promise.all(Array.from({ length: 10 }, () => client.request(msg.command)));
    case "cli": return JSON.parse(await new Promise<string>((resolve, reject) => {
      execFile(process.execPath,
        [fileURLToPath(new URL("../../src/cli.js", import.meta.url)), ...msg.args],
        { timeout: 20000 }, (error, stdout) => error ? reject(error) : resolve(stdout)).stdin!.end(msg.input);
    }));
    case "drop": drop = msg.id; return;
    case "stats": return stats();
    case "delivery": return store.remote.delivery(msg, 1);
    case "privacy": {
      const privateData = /private-|E1-PIN-/;
      return !frames.some(f => privateData.test(f)) && readdirSync(files.data).filter(f => f.startsWith("tenon.db"))
        .every(f => !privateData.test(readFileSync(join(files.data, f), "latin1")));
    }
    case "crash": process.kill(process.pid, "SIGKILL"); return;
  }
}

console.log(JSON.stringify({ port, head: git("rev-parse", "HEAD"), answer: git("show", "HEAD:answer.txt") }));
try {
  for await (const line of createInterface({ input: process.stdin })) {
    try {
      const result = await execute(JSON.parse(line));
      console.log(JSON.stringify({ result }));
    } catch (err) {
      console.log(JSON.stringify({ error: err instanceof RequestError ? err.detail : { message: String(err) } }));
    }
  }
} finally {
  client.close();
  store.close();
  await daemon.close();
  if (bridge.listening) bridge.close();
}
