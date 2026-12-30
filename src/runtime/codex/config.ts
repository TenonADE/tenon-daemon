import type {
  ModelOptionChoice, PermissionMode, RuntimeCapabilities, RuntimeModel, SessionConfig,
} from "@tenonade/protocol";
import type { Discovery } from "../driver.js";
import { fail, RequestError } from "../../core/errors.js";
import { string } from "../stdio.js";
import { fields, idOf, type AppServer, type Fields } from "./rpc.js";

// codex-cli 0.177.4 的 thread/start 使用 sandbox，thread/settings/update 使用 sandboxPolicy。
const modes = {
  "approval-required": { approvalPolicy: "untrusted", sandbox: "read-only", approvalsReviewer: "user" },
  "auto-accept-edits": { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" },
  auto: { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" },
  "full-access": { approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" },
} as const;

export const permissionModes = Object.keys(modes) as PermissionMode[];

export function policy(mode: PermissionMode, writableRoots: string[] = [], networkAccess = false) {
  const { approvalPolicy, approvalsReviewer, sandbox } = modes[mode];
  const sandboxPolicy = sandbox === "danger-full-access" ? { type: "dangerFullAccess" } :
    sandbox === "read-only" ? { type: "readOnly", networkAccess: false } : {
      type: "workspaceWrite", writableRoots, networkAccess,
      excludeTmpdirEnvVar: false, excludeSlashTmp: false,
    };
  return { approvalPolicy, approvalsReviewer, sandboxPolicy };
}

function nativePolicy(actual: Fields, writableRoots: string[] = []) {
  const { approvalPolicy, approvalsReviewer } = actual;
  let sandboxPolicy = actual.sandbox ?? actual.sandboxPolicy;
  if (!approvalPolicy || !approvalsReviewer || !sandboxPolicy) throw new Error("Missing Codex permission settings");
  const { type, writableRoots: roots } = fields(sandboxPolicy);
  if (type === "workspaceWrite" && writableRoots.length) {
    sandboxPolicy = { ...fields(sandboxPolicy), writableRoots: [...Array.isArray(roots) ? roots : [], ...writableRoots] };
  }
  return { approvalPolicy, approvalsReviewer, sandboxPolicy };
}

export function threadOptions(config: SessionConfig) {
  return {
    ...(config.permissionMode ? modes[config.permissionMode] : {}),
    ...(config.modelId ? { model: config.modelId } : {}),
  };
}

function unsupported(runtimeId: string, permissionMode: PermissionMode): never {
  throw new RequestError({ type: "UnsupportedCapability", runtimeId, capability: "permissionModes", permissionMode });
}

export function checkSettings(runtimeId: string, config: SessionConfig, result: Fields) {
  const mode = config.permissionMode;
  if (mode) {
    const expected = policy(mode);
    const sandbox = result.sandbox ?? result.sandboxPolicy;
    if (result.approvalPolicy !== expected.approvalPolicy || result.approvalsReviewer !== expected.approvalsReviewer ||
        !sandbox || fields(sandbox).type !== expected.sandboxPolicy.type) unsupported(runtimeId, mode);
  } else nativePolicy(result);
  if (config.modelId && result.model !== config.modelId) fail("InvalidSessionConfig", "Codex did not select the requested model");
}

/**
 * 上下文占用的分母：用户设了自动压缩值或上下文大小就用它，否则用 Codex 报告的上限。
 * Codex 报告的上限已扣掉 5% 的预留。比设置低得更多，说明模型撑不到设的大小，设置没有生效。
 */
export function contextLimit(config: Fields, reported: unknown) {
  if (typeof reported !== "number") return reported;
  const { model_auto_compact_token_limit: compact, model_context_window: window } = config;
  if (typeof compact === "number" && compact > 0) return Math.min(compact, reported);
  return typeof window === "number" && window > 0 && reported >= Math.floor(window * 0.95) ? window : reported;
}

/** 目录里的默认标记和默认深度不看用户配置，config 里设了的以 config 为准。 */
async function listModels(server: AppServer, config: Fields) {
  const models = new Map<string, RuntimeModel>();
  let defaultModelId = string(config.model);
  let cursor: string | undefined;
  do {
    const result = await server.request("model/list", { cursor, includeHidden: false }, 8000);
    if (!Array.isArray(result.data)) throw new Error("Invalid Codex model/list data");
    for (const entry of result.data) {
      const model = fields(entry);
      if (model.hidden) continue;
      const id = idOf(model.model ?? model.id);
      if (model.isDefault) defaultModelId ??= id;
      const descriptors: RuntimeModel["optionDescriptors"] = [];
      const options: ModelOptionChoice[] = [];
      for (const row of Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []) {
        const effort = idOf(fields(row).reasoningEffort);
        options.push({ id: effort, label: effort });
      }
      const supported = (effort: unknown) => options.find(option => option.id === effort)?.id;
      const defaultValue = supported(config.model_reasoning_effort) ?? supported(model.defaultReasoningEffort);
      if (options.length) descriptors.push({
        type: "select", id: "effort", label: "Reasoning effort", options: [options[0]!, ...options.slice(1)],
        ...(defaultValue && { defaultValue }),
      });
      const tiers = new Map<string, ModelOptionChoice>();
      for (const row of Array.isArray(model.serviceTiers) ? model.serviceTiers : []) {
        const { id, name } = fields(row);
        if (typeof id === "string" && id && id !== "default") tiers.set(id, { id, label: String(name || id) });
      }
      if (tiers.size) {
        const options: [ModelOptionChoice, ...ModelOptionChoice[]] = [{ id: "default", label: "Standard" }, ...tiers.values()];
        // 用户在 config 里写的是档位的名字，如 fast，目录里的 id 是 priority。
        const chosen = config.service_tier ?? model.defaultServiceTier;
        const defaultValue = options.find(({ id, label }) => id === chosen || label.toLowerCase() === chosen)?.id ?? "default";
        descriptors.push({ type: "select", id: "serviceTier", label: "Speed", options, defaultValue });
      }
      models.set(id, { id, label: String(model.displayName || id), optionDescriptors: descriptors });
    }
    cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
  } while (cursor);
  // 用户在 config 里写了目录以外的模型，也要列出，否则会被当成没有默认模型。
  if (defaultModelId && !models.has(defaultModelId)) models.set(defaultModelId, { id: defaultModelId, label: defaultModelId, optionDescriptors: [] });
  return { models: [...models.values()], defaultModelId };
}

export async function discover(server: AppServer): Promise<Discovery> {
  const { cliVersion } = server;
  // 0.177.4 在 workspaceRoutingReady 之前会挂起 account/read，其他能力查询可以先完成。
  // 启动和账号路由共用外层探测期限，未登录时不查询模型，也不请求刷新凭据。
  const [auth, limits, plans, { config }] = await Promise.all([
    server.request("account/read", { refreshToken: false }),
    server.request("configRequirements/read", {}),
    server.request("collaborationMode/list", {}),
    server.request("config/read", { includeLayers: false }),
  ]);
  if (typeof auth.requiresOpenaiAuth !== "boolean" || auth.account === undefined) throw new Error("Invalid Codex account/read");
  if (!auth.account && auth.requiresOpenaiAuth) return { status: "not-logged-in", models: [], cliVersion };
  const account = auth.account ? fields(auth.account) : undefined;
  const accountKey = JSON.stringify([auth.userId, account?.type, account?.email, account?.workspaceName]);
  const catalog = await listModels(server, fields(config));
  const requirements = limits.requirements ? fields(limits.requirements) : {};
  if (!Array.isArray(plans.data)) throw new Error("Invalid Codex collaborationMode/list data");
  const allowed = (list: unknown, value: string) => !Array.isArray(list) || list.includes(value);
  const capabilities: Partial<RuntimeCapabilities> = {
    permissionModes: permissionModes.filter(mode => {
      const p = modes[mode];
      return allowed(requirements.allowedApprovalPolicies, p.approvalPolicy) &&
        allowed(requirements.allowedApprovalsReviewers, p.approvalsReviewer) &&
        allowed(requirements.allowedSandboxModes, p.sandbox);
    }),
    planMode: plans.data.some(entry => entry.mode === "plan"),
  };
  return { ...catalog, capabilities, cliVersion, accountKey };
}

export class ThreadConfig {
  private current: SessionConfig;
  private defaults?: Fields;
  valid = true;

  constructor(
    private server: AppServer, private runtimeId: string, private threadId: string,
    readonly cwd: string, private original: Fields, config: SessionConfig, private writableRoots?: string[], defaults?: Fields, private network?: boolean,
  ) {
    this.current = { modelId: config.modelId, permissionMode: config.permissionMode };
    if (defaults) this.defaults = defaults;
    else if (!config.modelId && !config.permissionMode) this.defaults = original;
  }

  private async readDefaults() {
    if (this.defaults) return this.defaults;
    // start 的显式选择会覆盖本机值。清空选择时用无输入的临时线程询问同项目原生默认值。
    const defaults = await this.server.request("thread/start", { cwd: this.cwd, ephemeral: true });
    await this.server.request("thread/unsubscribe", { threadId: idOf(fields(defaults.thread).id) });
    return this.defaults = defaults;
  }

  get model() {
    return this.current.modelId ?? string((this.defaults ?? this.original).model);
  }

  get turnOptions() {
    const mode = this.current.permissionMode;
    const permissions = mode ? policy(mode, this.writableRoots, this.network) : nativePolicy(this.defaults ?? this.original, this.writableRoots);
    // 只覆盖本轮。省略速度时继续沿用本机配置，包括用户自己的付费档。
    const tier = this.current.options?.serviceTier;
    return { ...permissions, ...(tier ? { serviceTierForTurn: tier } : {}) };
  }

  get permissionMode() {
    if (this.current.permissionMode) return this.current.permissionMode;
    const actual = this.defaults ?? this.original;
    const sandbox = actual.sandbox ?? actual.sandboxPolicy;
    return permissionModes.find(mode => {
      const expected = policy(mode);
      return actual.approvalPolicy === expected.approvalPolicy && actual.approvalsReviewer === expected.approvalsReviewer &&
        sandbox && fields(sandbox).type === expected.sandboxPolicy.type;
    });
  }

  async apply(config: SessionConfig, signal: AbortSignal) {
    signal.throwIfAborted();
    const previous = this.current;
    const change: Fields = {};
    if (config.permissionMode !== previous.permissionMode) {
      Object.assign(change, config.permissionMode ? policy(config.permissionMode, this.writableRoots, this.network)
        : nativePolicy(await this.readDefaults(), this.writableRoots));
    }
    if (config.modelId !== previous.modelId || config.planMode !== previous.planMode ||
        config.options?.effort !== previous.options?.effort) {
      const defaults = !config.modelId && (previous.modelId || this.defaults) ? await this.readDefaults() : this.original;
      const model = config.modelId ?? defaults.model;
      const effort = config.options?.effort ?? (config.modelId ? null : defaults.reasoningEffort ?? null);
      change.collaborationMode = { mode: config.planMode ? "plan" : "default", settings: {
        model, reasoning_effort: effort, developer_instructions: null,
      } };
    }
    if (Object.keys(change).length) {
      signal.throwIfAborted();
      try {
        await this.server.request("thread/settings/update", { threadId: this.threadId, ...change });
      } catch (error) {
        // 超时并不代表未生效。禁用这个线程的连接，其他线程仍可继续使用同一进程。
        this.valid = false;
        if (change.sandboxPolicy && config.permissionMode) unsupported(this.runtimeId, config.permissionMode);
        if (config.planMode) throw new RequestError({ type: "UnsupportedCapability", runtimeId: this.runtimeId, capability: "planMode" });
        fail("InvalidSessionConfig", (error as Error).message);
      }
    }
    this.current = config;
  }
}
