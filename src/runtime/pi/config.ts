import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RuntimeModel, SessionConfig } from "@tenonade/protocol";
import { fail, RequestError } from "../../core/errors.js";
import { object, string, type Fields, type Stdio } from "../stdio.js";

export const agentDir = () => process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

/** 用户在 Pi 设置里写的代理。环境变量会盖过它。 */
export function httpProxy() {
  try {
    return string(JSON.parse(readFileSync(join(agentDir(), "settings.json"), "utf8")).httpProxy)?.trim();
  } catch { /* 没有设置文件或读不懂 */ }
}

export function modelId(model: Fields) {
  if (string(model.provider) && string(model.id)) return `${model.provider}/${model.id}`;
}

// Pi 1.10 的 null 表示明确禁用。xhigh / max 仅在模型给出相应映射时可用。
function levels(model: Fields) {
  const mapping = object(model.thinkingLevelMap);
  return model.reasoning ? ["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter(level =>
    mapping[level] !== null && (level !== "xhigh" && level !== "max" || mapping[level] !== undefined)) : [];
}

/** thinking 是新会话实际会用的强度，设了模型以外的强度时由 Pi 就近调整。 */
export function catalog(response: Fields, thinking?: unknown): RuntimeModel[] {
  const models = new Map<string, RuntimeModel>();
  if (!Array.isArray(response.models)) throw new Error("Invalid Pi get_available_models response");
  for (const model of response.models) {
    const id = modelId(model);
    if (!id) throw new Error("Missing Pi model provider or ID");
    const [first, ...rest] = levels(model).map(id => ({ id, label: id }));
    const defaultValue = [first, ...rest].find(level => level?.id === thinking)?.id;
    models.set(id, { id, label: string(model.name) ?? id, optionDescriptors: first ? [
      { type: "select", id: "thinking", label: "Reasoning effort", options: [first, ...rest], ...(defaultValue && { defaultValue }) },
    ] : [] });
  }
  return [...models.values()];
}

export class PiConfig {
  private state: Fields;
  private previous: SessionConfig = {};

  constructor(private rpc: Stdio, private runtimeId: string, private original: Fields) {
    this.state = original;
  }

  get limit() {
    const window = object(this.state.model).contextWindow;
    return typeof window === "number" ? window : undefined;
  }

  get modelId() { return modelId(object(this.state.model)); }

  async apply(config: SessionConfig, signal: AbortSignal) {
    signal.throwIfAborted();
    const { permissionMode, planMode } = config;
    if (permissionMode && permissionMode !== "full-access") throw new RequestError({
      type: "UnsupportedCapability", runtimeId: this.runtimeId, capability: "permissionModes", permissionMode,
    });
    if (planMode) throw new RequestError({ type: "UnsupportedCapability", runtimeId: this.runtimeId, capability: "planMode" });
    const current = modelId(object(this.state.model));
    const target = config.modelId ?? (this.previous.modelId ? modelId(object(this.original.model)) : undefined);
    const thinking = config.options?.thinking ?? (this.previous.options?.thinking ? this.original.thinkingLevel : undefined);
    if (!target && !thinking) return;
    // 原生端可能先切换模型再拒绝强度。保留待恢复的选择，下一次提交前按实际状态重新核对。
    this.previous = { ...this.previous, ...config, options: { ...this.previous.options, ...config.options } };
    try {
      if (target && current !== target) {
        const slash = target.indexOf("/");
        await this.rpc.request("set_model", { provider: target.slice(0, slash), modelId: target.slice(slash + 1) });
        this.state = await this.rpc.request("get_state");
        if (modelId(object(this.state.model)) !== target) throw new Error("Pi did not select the requested model");
      }
      if (thinking && thinking !== this.state.thinkingLevel) {
        await this.rpc.request("set_thinking_level", { level: thinking });
        this.state = await this.rpc.request("get_state");
        if (this.state.thinkingLevel !== thinking) throw new Error("Pi did not select the requested thinking level");
      }
      signal.throwIfAborted();
    } catch (error) {
      signal.throwIfAborted();
      fail("InvalidSessionConfig", (error as Error).message);
    }
    this.previous = config;
  }
}
