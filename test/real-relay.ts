import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { onTestFinished, vi } from "vitest";
import WebSocket from "ws";

export const accessToken = "test-access-token-0123456789abcdef";
export const relayProtocol = "tenon-relay.v1";

// relay 是独立仓库。并排检出并构建后才跑，单独检出 daemon 时跳过。
const relayMain = fileURLToPath(new URL("../../relay/dist/main.js", import.meta.url));
export const relayBuilt = existsSync(relayMain);

export async function startRealRelay(port = 0, publicAddress = "", assistOnly = false) {
  const child = spawn(process.execPath, [relayMain], {
    env: {
      TENON_RELAY_ACCESS_TOKEN: accessToken, TENON_RELAY_PORT: String(port), TENON_RELAY_STUN_PORT: "off",
      TENON_RELAY_PUBLIC_ADDRESS: publicAddress, TENON_RELAY_ASSIST_ONLY: assistOnly ? "1" : "0",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const stop = async () => {
    child.kill();
    await exited;
  };
  onTestFinished(stop);
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  const ready = await vi.waitFor(() => {
    const line = output.split("\n").find(item => item.includes('"listening"'));
    if (!line) throw new Error("Relay not ready");
    return JSON.parse(line) as { port: number };
  }, 5000);
  return { port: ready.port, url: `ws://127.0.0.1:${ready.port}`, stop, logs: () => output };
}

export async function openClient(url: string, routeId: string) {
  const ws = new WebSocket(url + "/client", [relayProtocol, routeId], { perMessageDeflate: false });
  onTestFinished(() => ws.terminate());
  await once(ws, "open");
  return ws;
}
