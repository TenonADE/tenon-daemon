import type { ProtocolError } from "@tenonade/protocol";

export class RequestError extends Error {
  constructor(readonly detail: ProtocolError) {
    super(detail.message ?? detail.type);
  }
}

/** 原生端明确拒绝了插话。其他错误都不能确定是否送达。 */
export function notDelivered(error: unknown) {
  return error instanceof RequestError && (error.detail.type === "UnsupportedCapability" ||
    error.detail.type === "CommandError" && ["TurnNotActive", "SessionBusy"].includes(error.detail.code));
}

export function isFrameTooLarge(error: unknown) {
  return error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "FrameTooLarge";
}

/** 客户端要按这个错误码写明去哪台电脑登录，不能换成别的。 */
export function isNotLoggedIn(error: unknown) {
  return error instanceof RequestError && error.detail.type === "CommandError" && error.detail.code === "RuntimeNotLoggedIn";
}

export function fail(code: string, message: string, sessionId?: string): never {
  throw new RequestError({ type: "CommandError", code, message, ...(sessionId && { sessionId }) });
}

export function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) fail("Cancelled", "Request cancelled");
}
