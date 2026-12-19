import type { ProtocolError } from "@tenonade/protocol";

export class RequestError extends Error {
  constructor(readonly detail: ProtocolError) {
    super(detail.message ?? detail.type);
  }
}

export function fail(code: string, message: string): never {
  throw new RequestError({ type: "CommandError", code, message });
}

export function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) fail("Cancelled", "Request cancelled");
}
