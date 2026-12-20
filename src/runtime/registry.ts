// 能力检查参考 Paseo provider.ts。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import { setImmediate } from "node:timers/promises";
import {
  decodeEntity, sessionConfigError, type Capability, type Runtime, type SessionConfig,
} from "@tenonade/protocol";
import { fail, RequestError } from "../core/errors.js";
import type { RuntimeDriver, RuntimeSession } from "./driver.js";

interface Entry {
  runtime: Runtime;
  driver: RuntimeDriver;
  discovery?: Promise<Runtime>;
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
      discoveryStatus: driver.discover ? "discovering" : "ready" });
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

  async discover(id: string): Promise<Runtime> {
    const entry = this.get(id);
    if (entry.runtime.discoveryStatus === "ready") return entry.runtime;
    return entry.discovery ??= this.probe(entry);
  }

  private async probe(entry: Entry) {
    const { driver, runtime } = entry;
    if (runtime.discoveryStatus === "failed") {
      delete runtime.discoveryError;
      runtime.discoveryStatus = "discovering";
      for (const notify of this.listeners) notify(runtime);
    }
    // 先交付目录快照，再启动子进程。同步抛错和异步失败走同一条路径。
    await setImmediate();
    const { signal } = this.shutdown;
    if (signal.aborted) return runtime;
    try {
      const { models, capabilities } = await driver.discover!(signal);
      const value = decodeEntity({ ...runtime, discoveryStatus: "ready", models,
        capabilities: { ...runtime.capabilities, ...capabilities } });
      if (value?.type !== "Runtime") throw new Error("Invalid runtime catalog");
      Object.assign(runtime, value);
    } catch (error) {
      runtime.discoveryStatus = "failed";
      const message = error instanceof Error ? error.message.split(/[\r\n]/, 1)[0]?.trim() : "";
      runtime.discoveryError = message?.slice(0, 160) || "Runtime discovery failed";
    }
    entry.discovery = undefined;
    for (const notify of this.listeners) notify(runtime);
    return runtime;
  }

  get(id: string) {
    return this.entries.get(id) ?? fail("RuntimeNotFound", `Unknown runtime: ${id}`);
  }
}

export function requireConfig(runtime: Runtime, config: SessionConfig, session?: RuntimeSession) {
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
