// stdin/stdout 只走 Codex 的双向协议。IPC 让测试观察请求和控制回放时序。
import { randomUUID } from "node:crypto";
import { frames } from "./ndjson.mjs";

const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const turns = new Map();
const requests = new Map();
let initialized = false;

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
  turns.set(threadId, { turnId, item, end, finish, delta });
  const ask = (method, params) => {
    const requestId = method === "item/tool/requestUserInput" ? "question-" + id : id;
    requests.set(requestId, finish);
    send({ method, id: requestId, params: { threadId, turnId, itemId: "tool", ...params } });
  };
  // 刻意混入之前轮次和其他 thread 的通知，且在 RPC 返回前发送消息。
  notify("item/agentMessage/delta", { itemId: "other", delta: "stale", turnId: "stale" });
  notify("item/agentMessage/delta", { itemId: "other", delta: "foreign", threadId: "foreign" });
  delta(text);
  if (text === "approval") {
    ask("item/commandExecution/requestApproval", { command: "touch marker", reason: "Create marker" });
  }
  send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
  switch (text) {
    case "wait":
    case "approval":
      break;
    case "patch":
      item("started", { type: "fileChange", id: "tool", changes: [] });
      notify("item/fileChange/patchUpdated", { itemId: "tool", changes: [{ path: "a.txt", diff: "+test" }] });
      ask("item/fileChange/requestApproval", { grantRoot: "/project" });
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
  process.send(frame);
  const { id, method, params: p } = frame;
  const reply = result => send({ id, result });
  const fail = message => send({ id, error: { code: -32000, message } });
  if (method === "initialize") return reply({});
  if (method === "initialized") {
    initialized = true;
    return;
  }
  if (!initialized) return fail("Missing initialized");
  switch (method) {
    case "thread/start":
      return reply({ thread: { id: randomUUID() }, approvalsReviewer: "user" });
    case "thread/resume":
      if (p.threadId === "missing") return fail("Unknown native thread");
      if (p.threadId === "auto") return reply({ thread: { id: p.threadId }, approvalsReviewer: "auto_review" });
      if (p.threadId === "delayed") {
        process.once("message", () => reply({ thread: { id: p.threadId } }));
        return;
      }
      return reply({ thread: { id: p.threadId === "changed" ? "another" : p.threadId } });
    case "thread/unsubscribe":
      return reply({ status: "unsubscribed" });
    case "turn/start":
      return turn(p.threadId, p.input[0].text, id);
    case "turn/steer": {
      const active = turns.get(p.threadId);
      if (!active || p.expectedTurnId !== active.turnId || !p.clientUserMessageId) return fail("Wrong turn");
      const text = p.input[0].text;
      const message = { type: "userMessage", id: randomUUID(), clientId: p.clientUserMessageId };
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
      reply({});
      return active.end("interrupted");
    }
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
