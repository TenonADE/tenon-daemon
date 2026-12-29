import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";
import { logging } from "../../logging/index.js";
import type { HostProgram, OpenSession, RemoteHost, RemoteProcess } from "../driver.js";
import { agentEnv } from "../discovery.js";
import { inside } from "../remote-tools.js";
import { executable, fields, object, string, untilAbort, type Fields } from "../stdio.js";
import { AppServer } from "./rpc.js";
import { policy } from "./config.js";

const projectKeys = ["developer_instructions", "project_doc_fallback_filenames", "project_doc_max_bytes"];
const quiet = ["--disable", "hooks", "--disable", "plugins", "-c", "mcp_servers={}"];
const isolated = [...quiet, "-c", "project_root_markers=[]", ...[
  "memories", "apps", "browser_use", "computer_use", "remote_plugin", "goals",
].flatMap(name => ["--disable", name])];

// config/read 可能含服务凭据，不能进入原生帧日志。
async function probe<T>(file: string, signal: AbortSignal, read: (server: AppServer) => Promise<T>) {
  const server = logging.exit(() => new AppServer(spawn(file, ["app-server", "--stdio", ...quiet], { env: agentEnv("codex") }), () => {}, () => {}));
  try {
    await untilAbort(server.ready, signal);
    return await untilAbort(read(server), signal);
  } finally {
    await server.close();
  }
}

async function projectSkills(server: AppServer, cwd: string) {
  const { data } = await server.request("skills/list", { cwds: [cwd] });
  if (!Array.isArray(data)) throw new Error("Codex could not read the project skills");
  return data.flatMap(row => row.skills).filter(skill => skill.enabled && skill.scope === "repo");
}

