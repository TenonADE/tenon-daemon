import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { on } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { Client } from "../../dist/api/client.js";
import { startDaemon } from "../../dist/api/server.js";
import { paths } from "../../dist/paths.js";
import { localAcpDrivers } from "../../dist/runtime/acp/index.js";
import { localClaudeDrivers } from "../../dist/runtime/claude/index.js";
import { localCodexDrivers } from "../../dist/runtime/codex/index.js";
import { localPiDrivers } from "../../dist/runtime/pi/index.js";
import { waitForRuntime } from "./runtime.mjs";

const harness = process.argv[2];
const driver = [...localClaudeDrivers(), ...localCodexDrivers(), ...localPiDrivers(), ...localAcpDrivers()]
  .find(item => item.harness === harness);
if (!driver || process.env.TENON_SMOKE !== "1") {
  console.log("SKIP: TENON_SMOKE=1 node test/smoke/attachments.mjs claude|codex|pi|agy|grok|cursor");
  process.exit(0);
}

const glyphs = ["01110 10001 10011 10101 11001 10001 01110", "00100 01100 00100 00100 00100 00100 01110",
  "01110 10001 00001 00010 00100 01000 11111", "11111 00010 00100 00010 00001 10001 01110",
  "00010 00110 01010 10010 11111 00010 00010", "11111 10000 11110 00001 00001 10001 01110",
  "00110 01000 10000 11110 10001 10001 01110", "11111 00001 00010 00100 01000 01000 01000",
  "01110 10001 10001 01110 10001 10001 01110", "01110 10001 10001 01111 00001 00010 01100"].map(g => g.split(" "));

function picture(digits) {
  const scale = 16, width = (digits.length * 6 + 3) * scale, height = 11 * scale;
  const pixels = Buffer.alloc((width + 1) * height, 255);
  for (let y = 0; y < height; y++) {
    pixels[y * (width + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const column = Math.floor(x / scale) - 2, row = Math.floor(y / scale) - 2;
      if (glyphs[digits[Math.floor(column / 6)]]?.[row]?.[column % 6] === "1") pixels[y * (width + 1) + x + 1] = 0;
    }
  }
  const part = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(body.length + 8);
    frame.writeUInt32BE(data.length);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), body.length + 4);
    return frame;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), part("IHDR", header), part("IDAT", deflateSync(pixels)), part("IEND", Buffer.alloc(0))]);
}

const number = () => String(randomInt(100_000, 1_000_000));
const home = mkdtempSync(join(process.cwd(), "..", ".att-"));
process.env.TENON_HOME = home;
const project = join(home, "project");
mkdirSync(project);
writeFileSync(join(home, "config.json"), JSON.stringify({ projects: [{ id: "work", path: project }] }));
let daemon, client, cursor = 0;

async function upload(name, content) {
  const attachmentId = randomUUID();
  const { attachment } = await client.request({ type: "UploadAttachment", attachmentId, name, size: content.length, offset: 0,
    data: content.toString("base64") });
  return attachment.id;
}

async function send(sessionId, command, onTool) {
  const events = [];
  const stream = on(client, "stream", { signal: AbortSignal.timeout(180_000) });
  const { streamId } = await client.request({ type: "Subscribe", sessionId, cursor });
  client.credit(streamId, 10_000);
  try {
    const turn = await client.request({ type: "SendTurn", sessionId, ...command });
    let steering;
    for await (const [message] of stream) {
      if (message.streamId !== streamId || message.type !== "StreamData") continue;
      const { event } = message;
      events.push(event);
      cursor = event.seq;
      assert.notEqual(event.item?.type, "approval", "Reading an attachment must not ask for approval");
      if (event.item?.type === "tool" && event.item.kind === "execute" && event.item.status === "running" && onTool) {
        steering ??= onTool(turn.id);
      }
      if (event.type !== "TurnEnded" || event.turnId !== turn.id) continue;
      assert.equal(event.status, "completed", event.reason);
      if (onTool) assert(steering, "No running command to steer");
      await steering;
      const { items } = await client.request({ type: "GetSnapshot", sessionId });
      const own = items.filter(item => item.turnId === turn.id);
      return { text: own.filter(item => item.type === "agentMessage").map(item => item.text).join("\n"),
        tools: own.filter(item => item.type === "tool").map(item => item.title) };
    }
    throw new Error("Stream ended early");
  } finally {
    await client.request({ type: "Unsubscribe", streamId });
  }
}

try {
  daemon = await startDaemon({ home, drivers: [driver] });
  client = await Client.connect(paths(home).socket);
  const runtime = await waitForRuntime(client, harness);
  console.log(harness, runtime.cliVersion, runtime.discoveryStatus, "imageInput", runtime.capabilities.imageInput);
  const modelId = process.env.TENON_SMOKE_MODEL;
  const { id } = await client.request({ type: "CreateSession", projectId: "work", runtimeId: runtime.id, delegationTools: false,
    config: modelId ? { modelId } : {} });

  const first = number();
  const seen = await send(id, { text: "Reply with only the number shown in the attached image. Do not use any tools.",
    attachments: [await upload("shot.png", picture(first))] });
  console.log("image", { expected: first, ...seen });
  assert(seen.text.includes(first));
  if (runtime.capabilities.imageInput) assert.deepEqual(seen.tools, []);

  const secret = number();
  const read = await send(id, { text: "Reply with only the content of the attached file.",
    attachments: [await upload("note.txt", Buffer.from(`token-${secret}\n`))] });
  console.log("file", { expected: secret, ...read });
  assert(read.text.includes(secret));

  if (runtime.capabilities.steer) {
    const second = number();
    const picked = await upload("next.png", picture(second));
    const steered = await send(id, {
      text: "Run the shell command `sleep 15` in the foreground and wait for it. While it runs I will send you another image. Afterwards reply with only the number in that image.",
      config: { ...(modelId && { modelId }), permissionMode: "full-access" },
    }, turnId => client.request({ type: "SteerTurn", sessionId: id, turnId, text: "Here is the image.", attachments: [picked] }));
    console.log("steer", { expected: second, ...steered });
    assert(steered.text.includes(second));
  }
  console.log(harness, "OK");
} finally {
  client?.close();
  await daemon?.close();
  rmSync(home, { recursive: true, force: true });
}
