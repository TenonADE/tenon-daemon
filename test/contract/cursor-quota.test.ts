import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { refreshCursorQuota } from "../../src/runtime/acp/cursor-quota.js";

const { platform, security, readFile } = vi.hoisted(() => ({
  platform: vi.fn(), security: vi.fn(), readFile: vi.fn(),
}));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), platform }));
vi.mock("node:fs/promises", async original => ({ ...await original<typeof import("node:fs/promises")>(), readFile }));
vi.mock("../../src/runtime/discovery.js", () => ({ run: security }));

const http = vi.fn<typeof fetch>();
const token = "test-only-credential";
const signal = new AbortController().signal;

beforeEach(() => {
  platform.mockReturnValue("darwin");
  security.mockResolvedValue({ stdout: token + "\n" });
  vi.stubGlobal("fetch", http);
  vi.stubEnv("no_proxy", "*");
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("仅向固定地址提交 CLI 登录，按原生百分比返回三个窗口", async () => {
  const end = "2027-01-03T12:00:00Z";
  http.mockResolvedValue(Response.json({
    billingCycleEnd: end,
    planUsage: { totalSpend: 5700, limit: 2000, totalPercentUsed: "12.5", autoPercentUsed: 0, apiPercentUsed: 34 },
  }));
  const windows = await refreshCursorQuota(signal);
  expect(security).toHaveBeenCalledExactlyOnceWith("/usr/bin/security", [
    "find-generic-password", "-s", "cursor-access-token", "-a", "cursor-user", "-w",
  ], expect.objectContaining({ signal }));
  expect(readFile).not.toHaveBeenCalled();
  expect(http).toHaveBeenCalledOnce();
  const [url, init] = http.mock.calls[0]!;
  expect(url).toBe("https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage");
  expect(init).toMatchObject({ method: "POST", redirect: "error", body: "{}", signal });
  const headers = new Headers(init?.headers);
  expect(headers.get("Authorization") === "Bearer " + token).toBe(true);
  expect(headers.get("Content-Type")).toBe("application/json");
  expect(headers.get("Connect-Protocol-Version")).toBe("1");
  const common = { source: "query", updatedAt: expect.any(Number), resetsAt: Date.parse(end) };
  expect(windows).toEqual([
    { ...common, id: "cursor:total", label: "Total", usedRatio: 0.125 },
    { ...common, id: "cursor:auto", label: "Auto", usedRatio: 0 },
    { ...common, id: "cursor:api", label: "API", usedRatio: 0.34 },
  ]);
});

it("不从金额推算比例，不补缺失的窗口或无效的重置时间", async () => {
  http.mockResolvedValueOnce(Response.json({ billingCycleEnd: "bad", planUsage: {
    totalPercentUsed: "0", autoPercentUsed: null, apiPercentUsed: "",
  } })).mockResolvedValueOnce(Response.json({ planUsage: { totalSpend: 50, limit: 100 } }))
    .mockResolvedValueOnce(Response.json({}));
  const windows = await refreshCursorQuota(signal);
  expect(windows).toMatchObject([{ id: "cursor:total", usedRatio: 0 }]);
  expect(windows[0]?.resetsAt).toBeUndefined();
  expect(await refreshCursorQuota(signal)).toEqual([]);
  expect(await refreshCursorQuota(signal)).toEqual([]);
});

it.each([
  ["linux", "XDG_CONFIG_HOME", "cursor", "1800000000"],
  ["win32", "APPDATA", "Cursor", 1800000000000],
] as const)("%s 只读 CLI 的 auth.json，接受秒和毫秒", async (os, env, dir, billingCycleEnd) => {
  platform.mockReturnValue(os);
  vi.stubEnv(env, "/settings");
  readFile.mockResolvedValue(JSON.stringify({ accessToken: token }));
  http.mockResolvedValue(Response.json({ billingCycleEnd, planUsage: { apiPercentUsed: 120 } }));
  expect(await refreshCursorQuota(signal)).toMatchObject([{ id: "cursor:api", usedRatio: 1, resetsAt: 1800000000000 }]);
  expect(readFile).toHaveBeenCalledExactlyOnceWith(join("/settings", dir, "auth.json"), { encoding: "utf8", signal });
  expect(security).not.toHaveBeenCalled();
});

it("未登录或钥匙串拒绝访问时不回退到环境变量或其他凭据", async () => {
  vi.stubEnv("CURSOR_ACCESS_TOKEN", token);
  security.mockRejectedValueOnce({ code: 44 }).mockRejectedValueOnce(new Error(token));
  await expect(refreshCursorQuota(signal)).rejects.toThrow("未登录");
  await expect(refreshCursorQuota(signal)).rejects.toThrow(/^无法读取 Cursor CLI 钥匙串，请检查访问权限$/);
  expect(readFile).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});

it("缺少登录文件或文件损坏时不发送请求，也不暴露文件内容", async () => {
  platform.mockReturnValue("linux");
  readFile.mockRejectedValueOnce({ code: "ENOENT" }).mockResolvedValueOnce(token);
  await expect(refreshCursorQuota(signal)).rejects.toThrow("未登录");
  await expect(refreshCursorQuota(signal)).rejects.toThrow(/^无法读取 Cursor CLI 的 auth.json$/);
  expect(http).not.toHaveBeenCalled();
});

it.each([401, 403])("HTTP %i 不重试、不回显响应", async status => {
  http.mockResolvedValue(new Response(token, { status, statusText: token }));
  await expect(refreshCursorQuota(signal)).rejects.toThrow(new RegExp(`^Cursor CLI 登录凭据被拒绝（HTTP ${status}），请检查账号权限或重新登录$`));
  expect(http).toHaveBeenCalledOnce();
});

it("网络和解析错误不泄露凭据", async () => {
  http.mockRejectedValueOnce(new Error(token)).mockResolvedValueOnce(new Response(token));
  await expect(refreshCursorQuota(signal)).rejects.toThrow(/^无法连接 Cursor 用量服务，请检查网络$/);
  await expect(refreshCursorQuota(signal)).rejects.toThrow(/^无法解析 Cursor 用量响应$/);
});

it("取消后不读凭据，途中取消保留中止原因", async () => {
  await expect(refreshCursorQuota(AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(security).not.toHaveBeenCalled();
  const controller = new AbortController();
  const reason = new Error("已取消");
  http.mockImplementation(async (_, init) => {
    controller.abort(reason);
    init?.signal?.throwIfAborted();
    return Response.json({});
  });
  await expect(refreshCursorQuota(controller.signal)).rejects.toBe(reason);
});
