import { expect, it } from "vitest";
import { turnError } from "../src/runtime/failure.js";

it.each([
  ["quota_exhausted", "429: Weekly limit reached", { code: "rate_limit" }],
  ["quota_exhausted", "429", { codexErrorInfo: "projectSpendLimitExceeded" }],
  ["rate_limited", "429", {}],
  ["rate_limited", "Error", { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }],
  ["authentication_failed", "Error", { api_error_status: 401 }],
  ["authentication_failed", "ACP session/prompt: Authentication required", {}],
  ["model_not_found", "404", { codexErrorInfo: "modelNotFound" }],
  ["overloaded", "503", { code: "overloaded" }],
  ["transport", "Pi exited (1)", {}],
  ["transport", "Disconnected", {}],
  ["other", "HTTP 404", {}],
  ["other", "context limit", { codexErrorInfo: "contextWindowExceeded" }],
] as const)("失败分类 %s，原始原因 %s", (kind, message, native) => {
  expect(turnError(message, native)).toEqual({ kind });
});
