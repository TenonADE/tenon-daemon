import type {
  ModelOptionChoice, ModelOptionDescriptor, PermissionMode, RuntimeModel, SessionConfig,
} from "@tenonade/protocol";
import { fail, RequestError } from "../../core/errors.js";
import { object, string, type Fields, type Stdio } from "../stdio.js";

type Value = string | boolean;
type Option = { id: string; label: string; category: string; value?: Value; choices: ModelOptionChoice[] };

function choices(list: unknown): ModelOptionChoice[] {
  const result = new Map<string, ModelOptionChoice>();
  if (Array.isArray(list)) for (const row of list) {
    if (Array.isArray(row?.options)) {
      for (const choice of choices(row.options)) result.set(choice.id, choice);
      continue;
    }
    const id = string(row?.value ?? row?.modelId ?? row?.id);
    if (id) result.set(id, { id, label: string(row.name ?? row.label) ?? id });
  }
  return [...result.values()];
}

function options(rows: unknown) {
  const options = new Map<string, Option>();
  if (Array.isArray(rows)) for (const row of rows) {
    const id = string(row?.id);
    if (!id || !["select", "boolean"].includes(row.type)) continue;
    options.set(id, { id, label: string(row.name) ?? id, category: string(row.category) ?? id,
      value: row.currentValue, choices: choices(row.options) });
  }
  return options;
}

function descriptor(option: Option, model: Fields): ModelOptionDescriptor[] {
  const { id, label, value } = option;
  if (typeof value === "boolean") return [{ type: "boolean", id, label, defaultValue: value }];
  const efforts = id === "reasoning_effort" ? choices(object(model._meta).reasoningEfforts) : [];
  const [first, ...rest] = efforts.length ? efforts : option.choices;
  if (!first) return [];
  return [{ type: "select", id, label, options: [first, ...rest],
    ...([first, ...rest].some(choice => choice.id === value) ? { defaultValue: value } : {}) }];
}

export function modelOptions(rows: unknown, ids: string[]) {
  const byId = options(rows);
  return ids.flatMap(id => {
    const option = byId.get(id);
    return option ? descriptor(option, {}) : [];
  });
}

export interface AcpAccess {
  defaultMode?: string;
  defaultApproval?: boolean;
  fullAccessFlag?: boolean;
  disallow?: PermissionMode[];
  notify?: {
    modes: PermissionMode[];
    set(rpc: Stdio, sessionId: string, access: PermissionMode): void;
  };
}

export class AcpConfig {
  private options: Map<string, Option>;
  private readonly defaults = new Map<string | undefined, Map<string, Value>>();
  private readonly legacyModels: Fields;
  private readonly legacyModes: Fields;
  private readonly originalModel?: string;
  private readonly originalMode?: string;
  private current: SessionConfig = {};
  private notifiedPermission?: PermissionMode;

  constructor(
    private rpc: Stdio, private runtimeId: string, private sessionId: string,
    state: Fields, private access: AcpAccess = {},
  ) {
    // ACP 允许省略模型目录。已返回的目录必须有合法的数组结构。
    if (state.configOptions != null && !Array.isArray(state.configOptions) ||
        state.models != null && !Array.isArray(object(state.models).availableModels)) {
      throw new Error("Invalid ACP model catalog");
    }
    this.options = options(state.configOptions);
    this.legacyModels = object(state.models);
    this.legacyModes = object(state.modes);
    this.originalModel = this.modelId;
    this.originalMode = this.modeId;
    this.modelDefaults();
  }

  // 切换模型后参数列表可能改变。清空显式选项时恢复该模型最初报告的值。
  private modelDefaults() {
    const id = this.modelId;
    const known = this.defaults.get(id);
    if (known) return known;
    const values = new Map<string, Value>();
    for (const option of this.options.values()) {
      if (option.value !== undefined) values.set(option.id, option.value);
    }
    this.defaults.set(id, values);
    return values;
  }

  private category(category: string) {
    return [...this.options.values()].find(o => o.category === category);
  }

  get modelId() {
    return string(this.category("model")?.value ?? this.legacyModels.currentModelId);
  }

  private get modeId() {
    return string(this.category("mode")?.value ?? this.legacyModes.currentModeId);
  }

  get models(): RuntimeModel[] {
    const list = this.legacyModels.availableModels;
    const catalog = this.category("model")?.choices ?? choices(list);
    const settings = [...this.options.values()].filter(o =>
      ["model_config", "thought_level", "speed", "reasoning_effort"].includes(o.category));
    return catalog.map(({ id, label }) => {
      const model = Array.isArray(list) ? object(list.find(row => row?.modelId === id)) : {};
      return { id, label, optionDescriptors: settings.flatMap(o => descriptor(o, model)) };
    });
  }

  private get modes() {
    return (this.category("mode")?.choices ?? choices(this.legacyModes.availableModes)).map(o => o.id);
  }

