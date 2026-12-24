import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { onTestFinished } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";

/** 只实现控制连接，由用例决定怎样回应。 */
export async function fakeRelay(answer: (ws: WebSocket, count: number) => void = register) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  onTestFinished(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  const requests: IncomingMessage[] = [];
  server.on("connection", (ws, req) => {
    requests.push(req);
    answer(ws, requests.length);
  });
  return { url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`, requests, server };
}

export function register(ws: WebSocket) {
  ws.send(JSON.stringify({ type: "registered" }));
}
