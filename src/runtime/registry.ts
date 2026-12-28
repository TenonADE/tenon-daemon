// 能力检查参考 Paseo provider.ts。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import { setImmediate } from "node:timers/promises";
import {
  decodeEntity, sessionConfigError, type Capability, type QuotaWindow, type Runtime, type SessionConfig,
} from "@tenonade/protocol";
import { fail, RequestError } from "../core/errors.js";
import type { Store } from "../storage/store.js";
import { untilAbort } from "./stdio.js";
import { checkUpdate, installation, updateCli } from "./maintenance.js";
import { cliVersion } from "./discovery.js";
import type { RuntimeDriver, RuntimeSession } from "./driver.js";

interface Entry {
  runtime: Runtime;
  driver: RuntimeDriver;
  discovery?: Promise<Runtime>;
  accountKey?: string;
  accountRevision: number;
  query?: Promise<Runtime>;
}

function currentQuota(quota: Runtime["quota"]) {
  if (!quota) return;
  const now = Date.now();
  const windows = quota.windows.filter(w => w.resetsAt === undefined || w.resetsAt > now);
  if (windows.length === quota.windows.length) return quota;
  return windows.length ? { windows } : undefined;
}

export class RuntimeRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(runtime: Runtime) => void>();
  private readonly busy = new Set<string>();
  private readonly manual = new Set<string>();
  private readonly shutdown = new AbortController();

  constructor(readonly deviceId: string, private readonly store?: Store, private readonly favorites: Record<string, string[]> = {}) {}

  register(driver: RuntimeDriver): Runtime {
    const { deviceId } = this;
    const { harness, accountId, capabilities } = driver;
    const id = [deviceId, harness, accountId].map(encodeURIComponent).join(":");
    if (this.entries.has(id)) throw new Error(`Duplicate runtime: ${id}`);
    if (capabilities.resume && !driver.resumeSession) throw new Error("Missing resumeSession");
    const runtime = decodeEntity({ type: "Runtime", id, deviceId, harness, accountId, capabilities, models: [],
      discoveryStatus: driver.cli && !driver.cli() ? "not-installed" : driver.discover ? "discovering" : "ready" });
    if (runtime?.type !== "Runtime") throw new Error("Invalid runtime");
    if (this.favorites[id]) runtime.favoriteModelIds = this.favorites[id];
    if (!driver.discover) runtime.quota = currentQuota(this.store?.quota(id));
    this.entries.set(id, { runtime, driver, accountRevision: 0 });
    return runtime;
  }

  list() {
    return Array.from(this.entries.values(), ({ runtime, discovery }) => {
      if (runtime.discoveryStatus === "discovering" && !discovery) void this.discover(runtime.id);
      if (runtime.quota) runtime.quota = currentQuota(runtime.quota);
      return { ...runtime };
    });
  }

  // 读本地历史不需要登录或探测模型。
  importDrivers() {
    return [...this.entries.values()].filter(({ driver, runtime }) =>
      driver.listExternalSessions && driver.readExternalSession && runtime.discoveryStatus !== "not-installed");
  }

  async listForDelegation() {
    // 目录只等六秒。慢探测结束后仍要查完并保存，供下次派活使用。
    const deadline = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(6000)]);
    const jobs = this.list().map(async ({ id, capabilities, discoveryStatus }) => {
      if (!capabilities.refreshQuota && !capabilities.quotaReport ||
          discoveryStatus !== "ready" && discoveryStatus !== "discovering") return;
      // 重启后的首次探测会核对账号并恢复额度，之后再判断是否要查。
      const runtime = await this.discover(id);
      if (this.shutdown.signal.aborted || runtime.discoveryStatus !== "ready" || !runtime.capabilities.refreshQuota) return;
      const windows = runtime.quota?.windows;
      if (windows?.length && windows.every(w => Date.now() - w.updatedAt < 300_000)) return;
      await this.refreshQuota(id);
    });
    await untilAbort(Promise.allSettled(jobs), deadline).catch(() => {});
    return this.list();
  }

  subscribe(listener: (runtime: Runtime) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled([...this.entries.values()].flatMap(entry => [entry.discovery, entry.query]));
  }

  async discover(id: string, refresh = false): Promise<Runtime> {
    const entry = this.get(id);
    const { runtime, driver } = entry;
    if (entry.discovery) return entry.discovery;
    if (!driver.discover || !refresh && runtime.discoveryStatus === "ready") return runtime;
    entry.discovery = Promise.resolve().then(() => this.probe(entry));
    if (runtime.discoveryStatus !== "discovering") {
      delete runtime.discoveryError;
      runtime.discoveryStatus = "discovering";
      this.publish(runtime);
    }
    return entry.discovery;
  }

  setFavorites(id: string, modelIds: string[]) {
    const { runtime } = this.get(id);
    runtime.favoriteModelIds = modelIds;
    this.publish(runtime);
    return { ...runtime };
  }

  private publish(runtime: Runtime) {
    for (const notify of this.listeners) notify({ ...runtime });
  }

  private async probe(entry: Entry) {
    const { driver, runtime } = entry;
    // 先交付目录快照，再启动子进程。同步抛错和异步失败走同一条路径。
    await setImmediate();
    const { signal } = this.shutdown;
    if (signal.aborted) return runtime;
    try {
      const result = await driver.discover!(signal);
      const { status, models, defaultModelId, capabilities, accountKey } = result;
      const binary = driver.cli?.();
      const version = result.cliVersion ?? (binary && status !== "not-installed" ? await cliVersion(binary, runtime.harness, signal) : undefined);
      const changed = entry.accountKey !== accountKey;
      // 账号标识只在内存里使用，库里只留用于核对的摘要。
      const quota = status ? undefined : currentQuota(changed || !runtime.quota
        ? this.store?.quota(runtime.id, accountKey) : runtime.quota);
      const installed = installation(binary);
      const next = decodeEntity({ ...runtime, discoveryStatus: status ?? "ready", models: status ? [] : models,
        defaultModelId: !status && models.some(model => model.id === defaultModelId) ? defaultModelId : undefined,
        cliVersion: status === "not-installed" ? undefined : version,
        quota,
        capabilities: { ...driver.capabilities, ...capabilities,
          ...(installed && this.manual.has(installed) ? { updateCli: false } : {}) } });
      if (next?.type !== "Runtime") throw new Error("Invalid runtime catalog");
      if (changed || status) {
        entry.accountRevision++;
        if (!quota) this.store?.saveQuota(runtime.id);
      }
      entry.accountKey = accountKey;
      Object.assign(runtime, next, { quota });
      if (next.cliVersion === undefined) delete runtime.cliVersion;
      if (next.defaultModelId === undefined) delete runtime.defaultModelId;
      if (quota === undefined) delete runtime.quota;
    } catch (error) {
      const binary = driver.cli?.();
      if (binary && !signal.aborted) {
        const version = await cliVersion(binary, runtime.harness, signal).catch(() => undefined);
        if (version) runtime.cliVersion = version;
      }
      runtime.discoveryStatus = "failed";
      const message = error instanceof Error ? error.message.split(/[\r\n]/, 1)[0]?.trim() : "";
      runtime.discoveryError = [...(message || "Runtime discovery failed")].slice(0, 160).join("");
    } finally {
      entry.discovery = undefined;
    }
    if (!signal.aborted) this.publish(runtime);
    return runtime;
  }

  // 回调绑定打开 Run 时的账号，旧进程的迟到通知不能写到新账号。
  quotaReporter(id: string) {
    const entry = this.get(id);
    const { runtime, accountRevision } = entry;
    return (windows: QuotaWindow[]) => {
      if (!windows.length || !runtime.capabilities.quotaReport || entry.accountRevision !== accountRevision ||
          this.shutdown.signal.aborted || runtime.discoveryStatus === "not-logged-in" || runtime.discoveryStatus === "not-installed") return;
      const merged = new Map(runtime.quota?.windows.map(w => [w.id, w]));
      for (const w of windows) {
        if (w.source === "response" && (merged.get(w.id)?.updatedAt ?? -1) <= w.updatedAt) merged.set(w.id, w);
      }
      this.setQuota(runtime, [...merged.values()]);
    };
  }

  private setQuota(runtime: Runtime, windows: QuotaWindow[]) {
    const quota = currentQuota({ windows });
    decodeEntity({ ...runtime, quota });
    this.store?.saveQuota(runtime.id, this.get(runtime.id).accountKey, quota);
    runtime.quota = quota;
    this.publish(runtime);
  }

  async refreshQuota(id: string) {
    const entry = this.get(id);
    const { driver, runtime } = entry;
    requireCapability(runtime, "refreshQuota");
    await this.discover(id);
    requireAvailable(runtime);
    if (entry.query) return entry.query;
    const query = async () => {
      const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(15_000)]);
      const { accountRevision } = entry;
      const before = new Set(runtime.quota?.windows);
      try {
        signal.throwIfAborted();
        // 驱动即使不响应中止，也要释放共享查询，让后续刷新能重试。
        const result = await untilAbort(driver.refreshQuota!(signal), signal);
        if (accountRevision !== entry.accountRevision || result.some(w => w.source !== "query")) throw new Error();
        // 同一毫秒也可能先收到回报。逐窗口比较引用，保留查询开始后才替换或新增的值。
        const merged = new Map(result.map(w => [w.id, w]));
        if (merged.size !== result.length) throw new Error();
        for (const window of runtime.quota?.windows ?? []) {
          if (!before.has(window)) merged.set(window.id, window);
        }
        this.setQuota(runtime, [...merged.values()]);
        return runtime;
      } catch {
        fail("QuotaRefreshFailed", "Runtime quota query failed");
      }
    };
    entry.query = query().finally(() => { entry.query = undefined; });
    return entry.query;
  }

  async maintain(id: string, update: boolean, signal: AbortSignal) {
    const { driver, runtime } = this.get(id);
    requireCapability(runtime, update ? "updateCli" : "checkCliUpdate");
    const binary = driver.cli?.();
    const key = installation(binary);
    if (!binary || !key) fail(update ? "RuntimeUpdateFailed" : "RuntimeUpdateCheckFailed", "Runtime CLI not installed");
    if (this.busy.has(key) || this.busy.has(binary)) fail("RuntimeBusy", "Runtime CLI is busy");
    const affected: Entry[] = [];
    const locks = new Set([key, binary]);
    for (const entry of this.entries.values()) {
      const alias = entry.driver.cli?.();
      if (alias && installation(alias) === key) {
        affected.push(entry);
        locks.add(alias);
      }
    }
    for (const path of locks) this.busy.add(path);
    try {
      if (!update) {
        // 安装方式属于实际程序，重新探测账号不能把已确认的手动更新恢复成可执行。
        const info = await checkUpdate({ ...runtime, capabilities: driver.capabilities }, binary, signal);
        if (info.method === "manual") this.manual.add(key);
        else this.manual.delete(key);
        for (const other of affected) {
          const updateCli = info.method === "native" && !!other.driver.capabilities.updateCli;
          if (other.runtime.capabilities.updateCli === updateCli) continue;
          other.runtime.capabilities = { ...other.runtime.capabilities, updateCli };
          this.publish(other.runtime);
        }
        return info;
      }
      // 已启动的安装不随请求撤回而中止。无论结果如何，等旧探测结束后再刷新所有账号。
      try {
        await updateCli(runtime, binary, this.shutdown.signal);
      } finally {
        await Promise.all(affected.map(async entry => {
          await entry.discovery;
          if (!this.shutdown.signal.aborted) await this.discover(entry.runtime.id, true);
        }));
      }
      return runtime;
    } finally {
      for (const path of locks) this.busy.delete(path);
    }
  }

  childHistory(runtimeId: string, id: string, result: string) {
    return this.entries.get(runtimeId)?.driver.childHistory?.(id, result);
  }

  hostDriver(harness: string) {
    return Array.from(this.entries.values()).find(entry => entry.driver.harness === harness)?.driver;
  }

  get(id: string) {
    return this.entries.get(id) ?? fail("RuntimeNotFound", `Unknown runtime: ${id}`);
  }
}

