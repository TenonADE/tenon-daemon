import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { frames } from "../fixtures/ndjson.mjs";
import { test } from "node:test";
import { promisify } from "node:util";

test("Claude CLI 流式对话、原生续接与一次性审批", {
  skip: process.env.TENON_SMOKE_CLAUDE !== "1",
}, async t => {
  const auth = spawnSync("claude", ["auth", "status", "--json"], { encoding: "utf8", timeout: 15_000 });
  if (auth.error) throw auth.error;
  if (JSON.parse(auth.stdout).loggedIn === false) return t.skip("Claude is not logged in");
  assert.equal(auth.status, 0);

  const { Client } = await import("../../dist/api/client.js");
  const home = mkdtempSync(join(process.cwd(), "..", ".tenon-"));
  const project = join(home, "work");
  // 在项目外的本次临时目录写入，避免 Claude 把项目内操作视为已授权。
  const target = join(home, "proof.txt");
  const env = { ...process.env, TENON_HOME: home };
  const cli = join(process.cwd(), "dist/cli.js");
  async function tenon(...args) {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 100_000 });
    return JSON.parse(stdout);
  }

  let running = false;
  t.after(async () => {
    if (running) await tenon("daemon", "stop");
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(project);
  writeFileSync(join(home, "config.json"), JSON.stringify({ projects: [{ id: "work", path: project }] }));
  await tenon("daemon", "start", "--detach");
  running = true;
  const client = await Client.connect(join(home, "run", "daemon.sock"));
  const { runtimes } = await client.request({ type: "ListRuntimes" }).finally(() => client.close());
  const runtime = runtimes.find(item => item.harness === "claude" && item.accountId === "default");
  assert.ok(runtime, "Missing Claude runtime");
  t.diagnostic(`Claude models ${runtime.models.length}, permission modes ${runtime.capabilities.permissionModes.join(", ")}`);
  const session = await tenon("session", "create", "--project", "work", "--runtime", runtime.id, "--permission-mode", "approval-required");
  assert.equal(session.config.permissionMode, "approval-required");

  let cursor = 0;
  async function send(text, write = false) {
    const turn = await tenon("send", session.id, text);
    const watch = spawn(process.execPath, [cli, "watch", session.id, "--cursor", String(cursor)], {
      env, stdio: ["ignore", "pipe", "inherit"], timeout: 120_000,
    });
    const events = [];
    let approval;
    try {
      for await (const event of frames(watch.stdout)) {
        events.push(event);
        cursor = event.seq;
        if (event.type === "TurnStarted") assert.deepEqual(event.turn.config, session.config);
        if (event.type === "ItemAdded" && event.item.type === "approval") {
          assert.ok(write && !approval, "Unexpected permission request");
          approval = event.item;
          const tool = events.findLast(e => e.item?.id === approval.parentItemId)?.item;
          assert.equal(tool.title, "Write");
          assert.equal(tool.rawInput.file_path, target);
          assert.equal(tool.rawInput.content.trim(), "ok");
          assert.ok(approval.options.includes("allowOnce"));
          assert.equal((await tenon("approve", approval.id, "allowOnce")).type, "Ok");
        }
        if (event.type === "TurnEnded" && event.turnId === turn.id) {
          assert.equal(event.status, "completed", event.reason);
          t.diagnostic(events.map(e => e.type === "TurnEnded" ? `TurnEnded(${e.status})` : e.type).join(" → "));
          if (write) {
            assert.ok(approval, "Claude did not ask permission for Write");
            assert.ok(events.some(e => e.type === "ItemUpdated" && e.item.id === approval.id && e.item.decision === "allowOnce"));
            assert.ok(events.some(e => e.type === "ItemUpdated" && e.item.id === approval.parentItemId && e.item.status === "completed"));
            assert.equal(readFileSync(target, "utf8").trim(), "ok");
          } else {
            const final = events.find(e => e.item?.type === "agentMessage" && e.item.status === "completed")?.item;
            assert.match(final?.text, /ok/i);
            const streamed = events.filter(e => e.type === "ItemDelta" && e.itemId === final.id);
            assert.equal(streamed.map(e => e.delta).join(""), final.text);
          }
          assert.ok(events.some(e => e.type === "UsageUpdated" && e.outputTokens > 0 && e.contextLimitTokens > 0));
          return events.find(e => e.type === "RunStarted").run.nativeSessionId;
        }
      }
      assert.fail("Timed out or disconnected before TurnEnded");
    } finally {
      watch.kill();
    }
  }

  const original = await send("只回复 ok");
  await tenon("daemon", "stop");
  running = false;
  await tenon("daemon", "start", "--detach");
  running = true;
  const resumed = await send(`只用一次 Write 工具在 ${target} 写入 ok，不加换行。不要用其他工具，完成后回复 ok。`, true);
  assert.ok(original);
  assert.equal(resumed, original);
  t.diagnostic("Native session ID preserved across daemon restart");
});
