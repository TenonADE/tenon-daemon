import { spawn } from "node:child_process";
import { appendFileSync, existsSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

appendFileSync("starts", process.pid + "\n");
if (existsSync("crash")) process.exit(1);

const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const reply = (id, text) => send({ id, result: { type: "PluginActionResult", text } });
let items = [];
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, error } = JSON.parse(line);
  switch (method) {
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
      send({ id, result: { items } });
      break;
    case "$/cancelRequest":
      writeFileSync("cancelled", String(params.id));
      reply(params.id, "late");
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
      if (text.startsWith("read:")) {
        const [, type, sessionId] = text.split(":");
        const command = type === "Subscribe" ? { type, sessionId, cursor: 0 } : { type, sessionId };
        send({ id, method: "host.request", params: { command } });
        break;
      }
      items = [{ title: text || "empty" }];
      send({ method: "view.changed", params: {} });
      reply(id, text);
      break;
    }
    case undefined:
      reply(id, error?.message ?? "allowed");
      break;
  }
}
