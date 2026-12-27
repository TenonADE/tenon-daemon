import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { frames } from "./ndjson.mjs";
import { taskText } from "./task.ts";

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const sessionId = "native";
const flavor = process.argv[2];
const cursor = flavor.startsWith("cursor");
const cursorModels = [
  { value: "basic", name: "Basic", configOptions: [] },
  { value: "pro", name: "Pro", configOptions: [
    { id: "context", category: "model_config", type: "select", currentValue: "normal", options: [{ value: "normal" }, { value: "max" }] },
    { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
    { id: "fast", category: "model_config", type: "select", currentValue: "false", options: [{ value: "false" }, { value: "true" }] },
  ] },
];
const modeIds = flavor === "review-only" ? ["default", "accept-edits", "plan"] : ["default", "accept-edits", "auto", "plan"];
const mode = flavor === "grok" ? [] : [{
  type: "select", id: "access", category: "mode", name: "Mode", currentValue: "default",
  options: modeIds.map(value => ({ value, name: value })),
}];
const configOptions = [...mode,
  { type: "select", id: "model", name: "Model", category: "model", currentValue: "basic",
    options: [{ group: "local", name: "Local", options: [{ value: "basic", name: "Basic" }, { value: "pro", name: "Pro" }] }] },
  { type: "select", id: "effort", category: "thought_level", name: "Effort", currentValue: "low",
    options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
  { type: "boolean", id: "fast", category: "speed", name: "Fast", currentValue: false },
];
if (cursor) {
  configOptions.splice(2);
  configOptions[0] = { id: "mode", category: "mode", type: "select", currentValue: "agent",
    options: ["agent", "plan", "ask"].map(value => ({ value })) };
}
const state = flavor === "legacy" ? {
  modes: { currentModeId: "approval-required", availableModes: [{ id: "approval-required" }, { id: "plan" }] },
  models: { currentModelId: "a", availableModels: [{ modelId: "a" }, { modelId: "b" }] },
} : { configOptions };
const update = (sessionUpdate, fields = {}) => send({ method: "session/update", params: {
  sessionId, update: { sessionUpdate, ...fields },
} });
const text = value => ({ type: "text", text: value });
let prompt;
const end = (stopReason = "end_turn") => {
  send({ id: prompt, result: cursor ? { stopReason } : { stopReason, usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } } });
  prompt = undefined;
};

function mapping() {
  send({ method: "session/update", params: { sessionId: "other", update: {
    sessionUpdate: "agent_message_chunk", content: text("unrelated"),
  } } });
  update("agent_thought_chunk", { content: text("想") });
  update("agent_message_chunk", { content: text("先") });
  update("agent_thought_chunk", { content: text("法") });
  update("agent_message_chunk", { content: text("做") });
  update("plan", { entries: [{ content: "两段", status: "in_progress" }] });
  update("tool_call_update", { toolCallId: "edit", kind: "edit", title: "patch", status: "in_progress",
    rawInput: [1, false, null], locations: [{ path: "/workspace/a", line: 1 }] });
  update("tool_call", { toolCallId: "edit", kind: "edit", status: "completed", content: [
    { type: "diff", path: "/workspace/a", oldText: "old\nkeep\na", newText: "new\nkeep\nb" },
    { type: "content", content: { type: "resource_link", name: "link", uri: "file:///workspace/a" } },
    { type: "content", content: text("done") },
  ] });
  update("tool_call", { toolCallId: "run", kind: "execute", title: "bash", status: "in_progress",
    rawInput: { command: "pwd", cwd: "/workspace" }, content: [{ type: "terminal", terminalId: "t", output: "/work" }] });
  update("terminal_output_chunk", { terminalId: "t", data: "space\n" });
  update("terminal_update", { terminalId: "t", exitStatus: { exitCode: 0 } });
  update("tool_call_update", { toolCallId: "run", status: "completed" });
  for (const kind of ["read", "delete", "move", "search", "think", "fetch", "switch_mode", "other"]) {
    update("tool_call", { toolCallId: kind, kind, title: kind, status: "completed" });
  }
  update("plan", { entries: [{ content: "两段", status: "completed" }] });
  update("compaction_update", { compactionId: "1", status: "in_progress" });
  update("compaction_summary_chunk", { compactionId: "1", content: text("摘要") });
  update("compaction_update", { compactionId: "1", status: "completed" });
  update("usage_update", { used: 8, size: 100 });
  update("future_update", { payload: "do-not-log" });
  update("agent_message_chunk", { content: text("后\u2028说") });
  end();
}

for await (const frame of frames(process.stdin)) {
  process.send?.(frame);
  if (frame.jsonrpc !== "2.0") throw new Error("Missing JSON-RPC version");
  const { method, params, id } = frame;
  const reply = result => send({ id, result });
  if (method === "initialize" && cursor) {
    if (!params.clientCapabilities._meta?.parameterizedModelPicker) throw new Error("Missing parameterized picker");
    reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} },
      promptCapabilities: { image: true }, mcpCapabilities: { http: true, sse: true } } });
  } else if (method === "cursor/list_available_models" && cursor) {
    if (flavor === "cursor-login") send({ id, error: { code: -32000, message: "Authentication required" } });
    else reply({ models: cursorModels });
  } else if (method === "initialize") {
    reply({ protocolVersion: 1, agentInfo: { version: flavor === "pre-steer" ? "1.6.0" : "1.6.1" }, _meta: { agentVersion: "1.0.116" },
      agentCapabilities: { loadSession: flavor !== "import-no-load" && flavor !== "import-grok-list", sessionCapabilities: flavor === "legacy" ? {} : {
        list: flavor.startsWith("import") ? {} : undefined, resume: {}, close: {}, fork: flavor.startsWith("agy-v4") ? {} : undefined,
        additionalDirectories: flavor === "directories" ? {} : undefined },
        _meta: flavor === "review-only" ? { antigravity: { autoReview: true } } : undefined } });
  } else if (method === "session/list") {
    const base = { cwd: params.cwd, updatedAt: "2026-12-27T00:00:00Z" };
    reply(params.cursor === "next" ? { sessions: [{ ...base, sessionId: "native" }] } : {
      sessions: [{ ...base, sessionId: "empty", title: "Empty" },
        ...(flavor.startsWith("import-grok") ? [{ ...base, sessionId: "missing", title: "Missing" }] : []),
        { ...base, sessionId: "other", cwd: params.cwd + "/subdir" }], nextCursor: "next",
    });
  } else if (method === "session/load" && flavor === "cursor-old") {
    reply(state);
  } else if (method === "session/load" && (flavor.startsWith("import") || flavor === "cursor")) {
    if (flavor.startsWith("import-grok")) throw new Error("Grok imports must not load sessions");
    if (flavor === "import-fail") {
      send({ id, error: { code: -32603, message: "load failed" } });
      continue;
    }
    if (flavor === "import-wait") continue;
    const emit = (sessionUpdate, fields, at) => send({ method: "session/update", params: {
      sessionId: params.sessionId, update: { sessionUpdate, ...fields },
      ...(flavor === "import-time" && { _meta: { agentTimestampMs: at } }),
    } });
    const user = (value, at, extra) => emit("user_message_chunk", { content: text(value), ...extra }, at);
    user("<environment_context>cwd</environment_context>", 1);
    emit("agent_message_chunk", { content: text("ignored") }, 2);
    user("synthetic", 3, { _meta: { hideFromScrollback: true } });
    if (params.sessionId === "native") {
      send({ id: "reverse", method: "session/request_permission", params: { sessionId } });
      user('<USER_REQUEST>\n<tenon-event kind="instructions">hidden</tenon-event>\n你', 10);
      user("好\n\n[Attached: a, saved at /a]\n</USER_REQUEST>\n<ADDITIONAL_METADATA>cwd</ADDITIONAL_METADATA>", 11);
      emit("agent_thought_chunk", { content: text("思") }, 12);
      emit("agent_thought_chunk", { content: text("考") }, 13);
      emit("tool_call", { toolCallId: "tool", title: "read", status: "in_progress", rawInput: "input" }, 14);
      emit("tool_call_update", { toolCallId: "tool", status: "in_progress", rawOutput: "partial" }, 15);
      emit("agent_message_chunk", { content: text("回") }, 16);
      emit("agent_message_chunk", { content: text("答") }, 17);
      user("再问\n\n<tenon-event kind=\"references\">hidden</tenon-event>", 18, { messageId: "2" });
      user("插话", 19, { messageId: "3" });
      emit("tool_call_update", { toolCallId: "tool", status: "completed", rawOutput: "result" }, 20);
      emit("agent_message_chunk", { content: text("结束") }, 21);
    }
    reply(cursor ? state : {});
  } else if (method === "session/new") {
    reply(flavor === "malformed" ? { sessionId, configOptions: {} } : { sessionId, ...state });
    if (cursor) setTimeout(() => update("available_commands_update", { availableCommands: [{ name: "review" }] }), 10);
    if (flavor === "commands") update("available_commands_update", { availableCommands: [
      { name: "plan", description: "Plan first", input: { hint: "<task>" } }, { name: "docs", description: "Write docs", input: null },
      { name: "always-approve", description: "Skip prompts" }, { name: "hooks-add", description: "Add a hook" },
    ] });
  }
  else if (method === "session/fork") reply({ sessionId: flavor === "agy-v4-same" ? sessionId : "copy", ...state });
  else if (method === "session/resume" || method === "session/load") {
    update("agent_message_chunk", { content: text("history") });
    reply({ ...state, ...(flavor === "wrong" ? { sessionId: "different" } : {}) });
  } else if (method === "session/close" || method === "session/set_model") reply({});
  else if (method === "session/set_mode") {
    update("current_mode_update", { currentModeId: params.modeId });
    reply({});
  } else if (method === "session/set_config_option") {
    if (cursor && params.configId === "model") {
      configOptions.splice(2, configOptions.length, ...structuredClone(cursorModels.find(m => m.value === params.value).configOptions));
    }
    const option = configOptions.find(o => o.id === params.configId);
    if (flavor !== "ignored" && !(flavor === "partial" && params.configId === "effort")) option.currentValue = params.value;
    reply({ configOptions });
  } else if (method === "session/cancel") {
    if (flavor !== "hung") end("cancelled");
  }
  else if (method === "session/prompt") {
    const input = taskText(params.prompt[0].text);
    if (input.startsWith('<tenon-event kind="receipt">') && flavor.startsWith("receipt-")) {
      if (flavor === "receipt-executing") update("user_message_chunk", { content: text(input) });
      if (flavor === "receipt-logged") {
        const dir = "brain/native/.system_generated/logs";
        mkdirSync(dir, { recursive: true });
        writeFileSync(dir + "/transcript.jsonl", JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT",
          status: "DONE", step_index: 1, content: "<USER_REQUEST>\n" + input + "\n</USER_REQUEST>" }) + "\n");
      }
      const error = flavor === "receipt-error" ? { code: -32603, message: "Internal error" } :
        { code: -32602, message: "Invalid params" };
      send({ id, error });
      continue;
    }
    if (input === "native-title" || input === "wait-native-title") update("session_info_update", { title: "ACP title" });
    if (input === "summary") send({ method: "_x.ai/session_notification", params: {
      sessionId, update: { sessionUpdate: "session_summary_generated", session_summary: "Long summary" },
    } });
    if (prompt !== undefined) {
      if (input === "reject-steer") {
        send({ id, error: { code: -32000, message: "Busy waiting for input" } });
        continue;
      }
      end();
      if (!["no-ack", "log-only", "log-only-error", "waiting-no-ack"].includes(input)) update("user_message_chunk", { content: text(input) });
      if (input === "waiting-no-ack") {
        prompt = id;
        continue;
      }
      if (input === "still-running") {
        prompt = id;
        continue;
      }
    }
    prompt = id;
    if (input === "wait" || input === "wait-native-title") {
      if (flavor === "hung") {
        // 工具可能为自己的 shell 另建进程组。
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore", detached: true });
        process.send({ type: "descendant", pid: child.pid });
      }
      continue;
    }
    if (input === "background-child") {
      const notify = update => send({ method: "_x.ai/session_notification", params: { sessionId, update } });
      update("tool_call", { toolCallId: "spawn", title: "spawn_subagent",
        rawInput: { prompt: "Check all lines", background: true } });
      update("tool_call_update", { toolCallId: "spawn", status: "completed", rawOutput: { type: "Text",
        text: "Subagent started in background.\nsubagent_id: native-child\ndescription: Check" } });
      notify({ sessionUpdate: "subagent_spawned", subagent_id: "native-child", child_session_id: "native-child" });
      update("agent_message_chunk", { content: text("primary") });
      end();
      process.once("message", () => {
        notify({ sessionUpdate: "subagent_finished", subagent_id: "native-child", status: "completed", output: "CHILD_OK", will_wake: true });
        const runningPromptId = "subagent-completed-native-child";
        send({ method: "_x.ai/queue/changed", params: { sessionId, runningPromptId, runningText: "Subagent completed" } });
        notify({ sessionUpdate: "turn_completed", prompt_id: "stale", stop_reason: "cancelled" });
        send({ method: "session/update", params: { sessionId, _meta: { promptId: "stale" },
          update: { sessionUpdate: "agent_message_chunk", content: text("stale") } } });
        update("agent_message_chunk", { content: text("resumed") });
        notify({ sessionUpdate: "turn_completed", prompt_id: runningPromptId, stop_reason: "end_turn" });
      });
      continue;
    }
    if (input === "background") {
      const notify = (method, data) => send({ method: "_x.ai/" + method, params: { sessionId, ...data } });
      const toolCallId = "shell";
      update("tool_call", { toolCallId, kind: "execute", status: "in_progress", rawInput: { command: "sleep 9" } });
      notify("task_backgrounded", { update: { sessionUpdate: "task_backgrounded", task_id: "t", tool_call_id: toolCallId } });
      update("tool_call_update", { toolCallId, status: "completed", rawOutput: {
        type: "BackgroundTaskStarted", task_id: "t", status: "running",
      } });
      update("agent_message_chunk", { content: text("primary") });
      end();
      process.once("message", () => {
        update("tool_call_update", { toolCallId, rawOutput: { type: "Bash", output: [79, 75], exit_code: 0 } });
        notify("task_completed", { update: { sessionUpdate: "task_completed", will_wake: true,
          task_snapshot: { task_id: "t", output: "OK", exit_code: 0, kind: "bash" } } });
        const runningPromptId = "task-completed-t";
        notify("queue/changed", { runningPromptId, runningText: "Background task completed" });
        send({ method: "session/update", params: { sessionId, _meta: { promptId: runningPromptId },
          update: { sessionUpdate: "agent_message_chunk", content: text("resumed") } } });
        notify("session_notification", { update: { sessionUpdate: "turn_completed", prompt_id: runningPromptId,
          stop_reason: "end_turn", usage: { inputTokens: 9, outputTokens: 3 } } });
      });
      continue;
    }
    if (input === "quota-error" || input === "log-only-error") {
      send({ id, error: { code: -32001, message: "429", data: { code: "insufficient_quota", resets_at: 123 } } });
    } else if (input === "mapping") mapping();
    else if (input === "reply" || input === "tool-only") {
      update("agent_message_chunk", { messageId: "last", content: text("工具前的说明") });
      update("tool_call", { toolCallId: "one", title: "tool", status: "completed", rawOutput: "输出" });
      if (input === "reply") {
        update("agent_message_chunk", { messageId: "draft", content: text("草稿") });
        update("agent_message_chunk", { messageId: "last", content: text("  终稿\n") });
        update("agent_thought_chunk", { content: text("思考") });
        update("agent_message_chunk", { messageId: "last", content: text("第二行  ") });
      }
      end();
    } else if (input === "mode-changed") {
      update("current_mode_update", { currentModeId: "accept-edits" });
      update("agent_message_chunk", { content: text("已切换") });
      end();
    } else if (input === "bytes") {
      update("tool_call", { toolCallId: "bash", title: "run_terminal_command", rawInput: { command: "printf '输出'" },
        _meta: { "x.ai/tool": { kind: "execute" } } });
      update("tool_call_update", { toolCallId: "bash", status: "completed", rawOutput: {
        output: [...Buffer.from("输出\n")], exit_code: 0, current_dir: "/workspace",
      } });
      end();
    } else if (input.startsWith("mcp-permission:")) {
      const { server, tool, args, name, always } = JSON.parse(input.slice("mcp-permission:".length));
      send({ id, method: "session/request_permission", params: { sessionId,
        toolCall: { toolCallId: "file", kind: "execute", name: name ?? "call_mcp_tool", title: "MCP Tool " + tool,
          rawInput: { ServerName: server, ToolName: tool, Arguments: args ?? {} } },
        options: [{ optionId: "allow", kind: always ? "allow_always" : "allow_once", name: "Allow" },
          { optionId: "deny", kind: "reject_once", name: "Deny" }],
      } });
    } else if (input === "approval" || input === "withdraw") {
      // 审批先于工具，且沿用对向的请求 ID。
      send({ id, method: "session/request_permission", params: { sessionId,
        toolCall: { toolCallId: "file", kind: "edit", title: "Edit", rawInput: { path: "a" } },
        options: cursor ? ["allow_once", "allow_always", "reject_once"].map(kind => ({ kind, name: kind, optionId: kind.replace("_", "-") }))
          : ["reject_always", "allow_once", "allow_always", "reject_once"]
          .map(kind => ({ kind, name: kind, optionId: "native-" + kind })),
      } });
      if (input === "withdraw") send({ method: "$/cancel_request", params: { requestId: id } });
    } else if (input === "question") {
      send({ id: "q", method: "elicitation/create", params: { mode: "form", sessionId, toolCallId: "file",
        message: "Pick", requestedSchema: { type: "object", properties: {
          q1: { type: "string", oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }] },
          q1_other: { type: "string" },
        } },
      } });
    } else {
      update("agent_message_chunk", { content: text(input) });
      end(input === "fail" ? "max_tokens" : "end_turn");
    }
  } else if (frame.error?.code === -32800) {
    update("tool_call_update", { toolCallId: "file", status: "failed" });
    end();
  } else if (frame.result && prompt !== undefined) {
    update("tool_call_update", { toolCallId: "file", status: "completed" });
    end();
  }
}
