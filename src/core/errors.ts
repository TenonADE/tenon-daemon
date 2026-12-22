import type { ProtocolError } from "@tenonade/protocol";

export class RequestError extends Error {
  constructor(readonly detail: ProtocolError) {
    super(detail.message ?? detail.type);
  }
}

export function isFrameTooLarge(error: unknown) {
  return error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "FrameTooLarge";
}

export function fail(code: string, message: string, sessionId?: string): never {
  throw new RequestError({ type: "CommandError", code, message, ...(sessionId && { sessionId }) });
}

export function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) fail("Cancelled", "Request cancelled");
}
