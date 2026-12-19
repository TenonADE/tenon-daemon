// 能力检查参考 Paseo provider.ts。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import { decodeEntity, type Capability, type Runtime } from "@tenonade/protocol";
import { fail, RequestError } from "../core/errors.js";
import type { RuntimeDriver, RuntimeSession } from "./driver.js";

export class RuntimeRegistry {
  private readonly entries = new Map<string, { runtime: Runtime; driver: RuntimeDriver }>();

  constructor(private readonly deviceId: string) {}

  register(driver: RuntimeDriver): Runtime {
    const { deviceId } = this;
    const { harness, accountId, capabilities } = driver;
    const id = [deviceId, harness, accountId].map(encodeURIComponent).join(":");
    if (this.entries.has(id)) throw new Error(`Duplicate runtime: ${id}`);
    if (capabilities.resume && !driver.resumeSession) throw new Error("Missing resumeSession");
    const runtime = decodeEntity({ type: "Runtime", id, deviceId, harness, accountId, capabilities });
    if (runtime?.type !== "Runtime") throw new Error("Invalid runtime");
    this.entries.set(id, { runtime, driver });
    return runtime;
  }

  list(): Runtime[] {
    return Array.from(this.entries.values(), ({ runtime }) => runtime);
  }

  get(id: string) {
    return this.entries.get(id) ?? fail("RuntimeNotFound", `Unknown runtime: ${id}`);
  }
}

export function requireCapability(runtime: Runtime, capability: Capability, session?: RuntimeSession) {
  if (!runtime.capabilities[capability] || session?.capabilities?.[capability] === false ||
      (capability === "steer" && !session?.steerTurn)) {
    throw new RequestError({ type: "UnsupportedCapability", runtimeId: runtime.id, capability });
  }
}
