// 单独运行，需先 pnpm build。仅这条冒烟命令获得了测试授权。
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "../../dist/api/client.js";
import { startDaemon } from "../../dist/api/server.js";
import { paths } from "../../dist/paths.js";
import { createCodexDriver } from "../../dist/runtime/codex/index.js";
import { frames } from "../fixtures/ndjson.mjs";
import { waitForRuntime } from "./runtime.mjs";

if (process.env.TENON_SMOKE_CODEX !== "1") {
  console.log("SKIP: set TENON_SMOKE_CODEX=1");
  process.exit(0);
}

const execute = promisify(execFile);
try {
  await execute("codex", ["login", "status"], { timeout: 10_000 });
} catch (error) {
  if (!/not logged in/i.test(error.stderr + error.stdout)) throw error;
  console.log("SKIP: codex is not logged in");
  process.exit(0);
}

const home = mkdtempSync(join(process.cwd(), "..", ".smoke-"));
const project = join(home, "project");
const marker = "tenon-smoke-ok";
const env = { ...process.env, TENON_HOME: home };
const cli = async (...args) => {
  const { stdout } = await execute(process.execPath, ["dist/cli.js", ...args], { env, timeout: 45_000 });
  return JSON.parse(stdout);
};

async function checkTurn(sessionId, cursor, prompt, approval) {
  const turn = await cli("send", sessionId, prompt);
  const watch = spawn(process.execPath, ["dist/cli.js", "watch", sessionId, "--cursor", String(cursor)], {
    env, stdio: ["ignore", "pipe", "inherit"], timeout: 120_000,
  });
  const seen = [];
  let approved = false;
  try {
    for await (const event of frames(watch.stdout)) {
      seen.push(event);
      if (event.type === "TurnStarted") assert.equal(event.turn.config.permissionMode, "approval-required");
      if (event.type === "ItemAdded" && event.item.type === "approval") {
        assert(approval && !approved, "Unexpected approval");
        assert.equal(event.item.turnId, turn.id);
        const [kind, command, cwd] = event.item.prompt.split("\n");
        assert.match(kind, /^(command|humanCommand)$/);
        assert.equal(cwd, "cwd: " + project);
        // 绝不把模型返回的任意命令交给 allow。
        assert.match(command, /^(?:touch tenon-smoke-ok|(?:\/opt\/homebrew)?\/bin\/(?:zsh|bash|sh) -l?c 'touch tenon-smoke-ok')$/);
        assert(!existsSync(join(project, marker)));
        assert.deepEqual(await cli("approve", event.item.id, "allowOnce"), { type: "Ok" });
        approved = true;
      }
      if (event.type !== "TurnEnded") continue;
      console.log(seen.map(item => item.type).filter((type, i, all) => type !== all[i-1]).join(" → "), event.status);
      assert.equal(event.turnId, turn.id);
      assert.equal(event.status, "completed", event.reason);
      assert.equal(approved, approval);
      if (approval) {
        const requested = seen.find(e => e.item?.type === "approval")?.item;
        assert(seen.some(e => e.item?.id === requested.id && e.item.decision === "allowOnce"));
        assert(seen.some(e => e.item?.id === requested.parentItemId && e.item.status === "completed"));
        assert(existsSync(join(project, marker)));
        console.log("tenon approve allowOnce → touch confirmed");
      } else {
        assert(seen.some(item => item.type === "ItemDelta" && item.field === "text" && item.delta));
        assert(seen.some(item => item.item?.type === "agentMessage" && item.item.status === "completed" && /ok/i.test(item.item.text)));
      }
      assert(seen.some(e => e.type === "UsageUpdated" && e.contextLimitTokens > 0 && e.contextUsedTokens > 0));
      const started = seen.find(item => item.type === "RunStarted");
      assert(started?.run.nativeSessionId);
      return { cursor: event.seq, threadId: started.run.nativeSessionId };
    }
    throw new Error("CLI watch ended before TurnEnded");
  } finally {
    watch.kill();
  }
}

let daemon;
let client;
const start = () => startDaemon({ home, drivers: [
  createCodexDriver(),
] });
try {
  mkdirSync(project);
  writeFileSync(paths(home).config, JSON.stringify({ projects: [project] }));
  daemon = await start();
  client = await Client.connect(paths(home).socket);
  const runtime = await waitForRuntime(client, "codex");
  console.log("Codex models", runtime.models.length, "permission modes", runtime.capabilities.permissionModes.join(", "));
  const { id } = await cli("session", "create", "--project", project, "--runtime", runtime.id,
    "--permission-mode", "approval-required");
  const first = await checkTurn(id, 0, "只回复 ok，不要调用工具。", false);
  client.close();
  await daemon.close();
  daemon = await start();
  const next = await checkTurn(id, first.cursor,
    "在当前目录用 shell 只执行一次命令 touch tenon-smoke-ok。请请求人工审批，执行成功后只回复 ok。", true);
  assert.equal(next.threadId, first.threadId);
  console.log("thread/resume confirmed after daemon restart");
} finally {
  client?.close();
  await daemon?.close();
  rmSync(home, { recursive: true, force: true });
}
