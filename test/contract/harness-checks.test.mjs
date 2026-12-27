import { expect, it, vi } from "vitest";
import { checkFields, handshake } from "../harness-checks.mjs";

it.each([
  ["claude", ["initialize"]],
  ["codex", ["initialize", "initialized", "account/read", "model/list"]],
  ["agy", ["initialize", "session/new"]],
  ["cursor", ["initialize", "cursor/list_available_models"]],
  ["grok", ["initialize", "session/new"]],
  ["pi", ["get_state"]],
])("%s 巡检只握手，不发消息、不加载工具", async (name, methods) => {
  const request = vi.fn(async () => ({ data: [] }));
  await handshake(name, request, "/project");
  expect(request.mock.calls.map(([method]) => method)).toEqual(methods);
  if (methods.includes("session/new")) expect(request).toHaveBeenLastCalledWith("session/new", {
    cwd: "/project", mcpServers: [],
  });
});

it("巡检逐页检查 Codex 模型能力，差异只含字段路径", async () => {
  const request = vi.fn().mockResolvedValueOnce({ userAgent: "codex" }).mockResolvedValueOnce({})
    .mockResolvedValueOnce({ requiresOpenaiAuth: true, account: null })
    .mockResolvedValueOnce({ data: [], nextCursor: "more" })
    .mockResolvedValueOnce({ data: [{ model: "private", serviceTiers: [{ id: "x" }] }], nextCursor: null });
  const result = await handshake("codex", request, "/project");
  expect(request.mock.calls.at(-1)[1].cursor).toBe("more");
  const diff = checkFields("codex", result);
  expect(diff).toContain("model/list.data[0].serviceTiers[0].name");
  expect(JSON.stringify(diff)).not.toContain("private");
});

it("Grok 用版本协商权限，session/new 不必列出模式", () => {
  const init = { protocolVersion: 1, _meta: { agentVersion: "1.0.116" }, agentCapabilities: { loadSession: true } };
  const session = { sessionId: "id", models: { availableModels: [] } };
  expect(checkFields("grok", { init, session })).toEqual([]);
});

it.each([
  ["claude", { init: { models: [{}] } }, "initialize.models[0].value"],
  ["codex", { init: { userAgent: "x" }, models: {} }, "model/list.data"],
  ["agy", { init: { protocolVersion: 1 }, session: {} }, "session/new.sessionId"],
  ["grok", { init: {}, session: { sessionId: "x" } }, "initialize._meta.agentVersion"],
  ["cursor", { init: {}, models: [{}] }, "cursor/list_available_models.models[0].configOptions"],
  ["pi", { state: { sessionId: "a", model: { provider: 4 } } }, "get_state.model.provider"],
])("%s 握手的关键字段缺失或类型不符时报告路径", (name, response, path) => {
  expect(checkFields(name, response)).toContain(path);
});

it("ACP 未登录仍检查初始化字段，其余握手错误不吞掉", async () => {
  const init = { protocolVersion: 1, agentInfo: { version: "1.6.1" }, agentCapabilities: { loadSession: true } };
  const request = vi.fn().mockResolvedValueOnce(init).mockRejectedValueOnce(new Error("ACP session/new: Authentication required"));
  const response = await handshake("agy", request, "/project");
  expect(response.loginRequired).toBe(true);
  expect(checkFields("agy", response)).toEqual([]);
  expect(checkFields("agy", { ...response, init: { ...init, agentInfo: {} } })).toContain("initialize.agentInfo.version");
  request.mockResolvedValueOnce(init).mockRejectedValueOnce(new Error("ACP session/new: timed out"));
  await expect(handshake("agy", request, "/project")).rejects.toThrow("timed out");
});
