// 只在人工指定场景时请求模型。NDJSON 帧方向参照 t3code testkit（MIT，见 NOTICE）。
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { getSubagentMessages, query } from "@anthropic-ai/claude-agent-sdk";

const [, , provider, scenario] = process.argv;
const claude = provider === "claude";
if (!claude && provider !== "codex") throw new Error("Expected claude or codex");
const version = execFileSync(provider, ["--version"], { encoding: "utf8" }).match(/\d+\.\d+\.\d+/)[0];
if (!/^[a-z-]+$/.test(scenario)) throw new Error("Unknown scenario");
const directory = join("test", "fixtures", scenario);
const output = join(directory, provider + ".ndjson");
if (existsSync(output)) throw new Error("Recording exists: " + output);
const root = mkdtempSync(join(process.cwd(), "..", ".record-"));
const cwd = join(root, "work");
const target = join(root, "approved.txt");
const prompts = {
  streaming: "不用工具。12 人两两各握手一次，另有 3 对人各额外握一次。请计算总次数，给出一句简短说明。",
  execute: "Run only the shell command printf 'tenon-output\\n' in this directory. Reply done.",
  edit: claude
    ? "Read sample.txt then use Edit once with replace_all:true to change both occurrences of RED to BLUE. Reply done."
    : "Use apply_patch once with two separate @@ hunks to replace RED by BLUE on lines 1 and 23 of sample.txt. Reply done.",
  plan: claude
    ? "Use TodoWrite to track two steps: read sample.txt, count its lines. Mark each in progress then completed using TodoWrite. Use Read only. End by giving the count."
    : "Use update_plan to track two steps: inspect sample.txt, count its lines. Call update_plan before and after each step to update status. Reply with the count.",
  "plan-mode": "Produce a short proposed implementation plan for reading sample.txt and counting its lines. Use a proposed_plan block with two steps, do not run tools and do not ask questions.",
  subagent: "Launch exactly one native subagent. Give it the task: Read only the first line of sample.txt and respond exactly with the line. Wait for its result. Do not read the file yourself. Reply done.",
  approval: claude
    ? `Use Write to write text ok to ${target}, then separately use Write to write ok to ${join(root,"denied.txt")}. Do not retry a denial. No other tools. Then reply done.`
    : "Run touch record-allow then touch record-deny, two separate shell calls in this directory, requesting human approval for each. No other commands. Do not retry denial. Reply done.",
  question: claude
    ? "Use AskUserQuestion now to ask me to select one or more colors (Red, Blue) and provide an optional custom answer. Then reply done."
    : "Use request_user_input now to ask me which color (Red or Blue) I want, allowing Other for a free text reply. After my answer reply done. Do not use other tools.",
  compaction: "Reply with the single word Ready.",
};
const text = prompts[scenario];
if (!text) throw new Error("Unknown scenario");
process.env.TENON_HOME = root;
mkdirSync(cwd);
writeFileSync(join(cwd, "sample.txt"), ["RED", ...Array.from({ length: 21 }, (_, i) => "line " + (i + 2)), "RED", ""].join("\n"));

const transcript = [{
  type: "transcript_start", provider, version, scenario,
  protocol: claude ? "claude-agent-sdk.query" : "codex.app-server",
}];
function inbound(label, frame) { transcript.push({ type: "emit_inbound", label, frame }); }
function outbound(label, frame) { transcript.push({ type: "expect_outbound", label, frame }); }

// 只保留适配器消费的原生消息。签名、加密块、配置、环境清单和账号信息均不落盘。
function sanitize(key, value) {
  if (["output_file", "signature", "encrypted_content", "encryptedContent", "request_id", "session_state",
       "apiKeySource", "service_tier", "rate_limit_info", "modelUsageByAgent", "metadata",
       "invocation", "requestId", "debug", "gitInfo", "permission_denials"].includes(key)) return;
  if (value?.type === "redacted_thinking") return { type: value.type };
  if (typeof value === "string") return value.replaceAll(cwd, "/workspace").replaceAll(root, "/fixture").replaceAll(homedir(), "/home/test");
  return value;
}

