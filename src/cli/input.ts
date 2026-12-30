import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import type { PermissionMode, SessionConfig } from "@tenonade/protocol";
import { Command, Option } from "commander";

export function repeat(value: string, list: string[] = []) {
  return [...list, value];
}

export function configurable(command: Command) {
  return command.option("--model <id>").option("--option <key=value>", "Model option (repeatable)", repeat)
    .addOption(new Option("--permission-mode <mode>").choices(["approval-required", "auto-accept-edits", "auto", "full-access"]))
    .option("--plan", "Enable plan mode").option("--no-plan", "Disable plan mode")
    .option("--reset-config", "Reset session settings to native defaults");
}

export function selection(args: {
  model?: string; option?: string[]; permissionMode?: PermissionMode; plan?: boolean; resetConfig?: boolean;
}): SessionConfig | undefined {
  const config: SessionConfig = {};
  if (args.model !== undefined) config.modelId = args.model;
  if (args.permissionMode !== undefined) config.permissionMode = args.permissionMode;
  if (args.plan !== undefined) config.planMode = args.plan;
  if (args.option) {
    if (!args.model) throw new Error("--option requires --model");
    config.options = Object.fromEntries(args.option.map(pair => {
      const i = pair.indexOf("=");
      if (i < 1 || i === pair.length - 1) throw new Error("Expected a model option in key=value format");
      const value = pair.slice(i + 1);
      return [pair.slice(0, i), value === "true" ? true : value === "false" ? false : value];
    }));
  }
  if (!Object.keys(config).length) return args.resetConfig ? {} : undefined;
  if (args.resetConfig) throw new Error("Cannot combine --reset-config with other settings");
  return config;
}

export async function answerInput(questionId: string, args: { select?: string[]; text?: string; stdin?: boolean; stdinJson?: boolean }) {
  const selected = args.select ?? [];
  const secret = questionId.split(":")[1] === "secret";
  if (args.text !== undefined && (secret || args.stdin || args.stdinJson)) throw new Error("Submit the answer via stdin only");
  if (secret && selected.length) throw new Error("Submit secret selections as JSON via stdin");
  if (!secret && !args.stdin && !args.stdinJson && (selected.length || args.text)) return { selected, text: args.text ?? "" };

  const text = await privateInput();
  if (!text) throw new Error("Answer cannot be empty");
  if (args.stdinJson) {
    try {
      const answer = JSON.parse(text);
      if (Array.isArray(answer.selected) && answer.selected.every((id: unknown) => typeof id === "string") &&
          typeof answer.text === "string") return { selected: answer.selected as string[], text: answer.text as string,
            ...(Object.hasOwn(answer, "mcpContent") ? { mcpContent: answer.mcpContent } : {}) };
    } catch {
      // JSON.parse 的错误会摘录输入。
    }
    throw new Error("Expected JSON with selected and text on stdin");
  }
  return { selected, text };
}

async function privateInput() {
  let text = "";
  if (process.stdin.isTTY) {
    // readline 以 raw mode 读取终端，编辑与回显输出全部丢弃。
    const output = new Writable({ write(_data, _encoding, done) { done(); } });
    const reader = createInterface({ input: process.stdin, output, terminal: true });
    const stop = new AbortController();
    reader.once("SIGINT", () => stop.abort());
    try {
      text = await reader.question("", { signal: stop.signal });
    } finally {
      reader.close();
    }
  } else {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) text += chunk;
    text = text.replace(/\r?\n$/, "");
  }
  return text;
}

export async function tokenInput(): Promise<string> {
  const token = (await privateInput()).trim();
  if (!token) throw new Error("Provide the relay access token via stdin");
  return token;
}

export async function pairingInput(): Promise<string> {
  const input = (await privateInput()).trim();
  if (input.startsWith("tenon://pair?") || input.startsWith("https://app.tenon.fans/pair#")) return input;
  try {
    const { link } = JSON.parse(input);
    if (typeof link === "string") return link;
  } catch {
    // 解析错误可能含有一次性邀请。
  }
  throw new Error("Provide a pairing link or tenon pair output via stdin");
}
