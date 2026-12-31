import { frames } from "./ndjson.mjs";
import { taskText } from "./task.ts";

const model = { id: "a", name: "A", provider: "one", reasoning: true, contextWindow: 8000 };
const models = [model, { id: "b", name: "B", provider: "two", reasoning: true, thinkingLevelMap: { low: null, max: "max" } }];
const state = { sessionId: "native", model, thinkingLevel: "medium" };
let compactId;
if (process.argv[2] === "pi-fork" || process.argv[2] === "pi-children") state.sessionFile = process.cwd() + "/session.jsonl";
const send = event => process.stdout.write(JSON.stringify(event) + "\n");
const start = () => send({ type: "message_start", message: { role: "assistant" } });
const user = text => send({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
const delta = (type, contentIndex, delta) => send({ type: "message_update", assistantMessageEvent: { type, contentIndex, delta } });
const content = text => [{ type: "text", text }];
function finish(text, aborted = false) {
  send({ type: "message_end", message: {
    role: "assistant", stopReason: aborted ? "aborted" : "stop",
    content: [{ type: "thinking", thinking: "final" }, ...content(text)],
    usage: { input: 7, output: 3, totalTokens: 20 },
  } });
  send({ type: "agent_end" });
  send({ type: "agent_settled", aborted });
}

function mapping() {
  send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "transient" } });
  send({ type: "agent_end" });
  send({ type: "auto_retry_start" });
  const command = { toolName: "bash", toolCallId: "cmd", args: { command: "pwd" } };
  send({ type: "tool_execution_start", ...command });
  for (const line of ["a", "ab"]) send({ type: "tool_execution_update", ...command, partialResult: { content: content(line) } });
  send({ type: "tool_execution_end", ...command, result: { content: content("abc"), structuredContent: { output: "abc", exit_code: 0 } } });
  const edit = { toolName: "edit", toolCallId: "edit", args: { path: "a" } };
  send({ type: "tool_execution_start", ...edit });
  send({ type: "tool_execution_end", ...edit, result: { details: { patch: "@@ -1 +1 @@\n-old\n+new\n" } } });
  send({ type: "compaction_start" });
  send({ type: "compaction_end", result: { summary: "compact", tokensBefore: 100, estimatedTokensAfter: 50 } });
  start();
  delta("thinking_delta", 0, "thought");
  delta("text_delta", 1, "answer");
  finish("correct");
}

