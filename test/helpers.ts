import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { Command, Project, Request } from "@tenonade/protocol";
import { pino } from "pino";
import { onTestFinished } from "vitest";
import { Core } from "../src/core/core.js";
import { device } from "../src/paths.js";
import type { RuntimeDriver } from "../src/runtime/driver.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { Store } from "../src/storage/store.js";

// macOS 上通配地址和 127.0.0.1 可以共用端口，按测试客户端实际拨号的地址选端口。
export async function freeLoopbackPort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  probe.close();
  await once(probe, "close");
  if (!address || typeof address === "string") throw new Error("Missing port");
  return address.port;
}

export function tempHome() {
  const home = mkdtempSync(join(process.cwd(), ".tenon-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

export function testProject(path = tempHome()): Project {
  return { type: "Project", id: "work", deviceId: device.id, name: "Work", path };
}

export function request(command: Command, requestId: string = randomUUID()): Request {
  return { type: "Request", requestId, command };
}

export function testCore(driver: RuntimeDriver, project = testProject(), db = ":memory:") {
  const registry = new RuntimeRegistry(device.id);
  const runtime = registry.register(driver);
  const store = new Store(db);
  const core = new Core(store, () => [project], registry, pino({ level: "silent" }), join(project.path, "config.json"));
  onTestFinished(async () => {
    await core.close();
    store.close();
  });
  const call = (command: Command, id?: string) =>
    core.request(request(command, id), new AbortController().signal);
  async function create() {
    const session = await call({ type: "CreateSession", delegationTools: false, runtimeId: runtime.id, projectId: project.id });
    if (session.type !== "Session") throw new Error("Expected session");
    return session;
  }
  return { core, store, registry, runtime, call, create };
}