export function requireAvailable(runtime: Runtime) {
  if (runtime.discoveryStatus === "not-installed") fail("RuntimeNotInstalled", "Runtime CLI is not installed");
  if (runtime.discoveryStatus === "not-logged-in") fail("RuntimeNotLoggedIn", "Runtime authentication required");
  if (runtime.discoveryStatus === "failed") fail("RuntimeDiscoveryFailed", runtime.discoveryError!);
}

export function requireConfig(runtime: Runtime, config: SessionConfig, session?: RuntimeSession) {
  if (!session) requireAvailable(runtime);
  const error = sessionConfigError(runtime, config);
  if (error) throw new RequestError(error);
  if (session?.capabilities || session?.models) {
    const unsupported = sessionConfigError({ ...runtime, models: session.models ?? runtime.models, capabilities: {
      ...runtime.capabilities, ...session.capabilities,
    } }, config);
    if (unsupported) throw new RequestError(unsupported);
  }
}

/** 搭档要写明模型，模型能选思考强度时也要写明。Agent 暂时不能用时读不到模型，只看有没有填。 */
export function requirePartnerConfig(runtime: Runtime, config: SessionConfig) {
  if (!config.modelId) fail("InvalidArguments", "A partner needs a model");
  if (runtime.discoveryStatus !== "ready") return;
  requireConfig(runtime, config);
  const effort = runtime.models.find(model => model.id === config.modelId)!.optionDescriptors
    .find(option => option.type === "select" && ["effort", "thinking", "reasoning_effort", "thought_level"].includes(option.id));
  if (effort?.type === "select" && config.options?.[effort.id] === undefined) {
    fail("InvalidArguments", `This model needs the option ${effort.id}: ${effort.options.map(option => option.id).join(", ")}`);
  }
}

export function requireCapability(runtime: Runtime, capability: Capability, session?: RuntimeSession) {
  if (!runtime.capabilities[capability] || session?.capabilities?.[capability] === false ||
      (capability === "steer" && !session?.steerTurn)) {
    throw new RequestError({ type: "UnsupportedCapability", runtimeId: runtime.id, capability });
  }
}
