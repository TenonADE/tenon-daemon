import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command, Project, Request } from "@tenonade/protocol";
import { pino } from "pino";
import { onTestFinished } from "vitest";
import { Core } from "../src/core/core.js";
import type { RuntimeDriver } from "../src/runtime/driver.js";
import { baseInstructions } from "../src/paths.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { Store } from "../src/storage/store.js";

export function tempHome() {
  const home = mkdtempSync(join(process.cwd(), ".tenon-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

export function logRecords(home: string, kind: "daily" | "test") {
  const dir = join(home, "logs");
  return readdirSync(dir).filter(name => name.startsWith(kind + "-") && name.endsWith(".jsonl"))
    .flatMap(name => readFileSync(join(dir, name), "utf8").trim().split("\n").map(line => JSON.parse(line)));
}

export function sessionProbe(messages = true, id = "probe", contributes: object = {}) {
  const path = tempHome();
  cpSync("test/fixtures/plugins/probe", path, { recursive: true });
  const file = join(path, "tenon-plugin.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.id = id;
  Object.assign(manifest.contributes, contributes);
  delete manifest.contributes.workspaceProvider;
  if (!messages) {
    delete manifest.contributes.sessionMessages;
    manifest.contributes.coordinator = true;
  }
  writeFileSync(file, JSON.stringify(manifest));
  return path;
}

/** 只保留协调和消息权限的总管插件。 */
export function bossPlugin() {
  const path = tempHome();
  cpSync("test/fixtures/plugins/probe", path, { recursive: true });
  const file = join(path, "tenon-plugin.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const { actions } = manifest.contributes;
  writeFileSync(file, JSON.stringify({ ...manifest, id: "boss", contributes: { coordinator: true, sessionMessages: true, actions } }));
  return path;
}

export function testProject(path = tempHome()): Project {
  return { type: "Project", id: "work", deviceId: "test", name: "Work", path };
}

export function request(command: Command, requestId: string = randomUUID()): Request {
  return { type: "Request", requestId, command };
}

// 默认关闭基础说明，让驱动和内核用例只看自己的输入。送达由 instructions.test.ts 覆盖。
export function testCore(driver: RuntimeDriver, project = testProject(), db = ":memory:", base = false) {
  const config = join(project.path, "config.json");
  baseInstructions(config, base);
  const registry = new RuntimeRegistry(project.deviceId);
  const runtime = registry.register(driver);
  const store = new Store(db);
  const logger = pino({ level: "silent" });
  const core = new Core(store, () => [project], registry, logger, config);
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
