import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { frames } from "./ndjson.mjs";

const [, ...rows] = readFileSync(process.argv[2], "utf8").trimEnd().split("\n").map(JSON.parse);
rows.splice(0, Number(process.argv[3]));
const handshake = rows[0].label === "initialize";
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const sessionId = rows[0].frame.params?.sessionId ?? "native";
let requestId;

for await (const frame of frames(process.stdin)) {
  const { id, method, type } = frame;
  const reply = result => send({ jsonrpc: "2.0", id, result });
  if (method === "initialize" && !handshake) reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  else if (method === "session/new" && !handshake) reply({ sessionId });
  else if (method === "session/close" && rows[0]?.label !== method) reply({});
  else if (type === "get_commands") send({ type: "response", command: type, id, success: true, data: { commands: [] } });
  else if (type === "get_state" || type === "get_available_models") {
    send({ type: "response", command: type, id, success: true, data: type === "get_state" ? { sessionId } : { models: [] } });
  } else {
    const expected = rows.shift();
    assert.equal(expected.type, "expect_outbound");
    if (method === "session/new" || method === "session/resume") {
      assert.equal(realpathSync(frame.params.cwd), process.cwd());
      frame.params.cwd = "/workspace/project";
    }
    // 取消通知和审批回执都不能覆盖尚未结束的 prompt 请求 ID。
    if ((method && id !== undefined) || type === "prompt") {
      requestId = id;
      frame.id = expected.frame.id;
    }
    // 录制时只声明了 form，v4 同时声明 url。
    if (method === "initialize") expected.frame.params.clientCapabilities.elicitation.url = {};
    assert.deepEqual(frame, expected.frame);

    while (rows[0]?.type === "emit_inbound") {
      const { frame: message } = rows.shift();
      if (message.type === "response" || (message.id !== undefined && !message.method)) message.id = requestId;
      send(message);
    }
  }
}