export function remoteCommands(file: string, cwd: string, signal: AbortSignal) {
  return probe(file, signal, async server => {
    const skills = (await projectSkills(server, cwd)).filter(s => /\/\.(agents|codex)\/skills\//.test(s.path));
    // .codex 的额外目录靠说明加载，不能用本机的路径链接消歧。
    return skills.filter(s => skills.filter(other => other.name === s.name).length === 1)
      .map(({ name, description, shortDescription, interface: ui }) => ({
        source: "skill" as const, name, text: "$" + name, description: ui?.shortDescription ?? shortDescription ?? description,
      }));
  });
}

function unsupported(name: string): never {
  throw new Error("CodexRemotePermissionUnsupported: Cannot reproduce the project computer's Codex permission setting " + name);
}

// 信任判断和配置合并交给 A 的 Codex。只传启用层的原始规则，匹配由 B 的原生策略引擎负责。
export function codexProgram(binary?: string): HostProgram {
  return async (cwd, signal) => {
    const file = binary ?? executable("codex");
    if (!file || !executable(file)) throw new Error("CodexRemoteCliMissing: Install Codex CLI on the project computer. No sign-in is required there.");
    const info = await probe(file, signal, async server => {
      const { config, layers, origins } = await server.request("config/read", { cwd, includeLayers: true });
      if (!Array.isArray(layers)) unsupported("config/read.layers");
      const { requirements } = await server.request("configRequirements/read");
      const managed = Object.entries(object(requirements)).find(([, value]) => value != null);
      if (managed) unsupported("requirements." + managed[0]);
      const c = fields(config);
      for (const key of ["default_permissions", "permissions", "auto_review"]) if (c[key]) unsupported(key);
      const project: Fields = {};
      for (const key of projectKeys) {
        if (object(object(object(origins)[key]).name).type === "project") project[key] = c[key];
      }
      if (c.web_search) project.web_search = c.web_search;
      if (c.allow_login_shell === false) project.allow_login_shell = false;
      // 只转交继承和过滤策略，A 的环境变量值可能包含密钥，不经 B 转发。
      const shell = Object.entries(object(c.shell_environment_policy)).filter(([key, value]) => key !== "set" && value != null);
      if (shell.length) project.shell_environment_policy = Object.fromEntries(shell);
      // 远程环境原生发现 .agents/skills，但 .codex/skills 的根目录取自 B 的占位路径。
      const skills = (await projectSkills(server, cwd)).filter(skill => skill.path.includes("/.codex/skills/"));
      if (skills.length) {
        const catalog = skills.map(skill => "- $" + skill.name + " (" + skill.path + "): " + skill.description);
        project.developer_instructions = [project.developer_instructions,
          "Additional project skills. Read the listed SKILL.md on the project computer before using a skill.", ...catalog].filter(Boolean).join("\n");
      }
      const rules: string[] = [];
      for (const layer of layers.reverse()) {
        if (layer.disabledReason) continue;
        const { type, file, dotCodexFolder } = fields(layer.name);
        if (type === "sessionFlags") continue;
        const folder = string(dotCodexFolder) ?? (typeof file === "string" ? dirname(file) : undefined);
        if (!folder) unsupported(String(type));
        const dir = join(folder, "rules");
        const names = await readdir(dir).catch(error => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        for (const name of names.sort()) {
          if (!name.endsWith(".rules")) continue;
          const path = await realpath(join(dir, name));
          if (dotCodexFolder && !inside(await realpath(dirname(folder)), path)) unsupported("rules/" + name);
          rules.push(await readFile(path, { encoding: "utf8", signal }));
        }
      }
      // 保持原生本地环境。空环境会改变 TMPDIR 的默认权限。
      const { approvalPolicy, approvalsReviewer, sandbox } = await server.request("thread/start", {
        cwd, ephemeral: true, config: { mcp_servers: {} },
      });
      if (server.invalidRules) unsupported("rules/*.rules");
      if (!approvalPolicy) unsupported("approvalPolicy");
      if (!approvalsReviewer) unsupported("approvalsReviewer");
      if (!["workspaceWrite", "readOnly", "dangerFullAccess"].includes(String(object(sandbox).type))) unsupported("sandbox");
      return { cwd, rules, project, approvalPolicy, approvalsReviewer, sandboxPolicy: sandbox };
    });
    return { file, args: ["exec-server", "--listen", "stdio"], env: agentEnv("codex"), info: JSON.stringify(info) };
  };
}

async function login(file: string, home: string, signal: AbortSignal) {
  const c = await probe(file, signal, async server => fields((await server.request("config/read")).config));
  if (c.cli_auth_credentials_store !== "file") throw new Error("CodexRemoteAuthStorageUnsupported: Remote Codex requires file-based credential storage on the computer running the model");
  // 原生刷新按符号链接目标加锁并原子替换。不能复制凭据或用硬链接。
  const source = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
  for (const name of ["auth.json", "auth.lock"]) {
    const link = join(home, name), target = join(source, name);
    await symlink(target, link).catch(async error => {
      if (error.code !== "EEXIST" || await readlink(link) !== target) throw error;
    });
  }
  const modelProvider = string(c.model_provider);
  const provider = modelProvider && object(c.model_providers)[modelProvider];
  // 只交给本次线程，不把自定义模型服务的令牌写到隔离配置或命令行。
  const config: Fields = {};
  if (provider && modelProvider) {
    config.model_providers = { [modelProvider]: Object.fromEntries(Object.entries(fields(provider)).filter(([, v]) => v != null)) };
  }
  if (c.openai_base_url) config.openai_base_url = c.openai_base_url;
  return { model: string(c.model), modelProvider, config };
}

const environmentId = "tenon";

// B 只监听回环，随机令牌限一个连接。A 用 stdio，原连接断开后绝不重连或重放。
export class CodexRemote {
  private readonly token = randomUUID();
  private readonly listener = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: 64 * 1024 * 1024 });
  private socket?: WebSocket;
  private readonly lost = new AbortController();
  readonly environments;
  readonly defaults;
  readonly params;
  /** 项目电脑上的 Codex 配置允许联网。 */
  private readonly network: boolean;
  readonly signal = this.lost.signal;

  private constructor(readonly host: RemoteHost, private channel: RemoteProcess, readonly file: string,
    readonly home: string, info: Fields, account: Awaited<ReturnType<typeof login>>, input: OpenSession) {
    const { cwd, approvalPolicy, approvalsReviewer, sandboxPolicy } = info;
    this.environments = [{ environmentId, cwd }];
    this.defaults = { approvalPolicy, approvalsReviewer, sandboxPolicy, model: account.model ?? input.remoteModel };
    const sandbox = fields(sandboxPolicy);
    this.network = sandbox.type === "workspaceWrite" && sandbox.networkAccess === true;
    const config = account.config;
    const project = object(info.project);
    for (const key of [...projectKeys, "web_search", "allow_login_shell", "shell_environment_policy"]) {
      if (project[key] !== undefined) config[key] = project[key];
    }
    if (sandbox.type === "workspaceWrite" && !input.session.config.permissionMode) {
      config.sandbox_workspace_write = { network_access: sandbox.networkAccess, writable_roots: sandbox.writableRoots,
        exclude_tmpdir_env_var: sandbox.excludeTmpdirEnvVar, exclude_slash_tmp: sandbox.excludeSlashTmp };
    } else if (this.network) config.sandbox_workspace_write = { network_access: true };
    this.params = { model: this.defaults.model, modelProvider: account.modelProvider, config, approvalPolicy, approvalsReviewer,
      sandbox: sandbox.type === "workspaceWrite" ? "workspace-write" : sandbox.type === "readOnly" ? "read-only" : "danger-full-access" };
    this.listener.on("error", this.close);
    this.listener.on("connection", (socket, request) => {
      if (this.socket || request.headers.authorization !== "Bearer " + this.token) return socket.terminate();
      this.socket = socket;
      socket.on("error", this.close).on("close", this.close);
      socket.on("message", data => {
        try { channel.write(Buffer.from(data.toString() + "\n")); }
        catch { this.close(); }
      });
    });
    void this.forward().finally(this.close).catch(() => {});
  }

  static async open(input: OpenSession, host: RemoteHost, file: string) {
    if (!host.openProcess) throw new Error("The project computer does not support remote processes");
    const channel = await host.openProcess(input.signal);
    try {
      const info = fields(JSON.parse(channel.info));
      if (!string(info.cwd) || !Array.isArray(info.rules) || !object(info.sandboxPolicy).type ||
        !info.approvalPolicy || !info.approvalsReviewer) unsupported("config/read");
      const home = input.remoteHome;
      if (!home) throw new Error("Missing remote Codex history directory");
      await mkdir(home, { recursive: true, mode: 0o700 });
      const rules = join(home, "rules");
      await rm(rules, { recursive: true, force: true });
      await mkdir(rules, { mode: 0o700 });
      for (const [i, rule] of info.rules.entries()) {
        await writeFile(join(rules, String(i).padStart(6, "0") + ".rules"), rule, { mode: 0o600 });
      }
      const account = await login(file, home, input.signal);
      input.signal.throwIfAborted();
      return new CodexRemote(host, channel, file, home, info, account, input);
    } catch (error) {
      channel.close();
      throw error;
    }
  }

  launch(cwd: string) {
    const env = agentEnv("codex", { ...process.env, HOME: cwd, CODEX_HOME: this.home, CODEX_SQLITE_HOME: this.home });
    return spawn(this.file, ["app-server", "--stdio", ...isolated], { env, cwd });
  }

  private async forward() {
    let pending = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const data of this.channel.stdout) {
      pending += decoder.decode(data, { stream: true });
      if (pending.length > 64 * 1024 * 1024) throw new Error("Codex exec-server frame too large");
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        if (!this.socket) throw new Error("Unexpected exec-server output");
        this.socket.send(pending.slice(0, end));
        pending = pending.slice(end + 1);
      }
    }
  }

  async attach(server: AppServer, signal: AbortSignal) {
    if (!this.listener.address()) await once(this.listener, "listening", { signal });
    const address = this.listener.address();
    if (!address || typeof address === "string") throw new Error("The remote Codex connection is not ready");
    await server.request("environment/add", { environmentId, execServerUrl: "ws://127.0.0.1:" + address.port,
      authBearerToken: this.token, connectTimeoutMs: 4000 }, 5000);
  }

  async verify(server: AppServer, result: Fields, input: OpenSession, resume: boolean) {
    if (server.invalidRules) unsupported("rules/*.rules");
    let thread = fields(result.thread);
    const threadId = thread.id;
    if (resume) {
      // resume 会额外选择 local，重绑并回读后才允许发出任何输入。
      await server.request("thread/settings/update", { threadId, environments: this.environments });
      thread = fields((await server.request("thread/read", { threadId, includeTurns: false })).thread);
    }
    const env = thread.environments;
    if (!this.socket || thread.id !== threadId || !Array.isArray(env) || env.length !== 1 ||
      env[0]?.environmentId !== environmentId || env[0]?.cwd !== this.environments[0]!.cwd ||
      !isDeepStrictEqual(env[0]?.runtimeWorkspaceRoots, [env[0]?.cwd])) throw new Error("Codex could not confirm the project computer as the only environment. Check CLI compatibility on both computers.");
    const mode = input.session.config.permissionMode;
    const expected = mode ? policy(mode, [], this.network) : this.defaults;
    const actual = { ...fields(result.sandbox) };
    if (actual.type === "workspaceWrite" && Array.isArray(actual.writableRoots)) {
      actual.writableRoots = actual.writableRoots.filter(root => root !== env[0].cwd && (!resume || root !== input.project.path));
    }
    const sandbox = fields(expected.sandboxPolicy);
    for (const key of new Set([...Object.keys(actual), ...Object.keys(sandbox)])) {
      if (!isDeepStrictEqual(actual[key], sandbox[key])) unsupported("sandbox." + key);
    }
    if (!isDeepStrictEqual(result.approvalPolicy, expected.approvalPolicy)) unsupported("approvalPolicy");
    if (result.approvalsReviewer !== expected.approvalsReviewer) unsupported("approvalsReviewer");
  }

  close = () => {
    if (this.signal.aborted) return;
    this.lost.abort(new Error("Lost the connection to Codex exec-server on the project computer"));
    this.listener.close();
    this.socket?.terminate();
    this.channel.close();
  };
}
