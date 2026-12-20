// 使用隔离的原生配置目录运行。五轮真实输入覆盖两级委派、自动审批、无项目和两次原生分叉。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "../../dist/api/client.js";
import { startDaemon } from "../../dist/api/server.js";
import { addProject, paths } from "../../dist/paths.js";
import { localClaudeDrivers } from "../../dist/runtime/claude/index.js";
import { localCodexDrivers } from "../../dist/runtime/codex/index.js";

if (process.env.TENON_SMOKE_V4 !== "1") {
  console.log("SKIP: set TENON_SMOKE_V4=1");
  process.exit(0);
}
const home = mkdtempSync(join(process.cwd(), "..", ".tenon-"));
const work = join(home, "work");
mkdirSync(work);
addProject(paths(home).config, work);
const target = join(work, "approval.txt");
const daemon = await startDaemon({ home, drivers: [...localClaudeDrivers(), ...localCodexDrivers()] });
const client = await Client.connect(paths(home).socket);
const invoke = (runtime, delegationId, canDelegate, task) => "通过工具搜索找到并只调用一次 Tenon MCP delegate，参数 " +
  JSON.stringify({ targetRuntimeId: runtime.id, delegationId, canDelegate, notification: "none", task }) +
  "。禁止调用终端、其它代理或轮询，受理后只回复 SENT。";
const message = snapshot => snapshot.items.findLast(i => i.type === "agentMessage")?.text;
const delegation = snapshot => snapshot.items.find(i => i.type === "delegation")?.delegation;
async function waitFor(label, sessionId) {
  const deadline = Date.now() + 180_000;
  do {
    const snapshot = await client.request({ type: "GetSnapshot", sessionId });
    const turn = snapshot.entities.findLast(e => e.type === "Turn");
    if (turn && turn.status !== "running") {
      const tools = snapshot.items.filter(i => i.type === "tool").map(i => [i.title, i.status]);
      console.log(label, turn.status, JSON.stringify(tools), message(snapshot)?.slice(0, 100));
      assert.equal(turn.status, "completed", turn.reason);
      return { snapshot, turn };
    }
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error(label + " timeout");
}
async function fork(label, sessionId, turn, marker) {
  const at = { kind: "turn", id: turn.id };
  const copy = await client.request({ type: "ForkSession", sessionId, at, replayBudgetTokens: 1 });
  console.log(label, "fork", JSON.stringify(copy.forkedFrom));
  assert.equal(copy.forkedFrom.method, "native");
  assert.equal(copy.unattended, false);
  await client.request({ type: "SendTurn", sessionId: copy.id, text: "只回复我上一条指令开头的完整口令，禁止使用工具。" });
  const { snapshot } = await waitFor(label + " recall", copy.id);
  assert.ok(message(snapshot)?.includes(marker));
}
try {
  const { runtimes } = await client.request({ type: "ListRuntimes" });
  const [claude, codex] = await Promise.all(["claude", "codex"].map(async harness => {
    const runtimeId = runtimes.find(r => r.harness === harness).id;
    const runtime = await client.request({ type: "RefreshRuntime", runtimeId });
    console.log(harness, runtime.discoveryStatus, runtime.cliVersion);
    assert.equal(runtime.discoveryStatus, "ready");
    assert.ok(runtime.cliVersion);
    return runtime;
  }));
  const root = await client.request({ type: "CreateSession", runtimeId: claude.id, config: { permissionMode: "approval-required" } });
  await client.request({ type: "SetUnattended", sessionId: root.id, enabled: true });
  const scratch = (await client.request({ type: "ListProjects" })).projects.find(p => p.id === root.projectId);
  assert.equal(scratch.kind, "scratch");
  assert.equal(scratch.path, join(home, "scratch", root.id));
  assert.equal(statSync(scratch.path).mode & 0o777, 0o700);
  console.log("scratch", scratch.path, "0700");
  const first = "JADE-" + randomUUID().slice(0, 8);
  const second = "IRIS-" + randomUUID().slice(0, 8);
  const task = "口令 " + second + "。" + invoke(claude, "two", false, "只回复 OK，不使用工具。");
  await client.request({ type: "SendTurn", sessionId: root.id, text: "口令 " + first +
    "。先只用一次 Write 工具向 " + target + " 写入 ok。再" + invoke(codex, "one", true, task) });
  const parent = await waitFor("Claude", root.id);
  const approval = parent.snapshot.items.find(i => i.type === "approval" && i.decidedBy === "unattended");
  assert.equal(approval?.decision, "allowOnce");
  console.log("approval", root.config.permissionMode, approval.decision, approval.decidedBy);
  assert.equal(readFileSync(target, "utf8").trim(), "ok");
  const child = delegation(parent.snapshot);
  assert.equal(child?.canDelegate, true);
  const worker = await waitFor("Codex", child.childSessionId);
  const leaf = delegation(worker.snapshot);
  assert.equal(leaf?.canDelegate, false);
  await waitFor("Claude leaf", leaf.childSessionId);
  await assert.rejects(client.request({ type: "Delegate", sessionId: leaf.childSessionId, targetRuntimeId: codex.id,
    delegationId: "three", task: "unreachable", canDelegate: false }), error => error.detail?.code === "DelegationNotAllowed");
  console.log("Claude -> Codex(true) -> Claude(false) -> DelegationNotAllowed");
  await fork("Claude", root.id, parent.turn, first);
  await fork("Codex", child.childSessionId, worker.turn, second);
  const list = await client.request({ type: "ListRuntimes" });
  for (const r of list.runtimes) console.log(r.harness, "response quota", JSON.stringify(r.quota?.windows ?? []));
  console.log("PASS v4");
} finally {
  client.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
}
