// 只由显式开启录制的真实冒烟调用。按方向截取驱动收发的帧，不保存环境、账户或初始化清单。
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

function piFrame(frame) {
  const { type, message, assistantMessageEvent } = frame;
  if (type === "message_update") return ["thinking_delta", "text_delta"].includes(assistantMessageEvent.type)
    ? { type, assistantMessageEvent } : undefined;
  if (type === "message_start" || type === "message_end") {
    if (message.role !== "assistant" && message.role !== "user") return;
    const { role, content, stopReason, usage } = message;
    return { type, message: { role, content, stopReason, usage } };
  }
  if (["agent_start", "agent_end", "turn_start"].includes(type)) return { type };
  if (/^(tool_execution_|compaction_)/.test(type) || type === "agent_settled") return frame;
}

function acpFrame(frame) {
  if (frame.method === "session/request_permission") return frame;
  if (frame.method === "session/update") {
    if (["session_info_update", "available_commands_update", "config_option_update"].includes(frame.params.update.sessionUpdate)) return;
    return frame;
  }
}

export function recorder(provider, root) {
  const pi = provider === "pi";
  const version = execFileSync(provider, ["--version"], { encoding: "utf8" }).match(/\d+\.\d+\.\d+/)[0];
  const files = new Map();
  let scenario = "streaming";
  function launch(cwd, args) {
    const child = spawn(provider, args, { cwd });
    const decoder = new StringDecoder();
    const requests = new Map();
    let buffer = "";
    let turn;
    let opening;
    const handshake = [];
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...rest) => {
      const frame = JSON.parse(String(chunk));
      const label = frame.method ?? frame.type;
      if (label === "initialize") handshake.push({ type: "expect_outbound", label, frame });
      if (label === "session/new") opening = frame;
      if (label === "session/prompt" || label === "prompt") {
        turn = { id: frame.id, rows: [{ type: "expect_outbound", label, frame }] };
        files.set(scenario, turn.rows);
      } else if (turn && requests.has(frame.id) && frame.result) {
        turn.rows.push({ type: "expect_outbound", label: requests.get(frame.id), frame });
      }
      return write(chunk, ...rest);
    };
    child.stdout.on("data", chunk => {
      const lines = (buffer + decoder.write(chunk)).split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        if (frame.result?.protocolVersion && frame.id === handshake[0]?.frame.id) {
          const { protocolVersion, agentInfo, agentCapabilities } = frame.result;
          handshake.push({ type: "emit_inbound", label: "initialize", frame: {
            jsonrpc: frame.jsonrpc, id: frame.id, result: { protocolVersion, agentInfo, agentCapabilities },
          } });
        }
        if (opening && !frame.method && frame.id === opening.id && frame.error?.code === -32000) {
          files.set("auth-required", [
            ...handshake,
            { type: "expect_outbound", label: "session/new", frame: opening },
            { type: "emit_inbound", label: "session/new", frame: { id: frame.id, jsonrpc: frame.jsonrpc,
              error: { code: frame.error.code, message: frame.error.message } } },
          ]);
        }
        if (!turn) continue;
        const response = frame.id === turn.id && (pi ? frame.type === "response" : !frame.method);
        const payload = response ? frame : pi ? piFrame(frame) : acpFrame(frame);
        if (!payload) continue;
        const label = response ? pi ? "prompt" : "session/prompt" : frame.method ?? frame.type;
        if (frame.method && frame.id != null) requests.set(frame.id, frame.method);
        turn.rows.push({ type: "emit_inbound", label, frame: payload });
        if (pi ? frame.type === "agent_settled" : response) turn = undefined;
      }
    });
    return child;
  }

  function sanitize(key, value) {
    if (/signature|^encrypted|^metadata$|^account|^email$|^headers$|^env$|^output_file$|providerMetadata|^cost|^requestId$|^promptId$|^timestamp$/i.test(key)) return;
    if (key === "_meta") {
      if (typeof value?.antigravity?.autoReview === "boolean") return { antigravity: {
        autoReview: value.antigravity.autoReview, turnUsage: value.antigravity.turnUsage,
      } };
      if (value?.usage) return { usage: value.usage };
      if (value?.antigravity?.turnUsage) return { antigravity: { turnUsage: value.antigravity.turnUsage } };
      if (value?.["x.ai/tool"]) return { "x.ai/tool": { kind: value["x.ai/tool"].kind } };
      return;
    }
    if (typeof value === "string") return value.replaceAll(root, "/workspace")
      .replaceAll(homedir(), "/workspace").replaceAll(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi, "native-id");
    return value;
  }

  return {
    launch,
    next(name) { scenario = name; },
    save() {
      for (const [name, rows] of files) {
        const directory = join("test", "fixtures", name);
        const output = join(directory, provider + ".ndjson");
        if (existsSync(output)) throw new Error("Recording exists: " + output);
        const header = { type: "transcript_start", provider, version, scenario: name, protocol: pi ? "pi.rpc" : "acp" };
        const data = [header, ...rows].map(row => JSON.stringify(row, sanitize)).join("\n") + "\n";
        if (/\/Users\/|%2FUsers|\/var\/folders\/|[\w.+-]+@[\w.-]+\.\w+|Bearer |api[-_]?key|access[-_]?token|[a-z0-9_-]{80}/i.test(data)) {
          throw new Error("Review redaction before recording " + name);
        }
        mkdirSync(directory, { recursive: true });
        writeFileSync(output, data, { flag: "wx" });
        console.log("Recorded", output, rows.length, "frames");
      }
    },
  };
}
