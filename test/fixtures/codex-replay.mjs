import { readFileSync } from "node:fs";
import { frames } from "./ndjson.mjs";

const rows = readFileSync(process.argv[2], "utf8").trimEnd().split("\n").map(JSON.parse).slice(1);
const root = rows[0].frame.params.threadId;
const history = rows.find(row => row.label === "thread/read" && row.frame.result)?.frame.result;
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
let steerId;

// 到达 expect_outbound 必须等驱动实际应答。只重绑定本次请求分配的 RPC 与 clientId。
function replay(request) {
  const next = rows.shift();
  if (!next || next.type !== "expect_outbound") throw new Error("Unexpected outbound frame");
  if (request.method !== next.frame.method) throw new Error("Expected " + next.label + ", got " + request.method);
  if (request.method === "turn/steer") {
    if (request.params.input[0].text !== next.frame.params.input[0].text) throw new Error("Unexpected answer");
    steerId = request.params.clientUserMessageId;
  } else if (request.method === "thread/compact/start") {
    if (request.params.threadId !== root) throw new Error("Wrong compact thread");
  } else if (!request.method && request.id !== next.frame.id) throw new Error("Wrong response ID");

  while (rows[0]?.type === "emit_inbound") {
    const { frame } = rows.shift();
    if (!frame.method) frame.id = request.id;
    if (frame.params?.item?.type === "userMessage" && frame.params.item.clientId && steerId) {
      frame.params.item.clientId = steerId;
    }
    send(frame);
  }
}

for await (const request of frames(process.stdin)) {
  const { id, method, params } = request;
  const reply = result => send({ id, result });
  if (method === "initialize") reply({});
  else if (method === "initialized") continue;
  else if (method === "account/read") reply({ account: null, requiresOpenaiAuth: false });
  else if (["model/list", "collaborationMode/list"].includes(method)) reply({ data: [] });
  else if (method === "config/read") reply({ config: {} });
  else if (method === "configRequirements/read") reply({});
  else if (method === "thread/start") reply({ thread: { id: root }, approvalPolicy: params.approvalPolicy,
    approvalsReviewer: params.approvalsReviewer, sandbox: { type: "workspaceWrite", networkAccess: false } });
  else if (method === "thread/unsubscribe") reply({ status: "unsubscribed" });
  else if (method === "thread/read") {
    reply(history?.thread.id === params.threadId ? history : { thread: { id: params.threadId, turns: [] } });
  } else replay(request);
}
