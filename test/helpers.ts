import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command, Project, Request } from "@tenonade/protocol";
import { pino } from "pino";
import { onTestFinished } from "vitest";
import { Core } from "../src/core/core.js";
import { device } from "../src/paths.js";
import type { RuntimeDriver } from "../src/runtime/driver.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { Store } from "../src/storage/store.js";

export function tempHome() {
  const home = mkdtempSync(join(process.cwd(), ".tenon-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

export function sessionProbe(messages = true) {
  const path = tempHome();
  cpSync("test/fixtures/plugins/probe", path, { recursive: true });
  const file = join(path, "tenon-plugin.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  delete manifest.contributes.workspaceProvider;
  if (!messages) {
    delete manifest.contributes.sessionMessages;
    manifest.contributes.coordinator = true;
  }
  writeFileSync(file, JSON.stringify(manifest));
  return path;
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
  const logger = pino({ level: "silent" });
  const core = new Core(store, () => [project], registry, logger, join(project.path, "config.json"));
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
  return { core, store, registry, runtime, call, create, logger };
}

/** 去掉 Store 写入的时间，用于比较其余字段。 */
export function untimed<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (key, field) =>
    ["createdAt", "updatedAt", "startedAt", "endedAt"].includes(key) ? undefined : field));
}
