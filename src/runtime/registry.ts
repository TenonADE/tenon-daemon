// 能力检查参考 Paseo provider.ts。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import { setImmediate } from "node:timers/promises";
import {
  decodeEntity, sessionConfigError, type Capability, type Runtime, type SessionConfig,
} from "@tenonade/protocol";
import { fail, RequestError } from "../core/errors.js";
import { cliVersion } from "./discovery.js";
import type { RuntimeDriver, RuntimeSession } from "./driver.js";

interface Entry {
  runtime: Runtime;
  driver: RuntimeDriver;
  discovery?: Promise<Runtime>;
  accountKey?: string;
}

export class RuntimeRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(runtime: Runtime) => void>();
  private readonly shutdown = new AbortController();

  constructor(private readonly deviceId: string) {}

  register(driver: RuntimeDriver): Runtime {
    const { deviceId } = this;
    const { harness, accountId, capabilities } = driver;
    const id = [deviceId, harness, accountId].map(encodeURIComponent).join(":");
    if (this.entries.has(id)) throw new Error(`Duplicate runtime: ${id}`);
    if (capabilities.resume && !driver.resumeSession) throw new Error("Missing resumeSession");
    const runtime = decodeEntity({ type: "Runtime", id, deviceId, harness, accountId, capabilities, models: [],
      discoveryStatus: driver.cli && !driver.cli() ? "not-installed" : driver.discover ? "discovering" : "ready" });
    if (runtime?.type !== "Runtime") throw new Error("Invalid runtime");
    this.entries.set(id, { runtime, driver });
    return runtime;
  }

  list() {
    return Array.from(this.entries.values(), ({ runtime, discovery }) => {
      if (runtime.discoveryStatus === "discovering" && !discovery) void this.discover(runtime.id);
      return { ...runtime };
    });
  }

  subscribe(listener: (runtime: Runtime) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close() {
    this.shutdown.abort();
    await Promise.all(Array.from(this.entries.values(), entry => entry.discovery));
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
      const { status, models, capabilities, accountKey } = result;
      const binary = driver.cli?.();
      const version = result.cliVersion ?? (binary && status !== "not-installed" ? await cliVersion(binary, signal) : undefined);
      const changed = entry.accountKey !== accountKey;
      const next = decodeEntity({ ...runtime, discoveryStatus: status ?? "ready", models: status ? [] : models,
        cliVersion: status === "not-installed" ? undefined : version,
        quota: status || changed ? undefined : runtime.quota,
        capabilities: { ...driver.capabilities, ...capabilities } });
      if (next?.type !== "Runtime") throw new Error("Invalid runtime catalog");
      entry.accountKey = accountKey;
      Object.assign(runtime, next);
      if (next.cliVersion === undefined) delete runtime.cliVersion;
      if (next.quota === undefined) delete runtime.quota;
    } catch (error) {
      const binary = driver.cli?.();
      if (binary && !signal.aborted) {
        const version = await cliVersion(binary, signal).catch(() => undefined);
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

  get(id: string) {
    return this.entries.get(id) ?? fail("RuntimeNotFound", `Unknown runtime: ${id}`);
  }
}

export function requireConfig(runtime: Runtime, config: SessionConfig, session?: RuntimeSession) {
  if (!session) {
    if (runtime.discoveryStatus === "not-installed") fail("RuntimeNotInstalled", "Runtime CLI is not installed");
    if (runtime.discoveryStatus === "not-logged-in") fail("RuntimeNotLoggedIn", "Runtime authentication required");
    if (runtime.discoveryStatus === "failed") fail("RuntimeDiscoveryFailed", runtime.discoveryError!);
  }
  const error = sessionConfigError(runtime, config);
  if (error) throw new RequestError(error);
  if (session?.capabilities || session?.models) {
    const unsupported = sessionConfigError({ ...runtime, models: session.models ?? runtime.models, capabilities: {
      ...runtime.capabilities, ...session.capabilities,
    } }, config);
    if (unsupported) throw new RequestError(unsupported);
  }
}

export function requireCapability(runtime: Runtime, capability: Capability, session?: RuntimeSession) {
  if (!runtime.capabilities[capability] || session?.capabilities?.[capability] === false ||
      (capability === "steer" && !session?.steerTurn)) {
    throw new RequestError({ type: "UnsupportedCapability", runtimeId: runtime.id, capability });
  }
}