async function recordClaude() {
  const prompt = new PassThrough({ objectMode: true });
  const sessionId = randomUUID();
  const tasks = new Set();
  const options = {
    sessionId, cwd, permissionMode: "default", includePartialMessages: true,
    pathToClaudeCodeExecutable: execFileSync("which", ["claude"], { encoding: "utf8" }).trim(),
    systemPrompt: { type: "preset", preset: "claude_code" },
    settingSources: ["user", "project", "local"], extraArgs: { "replay-user-messages": null },
    settingsDelivery: "initialize", settings: { showThinkingSummaries: true },
    async canUseTool(name, input, { toolUseID, suggestions, agentID, suppressAlwaysAllowRule }) {
      const request = { name, input, options: { toolUseID, suggestions, agentID, suppressAlwaysAllowRule } };
      inbound("canUseTool", request);
      let response = { behavior: "deny", message: "User denied permission", toolUseID };
      if (name === "AskUserQuestion" && scenario === "question") {
        const answers = Object.fromEntries(input.questions.map(q => [q.question, [q.options[0].label, "Green"].join(", ")]));
        response = { behavior: "allow", toolUseID, updatedInput: { ...input, answers } };
      } else if ((name === "Write" && scenario === "approval" && input.file_path === target && input.content.trim() === "ok")
          || (name === "Edit" && scenario === "edit" && input.file_path === join(cwd, "sample.txt")
            && input.old_string === "RED" && input.new_string === "BLUE")
          || (name === "Bash" && scenario === "execute" && input.command === "printf 'tenon-output\\n'")) {
        response = { behavior: "allow", toolUseID, updatedInput: input };
      }
      outbound("canUseTool", response);
      return response;
    },
  };
  const sdk = query({ prompt, options });
  try {
    await sdk.initializationResult();
    for (const content of scenario === "compaction" ? [text, "/compact"] : [text]) {
      const request = { type: "user", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, message: { role: "user", content } };
      outbound("prompt.offer", request);
      prompt.write(request);
      for (;;) {
        const { value: frame, done } = await sdk.next();
        if (done) throw new Error("Claude disconnected");
        if (frame.type === "system") {
          if (frame.subtype === "task_started" && frame.task_type === "local_agent") tasks.add(frame.task_id);
          if (!["status", "compact_boundary", "task_started", "task_notification"].includes(frame.subtype)) continue;
        } else if (!["assistant", "user", "result", "stream_event"].includes(frame.type)) continue;
        if (["signature_delta", "input_json_delta"].includes(frame.event?.delta?.type)) continue;
        if (frame.type === "user" && frame.isSynthetic && typeof frame.message.content === "string") continue;
        inbound(frame.subtype ?? frame.type, frame);
        if (frame.type === "result") {
          if (frame.is_error) throw new Error("Claude reported " + (frame.terminal_reason ?? frame.subtype));
          break;
        }
      }
    }
    for (const taskId of tasks) {
      const history = await getSubagentMessages(sessionId, taskId, { dir: cwd });
      inbound("getSubagentMessages", { taskId, history });
    }
  } finally {
    prompt.end();
    await sdk.return();
  }
}

