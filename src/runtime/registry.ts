// 能力检查参考 Paseo provider.ts。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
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

  constructor(private readonly deviceId: string) {}

  register(driver: RuntimeDriver): Runtime {
    const { deviceId } = this;
    const { harness, accountId, capabilities } = driver;
    const id = [deviceId, harness, accountId].map(encodeURIComponent).join(":");
    if (this.entries.has(id)) throw new Error(`Duplicate runtime: ${id}`);
    if (capabilities.resume && !driver.resumeSession) throw new Error("Missing resumeSession");
    const runtime = decodeEntity({ type: "Runtime", id, deviceId, harness, accountId, capabilities, models: [] });
    if (runtime?.type !== "Runtime") throw new Error("Invalid runtime");
    this.entries.set(id, { runtime, driver });
    return runtime;
  }

  list() {
    return Promise.all(Array.from(this.entries.keys(), id => this.discover(id)));
  }

  async discover(id: string): Promise<Runtime> {
    const entry = this.get(id);
    const { driver, runtime } = entry;
    if (!driver.discover) return runtime;
    return entry.discovery ??= driver.discover().then(({ models, capabilities }) => {
      const value = decodeEntity({ ...runtime, models, capabilities: { ...runtime.capabilities, ...capabilities } });
      if (value?.type !== "Runtime") throw new Error("Invalid runtime catalog");
      Object.assign(runtime, value);
      return runtime;
    }).catch(() => {
      entry.discovery = undefined;
      return runtime;
    });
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
