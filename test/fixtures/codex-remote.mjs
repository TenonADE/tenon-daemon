#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { WebSocket } from "ws";

const root = process.env.PROBE_ROOT;
const cwd = process.env.PROBE_PROJECT ?? join(root, "a");
const home = process.env.CODEX_HOME;
const flag = name => existsSync(join(root, name));
const reply = data => process.stdout.write(JSON.stringify(data) + "\n");
const note = (method, params) => reply({ method, params });
const threadId = "native", turnId = "active";
const complete = (id = threadId, status = "completed") =>
  note("turn/completed", { threadId: id, turn: { id: turnId, status } });
let socket, environments, action;

function execute(line) {
  if (process.cwd() !== cwd || process.argv.slice(2).join(" ") !== "exec-server --listen stdio") process.exit(3);
  if (line === "drop") process.exit(4);
  if (line === "wait") {
    const child = spawn("sleep", ["60"], { detached: true });
    writeFileSync("pids", process.pid + " " + child.pid);
    return;
  }
  writeFileSync("received", line);
  reply({ size: line.length, data: line });
}

function config(path) {
  if (!path) return { config: { model: "b-model", cli_auth_credentials_store: flag("keyring") ? "keyring" : "file", sandbox_mode: "danger-full-access",
    mcp_servers: { bad: {} }, developer_instructions: "B", hooks: {}, plugins: {}, memories: {} } };
  return { config: flag("profile") ? { default_permissions: "custom" } : { developer_instructions: "A" },
    origins: flag("untrusted") ? {} : { developer_instructions: { name: { type: "project" } } }, layers: [
    { name: { type: "project", dotCodexFolder: join(path, ".codex") }, disabledReason: flag("untrusted") ? "untrusted" : null },
    { name: { type: "user", file: join(root, "a-user/config.toml") } },
  ] };
}

function sandbox(type, config) {
  if (type === "danger-full-access") return { type: "dangerFullAccess" };
  if (type === "read-only") return { type: "readOnly", networkAccess: false };
  const custom = config?.sandbox_workspace_write;
  return { type: "workspaceWrite", writableRoots: [cwd, ...custom?.writable_roots ?? []],
    networkAccess: custom?.network_access ?? false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

async function request({ method, id, params, result }) {
  const answer = result => reply({ id, result });
  if (id === undefined) return;
  if (method === "initialize") return answer({ userAgent: "test/0.179.0" });
  if (method === "config/read") {
    if (flag("invalid")) note("configWarning", { summary: "Error parsing rules; custom rules not applied." });
    return answer(config(params.cwd));
  }
  if (method === "skills/list") return answer({ data: [{ skills: flag("skills") ? [
    { scope: "repo", name: "apple", description: "test", path: cwd + "/.codex/skills/apple/SKILL.md", enabled: true },
    { scope: "user", name: "private", path: "/.codex/skills/private/SKILL.md", enabled: true },
    { scope: "repo", name: "off", path: cwd + "/.codex/skills/off/SKILL.md", enabled: false },
  ] : [] }] });
  if (method === "configRequirements/read") return answer({ requirements: null });
  if (params?.ephemeral) return answer({ approvalPolicy: flag("untrusted") ? "untrusted" : "on-request", approvalsReviewer: "user",
    sandbox: flag("workspace") ? { ...sandbox("workspace-write"), writableRoots: ["/extra"], networkAccess: true } : sandbox("read-only") });
  if (method === "environment/add") {
    socket = new WebSocket(params.execServerUrl, { headers: { Authorization: "Bearer " + params.authBearerToken } });
    socket.on("open", () => answer({}));
    socket.on("message", data => {
      const response = JSON.parse(data);
      writeFileSync("length", String(response.size));
      complete(response.data === "child" ? "child" : threadId);
    });
    socket.on("error", () => process.exit(2));
    return;
  }
  appendFileSync("frames", JSON.stringify({ method, params, home, result }) + "\n");
  if (method === "thread/start" || method === "thread/resume") {
    if (flag("hang")) return;
    if (method === "thread/resume" && !existsSync(join(home, "history"))) process.exit(5);
    writeFileSync(join(home, "history"), threadId);
    environments = params.environments ?? [{ environmentId: "local" }];
    const thread = { id: threadId, environments: environments.map(e => ({ ...e, runtimeWorkspaceRoots: [e.cwd] })) };
    answer({ thread, model: params.model, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
      sandbox: sandbox(flag("wider") ? "danger-full-access" : params.sandbox, params.config) });
  } else if (method === "thread/settings/update") {
    environments = params.environments ?? environments;
    answer({});
  } else if (method === "thread/read") {
    answer({ thread: { id: params.threadId, turns: [], environments: flag("local") ? [{ environmentId: "local" }] :
      environments.map(e => ({ ...e, runtimeWorkspaceRoots: [e.cwd] })) } });
  } else if (method === "turn/start") {
    action = params.input[0].text;
    answer({ turn: { id: turnId } });
    if (action === "deny") return reply({ id: "approve", method: "item/commandExecution/requestApproval",
      params: { threadId, turnId, itemId: "cmd", command: "touch test", availableDecisions: ["accept", "decline"] } });
    if (action === "child" || action === "pending-child") {
      note("item/started", { threadId, turnId, item: { type: "collabAgentToolCall", tool: "spawnAgent",
        receiverThreadIds: ["child"], prompt: "run" } });
      note("thread/started", { thread: { id: "child", parentThreadId: threadId } });
      note("turn/started", { threadId: "child", turn: { id: turnId } });
      const ask = () => reply({ id: "background", method: "item/commandExecution/requestApproval",
        params: { threadId: "child", turnId, itemId: "late", command: "run", availableDecisions: ["accept", "decline"] } });
      if (action === "pending-child") {
        ask();
        const timer = setInterval(() => {
          if (!flag("finish-parent")) return;
          clearInterval(timer);
          complete(threadId, flag("fail-parent") ? "failed" : "completed");
        }, 10).unref();
      } else {
        complete();
        setTimeout(ask, 150);
      }
    } else if (action !== "steer") socket.send(action === "large" ? "x".repeat(1500000) : action);
  } else if (id === "background") {
    if (result.decision === "accept") socket.send("child");
  } else if (id === "approve") {
    if (result.decision === "decline") complete();
    else socket.send("forbidden");
  } else if (method === "turn/steer") {
    answer({ turnId });
    note("item/started", { threadId, turnId, item: { id: "msg", type: "userMessage", clientId: params.clientUserMessageId } });
    complete();
  } else if (method === "turn/interrupt") {
    answer({});
    complete(threadId, "interrupted");
  } else answer({});
}

for await (const line of createInterface({ input: process.stdin })) {
  if (process.argv[2] === "exec-server") execute(line);
  else await request(JSON.parse(line));
}
socket?.terminate();
