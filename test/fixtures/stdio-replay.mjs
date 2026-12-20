import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { frames } from "./ndjson.mjs";

const [header, ...rows] = readFileSync(process.argv[2], "utf8").trimEnd().split("\n").map(JSON.parse);
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const sessionId = rows[0].frame.params?.sessionId ?? "native";
let prompt;

for await (const frame of frames(process.stdin)) {
  const { id, method, type } = frame;
  const reply = result => send({ jsonrpc: "2.0", id, result });
  if (method === "initialize" && rows[0]?.label !== "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  else if (method === "session/new" && header.scenario !== "auth-required") reply({ sessionId });
  else if (type === "get_state" || type === "get_available_models") {
    send({ type: "response", command: type, id, success: true, data: type === "get_state" ? { sessionId } : { models: [] } });
  } else {
    const expected = rows.shift();
    assert.equal(expected.type, "expect_outbound");
    if (method === "initialize") {
      assert.equal(frame.params.protocolVersion, expected.frame.params.protocolVersion);
      prompt = id;
    } else if (method === "session/new") {
      assert.deepEqual(frame.params.mcpServers, []);
      prompt = id;
    } else if (method === "session/prompt" || type === "prompt") {
      assert.deepEqual({ ...frame, id: expected.frame.id }, expected.frame);
      prompt = id;
    } else assert.deepEqual(frame, expected.frame);

    while (rows[0]?.type === "emit_inbound") {
      const { frame: message } = rows.shift();
      if (message.type === "response" || (message.id !== undefined && !message.method)) message.id = prompt;
      send(message);
    }
  }
}