  private get permissions() {
    const ids = this.modes;
    const modes = new Map<PermissionMode, string>();
    for (const mode of this.access.notify?.modes ?? []) modes.set(mode, "default");
    for (const id of ids) {
      if (id === "approval-required" || id === "auto" || id === "auto-accept-edits" || id === "full-access") modes.set(id, id);
      if (this.access.defaultApproval && id === "default") modes.set("approval-required", id);
      if (id === "accept-edits" || id === "acceptEdits") modes.set("auto-accept-edits", id);
      if (id === "bypassPermissions") modes.set("full-access", id);
    }
    if (this.access.fullAccessFlag) modes.set("full-access", "default");
    for (const mode of this.access.disallow ?? []) modes.delete(mode);
    return modes;
  }

  get capabilities() {
    return { permissionModes: [...this.permissions.keys()], planMode: !!this.access.notify || this.modes.includes("plan") };
  }

  get permissionMode(): PermissionMode | undefined {
    if (this.access.notify) return this.notifiedPermission;
    if (this.access.defaultApproval && this.modeId === "plan") return "approval-required";
    for (const [mode, id] of this.permissions) {
      if (id === this.modeId && !(this.access.fullAccessFlag && mode === "full-access")) return mode;
    }
  }

  update(update: Fields) {
    if (Array.isArray(update.configOptions)) this.options = options(update.configOptions);
    const id = string(update.currentModeId);
    if (id) {
      this.legacyModes.currentModeId = id;
      const mode = this.category("mode");
      if (mode) mode.value = id;
    }
  }

  private async select(option: Option, value: Value) {
    if (value === option.value) return;
    const result = await this.rpc.request("session/set_config_option", {
      sessionId: this.sessionId, configId: option.id, value, ...(typeof value === "boolean" ? { type: "boolean" } : {}),
    });
    this.update(result);
    if (this.options.get(option.id)?.value !== value) throw new Error(`ACP did not select ${option.id}`);
  }

  private unsupported(permissionMode?: PermissionMode): never {
    throw new RequestError(permissionMode
      ? { type: "UnsupportedCapability", runtimeId: this.runtimeId, capability: "permissionModes", permissionMode }
      : { type: "UnsupportedCapability", runtimeId: this.runtimeId, capability: "planMode" });
  }

  private async mode(config: SessionConfig) {
    const { permissionMode, planMode } = config;
    const selected = permissionMode && this.permissions.get(permissionMode);
    if (permissionMode && !selected) this.unsupported(permissionMode);
    if (planMode && !this.capabilities.planMode) this.unsupported();
    const allowed = new Set(this.permissions.values());
    const disallowed = (id?: string) => !!this.access.disallow?.length && !!id && !allowed.has(id);
    const fallback = this.permissions.get("approval-required") ?? this.access.defaultMode ?? "default";
    const reset = this.current.permissionMode || this.current.planMode;
    if (!selected && !planMode && !reset && !(planMode === false && this.modeId === "plan") && !disallowed(this.modeId)) return;
    const restored = (planMode === false && this.originalMode === "plan") || disallowed(this.originalMode) ? fallback : this.originalMode;
    const modeId = planMode ? "plan" : this.access.notify ? "default" : selected ?? restored;
    if (!modeId) fail("InvalidSessionConfig", "ACP did not report its default mode");
    const sessionId = this.sessionId;
    try {
      const mode = this.category("mode");
      if (mode && !this.access.notify) await this.select(mode, modeId);
      else if (modeId !== this.modeId) {
        const reply = await this.rpc.request("session/set_mode", { sessionId, modeId });
        if (reply.currentModeId && reply.currentModeId !== modeId) throw new Error("Unexpected ACP mode");
        this.update({ currentModeId: modeId });
      }
      if (this.access.notify) {
        const access = planMode || !permissionMode ? "approval-required" : permissionMode;
        this.access.notify.set(this.rpc, sessionId, access);
        this.notifiedPermission = access;
      }
    } catch {
      this.unsupported(planMode ? undefined : permissionMode ?? this.current.permissionMode);
    }
  }

  async apply(config: SessionConfig, signal: AbortSignal) {
    signal.throwIfAborted();
    // 多次 RPC 才能应用一份配置。若只改成了模型就失败，下一轮也要把改过的字段恢复到已提交的值。
    this.current = { ...this.current, ...config, options: { ...this.current.options, ...config.options } };
    const modelId = config.modelId ?? (this.current.modelId ? this.originalModel : undefined);
    try {
      if (modelId && modelId !== this.modelId) {
        const option = this.category("model");
        if (option) await this.select(option, modelId);
        else {
          await this.rpc.request("session/set_model", { sessionId: this.sessionId, modelId });
          this.legacyModels.currentModelId = modelId;
        }
      }
      const defaults = this.modelDefaults();
      for (const id of Object.keys(this.current.options ?? {})) {
        const option = this.options.get(id);
        const value = config.options?.[id] ?? defaults.get(id);
        if (!option && !Object.hasOwn(config.options ?? {}, id)) continue;
        if (!option || value === undefined) throw new Error(`Unsupported ACP option ${id}`);
        await this.select(option, value);
      }
    } catch (error) {
      fail("InvalidSessionConfig", (error as Error).message);
    }
    signal.throwIfAborted();
    await this.mode(config);
    this.current = config;
  }
}
