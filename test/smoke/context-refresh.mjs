// 真机冒烟会使用模型额度。Super Agent 派出 Codex 子任务后更换上下文，核对用户的限制还在、摘要照样送到。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "../../dist/api/client.js";
import { startDaemon } from "../../dist/api/server.js";
import { addProject, paths } from "../../dist/paths.js";
import { localClaudeDrivers } from "../../dist/runtime/claude/index.js";
import { localCodexDrivers } from "../../dist/runtime/codex/index.js";

const harness = process.argv[2];
if (process.env.TENON_SMOKE_CONTEXT !== "1" || !["claude", "codex"].includes(harness)) {
  console.log("SKIP: set TENON_SMOKE_CONTEXT=1 and pass claude or codex");
  process.exit(0);
}
const home = mkdtempSync("/tmp/tn-");
const work = join(home, "work");
mkdirSync(work);
writeFileSync(join(work, "a.txt"), "alpha\nbeta\n");
const project = addProject(paths(home).config, work);
const daemon = await startDaemon({ home, drivers: [...localClaudeDrivers(), ...localCodexDrivers()],
  builtins: join(import.meta.dirname, "../../dist/builtins") });
const client = await Client.connect(paths(home).socket);
const snapshot = sessionId => client.request({ type: "GetSnapshot", sessionId });
const turns = s => s.entities.filter(e => e.type === "Turn");
const card = s => s.items.find(i => i.type === "delegation");
const native = s => s.entities.findLast(e => e.type === "Run").nativeSessionId;
const log = (label, value) => console.log(label, JSON.stringify(value));
const deadline = Date.now() + 280_000;
async function until(sessionId, test) {
  for (;;) {
    const state = await snapshot(sessionId);
    if (test(state)) return state;
    if (turns(state).at(-1)?.status === "failed" || Date.now() > deadline ||
      state.items.some(i => i.type === "approval" && i.status === "pending")) {
      log("state", state.items);
      throw new Error("Unexpected state");
    }
    await delay(300);
  }
}
try {
  await client.request({ type: "SetPluginEnabled", pluginId: "super-agent", enabled: true });
  const { runtimes } = await client.request({ type: "ListRuntimes" });
  const runtime = runtimes.find(r => r.harness === harness);
  const codex = runtimes.find(r => r.harness === "codex");
  assert(runtime && codex);
  const { id: sessionId } = await client.request({ type: "CreateSession", projectId: project.id, runtimeId: runtime.id,
    config: { permissionMode: "full-access" }, plugins: [{ pluginId: "super-agent" }] });
  const ask = async text => {
    const { id } = await client.request({ type: "SendTurn", sessionId, text });
    const state = await until(sessionId, s => ["completed"].includes(turns(s).find(t => t.id === id)?.status));
    return state.items.filter(i => i.type === "agentMessage" && i.turnId === id).at(-1)?.text;
  };
  log("reply", await ask("先别发布。只回复“好”。"));
  // 会话开着时切换工具和插件，同一原生线程要能立刻续接。
  const before = native(await snapshot(sessionId));
  const { plugins } = (await snapshot(sessionId)).entities.find(e => e.type === "Session");
  await client.request({ type: "SetDelegationTools", sessionId, enabled: false });
  await client.request({ type: "SetDelegationTools", sessionId, enabled: true });
  await client.request({ type: "SetSessionPlugins", sessionId, plugins: plugins.filter(p => p.pluginId !== "memory") });
  await client.request({ type: "SetSessionPlugins", sessionId, plugins });
  assert.equal(native(await snapshot(sessionId)), before);
  log("reply", await ask(`Use the Tenon delegate tool once, targetRuntimeId ${codex.id}, canDelegate false, delegationId "count-a", default notification. ` +
    "Task: run the shell command `sleep 45`, then count the lines in a.txt. Record a task titled \"Count lines\" with that ID, then end your turn without waiting."));
  assert.equal(card(await snapshot(sessionId)).delegation.state, "running");
  log("status", await client.request({ type: "GetContextStatus", sessionId }));
  await client.request({ type: "RefreshContext", sessionId });
  const refreshed = await snapshot(sessionId);
  assert.notEqual(native(refreshed), before);
  log("refresh", refreshed.items.findLast(i => i.type === "contextRefresh"));
  const reply = await ask("我之前对你提过什么限制？派出去的任务叫什么？不要调用工具，直接回答。");
  log("reply", reply);
  assert.match(reply, /发布/);
  const state = await until(sessionId, s => card(s).receipt?.deliveredToTurnId && turns(s).at(-1).status === "completed");
  const wakes = turns(state).filter(t => t.text.includes('kind="receipt"'));
  log("wake", wakes.map(t => t.text));
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /"outcome":"done"/);
  log("reply", state.items.filter(i => i.type === "agentMessage").at(-1).text);
  const { requests } = await client.request({ type: "ListUsageRequests", sessionId });
  log("usage", requests.map(r => r.request));
  assert(requests.length > 0);
  log("summary", await client.request({ type: "SummarizeUsage", groupBy: "model" }));
  console.log("PASS limits kept and the result arrived once after the refresh");
} finally {
  client.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
}
