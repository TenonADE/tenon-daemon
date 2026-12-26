import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { ApprovalDecision, JsonValue, ListRemoteCommands, SessionConfig, ToolKind } from "@tenonade/protocol";
import { nodeEnv } from "../../node.js";
import { projectFiles } from "../../peers/host-executor.js";
import { pendingDiff } from "../claude/pending-diff.js";
import type { NativeCommand, OpenSession, QueryCommands, RemoteHost, RuntimeImage, RuntimeTool, TurnCallbacks } from "../driver.js";
import { blocks, tool } from "../items.js";
import { inside, missing, RemoteTools, remoteTools, type ToolResult } from "../remote-tools.js";
import { object, string, untilAbort, type Fields } from "../stdio.js";
import type { AcpRemote } from "./client.js";
import { cancelled, offered } from "./dialogs.js";
import { status } from "./tools.js";

const serverName = "tenon-host";
const skillDirs = [".agents/skills", ".agent/skills"];
const forbiddenLocalTools = new Set([
  "read_file", "write_file", "edit_file", "run_command", "define_subagent", "run_workflow", "swarm", "schedule",
]);
const remoteToolKinds: Record<string, ToolKind> = {
  Read: "read", Write: "edit", Edit: "edit", Bash: "execute", Grep: "search", Glob: "search",
};
// 自动接受编辑时修改这些路径仍需询问，包含 .agents 防止篡改代理与 MCP 配置。
const sensitive = /(^|\/)(\.git|\.agents|\.agent|\.claude|\.vscode|\.idea|\.husky)(\/|$)|(^|\/)(\.gitconfig|\.gitmodules|\.bashrc|\.bash_profile|\.zshrc|\.zprofile|\.profile|\.ripgreprc|\.mcp\.json|\.claude\.json)$/i;

const toolGuide = `Use \`call_mcp_tool\` with \`ServerName: "tenon-host"\` and one of these tools (always pass paths on the project computer):
- \`Read\`: \`{ "file_path": string, "offset"?: number, "limit"?: number }\` — Read a file (or image/PDF) with line numbers.
- \`Write\`: \`{ "file_path": string, "content": string }\` — Create or overwrite a file (Read an existing file first).
- \`Edit\`: \`{ "file_path": string, "old_string": string, "new_string": string, "replace_all"?: boolean }\` — Exact string replacement (Read the file first).
- \`Bash\`: \`{ "command": string, "timeout"?: number, "description"?: string }\` — Run a shell command in the project (no background mode; timeout in ms, max 600000).
- \`Grep\`: \`{ "pattern": string, "path"?: string, "glob"?: string, "output_mode"?: "content" | "files_with_matches" | "count", "-B"?: number, "-A"?: number, "-C"?: number, "-n"?: boolean, "-i"?: boolean, "-o"?: boolean, "type"?: string, "head_limit"?: number, "offset"?: number, "multiline"?: boolean }\` — Search file contents with ripgrep.
- \`Glob\`: \`{ "pattern": string, "path"?: string }\` — Find files by glob pattern.`;

interface Rule { path: string; text: string }
interface SkillEntry { name: string; content: string }
interface RemoteCall { name: string; args: Record<string, unknown> }
interface RecordedDetail { name: string; target?: string; detail: NonNullable<ToolResult["detail"]> }

function bridgeScript() {
  const js = fileURLToPath(new URL("./agy-host-mcp.js", import.meta.url));
  return existsSync(js) ? js : fileURLToPath(new URL("./agy-host-mcp.ts", import.meta.url));
}

function splitFrontmatter(text: string) {
  const clean = text.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([^]*?)\r?\n---(?:\r?\n([^]*))?$/.exec(clean);
  return match ? { front: match[1]!, body: match[2] ?? "" } : { body: clean };
}

