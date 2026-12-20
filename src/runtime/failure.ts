import type { TurnError } from "@tenonade/protocol";
import { unixMillis } from "./quota.js";
import { object, string } from "./stdio.js";

type Kind = TurnError["kind"];

const codes = new Map<string, Kind>([
  ["billing_error", "quota_exhausted"], ["insufficient_quota", "quota_exhausted"],
  ["usageLimitExceeded", "quota_exhausted"], ["sessionBudgetExceeded", "quota_exhausted"],
  ["apiKeySpendLimitExceeded", "quota_exhausted"], ["projectSpendLimitExceeded", "quota_exhausted"],
  ["organizationSpendLimitExceeded", "quota_exhausted"], ["quota_exhausted", "quota_exhausted"],
  ["rateLimitExceeded", "rate_limited"], ["rate_limit", "rate_limited"], ["rate_limit_error", "rate_limited"],
  ["unauthorized", "authentication_failed"], ["authentication_failed", "authentication_failed"],
  ["oauth_org_not_allowed", "authentication_failed"], ["cloud_credential_error", "authentication_failed"],
  ["modelNotFound", "model_not_found"], ["model_not_found", "model_not_found"],
  ["serverOverloaded", "overloaded"], ["overloaded", "overloaded"], ["overloaded_error", "overloaded"],
  ["policyCapacityUnavailable", "overloaded"], ["flexUnavailable", "overloaded"],
  ["httpConnectionFailed", "transport"], ["responseStreamConnectionFailed", "transport"],
  ["responseStreamDisconnected", "transport"],
]);

// 没有结构化分类时，只识别明确的原生错误。普通的 404 或 5xx 不能推出模型不存在或过载。
function classify(reason: string, code: string, status: unknown): Kind {
  const known = codes.get(code);
  if (known === "quota_exhausted" || /insufficient[_ ]quota|out of credits|insufficient (balance|credits)|credit balance is too low|quota (?:has been )?(?:exceeded|exhausted)|(?:weekly|usage|spend|billing|plan) limit (?:reached|exceeded)|hit your usage limit|额度(?:已)?(?:用尽|耗尽)|余额不足/i.test(reason)) return "quota_exhausted";
  if (known && known !== "transport") return known;
  if (status === 401 || /\b401\b|unauthenticated|authentication (required|failed)|invalid (?:api key|credentials)|not logged in|please (?:log|sign) in/i.test(reason)) return "authentication_failed";
  if (status === 429 || /\b429\b|rate[ _-]limit|too many requests/i.test(reason)) return "rate_limited";
  if (/model[_ ]not[_ ]found|model\b.{0,120}\b(?:does not exist|not found)|unknown model\b/i.test(reason)) return "model_not_found";
  if (status === 529 || /overloaded|over capacity|insufficient capacity|temporarily at capacity/i.test(reason)) return "overloaded";
  if (known === "transport" || /\b(?:ECONNRESET|ENOTFOUND|EPIPE|ETIMEDOUT|ECONNREFUSED|EOF)\b|network error|fetch failed|timed out|connection (?:failed|lost|closed)|disconnected|exited|invalid (?:ACP|Pi|Codex) stream|thread closed|channel closed|changed the native session ID/i.test(reason)) return "transport";
  return "other";
}

export function turnError(reason: string, details?: unknown): TurnError {
  const info = object(details instanceof Error ? details.cause : details);
  const native = info.codexErrorInfo ?? info.code ?? info.type;
  const code = string(native) ?? Object.keys(object(native))[0] ?? string(object(info.data).code) ?? "";
  const data = object(object(native)[code] ?? info.data);
  const status = data.httpStatusCode ?? info.httpStatusCode ?? info.api_error_status ?? info.status ?? info.code;
  const kind = classify(reason, code, status);
  const time = info.retryAt ?? data.retryAt ?? unixMillis(info.resetsAt ?? data.resetsAt ?? data.resets_at);
  return typeof time === "number" && Number.isSafeInteger(time) && time >= 0 ? { kind, retryAt: time } : { kind };
}
