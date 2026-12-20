import { on } from "node:events";

// 在发请求前监听，避免同一批 socket 数据里的快速更新被漏掉。
export async function waitForRuntime(client, harness) {
  const updates = on(client, "runtime", { close: ["close"], signal: AbortSignal.timeout(90_000) });
  try {
    const { runtimes } = await client.request({ type: "ListRuntimes", subscribe: true });
    const runtime = runtimes.find(item => item.harness === harness && item.accountId === "default");
    if (!runtime) throw new Error(`Missing ${harness} runtime`);
    if (runtime.discoveryStatus !== "discovering") return runtime;
    for await (const [next] of updates) {
      if (next.id === runtime.id && next.discoveryStatus !== "discovering") return next;
    }
    throw new Error("Daemon disconnected");
  } finally {
    await updates.return();
  }
}