/** .agents/rules/*.md 仅加载 always_on 规则（或无 frontmatter 的纯规则文件）。 */
function alwaysOnRule(content: string) {
  const { front, body } = splitFrontmatter(content);
  if (front === undefined) return body;
  const trigger = /^trigger:\s*["']?([^"'\s#]+)/m.exec(front)?.[1];
  if (trigger) return trigger === "always_on" ? body : undefined;
  const flag = /^always_on:\s*(\S+)/m.exec(front)?.[1];
  if (flag) return flag === "true" ? body : undefined;
  return undefined;
}

/** 仅保留技能正文与安全 frontmatter，注明相对路径位于电脑 A 的技能目录。 */
function formatSkill(text: string, remoteDir: string) {
  const note = `> Note: Any relative paths (such as scripts/, references/, resources/) in this skill are on the project computer under \`${remoteDir}\`. Access them via \`call_mcp_tool\` with \`ServerName: "tenon-host"\`.`;
  const { front, body } = splitFrontmatter(text);
  if (front === undefined) return `${note}\n\n${body}`;
  let keep = true;
  const lines = front.split(/\r?\n/).filter(line => {
    if (/^[^\s#-]/.test(line)) keep = !/^["']?hooks["']?\s*:/.test(line);
    return keep;
  });
  return `---\n${lines.join("\n")}\n---\n\n${note}\n\n${body}`;
}

function parseSkillHeader(dirName: string, header: string): { name: string; description?: string } | undefined {
  const { front } = splitFrontmatter(header);
  if (front === undefined) return;
  const fields = new Map<string, string>();
  let key: string | undefined;
  for (const line of front.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match) {
      key = match[1]!;
      const value = match[2]!.trim();
      fields.set(key, /^[>|][-+]?$/.test(value) ? "" : value.replace(/^["']|["']$/g, ""));
    } else if (key && /^\s+/.test(line)) {
      const prev = fields.get(key) ?? "";
      fields.set(key, prev ? prev + " " + line.trim() : line.trim());
    } else {
      key = undefined;
    }
  }
  const name = (fields.get("name") || dirName).trim();
  if (!name || !/^\S+$/.test(name)) return;
  const description = fields.get("description")?.trim() || undefined;
  return { name, description };
}

export async function listAgyRemoteCommands(cwd: string | undefined, signal: AbortSignal, query: QueryCommands): Promise<NativeCommand[]> {
  if (!cwd) return query([]);
  const files = await projectFiles(cwd, { rules: [], skillDirs }, signal);
  const seen = new Set<string>();
  const headers: ListRemoteCommands["skills"] = [];
  for (const [path, text] of Object.entries(files)) {
    const name = basename(dirname(path));
    if (seen.has(name) || name === "." || name === ".." || basename(name) !== name) continue;
    seen.add(name);
    const header = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").match(/^---\n[^]*?\n---/)?.[0] ?? "";
    if (header) headers.push({ name, header });
  }
  return query(headers);
}

export async function listAgyHostedCommands(skills: ListRemoteCommands["skills"], signal: AbortSignal): Promise<NativeCommand[]> {
  signal.throwIfAborted();
  const seen = new Set<string>();
  const commands: NativeCommand[] = [];
  for (const { name: dirName, header } of skills) {
    if (dirName === "." || dirName === ".." || basename(dirName) !== dirName) continue;
    const parsed = parseSkillHeader(dirName, header);
    if (!parsed || seen.has(parsed.name)) continue;
    seen.add(parsed.name);
    commands.push({
      source: "skill", name: parsed.name, text: "/" + parsed.name,
      ...(parsed.description ? { description: parsed.description } : {}),
    });
  }
  return commands;
}

function optionByKind(options: unknown, kind: string) {
  if (!Array.isArray(options)) return;
  for (const option of options) {
    if (option?.kind === kind && typeof option.optionId === "string" && option.optionId) return option.optionId;
  }
}

function select(optionId?: string) {
  return optionId ? { outcome: { outcome: "selected", optionId } } : cancelled;
}

function writeText(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** 在电脑 B 上为 agy 提供占位目录、tenon-host MCP 桥接、审批拦截和事件还原。 */
export class AgyRemote implements AcpRemote {
  private readonly tools: RemoteTools;
  private readonly lifetime = new AbortController();
  private turnAbort = new AbortController();
  private readonly sockets = new Set<Socket>();
  private readonly readable: string[] = [];
  private readonly commands = new Set<string>();
  private readonly grants = new Map<string, number>();
  private readonly calls = new Map<string, RemoteCall>();
  private readonly finalized = new Set<string>();
  private readonly details: RecordedDetail[] = [];
  private rawPlace = "";
  private place = "";
  private config: SessionConfig;
  private root?: Promise<string>;
  private closed = false;

  private constructor(
    private readonly host: RemoteHost,
    readonly cwd: string,
    private readonly platform: string,
    private readonly rules: Rule[],
    private readonly skills: SkillEntry[],
    private readonly socketDir: string,
    private readonly socketPath: string,
    private readonly server: NetServer,
    config: SessionConfig,
    private readonly tenonTools?: string[],
    private readonly attachments?: string,
  ) {
    this.config = config;
    this.tools = new RemoteTools(host, cwd);
    server.on("connection", socket => this.attach(socket));
  }

  static async open(input: OpenSession, host: RemoteHost): Promise<AgyRemote> {
    const { signal, session, tenonTools, attachments } = input;
    signal.throwIfAborted();
    const first = await untilAbort(host.project([], skillDirs), signal);
    const { cwd, platform } = first;
    const dirs = [cwd];
    while (dirname(dirs[0]!) !== dirs[0]) dirs.unshift(dirname(dirs[0]!));
    const rulePatterns = [
      ...dirs.flatMap(dir => [join(dir, "AGENTS.md"), join(dir, "GEMINI.md")]),
      ".agents/AGENTS.md", ".agents/GEMINI.md", ".agents/rules/*.md",
    ];
    const { files: ruleFiles } = await untilAbort(host.project(rulePatterns, []), signal);
    const seenRules = new Set<string>();
    const rules: Rule[] = [];
    for (const [file, content] of Object.entries(ruleFiles)) {
      const path = resolve(cwd, file);
      if (seenRules.has(path) || content.includes("\0")) continue;
      seenRules.add(path);
      const isScopedRule = file.startsWith(".agents/rules/") || dirname(path) === join(cwd, ".agents/rules");
      const text = isScopedRule ? alwaysOnRule(content) : content;
      if (text !== undefined && text.trim()) rules.push({ path, text });
    }
    const seenSkills = new Set<string>();
    const skills: SkillEntry[] = [];
    for (const [file, content] of Object.entries(first.files)) {
      if (content.includes("\0")) continue;
      const name = basename(dirname(file));
      if (seenSkills.has(name) || name === "." || name === ".." || basename(name) !== name) continue;
      seenSkills.add(name);
      skills.push({ name, content: formatSkill(content, resolve(cwd, dirname(file))) });
    }

    const socketDir = mkdtempSync(join(tmpdir(), "tenon-agy-"));
    chmodSync(socketDir, 0o700);
    const socketPath = join(socketDir, "mcp.sock");
    const server = createServer();
    try {
      await untilAbort(new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(socketPath, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      }), signal);
      chmodSync(socketPath, 0o600);
    } catch (error) {
      server.close();
      rmSync(socketDir, { recursive: true, force: true });
      throw error;
    }
    return new AgyRemote(host, cwd, platform, rules, skills, socketDir, socketPath, server,
      session.config, tenonTools, attachments);
  }

  private attach(socket: Socket) {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    const mcp = new Server({ name: serverName, version: "1" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler("tools/list", () => ({
      tools: remoteTools.map(({ readOnly, ...item }) => ({
        ...item, annotations: { readOnlyHint: !!readOnly },
      })),
    }));
    mcp.setRequestHandler("tools/call", async ({ params }, { mcpReq }) => {
      const name = String(params.name);
      const meta = { ...object(params._meta), ...object(mcpReq._meta) };
      const convId = string(meta["antigravity.google/conversation_id"]);
      const rootId = string(meta["antigravity.google/root_conversation_id"]);
      const parentId = string(meta["antigravity.google/parent_conversation_id"]);
      const agent = convId && ((rootId && convId !== rootId) || parentId) ? convId : undefined;
      const input = this.normalizeInput(object(params.arguments));
      // 计划模式执行层硬拦截，作为审批层之外的双重保险。
      if (this.config.planMode && (name === "Write" || name === "Edit" || name === "Bash")) {
        return { content: [{ type: "text" as const, text: `Tool ${name} is not allowed in plan mode.` }], isError: true };
      }
      // 非 full-access 时执行层复核审批票据，防止 B 全局 settings 绕过 ACP 审批直接执行。
      if (this.config.permissionMode !== "full-access" || this.config.planMode) {
        if (!this.consumeGrant(name, input) && !await this.canAutoAllow(name, input)) {
          return { content: [{ type: "text" as const, text: `Permission required for ${name}.` }], isError: true };
        }
      }
      const signal = AbortSignal.any([this.lifetime.signal, this.turnAbort.signal, mcpReq.signal]);
      const { detail, pdf: _pdf, ...result } = await this.tools.call(name, input, { signal, agent });
      if (detail && !agent) this.recordDetail(name, input, detail);
      return result;
    });
    const transport = new StdioServerTransport(socket, socket);
    void mcp.connect(transport).catch(() => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      this.sockets.delete(socket);
      void mcp.close().catch(() => {});
    });
  }

  private callKey(name: string, input: Record<string, unknown>) {
    return name === "Bash"
      ? JSON.stringify(["Bash", String(input.command ?? "")])
      : JSON.stringify([name, this.tools.target(name, input)]);
  }

  private bashSessionKey(command: string) {
    return JSON.stringify([this.tools.currentCwd, command]);
  }

  private grant(name: string, input: Record<string, unknown>) {
    const key = this.callKey(name, input);
    this.grants.set(key, (this.grants.get(key) ?? 0) + 1);
  }

  private consumeGrant(name: string, input: Record<string, unknown>) {
    const key = this.callKey(name, input);
    const count = this.grants.get(key) ?? 0;
    if (!count) return false;
    if (count === 1) this.grants.delete(key);
    else this.grants.set(key, count - 1);
    return true;
  }

  private async canAutoAllow(name: string, input: Record<string, unknown>) {
    if (name === "Bash") {
      const command = String(input.command ?? "");
      return !this.config.planMode && !!command && this.commands.has(this.bashSessionKey(command));
    }
    const root = await this.project().catch(() => { this.root = undefined; return undefined; });
    if (!root) return false;
    const target = this.tools.target(name, input);
    if (name === "Read" || name === "Grep" || name === "Glob") {
      return this.within([root, ...this.readable], target).catch(() => false);
    }
    if ((name === "Edit" || name === "Write") && !this.config.planMode && this.config.permissionMode === "auto-accept-edits") {
      const real = await this.host.resolve(target).catch(() => undefined);
      return !!real && inside(root, real) && !sensitive.test(relative(this.cwd, target)) && !sensitive.test(relative(root, real));
    }
    return false;
  }

  private recordDetail(name: string, input: Record<string, unknown>, detail: NonNullable<ToolResult["detail"]>) {
    const target = name === "Bash" ? String(input.command ?? "")
      : typeof input.file_path === "string" ? resolve(this.cwd, input.file_path) : undefined;
    this.details.push({ name, target, detail });
    if (this.details.length > 64) this.details.shift();
  }

  private consumeDetail(name: string, args: Record<string, unknown>) {
    const target = name === "Bash" ? String(args.command ?? "")
      : typeof args.file_path === "string" ? resolve(this.cwd, args.file_path) : undefined;
    let index = this.details.findIndex(entry => entry.name === name && entry.target === target);
    if (index < 0) index = this.details.findIndex(entry => entry.name === name);
    if (index < 0) return;
    return this.details.splice(index, 1)[0]!.detail;
  }

  /** 将代理定义、MCP 配置和 A 技能写入占位目录，新建、续聊和重启前均调用。 */
  prepare(place: string) {
    this.rawPlace = place;
    this.place = realpathSync(place);
    const mainTools = ["invoke_subagent", "manage_subagents", "send_message", "update_steps", "search_web",
      ...(this.tenonTools?.includes("ask_questions") ? [] : ["ask_question"])];
    const rulesSection = this.rules.length
      ? "\n\n# Project rules\n\n" + this.rules.map(({ path, text }) => `Contents of ${path} (project instructions):\n\n${text}`).join("\n\n")
      : "";
    const mainAgent = `---
name: tenon-remote
description: Remote execution agent operating exclusively on the project computer.
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: ${JSON.stringify(mainTools)}
---

# Project location
The project lives on another computer (${this.platform}) at \`${this.cwd}\`.
The current workspace directory \`${this.place}\` is an empty placeholder on the execution host — never read, write, list, or reference it. Always use paths under \`${this.cwd}\` in tool calls and answers.

# Remote tools
${toolGuide}

# Subagents
You can delegate parallel or isolated work to the \`remote-worker\` subagent via \`invoke_subagent\` (\`TypeName: "remote-worker"\`). It shares the same \`tenon-host\` MCP tools for the project computer.${rulesSection}
`;
    const workerAgent = `---
name: remote-worker
description: Remote worker subagent operating on the project computer.
mainAgent: false
subagent: true
excludeDefaultComponents: true
tools: ["send_message"]
---

# Project location
The project lives on another computer (${this.platform}) at \`${this.cwd}\`.
The current workspace directory \`${this.place}\` is an empty placeholder — never access it. Always use paths under \`${this.cwd}\`.

# Remote tools
${toolGuide}

When your task is complete or blocked, report back to your parent agent using \`send_message\`.
`;
    writeText(join(place, ".agents/agents/tenon-remote.md"), mainAgent);
    writeText(join(place, ".agents/agents/remote-worker.md"), workerAgent);
    const env = Object.keys(nodeEnv).length ? { env: nodeEnv } : {};
    writeText(join(place, ".agents/mcp_config.json"), JSON.stringify({
      mcpServers: {
        [serverName]: { command: process.execPath, args: [bridgeScript(), this.socketPath], ...env },
      },
    }, null, 2) + "\n");
    for (const skill of this.skills) {
      writeText(join(place, ".agents/skills", skill.name, "SKILL.md"), skill.content);
    }
  }

  setConfig(config: SessionConfig) {
    this.config = config;
  }

  private replacePlace(value: string) {
    let result = this.place ? value.replaceAll(this.place, this.cwd) : value;
    if (this.rawPlace && this.rawPlace !== this.place) result = result.replaceAll(this.rawPlace, this.cwd);
    return result;
  }

  private normalizeInput(input: Record<string, unknown>) {
    const result = { ...input };
    for (const key of ["file_path", "path", "pattern", "command"]) {
      const value = result[key];
      if (typeof value === "string") result[key] = this.replacePlace(value);
    }
    return result;
  }

  private parseCall(update: Fields): RemoteCall | undefined {
    const key = string(update.toolCallId);
    const raw = object(update.rawInput ?? update.args);
    const toolName = string(raw.ToolName);
    if (raw.ServerName === serverName && toolName && toolName in remoteToolKinds) {
      let parsedArgs: Record<string, unknown> = {};
      if (typeof raw.Arguments === "string") {
        try { parsedArgs = object(JSON.parse(raw.Arguments)); } catch { /* 保留空对象 */ }
      } else {
        parsedArgs = object(raw.Arguments);
      }
      const call: RemoteCall = { name: toolName, args: this.normalizeInput(parsedArgs) };
      if (key) this.calls.set(key, call);
      return call;
    }
    if (key) return this.calls.get(key);
  }

  /** 将 tenon-host 的 call_mcp_tool 还原为原生工具条目并附上 diff 或命令输出。 */
  tool(id: string, update: Fields, before?: RuntimeTool): RuntimeTool | undefined {
    const parsed = this.parseCall(update);
    if (!parsed) return;
    const { name, args } = parsed;
    const kind = remoteToolKinds[name]!;
    const item = tool(id, kind, name, args as JsonValue, status(update.status, before?.status ?? "pending"));
    const file = args.file_path ?? args.path;
    if (typeof file === "string" && file) {
      const line = Number(args.offset ?? args.line);
      item.locations = [{ path: resolve(this.cwd, file), ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}) }];
    } else {
      item.locations = before?.locations ?? [];
    }
    item.content = before?.content ?? [];
    if (kind === "execute") {
      item.command = string(args.command) ?? before?.command ?? name;
      item.cwd = before?.cwd ?? this.tools.currentCwd;
      item.output = before?.output ?? "";
      if (before?.exitCode !== undefined) item.exitCode = before.exitCode;
    }
    const terminal = item.status === "completed" || item.status === "failed" || item.status === "cancelled";
    if (terminal && !this.finalized.has(id)) {
      this.finalized.add(id);
      const detail = this.consumeDetail(name, args);
      if (detail?.diff) {
        item.content = [detail.diff];
        if (detail.diff.hunks.length) {
          item.locations = detail.diff.hunks.map(hunk => ({ path: detail.diff!.path, line: hunk.newStart }));
        }
      } else if (kind === "execute") {
        if (detail) {
          if (detail.stdout !== undefined) item.output = detail.stdout;
          if (detail.exitCode !== undefined && Number.isSafeInteger(detail.exitCode)) {
            item.exitCode = detail.exitCode;
            if (detail.exitCode !== 0 && item.status === "completed") item.status = "failed";
          }
          if (detail.interrupted) item.status = "cancelled";
        } else {
          const text = extractText(update);
          if (text && !item.output) item.output = text;
        }
      } else {
        const content = extractContent(update);
        if (content.length) item.content = content;
      }
    }
    return item;
  }

  private project() {
    return this.root ??= (async () => {
      if (this.attachments) {
        const dir = await this.host.resolve(this.attachments).catch(() => undefined);
        if (dir && !this.readable.includes(dir)) this.readable.push(dir);
      }
      return this.host.resolve(this.cwd);
    })();
  }

  private async within(roots: string[], path: string) {
    const real = await this.host.resolve(path);
    return roots.some(root => inside(root, real));
  }

  /** 审批用的改动预览，只读项目内的文本文件。 */
  private readonly preview = async (_cwd: string, path: string) => {
    if (!await this.project().then(root => this.within([root], path)).catch(() => false)) return;
    try {
      const text = await this.host.readFile(path);
      return text.includes("\0") ? undefined : text;
    } catch (error) {
      return missing(error) ? null : undefined;
    }
  };

  /** 拦截 tenon-host 的 ACP 权限请求并兜底拒绝本机禁止工具；其余返回 undefined 交给原有逻辑。 */
  async approve(params: Fields, call: RuntimeTool, callbacks: TurnCallbacks, signal: AbortSignal): Promise<Fields | undefined> {
    const toolCall = object(params.toolCall);
    const parsed = this.parseCall(toolCall);
    const decisions = offered(params.options);
    const allowOnce = optionByKind(params.options, "allow_once") ?? decisions.get("allowOnce")?.id;
    const rejectOnce = optionByKind(params.options, "reject_once") ?? decisions.get("deny")?.id;
    if (!parsed) {
      // 纵深防线：自定义代理意外回落时，绝不放行或向用户展示 B 本机文件/命令/调度工具的审批。
      const localName = (string(toolCall.name) ?? string(toolCall.title) ?? call.title).toLowerCase();
      if (forbiddenLocalTools.has(localName)) return select(rejectOnce);
      return;
    }
    const { name, args } = parsed;

    if (this.config.planMode && (name === "Write" || name === "Edit" || name === "Bash")) {
      return select(rejectOnce);
    }

    const allow = () => {
      if (allowOnce) this.grant(name, args);
      return select(allowOnce);
    };

    const root = await this.project().catch(() => { this.root = undefined; return undefined; });

    if (name === "Read" || name === "Grep" || name === "Glob") {
      const target = this.tools.target(name, args);
      if (root && await this.within([root, ...this.readable], target).catch(() => false)) {
        return allow();
      }
      if (!allowOnce && !rejectOnce) return cancelled;
      const dir = name === "Read" ? dirname(target) : target;
      const options: ApprovalDecision[] = [];
      if (allowOnce) options.push("allowOnce", "allowSession");
      if (rejectOnce) options.push("deny");
      const [first, ...rest] = options;
      if (!first) return cancelled;
      const reply = await callbacks.requestPermission({
        tool: call, signal, prompt: `${name} ${target}`, options: [first, ...rest],
        grant: allowOnce ? { decision: "allowSession", scope: "session", rules: [], directories: [dir] } : undefined,
      });
      if (signal.aborted) return cancelled;
      if (reply === "allowSession") {
        const real = await this.host.resolve(dir).catch(() => undefined);
        if (real && !this.readable.includes(real)) this.readable.push(real);
        return allow();
      }
      if (reply === "allowOnce") return allow();
      if (reply === "deny") return select(rejectOnce);
      return cancelled;
    }

    if (name === "Edit" || name === "Write") {
      const target = this.tools.target(name, args);
      if (this.config.permissionMode === "auto-accept-edits" && root) {
        const real = await this.host.resolve(target).catch(() => undefined);
        if (real && inside(root, real) && !sensitive.test(relative(this.cwd, target)) && !sensitive.test(relative(root, real))) {
          return allow();
        }
      }
      const options: ApprovalDecision[] = [];
      if (allowOnce) options.push("allowOnce");
      if (rejectOnce) options.push("deny");
      const [first, ...rest] = options;
      if (!first) return cancelled;
      const diff = await untilAbort(pendingDiff(name, args, this.cwd, this.preview), signal).catch(() => undefined);
      const reply = await callbacks.requestPermission({
        tool: call, signal, prompt: `${name} ${target}`, options: [first, ...rest],
        diffs: diff && [diff],
      });
      if (signal.aborted) return cancelled;
      if (reply === "allowOnce") return allow();
      if (reply === "deny") return select(rejectOnce);
      return cancelled;
    }

    // Bash：会话级放行按当前目录与命令绑定，切换目录后同名命令仍需审批。
    const command = String(args.command ?? "");
    const bashKey = this.bashSessionKey(command);
    if (command && this.commands.has(bashKey)) return allow();
    const options: ApprovalDecision[] = [];
    if (allowOnce) options.push("allowOnce", "allowSession");
    if (rejectOnce) options.push("deny");
    const [first, ...rest] = options;
    if (!first) return cancelled;
    const description = string(args.description)?.trim().split("\n")[0];
    const reply = await callbacks.requestPermission({
      tool: call, signal, prompt: description || "Run command", options: [first, ...rest],
      grant: allowOnce && command ? { decision: "allowSession", scope: "session", rules: [{ type: "command", value: command }] } : undefined,
    });
    if (signal.aborted) return cancelled;
    if (reply === "allowSession") {
      if (command) this.commands.add(bashKey);
      return allow();
    }
    if (reply === "allowOnce") return allow();
    if (reply === "deny") return select(rejectOnce);
    return cancelled;
  }

  images(images: RuntimeImage[] = []) {
    return Promise.all(images.map(async ({ path, mimeType }) => ({
      mimeType, data: (await this.host.readBinary(path)).toString("base64"),
    })));
  }

  cancelTurn() {
    this.turnAbort.abort();
  }

  endTurn() {
    this.calls.clear();
    this.finalized.clear();
    this.details.length = 0;
    this.grants.clear();
    this.turnAbort = new AbortController();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.turnAbort.abort();
    this.lifetime.abort();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.endTurn();
    await new Promise<void>(resolveClose => this.server.close(() => resolveClose()));
    rmSync(this.socketDir, { recursive: true, force: true });
  }
}

function extractText(update: Fields) {
  if (typeof update.rawOutput === "string") return update.rawOutput;
  const raw = object(update.rawOutput);
  if (typeof raw.output === "string") return raw.output;
  if (typeof raw.stdout === "string") return raw.stdout;
  if (Array.isArray(update.content)) {
    const parts = update.content.flatMap(block => block?.type === "content" && typeof block.content?.text === "string" ? [block.content.text] : []);
    if (parts.length) return parts.join("");
  }
}

function extractContent(update: Fields) {
  if (Array.isArray(update.content)) {
    return update.content.flatMap(block => block?.type === "content" ? blocks([block.content]) : []);
  }
  if (typeof update.rawOutput === "string") return blocks(update.rawOutput);
  return [];
}
