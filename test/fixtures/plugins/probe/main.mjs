import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

appendFileSync("starts", process.pid + "\n");
if (existsSync("crash")) process.exit(1);

const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const reply = (id, text) => send({ id, result: { type: "PluginActionResult", text } });
let items = [];
const pending = new Map();
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, error, result } = JSON.parse(line);
  const config = existsSync("config.json") ? JSON.parse(readFileSync("config.json", "utf8")) : {};
  if (method) appendFileSync("calls.ndjson", line + "\n");
  switch (method) {
    case "context.collect": {
      const { hang, fail, ...result } = config[method] ?? {};
      if (hang) pending.set(id, null);
      else send(fail ? { id, error: { code: -32000, message: "probe failure" } }
        : { id, result: { title: "Probe notes", entries: [], omitted: 0, more: "Ask the probe.", ...result } });
      break;
    }
    case "session.bound":
      send({ id, result: null });
      break;
    case "tool.call":
      send({ id, result: { type: "PluginToolResult", text: params.arguments.text } });
      break;
    case "turn.starting":
    case "turn.ending": {
      const { delay, fail, progress = [] } = config[method] ?? {};
      for (const message of progress) send({ method: "progress", params: { id, message } });
      const respond = () => {
        pending.delete(id);
        send(fail ? { id, error: { code: -32000, message: "probe failure" } } : { id, result: null });
      };
      if (delay) pending.set(id, setTimeout(respond, delay));
      else respond();
      break;
    }
    case "initialize":
      if (realpathSync(params.dataDir) !== process.cwd() || process.env.PROBE_TOKEN) process.exit(2);
      send({ method: "log", params: { level: "info", message: "Probe ready" } });
      send({ id, result: null });
      break;
    case "shutdown":
      writeFileSync("shutdown", "");
      send({ id, result: null });
      break;
    case "view.get":
      if (existsSync("change-during-read")) send({ method: "view.changed", params: {} });
      send({ id, result: { content: { type: "list", items } } });
      break;
    case "$/cancelRequest":
      writeFileSync("cancelled", String(params.id));
      reply(params.id, "late");
      clearTimeout(pending.get(params.id));
      pending.delete(params.id);
      break;
    case "action.invoke": {
      const { text } = params.values;
      send({ method: "progress", params: { id, message: "Running probe" } });
      if (text === "crash") process.exit(3);
      if (text === "oversize") {
        process.stdout.write("x".repeat(1024 * 1024 + 1));
        break;
      }
      if (text === "wrong-result") {
        send({ id, result: null });
        break;
      }
      if (text === "hang") {
        writeFileSync("waiting", String(id));
        break;
      }
      if (text === "child") {
        const child = spawn(process.execPath, ["-e",
          'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stdout.write("ready")']);
        child.stdout.once("data", () => reply(id, String(child.pid)));
        break;
      }
      if (text.startsWith("send:")) {
        const [, sessionId, ...parts] = text.split(":");
        send({ id, method: "host.sendMessage", params: { sessionId, text: parts.join(":") } });
        break;
      }
      if (text.startsWith("unknown:")) {
        const [, sessionId, unknownDelegationId] = text.split(":");
        send({ id, method: "host.sendMessage", params: { sessionId, text: "still unknown", unknownDelegationId } });
        break;
      }
      if (text.startsWith("usage:")) {
        send({ id, method: "host.request", params: { command: JSON.parse(text.slice(6)) } });
        break;
      }
      if (text.startsWith("read:")) {
        const [, type, sessionId, cursor = 0] = text.split(":");
        const command = type === "Subscribe" ? { type, sessionId, cursor: Number(cursor) } : { type, sessionId };
        send({ id, method: "host.request", params: { command } });
        break;
      }
      items = [{ id: "last", title: text || "empty" }];
      send({ method: "view.changed", params: {} });
      reply(id, text);
      break;
    }
    case undefined:
      if (typeof id === "number") reply(id, error?.message ?? (result?.type.startsWith("Usage") ? JSON.stringify(result) : "allowed"));
      break;
  }
}
