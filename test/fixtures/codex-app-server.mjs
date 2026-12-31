// stdin/stdout 只走 Codex 的双向协议。IPC 让测试观察请求和控制回放时序。
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { frames } from "./ndjson.mjs";
import { taskText } from "./task.ts";

const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const turns = new Map();
const requests = new Map();
const workspaces = new Map();
const [, , platformOs, version = "0.177.4"] = process.argv;
let initialized = false;

// 0.179.0 只认进程是否还在，取消订阅不会释放线程的写入权。
function claim(cwd, threadId) {
  const lock = join(cwd, "." + threadId + ".writer");
  const pid = existsSync(lock) ? Number(readFileSync(lock, "utf8")) : process.pid;
  if (pid !== process.pid) {
    try {
      process.kill(pid, 0);
      return false;
    } catch { /* 上一个写入进程已退出。 */ }
  }
  writeFileSync(lock, String(process.pid));
  return true;
}

function turn(threadId, text, id) {
  const turnId = randomUUID();
  const notify = (method, data) => send({ method, params: { threadId, turnId, ...data } });
  const item = (stage, value) => notify("item/" + stage, { item: value });
  const delta = value => notify("item/agentMessage/delta", { itemId: "msg", delta: value });
  const end = (status = "completed") => {
    turns.delete(threadId);
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status } } });
  };
  const finish = value => {
    item("completed", { type: "agentMessage", id: "msg", text: value });
    notify("thread/tokenUsage/updated", {
      tokenUsage: { total: { inputTokens: 17, outputTokens: 5 }, last: { inputTokens: 3, outputTokens: 2 } },
    });
    end();
  };
  turns.set(threadId, { turnId, item, end, finish, delta, text });
  const ask = (method, params) => {
    const requestId = method === "item/tool/requestUserInput" ? "question-" + id : id;
    requests.set(requestId, finish);
    send({ method, id: requestId, params: { threadId, turnId, itemId: "tool", ...params } });
  };
  // 刻意混入之前轮次和其他 thread 的通知，且在 RPC 返回前发送消息。
  notify("item/agentMessage/delta", { itemId: "other", delta: "stale", turnId: "stale" });
  notify("item/agentMessage/delta", { itemId: "other", delta: "foreign", threadId: "foreign" });
  if (text === "Review complete") {
    // Codex 0.180 的原生审查先启动一条空消息，正式结论另用一个 ID。
    item("started", { type: "agentMessage", id: "placeholder", text: "" });
  } else delta(text);
  if (text === "approval") {
    ask("item/commandExecution/requestApproval", { command: "touch marker", reason: "Create marker" });
  }
  send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
  // 命名请求把首条消息作为单独一行 JSON 引用。保持在途直到测试取消。
  if (text.includes('\n"wait"\n')) return;
  switch (text) {
    case "wait-native-title":
      notify("thread/name/updated", { threadName: "First title" });
      notify("thread/name/updated", { threadName: "Second title" });
      break;
    case "native-title":
      notify("thread/name/updated", { threadName: "Codex title" });
      finish(text);
      break;
    case "mcp-form":
      ask("mcpServer/elicitation/request", { turnId: null, serverName: "reports", mode: "form", message: "Export",
        requestedSchema: { type: "object", required: ["count", "share", "title", "parts"], properties: {
          count: { type: "integer", minimum: 0, maximum: 5 }, share: { type: "boolean" },
          title: { type: "string", maxLength: 1 }, email: { type: "string", format: "email" },
          format: { type: "string", enum: ["a", "b"], enumNames: ["A", "B"] },
          parts: { type: "array", minItems: 1, maxItems: 2, items: { anyOf: [{ const: "x", title: "X" }, { const: "y" }] } },
          other: { type: "object" },
        } } });
      break;
    case "mcp-empty":
      ask("mcpServer/elicitation/request", { serverName: "reports", mode: "form", message: "Continue?",
        displayName: "Reports", title: "Confirm", requestedSchema: { type: "object", properties: {} } });
      break;
    case "mcp-url":
      ask("mcpServer/elicitation/request", { serverName: "auth", mode: "url", url: "https://example.org/confirm", message: "Confirm" });
      break;
    case "mcp-invalid":
      ask("mcpServer/elicitation/request", { serverName: "auth", mode: "form", message: "Bad",
        requestedSchema: { type: "object", required: ["bad"], properties: { bad: { type: "object" } } } });
      break;
    case "mcp-tool":
      ask("mcpServer/elicitation/request", { serverName: "files", mode: "form", message: "Read?",
        _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: "read" },
        requestedSchema: { type: "object", properties: {} } });
      break;
    case "mcp-permission":
      ask("item/permissions/requestApproval", { serverName: "tools", permissions: { network: { enabled: true } } });
      break;
    case "retries":
      for (const attempt of [1, 1, 2]) notify("error", { error: { message: "overloaded" }, willRetry: true, attempt });
      finish("ok");
      break;
    case "quota-error":
      notify("error", { error: { message: "429", codexErrorInfo: { usageLimitExceeded: { resetsAt: 500 } } }, willRetry: false });
      end("failed");
      break;
    case "quota":
      send({ method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 0 } } } });
      finish("ok");
      break;
    case "approved-background": {
      const cmd = { type: "commandExecution", id: "tool", processId: null, command: "sleep 3", source: "agent" };
      item("started", { ...cmd, status: "inProgress" });
      ask("item/commandExecution/requestApproval", { command: cmd.command });
      process.once("message", () => item("completed", { ...cmd, status: "completed", exitCode: 0 }));
      break;
    }
    case "child-async":
    case "child-async-background":
    case "child-async-late":
    case "child-form": {
      item("completed", { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", receiverThreadIds: ["sub"], prompt: "ask" });
      notify("turn/started", { threadId: "sub", turn: { id: "q" } });
      if (text === "child-form") {
        ask("mcpServer/elicitation/request", { threadId: "sub", turnId: "q", serverName: "reports", mode: "form",
          message: "Continue?", requestedSchema: { type: "object", properties: {} } });
        break;
      }
      const question = () => notify("item/completed", { threadId: "sub", turnId: "q", item: { type: "agentMessage", id: "async",
        delivery: "async", questions: [{ title: "Continue?" }] } });
      if (text === "child-async-late") process.once("message", question);
      else question();
      turns.set("sub", { turnId: "q", item: (stage, value) => notify("item/" + stage, { threadId: "sub", turnId: "q", item: value }),
        finish: () => {
          notify("item/completed", { threadId: "sub", turnId: "q", item: { type: "agentMessage", id: "r", text: "done" } });
          notify("turn/completed", { threadId: "sub", turn: { id: "q", status: "completed" } });
          if (text === "child-async") finish("parent");
        } });
      if (text === "child-async-background" || text === "child-async-late") finish("parent");
      break;
    }
    case "child-again": {
      const child = (turnId, method, extra) => notify(method, { threadId: "sub", turnId, ...extra });
      const reply = (turnId, text) => {
        child(turnId, "item/completed", { item: { type: "agentMessage", id: "msg", text } });
        child(turnId, "turn/completed", { turn: { id: turnId, status: "completed" } });
      };
      item("completed", { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", receiverThreadIds: ["sub"], prompt: "first task" });
      child("one", "turn/started", { turn: { id: "one" } });
      reply("one", "first result");
      child("two", "turn/started", { turn: { id: "two" } });
      child("two", "item/completed", { item: { type: "userMessage", id: "input", content: [{ type: "text", text: "second task" }] } });
      requests.set(id, () => { reply("two", "second result"); finish("parent"); });
      send({ method: "item/commandExecution/requestApproval", id,
        params: { threadId: "sub", turnId: "two", itemId: "tool", command: "pwd", reason: "Check again" } });
      break;
    }
    case "background-empty":
    case "background": {
      const cmd = { type: "commandExecution", id: "bg", processId: "391", command: "sleep 3", source: "unifiedExecStartup" };
      item("started", { ...cmd, status: "inProgress" });
      item("completed", { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent",
        receiverThreadIds: ["child"], prompt: text === "background" ? "Check" : null });
      const child = (method, extra) => notify(method, { threadId: "child", turnId: "sub", ...extra });
      child("turn/started", { turn: { id: "sub" } });
      finish("primary");
      turns.set("child", { turnId: "sub", end: status => child("turn/completed", { turn: { id: "sub", status } }) });
      process.once("message", () => {
        item("completed", { ...cmd, status: "completed", aggregatedOutput: "late", exitCode: 0 });
        process.once("message", () => {
          child("item/completed", { item: { type: "agentMessage", id: "report", text: "child result" } });
          child("turn/completed", { turn: { id: "sub", status: "completed", durationMs: 8100 } });
        });
      });
      break;
    }
    case "wake":
      notify("turn/started", { turn: { id: turnId } });
      finish("primary");
      // 0.179.0 的 wake_on_agent_messages 直接推送下一轮，不再等待 turn/start。
      notify("turn/started", { turn: { id: "wake" } });
      notify("item/completed", { turnId: "wake", item: { type: "agentMessage", id: "msg", text: "resumed" } });
      notify("turn/completed", { turn: { id: "wake", status: "completed" } });
      break;
    case "commands": {
      const command = { type: "commandExecution", status: "inProgress", command: "sleep 60" };
      for (const id of ["live", "exited", "unknown"]) item("started", { ...command, id, processId: id });
      item("completed", { ...command, id: "exited", processId: "exited", status: "completed", exitCode: 0 });
      item("completed", { ...command, id: "unknown", processId: "unknown", status: "failed", exitCode: null });
      item("started", { ...command, id: "old", processId: "old", source: "unifiedExecInteraction" });
      notify("item/started", { turnId: "stale", item: { ...command, id: "stale", processId: "stale" } });
      notify("item/started", { threadId: "other", item: { ...command, id: "other", processId: "other" } });
      break;
    }
    case "unresponsive":
    case "wait":
    case "approval":
      break;
    case "patch":
      item("started", { type: "fileChange", id: "tool", changes: [] });
      notify("item/fileChange/patchUpdated", { itemId: "tool", changes: [{ path: "a.txt", diff: "+test" }] });
      ask("item/fileChange/requestApproval", { grantRoot: "/project" });
      break;
    case "secret":
      ask("item/tool/requestUserInput", { questions: [
        { id: "file", question: "Which?", options: [{ label: "One", description: "old" }], isOther: true },
        { id: "password", question: "Password?", options: null, isSecret: true },
      ] });
      break;
    case "expired":
      ask("item/commandExecution/requestApproval", { command: "touch marker", availableDecisions: ["accept", "cancel"] });
      notify("serverRequest/resolved", { requestId: id });
      finish("expired");
      break;
    case "subagents": {
      const children = ["first", "second"];
      const spawn = { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", receiverThreadIds: children,
        prompt: "Check all lines\nwithout summarizing", agentsStates: {} };
      item("started", spawn);
      item("completed", spawn);
      for (const child of children) {
        const sendChild = (method, extra) => notify(method, { threadId: child, turnId: "same", ...extra });
        sendChild("item/started", { item: { type: "commandExecution", id: "same", command: "pwd", cwd: "/" } });
        sendChild("item/commandExecution/outputDelta", { itemId: "same", delta: child + "\n" });
        sendChild("item/completed", { item: { type: "commandExecution", id: "same", command: "pwd", exitCode: 0 } });
        if (child === "first") sendChild("item/completed", { item: {
          type: "agentMessage", id: "msg", text: "first result\nraw", phase: "final_answer",
        } });
        sendChild("turn/completed", { turn: { id: "same", status: "completed" } });
      }
      item("completed", { ...spawn, tool: "wait", id: "wait", prompt: null,
        agentsStates: { first: { status: "completed", message: "summary" }, second: { status: "completed" } } });
      finish("parent");
      break;
    }
    case "async-question":
    case "async-batch":
      item("completed", { type: "agentMessage", id: "async", delivery: "async", questions: [
        ...(text === "async-batch" ? [{ title: "First?", options: [] }] : []),
        { title: "Last?", options: [] },
      ] });
      break;
    case "question":
      ask("item/tool/requestUserInput", { questions: [
        { id: "file", question: "Which file?", options: [{ label: "a" }, { label: "b" }] },
      ] });
      break;
    case "tools":
      for (const tool of [
        { type: "commandExecution", id: "cmd", command: "pwd", aggregatedOutput: "/project", exitCode: 0 },
        { type: "fileChange", id: "patch", changes: [{ path: "a.txt", diff: "+ok" }] },
        { type: "mcpToolCall", id: "mcp", server: "docs", tool: "get", arguments: { id: 1 }, error: { message: "missing" } },
      ]) {
        item("started", { ...tool, status: "inProgress" });
        item("completed", { ...tool, status: tool.error ? "failed" : "completed" });
      }
      finish(text);
      end("failed");
      break;
    default:
      finish(text);
  }
}

function receive(frame) {
  const { id, method, params: p } = frame;
  const reply = result => send({ id, result });
  const settings = {
    model: p?.model ?? "first", reasoningEffort: "high",
    approvalPolicy: p?.approvalPolicy ?? "on-request", approvalsReviewer: p?.approvalsReviewer ?? "user",
    sandbox: { type: ({ "read-only": "readOnly", "workspace-write": "workspaceWrite",
      "danger-full-access": "dangerFullAccess" })[p?.sandbox] ?? "readOnly", networkAccess: false },
  };
  const fail = message => send({ id, error: { code: -32000, message } });
  if (method === "initialize") return reply({ userAgent: `tenon-daemon/${version} (test)`, platformOs });
  if (method === "initialized") {
    initialized = true;
    return;
  }
  if (!initialized) return fail("Missing initialized");
  switch (method) {
    case "account/rateLimits/read": return reply({ rateLimits: { secondary: { usedPercent: 50 } } });
    case "skills/list": return reply({ data: [{ cwd: p.cwds[0], errors: [], skills: [
      { name: "docs", description: "Long text", interface: { shortDescription: "Write docs" }, path: "/a/docs/SKILL.md", enabled: true },
      { name: "same", description: "Repo", path: "/a/same/SKILL.md", enabled: true },
      { name: "same", description: "User", path: "/b/same/SKILL.md", enabled: true },
      { name: "off", description: "Off", path: "/a/off/SKILL.md", enabled: false },
    ] }] });
    case "account/read": return reply({ account: { type: "chatgpt" }, requiresOpenaiAuth: true });
    case "config/read": return reply({ config: { developer_instructions: "User rule.", ...JSON.parse(process.env.CODEX_TEST_CONFIG ?? "{}") } });
    case "configRequirements/read":
      return reply({ requirements: null });
    case "model/list":
      return reply(p.cursor ? { data: [{ id: "m2", model: "second", displayName: "Two" }] } : {
        data: [{ model: "first", displayName: "One", isDefault: true, defaultReasoningEffort: "high",
          serviceTiers: [{ id: "priority", name: "Fast" }, { id: "flex", name: "Flex" }], defaultServiceTier: "priority",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }], nextCursor: "more",
      });
    case "collaborationMode/list":
      return reply({ data: [{ mode: "default" }, { mode: "plan" }] });
    case "thread/settings/update":
      if (p.cwd && p.environments === undefined) workspaces.set(p.threadId, p.cwd);
      return reply({});
    case "thread/start":
      if (p.isolatedDynamicTools && p.model === "demo-mini") return reply({
        thread: { id: randomUUID(), ephemeral: true }, isolatedDynamicTools: true, ...settings,
      });
    {
      const id = randomUUID();
      if (p.cwd) claim(p.cwd, id);
      return reply({ thread: { id }, ...settings });
    }
    case "thread/list": {
      const base = { cwd: p.cwd, updatedAt: 1700000000, preview: "first", name: null, source: "cli" };
      if (p.cursor === "more") return reply({ data: [{ ...base, id: "ide", name: "Named", source: "vscode" }] });
      return reply({ nextCursor: "more", data: [
        { ...base, id: "cli" }, { ...base, id: "blank", preview: "  " }, { ...base, id: "temp", ephemeral: true },
        { ...base, id: "child", parentThreadId: "parent" }, { ...base, id: "review", source: { subAgent: "review" } },
        { ...base, id: "internal", originator: "tenon-daemon" },
      ] });
    }
    case "thread/turns/list": {
      const user = text => ({ type: "userMessage", content: [{ type: "text", text }] });
      if (p.threadId === "wait") return;
      if (p.threadId === "partial") return reply({ data: [{ itemsView: "summary", items: [] }] });
      if (p.threadId === "child") return reply({ data: [{ items: [user("task"),
        { id: "private", type: "commandExecution", command: "pwd" }, { type: "agentMessage", text: "report" }] }] });
      if (p.cursor === "next") return reply({ data: [
        { itemsView: "full", startedAt: 13, completedAt: null, status: "inProgress", items: [
          user("next"), { type: "commandExecution", id: "open", command: "sleep", status: "inProgress", startedAtMs: 13123 },
        ] },
      ] });
      return reply({ nextCursor: "next", data: [{ itemsView: "full", startedAt: 10, completedAt: 12, status: "completed", items: [
        user("# AGENTS.md instructions for /tmp\n<INSTRUCTIONS>rules</INSTRUCTIONS>\n<environment_context>env</environment_context>"),
        user("<environment_context>env</environment_context>"), user("first"),
        { type: "reasoning", id: "r", summary: ["thinking"], content: ["detail"], startedAtMs: 10001, completedAtMs: 10050 },
        { type: "commandExecution", id: "cmd", command: "pwd", exitCode: 0, aggregatedOutput: "/tmp", startedAtMs: 10100, completedAtMs: 10120 },
        { type: "subAgentActivity", id: "start", kind: "started", agentThreadId: "child", startedAtMs: 10200, completedAtMs: 10200 },
        { type: "subAgentActivity", id: "end", kind: "completed", agentThreadId: "child", completedAtMs: 10300 },
        user("<subagent_notification>notice</subagent_notification>"),
        { ...user("more"), startedAtMs: 11000, completedAtMs: 11000 },
        { type: "fileChange", id: "edit", changes: [{ kind: { type: "add" }, path: "a", diff: "hello\n" }] },
        { type: "agentMessage", id: "answer", text: "done", delivery: "async", questions: [{}] },
        { type: "imageView", id: "view", path: import.meta.filename },
      ] }] });
    }
    case "thread/read":
      if (!p.includeTurns) return reply({ thread: { id: p.threadId, environments: workspaces.has(p.threadId)
        ? [{ environmentId: "local", cwd: workspaces.get(p.threadId) }] : [] } });
      if (p.threadId === "child") return reply({ thread: { id: p.threadId, turns: [{ id: "sub",
        items: [{ type: "userMessage", id: "input", content: [{ type: "text", text: "real task" }] }] }] } });
      return reply({ thread: { id: p.threadId, turns: [{ id: "same", status: "completed",
        items: [{ type: "agentMessage", id: "msg", text: "second result from history", phase: "final_answer" }] }] } });
    case "thread/fork":
      if (p.threadId === "failed") return fail("fork unavailable");
      return reply({ thread: { id: randomUUID(), turns: [{ id: p.threadId === "wrong" ? "later" : p.lastTurnId }] }, ...settings });
    case "thread/resume":
      if (p.threadId === "missing") return fail("Unknown native thread");
      if (p.cwd && !claim(p.cwd, p.threadId)) return fail(`thread ${p.threadId} already has an active writer`);
      if (existsSync(join(p.cwd ?? "", "fail-resume"))) return fail("resume unavailable");
      if (p.threadId === "auto") return reply({ thread: { id: p.threadId }, ...settings, approvalsReviewer: "auto_review" });
      if (p.threadId === "delayed") {
        process.once("message", () => reply({ thread: { id: p.threadId }, ...settings }));
        return;
      }
      return reply({ thread: { id: p.threadId === "changed" ? "another" : p.threadId }, ...settings });
    case "thread/unsubscribe":
      return reply({ status: "unsubscribed" });
    case "thread/compact/start": {
      if (p.threadId === "refuse-compact") return fail("Compact refused");
      const threadId = p.threadId, turnId = "compact-turn";
      turns.set(threadId, { turnId, end: status => send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status } } }) });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
      return reply({});
    }
    case "review/start":
      return turn(p.threadId, "Review complete", id);
    case "turn/start":
      if (p.input[0].text.endsWith("\n\nreject-start")) return fail("turn refused");
      if (p.input[0].text.endsWith("\n\nfail-after-start")) {
        const started = { id: randomUUID(), status: "inProgress" };
        reply({ turn: started });
        return send({ method: "turn/completed", params: { threadId: p.threadId, turn: { ...started, status: "failed" } } });
      }
      return turn(p.threadId, taskText(p.input[0].text), id);
    case "turn/steer": {
      const active = turns.get(p.threadId);
      if (!active || p.expectedTurnId !== active.turnId || !p.clientUserMessageId) return fail("Wrong turn");
      const text = taskText(p.input[0].text);
      if (text === "compact") return send({ id, error: { code: -32600, message: "cannot steer a compact turn" } });
      if (text === "late-steer") {
        active.end();
        // 等测试确认内核已处理轮次结束，再回原请求。
        return process.once("message", error => error ? send({ id, error }) : reply({ turnId: active.turnId }));
      }
      const message = { type: "userMessage", id: randomUUID(), clientId: p.clientUserMessageId };
      if (text === "hold" || text === "first\nhold") {
        reply({ turnId: active.turnId });
        return process.once("message", () => {
          active.item("completed", message);
          active.end();
        });
      }
      if (text === "retry" && !active.retried) {
        active.retried = true;
        return send({ id, error: { code: -32600, message: "Server is draining", data: { reason: "serverShuttingDown" } } });
      }
      if (text === "early") active.item("started", message);
      reply({ turnId: active.turnId });
      active.item("completed", { ...message, clientId: "unrelated" });
      if (text !== "early" && text !== "dropped") active.item("completed", message);
      if (text === "last") return active.end();
      return active.finish(text);
    }
    case "turn/interrupt": {
      const active = turns.get(p.threadId);
      if (!active || p.turnId !== active.turnId) return fail("Wrong interrupt");
      if (active.text === "unresponsive") return;
      if (active.text === "commands") {
        const late = { type: "commandExecution", id: "late", processId: "late", command: "sleep 60", status: "inProgress" };
        active.item("started", late);
        active.item("started", late);
        active.end("interrupted");
        return reply({});
      }
      reply({});
      return active.end("interrupted");
    }
    case "thread/backgroundTerminals/terminate":
      if (p.processId === "unknown") return;
      return reply({ terminated: true });
    case undefined: {
      const finish = requests.get(id);
      requests.delete(id);
      return finish?.(JSON.stringify(frame.result ?? frame.error));
    }
    default:
      return fail("Unexpected request");
  }
}

for await (const frame of frames(process.stdin)) receive(frame);
process.disconnect();
