import type { QuotaWindow } from "@tenonade/protocol";
import { object, string } from "./stdio.js";

function fraction(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

export function unixMillis(seconds: unknown) {
  if (typeof seconds !== "number") return;
  const ms = seconds * 1000;
  return ms >= 0 && Number.isSafeInteger(ms) ? ms : undefined;
}

function duration(value: unknown) {
  if (typeof value === "number" && value > 0 && Number.isSafeInteger(value)) return value;
}

const labels = new Map([
  ["five_hour", "5 hours"], ["seven_day", "Weekly"], ["seven_day_opus", "Opus weekly"],
  ["seven_day_sonnet", "Sonnet weekly"], ["seven_day_overage_included", "Weekly including overage"], ["overage", "Overage"],
]);

export function claudeQuota(info: unknown, updatedAt = Date.now()) {
  const data = object(info);
  const windows = new Map<string, QuotaWindow>();
  const read = (id: string, value: unknown) => {
    const { utilization, resetsAt } = object(value);
    if (!id || !fraction(utilization)) return;
    const durationMinutes = id === "five_hour" ? 300 : id.startsWith("seven_day") ? 10080 : undefined;
    windows.set(id, { id, label: labels.get(id) ?? id, durationMinutes, usedRatio: utilization,
      resetsAt: unixMillis(resetsAt), source: "response", updatedAt });
  };
  if (string(data.rateLimitType)) read(String(data.rateLimitType), data);
  for (const [id, window] of Object.entries(object(data.unifiedWindows))) read(id, window);
  return [...windows.values()];
}

export function codexQuota(data: unknown, source: QuotaWindow["source"], updatedAt = Date.now()) {
  const { rateLimits, rateLimitsByLimitId } = object(data);
  const byId = object(rateLimitsByLimitId);
  const buckets = Object.keys(byId).length ? Object.entries(byId) : [["codex", rateLimits] as const];
  const windows = new Map<string, QuotaWindow>();
  for (const [key, raw] of buckets) {
    const bucket = object(raw);
    if (source === "query" && !("primary" in bucket || "secondary" in bucket || "credits" in bucket || "individualLimit" in bucket)) {
      throw new Error("Invalid Codex rate limits");
    }
    const pool = string(bucket.limitId) ?? key;
    const name = string(bucket.limitName) ?? pool;
    for (const slot of ["primary", "secondary", "individualLimit"]) {
      const value = object(bucket[slot]);
      if (value.limit === "unlimited") continue;
      const percent = value.usedPercent ?? (typeof value.remainingPercent === "number" ? 100 - value.remainingPercent : undefined);
      if (typeof percent !== "number" || !fraction(percent / 100)) continue;
      const durationMinutes = duration(value.windowDurationMins);
      const id = pool + ":" + slot;
      const label = durationMinutes === 300 ? "5 hours" : durationMinutes === 10080 ? "Weekly" :
        durationMinutes ? durationMinutes + " minutes" : slot === "individualLimit" ? "Individual limit" : slot;
      windows.set(id, { id, label: name + " · " + label, durationMinutes, usedRatio: percent / 100,
        resetsAt: unixMillis(value.resetsAt), source, updatedAt });
    }
    const { balance, unlimited } = object(bucket.credits);
    if (unlimited !== true && (typeof balance === "number" || typeof balance === "string" && balance.trim()) &&
        Number.isFinite(Number(balance)) && Number(balance) >= 0) {
      const id = pool + ":credits";
      windows.set(id, { id, label: name + " · Balance", remaining: Number(balance), unit: "credits", source, updatedAt });
    }
  }
  return [...windows.values()];
}

// agy usage --json 给出每个模型池的剩余比例。满额时可能没有重置时间。
export function agyQuota(data: unknown, updatedAt = Date.now()): QuotaWindow[] {
  const { command, status } = object(data);
  const { groups } = object(object(command).data);
  if (status !== "SUCCESS" || object(command).name !== "usage" || !Array.isArray(groups)) {
    throw new Error("Invalid agy usage response");
  }
  const windows: QuotaWindow[] = [];
  for (const group of groups) {
    if (!Array.isArray(group?.buckets)) throw new Error("Missing agy quota buckets");
    for (const raw of group.buckets) {
      const bucket = object(raw);
      const id = string(bucket.id);
      if (!id || !fraction(bucket.remaining_fraction)) throw new Error("Invalid agy quota bucket");
      const label = [string(group.name), string(bucket.name) ?? id].filter(Boolean).join(" · ");
      const durationMinutes = bucket.window === "5h" ? 300 : bucket.window === "weekly" ? 10080 : undefined;
      const reset = Date.parse(String(bucket.reset_time));
      windows.push({ id, label, durationMinutes, usedRatio: 1 - bucket.remaining_fraction,
        resetsAt: reset >= 0 ? reset : undefined, updatedAt, source: "query" });
    }
  }
  return windows;
}