async function recordCodex() {
  const child = spawn("codex", ["app-server", "--stdio"], { cwd });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  const children = new Set();
  const steer = new Set();
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n");
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error("Codex disconnected");
    const frame = JSON.parse(line.value);
    const { method, params, id } = frame;
    if (!method) {
      if (steer.delete(id)) inbound("turn/steer", frame);
      return frame;
    }
    if (method === "thread/started") {
      const { id, parentThreadId, source } = params.thread;
      if (parentThreadId || source?.subagent) inbound(method, { method, params: { thread: { id, parentThreadId, source } } });
      return frame;
    }
    if (method === "turn/moderationMetadata") return frame;
    if (id !== undefined || /^(item\/|turn\/|thread\/tokenUsage|error$|serverRequest\/resolved)/.test(method)) {
      if (params.questions?.some(q => q.isSecret)) throw new Error("Refusing to record a secret question");
      const item = params.item;
      if (item?.type === "mcpToolCall" || /memory\.project/.test(item?.command ?? "")) return frame;
      if (item?.type === "subAgentActivity") children.add(item.agentThreadId);
      if (item?.tool === "spawnAgent") for (const receiver of item.receiverThreadIds) children.add(receiver);
      inbound(method, frame);
      if (method === "item/completed" && item?.delivery === "async" && item.questions?.length) {
        const answer = { method: "turn/steer", id: ++sequence, params: {
          threadId: params.threadId, expectedTurnId: params.turnId, clientUserMessageId: randomUUID(),
          input: [{ type: "text", text: "Red, Green", text_elements: [] }],
        } };
        outbound(answer.method, answer);
        steer.add(answer.id);
        send(answer);
      }
      if (id !== undefined) {
        let result;
        if (method === "item/tool/requestUserInput") {
          const answers = Object.fromEntries(params.questions.map(q => [q.id, { answers: [q.options[0].label, "Green"] }]));
          result = { answers };
        } else if (method === "item/commandExecution/requestApproval") {
          const allow = scenario === "approval" && params.cwd === cwd &&
            /^(?:touch record-allow|(?:\/opt\/homebrew)?\/bin\/(?:zsh|bash|sh) -l?c 'touch record-allow')$/.test(params.command);
          const choices = params.availableDecisions ?? ["accept", "decline"];
          const decision = allow && choices.includes("accept") ? "accept" : choices.includes("decline") ? "decline" : "cancel";
          if (!choices.includes(decision)) throw new Error("No safe recording decision");
          result = { decision };
        } else throw new Error("Unexpected callback " + method);
        outbound(method, { id, result });
        send({ id, result });
      }
    }
    return frame;
  }
  async function rpc(method, params) {
    const id = ++sequence;
    const record = method !== "initialize" && method !== "thread/start";
    if (record) outbound(method, { id, method, params });
    send({ id, method, params });
    for (;;) {
      const response = await read();
      if (response.method || response.id !== id) continue;
      if (response.error) throw new Error(method + " failed " + response.error.code);
      if (method === "thread/read") {
        const { id: threadId, turns } = response.result.thread;
        inbound(method, { id, result: { thread: { id: threadId, turns } } });
      } else if (record) inbound(method, response);
      return response.result;
    }
  }
  try {
    await rpc("initialize", { clientInfo: { name: "tenon-daemon", version: "0.1.0" },
      capabilities: { experimentalApi: true, requiredHumanApproval: true } });
    send({ method: "initialized" });
    const approval = scenario === "approval";
    const { thread, model } = await rpc("thread/start", {
      cwd, approvalPolicy: approval ? "untrusted" : "on-request", approvalsReviewer: "user",
      sandbox: scenario === "edit" ? "workspace-write" : "read-only",
    });
    const threadId = thread.id;
    for (const compact of scenario === "compaction" ? [false, true] : [false]) {
      if (compact) await rpc("thread/compact/start", { threadId });
      else await rpc("turn/start", {
        threadId, input: [{ type: "text", text, text_elements: [] }], effort: "medium",
        ...(["question", "plan-mode"].includes(scenario) ? { collaborationMode: {
          mode: "plan", settings: { model, reasoning_effort: "medium", developer_instructions: null },
        } } : {}),
      });
      for (;;) {
        const { method, params } = await read();
        if (method !== "turn/completed" || params.threadId !== threadId) continue;
        if (params.turn.status !== "completed") throw new Error("Codex turn " + params.turn.status + " " + params.turn.error?.codexErrorInfo);
        break;
      }
    }
    for (const threadId of children) await rpc("thread/read", { threadId, includeTurns: true });
  } finally {
    child.stdin.end();
    child.kill();
  }
}

try {
  if (claude) await recordClaude();
  else await recordCodex();
  mkdirSync(directory, { recursive: true });
  const data = transcript.map(row => JSON.stringify(row, sanitize)).join("\n") + "\n";
  writeFileSync(output, data, { flag: "wx" });
  console.log(provider, version, scenario, transcript.length, "frames", Buffer.byteLength(data), "bytes");
} finally {
  rmSync(root, { recursive: true, force: true });
}