for await (const frame of frames(process.stdin)) {
  const { type, id } = frame;
  const message = frame.message && taskText(frame.message);
  const reply = data => send({ type: "response", id, success: true, command: type, data });
  if (type === "get_state") reply(state);
  else if (type === "get_commands") reply({ commands: process.argv[2] === "pi-children" ?
    [{ name: "subagents", source: "extension", sourceInfo: { source: "npm:pi-subagents" } }] :
    [{ name: "tools", source: "extension" }, { name: "skill:docs", description: "Write docs", source: "skill" }, { name: "review", source: "prompt" }] });
  else if (type === "get_entries") {
    const tail = { id: "tail", parentId: "user", type: "message", message: { role: "assistant" } };
    const rows = [
      { id: "first", parentId: null, type: "message", message: { role: "assistant" } },
      { id: "abandoned", parentId: "first", type: "message", message: { role: "user" } },
      { id: "user", parentId: "first", type: "message", message: { role: "user" } }, tail,
    ];
    if (state.sessionId === "forked") rows.splice(1);
    reply({ leafId: rows.at(-1).id, entries: rows.slice(1 + rows.findIndex(row => row.id === frame.since)) });
  } else if (type === "clone" || type === "fork") {
    if (process.argv[2] === "cancel") reply({ cancelled: true });
    else {
      if (process.argv[2] !== "same") state.sessionId = type === "fork" ? "forked" : "cloned";
      reply({ cancelled: false });
    }
  }
  else if (type === "get_available_models") reply(process.argv[2] === "malformed" ? {} : { models });
  else if (type === "set_model") {
    state.model = models.find(row => row.id === frame.modelId && row.provider === frame.provider);
    reply(state.model);
  } else if (type === "set_thinking_level") {
    state.thinkingLevel = frame.level;
    reply();
  } else if (type === "compact") {
    send({ type: "compaction_start", reason: "manual" });
    if (frame.customInstructions === "wait") compactId = id;
    else if (frame.customInstructions === "fail") {
      send({ type: "compaction_end", reason: "manual", errorMessage: "Nothing to compact" });
      send({ type: "response", id, command: type, success: false, error: "Nothing to compact" });
    } else {
      const result = { summary: "Summary", tokensBefore: 100, estimatedTokensAfter: 30 };
      send({ type: "compaction_end", reason: "manual", result });
      reply(result);
    }
  } else if (type === "prompt") {
    if (process.argv[2] === "receipt-rejected" && message.startsWith('<tenon-event kind="receipt"')) {
      send({ type: "response", id, command: type, success: false, error: "No model selected" });
      continue;
    }
    if (message === "native-title") state.sessionName = "Pi title";
    reply({ disposition: "started" });
    user(message);
    if (process.argv[2] === "receipt-echoed" && message.startsWith('<tenon-event kind="receipt"')) process.exit(1);
    if (message === "wake") {
      finish("primary");
      // Pi 1.11.0 的 triggerTurn 会紧跟在上一条 agent_settled 后自行开轮。
      send({ type: "agent_start" });
      send({ type: "turn_start" });
      send({ type: "message_end", message: { role: "custom", customType: "subagent-notify", content: "done" } });
      start();
      finish("resumed");
    } else if (message === "background") {
      const runId = "00001111-2026-0000-0000-000000000002";
      const base = { toolName: "subagent", toolCallId: "background-tool" };
      const details = { runId, asyncId: runId, toolCallId: base.toolCallId, mode: "single", results: [] };
      send({ ...base, type: "tool_execution_start", args: { action: "resume", id: "parent-task", message: "resume original" } });
      send({ ...base, type: "tool_execution_end", result: { details, content: content("launched") } });
      send({ ...base, type: "tool_execution_start", args: { action: "status", id: runId } });
      send({ ...base, type: "tool_execution_end", result: { details, content: content("running") } });
      finish("parent");
    } else if (message === "child" || message === "no-report") {
      const runId = "00001111-2026-0000-0000-000000000001";
      const tool = { toolName: "subagent", toolCallId: "tool" };
      const row = { index: 0, task: "[prompt redacted]", exitCode: 0 };
      const details = { runId, mode: "single", results: [row] };
      send({ ...tool, type: "tool_execution_start", args: { task: "full task", async: false, agent: "worker" } });
      for (let i = 0; i < 2; i++) send({ ...tool, type: "tool_execution_update", partialResult: { details } });
      if (message === "child") row.finalOutput = " exact report\n";
      const result = { content: content("status and mission"), details };
      for (let i = 0; i < 2; i++) send({ ...tool, type: "tool_execution_end", result });
      send({ ...tool, type: "tool_execution_start", args: { action: "status", id: runId } });
      send({ ...tool, type: "tool_execution_end", result });
      finish("parent");
    } else if (message === "quota-error" || process.argv[2] === "receipt-error") {
      for (const attempt of [1, 1]) send({ type: "auto_retry_start", attempt, delayMs: 200 });
      send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "429",
        error: { code: "insufficient_quota", resetsAt: 123 } } });
      send({ type: "agent_settled" });
    } else if (message === "mapping") mapping();
    else if (message === "reply" || message === "tool-only") {
      start();
      send({ type: "message_end", message: { role: "assistant", stopReason: "toolUse",
        content: [...content("工具前的说明"), { type: "toolCall", name: "test" }] } });
      if (message === "reply") {
        start();
        delta("text_delta", 0, "草稿");
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop",
          content: [...content("  终稿\n"), { type: "thinking", thinking: "思考" }, ...content("第二行  ")] } });
      }
      send({ type: "agent_settled" });
    } else if (message === "question") {
      send({ type: "extension_ui_request", method: "select", id: "ui", title: "Pick", options: ["a", "b"] });
    } else {
      start();
      delta("text_delta", 1, "draft");
      if (message !== "wait") finish(message);
    }
  } else if (type === "steer") {
    if (message === "/demo") {
      finish("done");
      process.once("message", () => send({ type: "response", id, command: type, success: false,
        error: 'Extension command "/demo" cannot be queued. Use prompt() or execute the command when not streaming.' }));
      continue;
    }
    if (message.startsWith("handled")) {
      reply({ disposition: "handled" });
      continue;
    }
    reply({ disposition: "queued" });
    user("unrelated");
    if (message !== "missing") {
      user(message);
      setImmediate(() => finish("after steer"));
    }
  } else if (type === "extension_ui_response") finish(frame.value);
  else if (type === "clear_queue") {
    if (process.argv[2] === "hung") continue;
    if (process.argv[2] === "queue-error") send({ type: "response", id, success: false, error: "queue error" });
    else reply({ steering: [] });
  }
  else if (type === "abort") {
    if (process.argv[2] === "hung") continue;
    if (compactId) {
      send({ type: "compaction_end", reason: "manual", aborted: true });
      send({ type: "response", id: compactId, command: "compact", success: false, error: "Compaction aborted" });
      compactId = undefined;
    } else finish("stopped", true);
    reply();
  }
}
