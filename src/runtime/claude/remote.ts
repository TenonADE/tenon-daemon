import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, matchesGlob, relative, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/server";
import type { CanUseTool, HookCallback, HookInput, McpSdkServerConfigWithInstance, Options, PermissionResult, PermissionUpdate, SDKMessage, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { RemoteHost, RuntimeImage } from "../driver.js";
import { inside, missing, RemoteTools, remoteTools } from "../remote-tools.js";
import { object } from "./tools.js";

const prefix = "mcp__host__";
// 只列不碰文件和命令的内置工具，CLI 以后新增的工具默认不可用。
const builtins = ["Agent", "Skill", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "WebFetch", "WebSearch", "TodoWrite",
  "TaskCreate", "TaskGet", "TaskUpdate", "TaskList", "TaskStop", "ToolSearch", "SendMessage", "ReportFindings"];
// hook 附加的内容超过一万字符会被 CLI 存成 B 上的文件，模型读不到。
const hookLimit = 9500;
// 与原生相同，自动接受编辑时改这些位置仍要询问。
const sensitive = /(^|\/)(\.git|\.claude|\.vscode|\.idea|\.husky)(\/|$)|(^|\/)(\.gitconfig|\.gitmodules|\.bashrc|\.bash_profile|\.zshrc|\.zprofile|\.profile|\.ripgreprc|\.mcp\.json|\.claude\.json)$/i;

/** 模型可能用全名，也可能用别名。不是远程工具时返回 undefined。 */
function remoteName(name: string) {
  const short = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  return remoteTools.some(tool => tool.name === short) ? short : undefined;
}

/** B 用户的 Claude 设置。文件不存在时为空。 */
export function userSettings(): Settings {
  try {
    return JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"), "utf8"));
  } catch { return {}; }
}

export function remoteOptions(base: Options): Options {
  const user = userSettings();
  const { apiKeyHelper, awsAuthRefresh, awsCredentialExport, model, effortLevel } = user;
  return {
    ...base, additionalDirectories: undefined,
    // B 的规则、插件、hook 和 MCP 都不加载，只保留登录和默认模型。
    settingSources: ["project"], strictMcpConfig: true, promptSuggestions: false,
    env: { ...(base.env ?? process.env), ...user.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", MAX_MCP_OUTPUT_TOKENS: "200000" },
    settings: {
      ...Object.fromEntries(Object.entries({ apiKeyHelper, awsAuthRefresh, awsCredentialExport, model, effortLevel }).filter(([, value]) => value)),
      ...base.settings as Settings, autoMemoryEnabled: false, disableSkillShellExecution: true, plansDirectory: "plans",
      // @ 引用由 CLI 直接读 B 的文件。写成 //** 会连远程工具一起拒绝。
      permissions: { deny: ["Read(//?*/**)", "Read(//?*)"] },
    },
    settingsDelivery: "initialize",
    tools: builtins,
  };
}

const ruleNote = "<system-reminder>\nProject rules that apply to this file.";

interface Rule { path: string; text: string; globs?: string[] }

const describe = ({ path, text }: Rule) => `Contents of ${path} (project instructions):\n\n${text}`;

/**
 * 取规则文件和它们用 @ 引用的文件，按出现顺序返回，全部从 A 读取。
 * inside 和引用只取真实位置在项目内的文件。CLAUDE.md 等自身是符号链接时照常加载，与本机一致。
 */
async function loadRules(host: RemoteHost, cwd: string, patterns: string[], inside: string[] = []) {
  const rules = new Map<string, Rule>();
  let pending = inside;
  for (let depth = 0; depth <= 5 && (pending.length || !depth); depth++) {
    const { files } = await host.project(depth ? [] : patterns, [], pending.slice(0, 128));
    pending = [];
    for (const [file, content] of Object.entries(files)) {
      const path = resolve(cwd, file);
      if (rules.has(path) || content.includes("\0")) continue;
      // 目录里已有 CLAUDE.md 时，AGENTS.md 只在被引用时生效。
      if (!depth && basename(path) === "AGENTS.md" && names(dirname(path)).slice(0, 2).some(name => rules.has(name))) continue;
      const [, front, body] = /^---\n([^]*?)\n---\n([^]*)$/.exec(content) ?? [];
      const list = path.includes("/.claude/rules/") && /^paths:(.*(?:\n[\s-].*)*)/m.exec(front ?? "")?.[1];
      const globs = list ? list.split(/[\n,](?![^{]*\})/).map(item => item.replace(/^[\s\-["']+|[\s\]"']+$/g, "")).filter(Boolean) : undefined;
      const text = body ?? content;
      rules.set(path, { path, text, globs });
      // 代码里的 @ 不是引用。~ 属于 A 的用户级文件，不自动带。
      for (const [, name] of text.replace(/```[^]*?```|`[^`\n]*`/g, "").matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g)) {
        if (/^[\w./]/.test(name!) && !name!.includes("*")) pending.push(resolve(dirname(path), name!.replaceAll("\\ ", " ").replace(/#.*$/, "")));
      }
    }
    pending = pending.filter(path => !rules.has(path));
  }
  return [...rules.values()];
}

const names = (dir: string) => ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"].map(name => join(dir, name));

/** skill 由 B 上的 CLI 加载。只留描述用的字段，hooks 会在 B 上执行，! 命令改由模型在 A 上运行。 */
export function safeSkill(text: string) {
  const [, front, body] = /^---\r?\n([^]*?)\r?\n---(?:\r?\n([^]*))?$/.exec(text) ?? [];
  let keep = false;
  const lines = front?.split(/\r?\n/).filter(line => {
    if (/^[^\s#-]/.test(line)) keep = /^(name|description|when_to_use|argument-hint|arguments|disable-model-invocation|user-invocable|context|agent|model|effort|paths):/.test(line);
    return keep;
  });
  return (lines ? `---\n${lines.join("\n")}\n---\n` : "") + (lines ? body ?? "" : text)
    .replace(/^```!\s*\n([^]*?)\n```/gm, "Run this with Bash and use its output:\n```\n$1\n```")
    .replace(/(^|\s)!`([^`\n]+)`/g, "$1(run `$2` with Bash and use its output)");
}

/** 在 B 上运行、只经 host 访问 A 的一个 Claude 会话。 */
export class ClaudeRemote {
  private readonly tools: RemoteTools;
  private readonly calls = new Map<string, { agent?: string; suggestions?: PermissionUpdate[] }>();
  private readonly pdfs = new Map<string, string>();
  private readonly agents = new Set(["main"]);
  private readonly nested = new Map<string, Promise<Rule[]>>();
  private readonly shown = new Set<string>();
  private readonly commands = new Set<string>();
  private readonly readable: string[] = [];
  private readonly planDir: string;
  private readonly where: string;
  private root?: Promise<string>;
  private greeted = false;

  private constructor(private readonly host: RemoteHost, readonly cwd: string, private readonly place: string, platform: string,
    private readonly rules: Rule[], private readonly attachments?: string) {
    this.planDir = join(place, "plans");
    // 计划文件由 CLI 在 B 上读取，只有它留在占位目录。
    this.tools = new RemoteTools(Object.assign(Object.create(host) as RemoteHost, {
      readFile: async (path: string) => this.isPlan(path) ? readFileSync(path, "utf8") : host.readFile(path),
      writeFile: async (path: string, text: string, expected?: string) => {
        if (!this.isPlan(path)) return host.writeFile(path, text, expected);
        mkdirSync(this.planDir, { recursive: true });
        writeFileSync(path, text);
      },
    }), cwd);
    this.where = `# Project location
The project is on another computer (${platform}), at ${cwd}. The ${prefix}Read, Write, Edit, Bash, Grep and Glob tools run on that computer and work like the native tools of the same name. Use them for every file and command.
The environment section describes a different computer that only runs you. Its working directory ${place} is a placeholder, and any denied Read patterns listed for this session apply only to that computer. In tool calls, files and answers use the project path ${cwd}, never the placeholder. The only exception is the plan file in plan mode, which you write at the path you are given.`;
  }

  static async open(host: RemoteHost, place: string, attachments?: string) {
    const { cwd, platform, files } = await host.project([], [".claude/skills"]);
    for (const [file, text] of Object.entries(files)) {
      const path = join(place, ".claude/skills", basename(dirname(file)), "SKILL.md");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, safeSkill(text));
    }
    const dirs = [cwd];
    while (dirname(dirs[0]!) !== dirs[0]) dirs.unshift(dirname(dirs[0]!));
    // 上级目录只认根部的文件。用户主目录下的 .claude 是用户级规则。
    const rules = await loadRules(host, cwd, dirs.flatMap(dir => dir === cwd ? names(dir) : names(dir).filter(name => !name.includes("/.claude/"))),
      [".claude/rules/**/*.md"]);
    return new ClaudeRemote(host, cwd, realpathSync(place), platform, rules, attachments);
  }

  private isPlan(path: unknown) {
    return typeof path === "string" && dirname(path) === this.planDir && path.endsWith(".md");
  }

  /** 模型误用占位目录时换成 A 的路径。 */
  private input(input: Record<string, unknown>) {
    const result = { ...input };
    for (const key of ["file_path", "path", "pattern", "command"]) {
      const value = result[key];
      if (typeof value === "string" && !this.isPlan(value)) result[key] = value.replaceAll(this.place, this.cwd);
    }
    return result;
  }

  /** 让后续处理只看到原生工具名、A 的路径和工具的结构化结果。 */
  frame(frame: SDKMessage): SDKMessage {
    if (frame.type === "assistant") {
      return { ...frame, message: { ...frame.message, content: frame.message.content.map(block => {
        const name = block.type === "tool_use" && remoteName(block.name);
        return name ? { ...block, name, input: this.input(object(block.input)) } : block;
      }) } } as SDKMessage;
    }
    if (frame.type !== "user" || !Array.isArray(frame.message.content)) return frame;
    // 附给模型的目录规则不属于工具结果。
    const content = frame.message.content.map(block => block.type === "tool_result" && Array.isArray(block.content)
      ? { ...block, content: block.content.filter(part => part.type !== "text" || !part.text.startsWith(ruleNote)) } : block);
    return { ...frame, message: { ...frame.message, content }, tool_use_result: object(object(frame.tool_use_result)._meta).tenon ?? frame.tool_use_result } as SDKMessage;
  }

  options(base: Options): Options {
    const context = this.where + "\n\n" + this.rules.filter(rule => !rule.globs).map(describe).join("\n\n");
    const parts = Array.from({ length: Math.ceil(context.length / hookLimit) }, (_, i) => context.slice(i * hookLimit, (i + 1) * hookLimit));
    const hook = (run: (input: HookInput) => Promise<object | undefined>): { hooks: HookCallback[] } => ({
      hooks: [async input => {
        const output = await run(input);
        return output ? { hookSpecificOutput: { hookEventName: input.hook_event_name, ...output } as never } : {};
      }],
    });
    const { append } = base.systemPrompt as { append?: string };
    return {
      ...remoteOptions(base),
      toolAliases: Object.fromEntries(remoteTools.map(({ name }) => [name, prefix + name])),
      allowedTools: base.allowedTools?.filter(name => name.startsWith("mcp__tenon__")),
      mcpServers: { ...base.mcpServers, host: this.server() },
      systemPrompt: { type: "preset", preset: "claude_code", append: [append, context].filter(Boolean).join("\n\n") },
      hooks: {
        PreToolUse: [hook(input => this.before(input))],
        PostToolUse: [hook(async input => {
          if (input.hook_event_name !== "PostToolUse") return;
          const data = this.pdfs.get(input.tool_use_id);
          this.pdfs.delete(input.tool_use_id);
          return data && { updatedToolOutput: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data } }] } || undefined;
        })],
        UserPromptSubmit: [hook(async () => {
          if (this.greeted) return;
          this.greeted = true;
          return { additionalContext: await this.status() };
        })],
        SubagentStart: [
          hook(async input => {
            if (input.hook_event_name !== "SubagentStart") return;
            this.agents.add(input.agent_id);
            return { additionalContext: await this.status() };
          }),
          ...parts.map((part, i) => hook(async input => {
            // 原生的只读子 agent 同样不带项目规则。
            if (input.hook_event_name !== "SubagentStart" || i && /^(Explore|Plan)$/.test(input.agent_type)) return;
            const brief = /^(Explore|Plan)$/.test(input.agent_type) ? this.where : part;
            return { additionalContext: parts.length > 1 && brief === part ? `[Project context ${i + 1}/${parts.length}]\n${part}` : brief };
          })),
        ],
      },
    };
  }

  private async status() {
    let output = "";
    try {
      const command = "git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0; echo \"Current branch: $(git branch --show-current)\"; echo; echo Status:; git status --short | head -c 2000; echo; echo Recent commits:; git log --oneline -n 5";
      for await (const part of this.host.exec("status:" + Math.random(), command, 10_000)) if (part.type === "chunk") output += part.text;
    } catch { /* 连接问题由下一次工具调用报告。 */ }
    return output && `This is the project's git status at the start of the conversation. It will not update during the conversation.\n\n${output}`;
  }

  private server(): McpSdkServerConfigWithInstance {
    const server = new Server({ name: "host", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", () => ({ tools: remoteTools.map(({ readOnly, ...tool }) => ({
      ...tool, annotations: { readOnlyHint: !!readOnly },
      // 不设上限时，超过约 5 万字符的结果会被存成 B 上的文件。
      _meta: { "anthropic/alwaysLoad": true, "anthropic/maxResultSizeChars": 500_000 },
    })) }));
    server.setRequestHandler("tools/call", async ({ params }, { mcpReq }) => {
      const id = String(mcpReq._meta?.["claudecode/toolUseId"] ?? params._meta?.["claudecode/toolUseId"]);
      const agent = this.calls.get(id)?.agent;
      this.calls.delete(id);
      const input = this.input(params.arguments ?? {});
      const { detail, pdf, ...result } = await this.tools.call(params.name, input, { signal: mcpReq.signal, agent });
      if (pdf) this.pdfs.set(id, pdf);
      if (!result.isError && typeof input.file_path === "string" && !this.isPlan(input.file_path)) {
        const rules = await this.rulesFor(resolve(this.cwd, input.file_path), agent).catch(() => []);
        if (rules.length) result.content.push({ type: "text", text: `${ruleNote}\n${rules.map(describe).join("\n\n")}\n</system-reminder>` });
      }
      return { ...result, _meta: { tenon: detail } };
    });
    // SDK 只用到 connect，类型来自它自带的旧版 MCP 包。
    return { type: "sdk", name: "host", instance: server as never };
  }

  /** 工具第一次碰到某个目录时附上那里的规则，每个 agent 各一次。 */
  private async rulesFor(path: string, agent = "") {
    if (!inside(this.cwd, path)) return [];
    const dirs = [];
    for (let dir = dirname(path); dir !== this.cwd && inside(this.cwd, dir); dir = dirname(dir)) dirs.unshift(dir);
    const found = await Promise.all(dirs.map(dir => {
      // 指向项目外的目录与本机一样不带规则。
      const loaded = this.nested.get(dir) ?? this.project().then(async root => await this.within([root], dir) ? loadRules(this.host, this.cwd, names(dir)) : []);
      this.nested.set(dir, loaded);
      return loaded;
    }));
    const scoped = this.rules.filter(rule => rule.globs?.some(glob => matchesGlob(relative(this.cwd, path), glob)));
    return [...scoped, ...found.flat()].filter(rule => {
      const key = agent + ":" + rule.path;
      return rule.path !== path && !this.shown.has(key) && this.shown.add(key);
    });
  }

  private async within(roots: string[], path: string) {
    const real = await this.host.resolve(path);
    return roots.some(root => inside(root, real));
  }

  private project() {
    return this.root ??= (async () => {
      if (this.attachments) this.readable.push(await this.host.resolve(this.attachments));
      return this.host.resolve(this.cwd);
    })();
  }

  /** 按原生工具的规则放行：项目内的读取和搜索，以及自动接受编辑时项目内的修改。其余交给 CLI 判断或询问。 */
  private async before(input: HookInput) {
    if (input.hook_event_name !== "PreToolUse") return;
    const { tool_name, tool_use_id: id, agent_id: agent, agent_type: type, permission_mode: mode } = input;
    const args = this.input(object(input.tool_input));
    // 只能续接本会话的子 agent。B 上其他 Claude 会话会在 B 上执行。
    if (/^(Agent|Task)$/.test(tool_name) && args.name) this.agents.add(String(args.name));
    if (tool_name === "SendMessage" && !this.agents.has(String(args.to))) {
      return { permissionDecision: "deny", permissionDecisionReason: "Only subagents of this session can be messaged, by agent ID." };
    }
    const name = remoteName(tool_name);
    if (!name) return;
    const call: { agent?: string; suggestions?: PermissionUpdate[] } = { agent };
    this.calls.set(id, call);
    const rule = (ruleContent: string): PermissionUpdate[] => [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: name, ruleContent }] }];
    const allow = { permissionDecision: "allow" };
    if (name === "Bash") {
      const { command } = args;
      if (this.commands.has(String(command)) && mode !== "plan") return allow;
      call.suggestions = rule(String(command));
      return;
    }
    if (this.isPlan(args.file_path)) return allow;
    const target = this.tools.target(name, args);
    // 断线时不作判断，由工具调用报告。
    const root = await this.project().catch(() => { this.root = undefined; });
    if (!root) return;
    if (name === "Edit" || name === "Write") {
      if (/^(Explore|Plan)$/.test(type ?? "")) return { permissionDecision: "deny", permissionDecisionReason: `${type} is a read-only agent.` };
      if (!await this.within([root], target).catch(() => false) || sensitive.test(relative(this.cwd, target)) || sensitive.test(relative(root, await this.host.resolve(target)))) return;
      if (mode === "acceptEdits" || mode === "auto") return allow;
      call.suggestions = [{ type: "setMode", mode: "acceptEdits", destination: "session" }];
      return;
    }
    if (await this.within([root, ...this.readable], target).catch(() => false)) return allow;
    const dir = name === "Read" ? dirname(target) : target;
    call.suggestions = [{ type: "addDirectories", directories: [dir], destination: "session" }];
  }

  /** 审批时换成原生名和 A 的路径。会话内的授权由这里记住，CLI 的规则对 MCP 工具只能整个放行。 */
  async permit([name, input, options]: Parameters<CanUseTool>, ask: (...args: Parameters<CanUseTool>) => Promise<PermissionResult>): Promise<PermissionResult> {
    const own = remoteName(name);
    const args = own ? this.input(input) : input;
    if (own && this.isPlan(args.file_path)) return { behavior: "allow", updatedInput: args, toolUseID: options.toolUseID };
    // 占位目录用完就删，写进它的长期授权没有意义。
    const suggestions = own ? this.calls.get(options.toolUseID)?.suggestions
      : options.suggestions?.map(update => ({ ...update, destination: "session" as const }));
    const result = await ask(own ?? name, args, { ...options, suggestions });
    if (result.behavior === "deny") this.calls.delete(options.toolUseID);
    if (!own || result.behavior === "deny" || !result.updatedPermissions) return result;
    const { updatedPermissions, ...rest } = result;
    for (const update of updatedPermissions) {
      if (update.type === "setMode") return result;
      if (update.type === "addRules") this.commands.add(String(args.command));
      if (update.type === "addDirectories") for (const dir of update.directories) this.readable.push(await this.host.resolve(dir));
    }
    return rest;
  }

  /** 审批用的改动预览，与本机一样只显示项目内的文本文件。不能读时返回 undefined。 */
  readonly preview = async (_cwd: string, path: string) => {
    if (!await this.project().then(root => this.within([root], path)).catch(() => false)) return;
    try {
      const text = await this.host.readFile(path);
      return text.includes("\0") ? undefined : text;
    } catch (error) {
      return missing(error) ? null : undefined;
    }
  };

  images(images: RuntimeImage[] = []) {
    return Promise.all(images.map(async ({ path, mimeType }) => ({ mimeType, data: (await this.host.readBinary(path)).toString("base64") })));
  }
}
