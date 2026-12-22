// 真机冒烟会使用模型额度。Claude 作为 Super Agent 派两个 Codex 子任务，核对两份摘要都送达。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "../../dist/api/client.js";
import { startDaemon } from "../../dist/api/server.js";
import { addProject, paths } from "../../dist/paths.js";
import { localClaudeDrivers } from "../../dist/runtime/claude/index.js";
import { localCodexDrivers } from "../../dist/runtime/codex/index.js";

if (process.env.TENON_SMOKE_RESULT !== "1") {
  console.log("SKIP: set TENON_SMOKE_RESULT=1");
  process.exit(0);
}
const home = mkdtempSync("/tmp/tn-");
const work = join(home, "work");
mkdirSync(work);
writeFileSync(join(work, "a.txt"), "alpha\nbeta\n");
writeFileSync(join(work, "b.txt"), "one\ntwo\nthree\n");
const project = addProject(paths(home).config, work);
const daemon = await startDaemon({ home, drivers: [...localClaudeDrivers(), ...localCodexDrivers()],
  builtins: join(import.meta.dirname, "../../dist/builtins") });
const client = await Client.connect(paths(home).socket);
const snapshot = sessionId => client.request({ type: "GetSnapshot", sessionId });
const turns = s => s.entities.filter(e => e.type === "Turn");
const cards = s => s.items.filter(i => i.type === "delegation");
const log = (label, value) => console.log(label, JSON.stringify(value));
const tools = s => s.items.filter(i => i.type === "tool").map(i => [i.title, i.status]);
try {
  await client.request({ type: "SetPluginEnabled", pluginId: "super-agent", enabled: true });
  const { runtimes } = await client.request({ type: "ListRuntimes" });
  const claude = runtimes.find(r => r.harness === "claude");
  const codex = runtimes.find(r => r.harness === "codex");
  assert(claude && codex);
  const root = await client.request({ type: "CreateSession", projectId: project.id, runtimeId: claude.id,
    config: { permissionMode: "full-access" }, plugins: [{ pluginId: "super-agent" }] });
  await client.request({ type: "SendTurn", sessionId: root.id, text:
    `Use the Tenon delegate tool twice, targetRuntimeId ${codex.id}, canDelegate false, delegationId "count-a" and "count-b", default notification. ` +
    "Task for count-a: count the lines in a.txt. Task for count-b: count the lines in b.txt. Record one task with both IDs, then end your turn. " +
    "Do not count anything yourself. After both results arrived, reply with exactly: TOTAL=<sum>." });
  const deadline = Date.now() + 170_000;
  let state;
  do {
    await delay(500);
    state = await snapshot(root.id);
    const approval = state.items.find(i => i.type === "approval" && i.status === "pending");
    if (approval || turns(state).at(-1)?.status === "failed") {
      log("root", { turns: turns(state), tools: tools(state) });
      throw new Error("Unexpected root state");
    }
    if (Date.now() > deadline) {
      log("root", { cards: cards(state), tools: tools(state) });
      for (const card of cards(state)) if (card.delegation.childSessionId) log("child", (await snapshot(card.delegation.childSessionId)).items);
      throw new Error("Timed out");
    }
  } while (cards(state).length < 2 || cards(state).some(c => !c.receipt?.deliveredToTurnId) || turns(state).at(-1).status === "running");
  for (const card of cards(state)) {
    const child = await snapshot(card.delegation.childSessionId);
    log("child", { id: card.delegation.id, state: card.delegation.state, receipt: card.receipt, turns: turns(child).length, tools: tools(child) });
    assert.equal(card.receipt.revision, 1);
    assert.equal(card.receipt.summary.submitted, true);
  }
  // 唤醒轮次的文本就是进入 Super Agent 上下文的全部内容。
  const wakes = turns(state).filter(t => t.text.includes('kind="receipt"'));
  log("wakes", wakes.map(t => t.text));
  assert.equal(wakes.length, 2);
  for (const wake of wakes) assert.match(wake.text, /"outcome":"done"/);
  const reply = state.items.filter(i => i.type === "agentMessage").at(-1).text;
  log("reply", { reply, tools: tools(state) });
  assert.match(reply, /TOTAL=5/);
  console.log("PASS both submitted results reached the Super Agent once");
} finally {
  client.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
}
