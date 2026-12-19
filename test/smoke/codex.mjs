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

const home = mkdtempSync(join(process.cwd(), ".smoke-"));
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
      if (event.type === "ApprovalRequested") {
        assert(approval && !approved, "Unexpected approval");
        assert.equal(event.turnId, turn.id);
        const [kind, command, cwd] = event.prompt.split("\n");
        assert.match(kind, /^(command|humanCommand)$/);
        assert.equal(cwd, "cwd: " + project);
        // 绝不把模型返回的任意命令交给 allow。
        assert.match(command, /^(?:touch tenon-smoke-ok|(?:\/opt\/homebrew)?\/bin\/(?:zsh|bash|sh) -l?c 'touch tenon-smoke-ok')$/);
        assert(!existsSync(join(project, marker)));
        assert.deepEqual(await cli("approve", event.approvalId, "allow"), { type: "Ok" });
        approved = true;
      }
      if (event.type !== "TurnEnded") continue;
      console.log(seen.map(item => item.type).filter((type, i, all) => type !== all[i-1]).join(" → "), event.status);
      assert.equal(event.turnId, turn.id);
      assert.equal(event.status, "completed", event.reason);
      assert.equal(approved, approval);
      if (approval) {
        const requested = seen.find(item => item.type === "ApprovalRequested");
        assert(seen.some(item => item.type === "ApprovalDecided" && item.decision === "allow"));
        assert(seen.some(item => item.type === "ToolFinished" && item.toolCallId === requested.toolCallId && item.success));
        assert(existsSync(join(project, marker)));
        console.log("tenon approve allow → touch confirmed");
      } else {
        assert(seen.some(item => item.type === "TextDelta" && item.delta));
        assert(seen.some(item => item.type === "MessageFinal" && /ok/i.test(item.text)));
      }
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
  createCodexDriver({ approvalPolicy: "untrusted", sandbox: "read-only" }),
] });
try {
  mkdirSync(project);
  writeFileSync(paths(home).config, JSON.stringify({ projects: [project] }));
  daemon = await start();
  client = await Client.connect(paths(home).socket);
  const { runtimes } = await client.request({ type: "ListRuntimes" });
  const { id } = await cli("session", "create", "--project", project, "--runtime", runtimes[0].id);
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
