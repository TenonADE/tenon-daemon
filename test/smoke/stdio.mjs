import assert from "node:assert/strict";
import { on } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "../../dist/api/client.js";
import { startDaemon } from "../../dist/api/server.js";
import { paths } from "../../dist/paths.js";
import { createAgyDriver, createCursorDriver, createGrokDriver } from "../../dist/runtime/acp/index.js";
import { createPiDriver } from "../../dist/runtime/pi/index.js";
import { recorder } from "../record/stdio.mjs";
import { waitForRuntime } from "./runtime.mjs";

const harness = process.argv[2];
if (!["agy", "grok", "cursor", "pi"].includes(harness) || process.env.TENON_SMOKE !== "1") {
  console.log("SKIP: TENON_SMOKE=1 node test/smoke/stdio.mjs agy|grok|cursor|pi");
  process.exit(0);
}

const home = mkdtempSync(join(process.cwd(), "..", ".acp-"));
process.env.TENON_HOME = home;
const project = join(home, "project");
const target = join(home, "proof.txt");
const command = `printf 'ok' > ${target}`;
const pi = harness === "pi";
const record = process.env.TENON_RECORD === "1" ? recorder(harness, home) : undefined;
const driver = { agy: createAgyDriver, grok: createGrokDriver, cursor: createCursorDriver, pi: createPiDriver }[harness];
let daemon, client, sessionId, cursor = 0;

async function start() {
  daemon = await startDaemon({ home, drivers: [driver(harness === "cursor" ? "cursor-agent" : harness, record?.launch)] });
  client = await Client.connect(paths(home).socket);
}

async function send(text, second) {
  const events = [];
  const stream = on(client, "stream", { signal: AbortSignal.timeout(180_000) });
  const { streamId } = await client.request({ type: "Subscribe", sessionId, cursor });
  client.credit(streamId, 10000);
  try {
    const turn = await client.request({ type: "SendTurn", sessionId, text });
    for await (const [message] of stream) {
      if (message.streamId !== streamId || message.type !== "StreamData") continue;
      const event = message.event;
      events.push(event);
      cursor = event.seq;
      if (event.type === "ItemAdded" && event.item.type === "approval") {
        const tool = events.findLast(row => row.item?.id === event.item.parentItemId)?.item;
        // 只允许写入这次临时目录的固定命令，遇到其他请求直接中止。
        assert(second && !pi && tool.kind === "execute");
        assert.equal(tool.command, command);
        assert(event.item.options.includes("allowOnce"));
        assert.equal(events.filter(e => e.type === "ItemAdded" && e.item.type === "approval").length, 1);
        await client.request({ type: "DecideApproval", sessionId, approvalId: event.item.id, decision: "allowOnce" });
      }
      if (event.type !== "TurnEnded" || event.turnId !== turn.id) continue;
      assert.equal(event.status, "completed", event.reason);
      const final = events.findLast(row => row.item?.type === "agentMessage" && row.item.status === "completed")?.item;
      assert.match(final?.text ?? "", /TENON_OK/i);
      const deltas = events.filter(row => row.type === "ItemDelta" && row.itemId === final.id);
      assert(deltas.length);
      assert.equal(deltas.map(row => row.delta).join(""), final.text);
      if (second && pi) assert(events.some(row => row.item?.kind === "execute" && row.item.output?.includes("tenon-output")));
      if (second && !pi) {
        assert(events.some(row => row.item?.type === "approval" && row.item.decision === "allowOnce"));
        assert.equal(readFileSync(target, "utf8"), "ok");
      }
      console.log(harness, "TurnEnded", event.status, "text deltas", deltas.length, "usage",
        events.some(row => row.type === "UsageUpdated"), "notices", events.filter(row => row.item?.type === "notice").map(row => row.item.text));
      return events.find(row => row.type === "RunStarted")?.run.nativeSessionId;
    }
  } finally {
    await stream.return();
  }
}

try {
  mkdirSync(project);
  writeFileSync(paths(home).config, JSON.stringify({ projects: [project] }));
  await start();
  const runtime = await waitForRuntime(client, harness);
  console.log(harness, "models", runtime.models.length, "modes", runtime.capabilities.permissionModes);
  const permissionMode = pi ? "full-access" : "approval-required";
  const session = await client.request({ type: "CreateSession", projectId: project, runtimeId: runtime.id,
    config: runtime.capabilities.permissionModes.includes(permissionMode) ? { permissionMode } : {} });
  // Cursor 没有权限档位，默认就会请求审批。
  assert.equal(session.config.permissionMode, harness === "cursor" ? undefined : permissionMode, "Requested permission mode unavailable");
  sessionId = session.id;
  const first = await send("Do not use tools. Reply with exactly TENON_OK.", false);
  assert(first);
  client.close();
  await daemon.close();
  record?.next(pi ? "execute" : "approval");
  await start();
  const next = await send(pi
    ? "Use bash once to run only printf 'tenon-output'. No other tools. Then reply with exactly TENON_OK."
    : `Use only the shell tool and request approval to run exactly this one command, no other tools. After it succeeds reply with exactly TENON_OK.\n${command}`, true);
  assert.equal(next, first);
  console.log(harness, "resume after daemon restart confirmed", pi ? "execute confirmed, no native approvals" : "allowOnce confirmed");
  record?.save();
} catch (error) {
  if (error.message.includes("Authentication required")) record?.save();
  throw error;
} finally {
  client?.close();
  await daemon?.close();
  rmSync(home, { recursive: true, force: true });
}
