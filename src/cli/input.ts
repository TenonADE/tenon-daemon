import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import type { PermissionMode, SessionConfig } from "@tenonade/protocol";
import { Command, Option } from "commander";

export function repeat(value: string, list: string[] = []) {
  return [...list, value];
}

export function configurable(command: Command) {
  return command.option("--model <id>").option("--option <key=value>", "模型选项，可重复", repeat)
    .addOption(new Option("--permission-mode <mode>").choices(["approval-required", "auto-accept-edits", "auto", "full-access"]))
    .option("--plan", "开启计划模式").option("--no-plan", "关闭计划模式")
    .option("--reset-config", "清空会话选择，恢复原生默认值");
}

export function selection(args: {
  model?: string; option?: string[]; permissionMode?: PermissionMode; plan?: boolean; resetConfig?: boolean;
}): SessionConfig | undefined {
  const config: SessionConfig = {};
  if (args.model !== undefined) config.modelId = args.model;
  if (args.permissionMode !== undefined) config.permissionMode = args.permissionMode;
  if (args.plan !== undefined) config.planMode = args.plan;
  if (args.option) {
    if (!args.model) throw new Error("--option 需要 --model");
    config.options = Object.fromEntries(args.option.map(pair => {
      const i = pair.indexOf("=");
      if (i < 1 || i === pair.length - 1) throw new Error("模型选项格式为 key=value");
      const value = pair.slice(i + 1);
      return [pair.slice(0, i), value === "true" ? true : value === "false" ? false : value];
    }));
  }
  if (!Object.keys(config).length) return args.resetConfig ? {} : undefined;
  if (args.resetConfig) throw new Error("--reset-config 不能与其他配置同用");
  return config;
}

export async function answerInput(questionId: string, args: { select?: string[]; text?: string; stdin?: boolean; stdinJson?: boolean }) {
  const selected = args.select ?? [];
  const secret = questionId.split(":")[1] === "secret";
  if (args.text !== undefined && (secret || args.stdin || args.stdinJson)) throw new Error("请只通过标准输入提交答案");
  if (secret && selected.length) throw new Error("密文选项请从标准输入提交 JSON");
  if (!secret && !args.stdin && !args.stdinJson && (selected.length || args.text)) return { selected, text: args.text ?? "" };

  const text = await privateInput();
  if (!text) throw new Error("答案不能为空");
  if (args.stdinJson) {
    try {
      const answer = JSON.parse(text);
      if (Array.isArray(answer.selected) && answer.selected.every((id: unknown) => typeof id === "string") &&
          typeof answer.text === "string") return { selected: answer.selected as string[], text: answer.text as string,
            ...(Object.hasOwn(answer, "mcpContent") ? { mcpContent: answer.mcpContent } : {}) };
    } catch {
      // JSON.parse 的错误会摘录输入。
    }
    throw new Error("标准输入需要包含 selected 和 text 的 JSON");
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

export async function pairingInput(): Promise<string> {
  const input = (await privateInput()).trim();
  if (input.startsWith("tenon://pair?")) return input;
  try {
    const { link } = JSON.parse(input);
    if (typeof link === "string") return link;
  } catch {
    // 解析错误可能含有一次性邀请。
  }
  throw new Error("请从标准输入提供配对链接或 tenon pair 输出");
}
