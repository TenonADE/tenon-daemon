// CLI 登录位置和套餐用量字段参考 Paseo plugins/cursor-usage-source/server/usage.ts。
// Copyright (c) 2025-present Mohamed Boudra · Apache-2.0，见 NOTICE、LICENSE。
import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import type { QuotaWindow } from "@tenonade/protocol";
import { run } from "../discovery.js";
import { proxyFetch } from "../proxy.js";
import { object, string } from "../stdio.js";

const endpoint = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";

async function readToken(signal: AbortSignal) {
  const os = platform();
  let token: string | undefined;
  try {
    if (os === "darwin") {
      const { stdout } = await run("/usr/bin/security", [
        "find-generic-password", "-s", "cursor-access-token", "-a", "cursor-user", "-w",
      ], { signal, timeout: 2000 });
      token = stdout.trim();
    } else {
      const file = os === "win32"
        ? join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Cursor", "auth.json")
        : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "cursor", "auth.json");
      const data = await readFile(file, { encoding: "utf8", signal });
      token = string(object(JSON.parse(data)).accessToken)?.trim();
    }
  } catch (error) {
    signal.throwIfAborted();
    // security 找不到条目时退出码为 44。原始错误可能带有凭据，不能透传。
    if (object(error).code !== (os === "darwin" ? 44 : "ENOENT")) {
      throw new Error(os === "darwin" ? "无法读取 Cursor CLI 钥匙串，请检查访问权限" : "无法读取 Cursor CLI 的 auth.json");
    }
  }
  if (!token || token.startsWith("cursor-safe-storage:")) throw new Error("Cursor CLI 未登录，请先登录");
  return token;
}

function resetTime(value: unknown) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return;
  const n = Number(value);
  const ms = Number.isFinite(n) ? (n < 10_000_000_000 ? n * 1000 : n) : Date.parse(String(value));
  if (ms >= 0 && Number.isFinite(new Date(ms).getTime())) return Math.trunc(ms);
}

export async function refreshCursorQuota(signal: AbortSignal): Promise<QuotaWindow[]> {
  signal.throwIfAborted();
  const token = await readToken(signal);
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await proxyFetch(endpoint, {
      method: "POST", signal, redirect: "error", body: "{}",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
    });
  } catch {
    signal.throwIfAborted();
    throw new Error("无法连接 Cursor 用量服务，请检查网络");
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Cursor CLI 登录凭据被拒绝（HTTP ${response.status}），请检查账号权限或重新登录`);
  }
  if (!response.ok) throw new Error(`Cursor 用量查询失败（HTTP ${response.status}）`);

  const data = await response.json().catch(() => {
    signal.throwIfAborted();
    throw new Error("无法解析 Cursor 用量响应");
  });
  const { billingCycleEnd, planUsage } = object(data);
  const plan = object(planUsage);
  const resetsAt = resetTime(billingCycleEnd);
  const updatedAt = Date.now();
  const windows: QuotaWindow[] = [];
  // 消费金额可能包含赠送额度，只取接口报告的百分比。
  for (const [id, label, value] of [
    ["cursor:total", "Total", plan.totalPercentUsed],
    ["cursor:auto", "Auto", plan.autoPercentUsed],
    ["cursor:api", "API", plan.apiPercentUsed],
  ] as const) {
    if (typeof value !== "number" && !(typeof value === "string" && value.trim())) continue;
    const percent = Number(value);
    if (percent >= 0) {
      windows.push({ id, label, usedRatio: Math.min(percent / 100, 1), resetsAt, updatedAt, source: "query" });
    }
  }
  return windows;
}
