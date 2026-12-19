import type { Socket } from "node:net";
import {
  negotiateVersion, PROTOCOL_VERSIONS, type CommandResult, type Request,
} from "@tenonade/protocol";
import type { Logger } from "pino";
import type { Core } from "../core/core.js";
import { checkCancelled, RequestError } from "../core/errors.js";
import { device } from "../paths.js";
import { encode } from "../wire.js";
import { readFrames } from "./frames.js";
import { Subscriptions } from "./subscriptions.js";

export function serveConnection(socket: Socket, core: Core, logger: Logger) {
  const streams = new Subscriptions(socket, core.store);
  const requests = new Map<string, AbortController>();
  let ready = false;

  function reject(reason: string) {
    socket.end(encode({ type: "Reject", versions: PROTOCOL_VERSIONS, reason }));
  }

  async function route(request: Request, signal: AbortSignal): Promise<CommandResult> {
    const { command } = request;
    switch (command.type) {
      case "Subscribe": return streams.start(command);
      case "Unsubscribe":
        streams.end(command.streamId);
        return { type: "Ok" };
      default: return core.request(request, signal);
    }
  }

  async function handle(request: Request) {
    const { requestId } = request;
    if (requests.has(requestId)) {
      // 同一连接在收到响应前不能复用关联 ID。
      socket.destroy();
      return;
    }
    const controller = new AbortController();
    requests.set(requestId, controller);
    try {
      const result = await route(request, controller.signal);
      if (socket.destroyed) return;
      checkCancelled(controller.signal);
      socket.write(encode({ type: "Response", requestId, result }));
    } catch (err) {
      if (socket.destroyed) return;
      if (!(err instanceof RequestError)) logger.error({ err, requestId }, "Request failed");
      const error = err instanceof RequestError ? err.detail : {
        type: "CommandError" as const, code: "InternalError", message: "Request failed",
      };
      socket.write(encode({ type: "Error", requestId, error }));
    } finally {
      requests.delete(requestId);
    }
  }

  socket.on("error", err => logger.debug({ err }, "Client disconnected"));
  readFrames(socket, message => {
    if (!ready) {
      if (message?.type !== "Hello") return reject("expected-hello");
      const version = negotiateVersion(PROTOCOL_VERSIONS, message.versions);
      if (version === null) return reject("no-common-version");
      socket.write(encode({ type: "Welcome", version, versions: PROTOCOL_VERSIONS, device }));
      ready = true;
      return;
    }
    if (!message) return;
    switch (message.type) {
      case "Request":
        void handle(message).catch(() => socket.destroy());
        break;
      case "Cancel":
        requests.get(message.requestId)?.abort();
        break;
      case "Credit":
        streams.credit(message);
        break;
      default: socket.destroy();
    }
  }, () => ready ? socket.destroy() : reject("invalid-hello"));
}
