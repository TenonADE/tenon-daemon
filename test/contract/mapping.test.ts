import type { CanUseTool, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, vi } from "vitest";
import { approve as approveAcp } from "../../src/runtime/acp/dialogs.js";
import { acpTool } from "../../src/runtime/acp/tools.js";
import { requestTool } from "../../src/runtime/claude/permissions.js";
import { claudeTool } from "../../src/runtime/claude/tools.js";
import { CodexItems } from "../../src/runtime/codex/events.js";
import { approve, offered } from "../../src/runtime/codex/permissions.js";
import { checkSettings, threadOptions } from "../../src/runtime/codex/config.js";
import { unifiedDiff } from "../../src/runtime/diff.js";
import type { Approval, RuntimeEvent, TurnCallbacks } from "../../src/runtime/driver.js";
import type { Fields } from "../../src/runtime/codex/rpc.js";

it.each([
  ["Read", "read"], ["Write", "edit"], ["Edit", "edit"], ["Grep", "search"], ["Glob", "search"],
  ["Bash", "execute"], ["WebFetch", "fetch"], ["ExitPlanMode", "switch_mode"], ["Think", "think"],
  ["mcp__files__delete_file", "delete"], ["mcp__files__move_file", "move"], ["mystery", "other"],
])("Claude 工具 %s 归类为 %s", (name, kind) => {
  const rawInput = { command: "pwd", file_path: "readme", offset: 11 };
  expect(claudeTool("id", name, rawInput, "/work")).toMatchObject({
    kind, rawInput, locations: [{ path: "readme", line: 11 }], ...(kind === "execute" ?
      { command: "pwd", cwd: "/work", output: "" } : {}),
  });
});

it("Claude 审批只显示操作说明，非结构化参数和关闭沙盒的风险仍可见", async () => {
  const { signal } = new AbortController();
  const ask = vi.fn<TurnCallbacks["requestPermission"]>().mockResolvedValue("deny");
  const run = async (name: string, input: Record<string, unknown>) => {
    await requestTool({ signal, requestPermission: ask, askQuestion: vi.fn() }, signal,
      [name, input, { signal, requestId: "r", toolUseID: "t", title: "Run pwd" }], "/work");
    return ask.mock.calls.at(-1)![0];
  };
  expect(await run("Bash", { command: "pwd", description: "Show working directory" })).toMatchObject({
    prompt: "Show working directory", tool: { command: "pwd", cwd: "/work" },
  });
  expect((await run("Bash", { command: "pwd", dangerouslyDisableSandbox: true })).prompt).toContain("outside the sandbox");
  expect((await run("Read", { file_path: "/file", limit: 12 })).prompt).toBe('Read\n{"limit":12}');
  expect((await run("mcp__docs__get", { id: "abc" })).prompt).toContain('{"id":"abc"}');
});

it("ACP 审批保留选项范围，不重复命令", async () => {
  const { signal } = new AbortController();
  const ask = vi.fn<TurnCallbacks["requestPermission"]>().mockResolvedValue("allowOnce");
  const tool = acpTool("t", { kind: "execute", title: "Check files", rawInput: { command: "ls -a" } });
  await approveAcp({ options: [{ optionId: "yes", kind: "allow_once", name: "Allow once" }] }, tool,
    { signal, requestPermission: ask, askQuestion: vi.fn() }, signal);
  expect(ask.mock.calls[0]![0]).toMatchObject({ prompt: "Check files\nallowOnce  Allow once", tool: { command: "ls -a" } });
});

it("Claude 会话和持久授权只使用实际建议，拒绝含糊的持久选择", async () => {
  const signal = new AbortController().signal;
  const rule: PermissionUpdate = { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "pwd" }],
    destination: "localSettings", behavior: "allow" };
  const session = { ...rule, destination: "session" as const };
  const ask = vi.fn<TurnCallbacks["requestPermission"]>();
  const callback = (suggestions: PermissionUpdate[], extra: Partial<Parameters<CanUseTool>[2]> = {}) =>
    requestTool({ signal, requestPermission: ask, askQuestion: vi.fn() }, signal,
      ["Bash", { command: "pwd" }, { signal, requestId: "r", toolUseID: "t", suggestions, ...extra }], "/work");
  ask.mockResolvedValueOnce("allowAlways");
  expect(await callback([rule])).toMatchObject({ behavior: "allow", updatedPermissions: [rule] });
  expect(ask.mock.calls[0]![0]).toMatchObject({ prompt: "Run command",
    grant: { decision: "allowAlways", scope: "project", rules: [{ type: "command", value: "pwd" }] } });
  ask.mockResolvedValueOnce("allowSession");
  expect(await callback([session])).toMatchObject({ behavior: "allow", updatedPermissions: [session] });
  expect(ask.mock.calls[1]![0].grant).toMatchObject({ decision: "allowSession", scope: "session" });
  ask.mockResolvedValue("allowOnce");
  for (const [toolName, ruleContent, expected] of [
    ["Bash", "npm test:*", { type: "commandPrefix", value: "npm test" }], ["Bash", "npm run *", { type: "commandPrefix", value: "npm run" }],
    ["Bash", "git * main", { type: "tool", value: "Bash(git * main)" }], ["WebFetch", "domain:a.dev", { type: "host", value: "a.dev" }],
    ["mcp__docs__get", undefined, { type: "tool", value: "mcp__docs__get" }],
  ] as const) {
    await callback([{ ...rule, destination: "userSettings", rules: [{ toolName, ruleContent }] }]);
    expect(ask.mock.calls.at(-1)![0].grant).toEqual({ decision: "allowAlways", scope: "user", rules: [expected] });
  }
  await callback([{ type: "setMode", mode: "acceptEdits", destination: "session" },
    { type: "addDirectories", directories: ["/fixture"], destination: "session" }]);
  expect(ask.mock.calls.at(-1)![0].grant).toEqual({ decision: "allowSession", scope: "session", rules: [],
    directories: ["/fixture"], acceptEdits: true });
  for (const run of [
    () => callback([session, rule]), () => callback([rule], { suppressAlwaysAllowRule: true }),
    () => callback([rule], { autoModeUnchecked: true }), () => callback([{ ...rule, rules: [...rule.rules, ...rule.rules] }]),
  ]) {
    expect(await run()).not.toHaveProperty("updatedPermissions");
    const request: Approval = ask.mock.calls.at(-1)![0];
    expect(request.options).toEqual(["allowOnce", "deny"]);
    expect(request.grant).toBeUndefined();
  }
});

it("Codex 严格按 availableDecisions 回传，唯一持久规则才可选，人工复核只授权本次", () => {
  const rule = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git", "status"] } };
  const p = { proposedExecpolicyAmendment: ["git", "status"], availableDecisions: ["accept", rule, "cancel"] };
  expect([...offered(p, false)]).toEqual([["allowOnce", "accept"], ["deny", "cancel"], ["allowAlways", rule]]);
  expect(offered({ ...p, availableDecisions: ["decline"] }, false)).toEqual(new Map([["deny", "decline"]]));
  expect([...offered({ ...p, availableDecisions: ["cancel", "decline"] }, false)]).toEqual([["deny", "decline"]]);
  expect(offered({ ...p, proposedExecpolicyAmendment: ["git"] }, false).has("allowAlways")).toBe(false);
  expect([...offered({ kind: "humanCommand", ...p }, false).keys()]).toEqual(["allowOnce", "deny"]);
  expect([...offered({}, true).keys()]).toEqual(["allowOnce", "allowSession", "deny"]);
});

it("Codex 持久授权写明规则，没有给出的保存位置留空；补丁有 diff 时题面不重复原始输入", async () => {
  const { signal } = new AbortController();
  const ask = vi.fn<TurnCallbacks["requestPermission"]>().mockResolvedValue("allowOnce");
  const callbacks = { signal, requestPermission: ask, askQuestion: vi.fn() };
  const run = async (method: string, params: Fields) => {
    await approve(method, params, new CodexItems().callbackTool(method, { itemId: "i", ...params }), callbacks, signal);
    return ask.mock.calls.at(-1)![0];
  };
  const command = "item/commandExecution/requestApproval";
  expect((await run(command, { command: "x", proposedExecpolicyAmendment: ["bash", "-lc", "ls -a"] })).grant)
    .toEqual({ decision: "allowAlways", rules: [{ type: "commandPrefix", value: 'bash -lc "ls -a"' }] });
  expect((await run(command, { command: "x", proposedNetworkPolicyAmendments: [{ action: "allow", host: "a.dev" }] })).grant)
    .toEqual({ decision: "allowAlways", rules: [{ type: "host", value: "a.dev" }] });
  expect((await run(command, { command: "x" })).grant).toBeUndefined();
  const patch = await run("item/fileChange/requestApproval", { changes: [{ path: "a.txt", kind: { type: "add" }, diff: "secret-body" }] });
  expect(patch.tool.content).toMatchObject([{ type: "diff", path: "a.txt", additions: 1 }]);
  expect(patch.prompt).not.toContain("a.txt");
  expect(await run(command, { reason: "View files", command: "ls -a", availableDecisions: ["accept", "decline"] }))
    .toMatchObject({ prompt: "View files", tool: { command: "ls -a" } });
  expect(patch.prompt).not.toContain("secret-body");
});

it("Codex 默认不覆盖设置，权限映射与审查人必须一致", () => {
  expect(threadOptions({})).toEqual({});
  expect(threadOptions({ permissionMode: "approval-required" })).toEqual({
    approvalPolicy: "untrusted", sandbox: "read-only", approvalsReviewer: "user",
  });
  expect(threadOptions({ permissionMode: "auto-accept-edits" })).toEqual({
    approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user",
  });
  expect(threadOptions({ permissionMode: "auto" })).toEqual({
    approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review",
  });
  expect(threadOptions({ permissionMode: "full-access" })).toEqual({
    approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user",
  });
  expect(() => checkSettings("r", { permissionMode: "auto" }, {
    approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" }, approvalsReviewer: "user",
  })).toThrow(expect.objectContaining({ detail: { type: "UnsupportedCapability", runtimeId: "r",
    capability: "permissionModes", permissionMode: "auto" } }));
});

function lane() {
  const mapper = new CodexItems();
  const events: RuntimeEvent[] = [];
  const emit = (method: string, params: Fields) => events.push(...mapper.read({ method, params }));
  const item = (state: "started" | "completed", item: Fields) => emit("item/" + state, { item });
  return { mapper, events, emit, item };
}

it("Codex 思考只选一个来源，按段收尾，计划正文与步骤分别更新", () => {
  const { emit, item, mapper } = lane();
  const itemId = "r";
  emit("item/reasoning/summaryTextDelta", { itemId, summaryIndex: 0, delta: "part" });
  emit("item/reasoning/textDelta", { itemId, contentIndex: 0, delta: "duplicate" });
  emit("item/reasoning/summaryTextDelta", { itemId, summaryIndex: 1, delta: "next" });
  item("completed", { id: itemId, type: "reasoning", summary: ["first", "second"], content: ["hidden"] });
  emit("turn/plan/updated", { plan: [{ step: "look", status: "inProgress" }] });
  expect(mapper.items.get("turn-plan")).toMatchObject({ steps: [{ status: "running" }] });
  emit("turn/plan/updated", { plan: [{ step: "look", status: "completed" }] });
  emit("item/plan/delta", { itemId: "plan", delta: "title" });
  item("completed", { id: "plan", type: "plan", text: "body" });
  expect([...mapper.items.values()]).toMatchObject([
    { type: "reasoning", status: "completed", text: "first" },
    { type: "reasoning", status: "completed", text: "second" },
    { type: "plan", status: "completed", steps: [{ text: "look", status: "completed" }] },
    { type: "plan", status: "completed", steps: [], text: "body" },
  ]);
});

it("Codex 补丁替换不叠加，按轮补丁只在缺少文件级事件时补齐", () => {
  const diff = "@@ -1 +1 @@\n-old\n+new\n";
  const aggregate = "diff --git a/a b/a\n--- a/a\n+++ b/a\n" + diff;
  const a = lane();
  a.emit("turn/diff/updated", { diff: aggregate });
  a.item("started", { type: "fileChange", id: "patch", changes: [{ path: "old", diff }] });
  a.emit("item/fileChange/patchUpdated", { itemId: "patch", changes: [
    { path: "a", kind: { type: "update", move_path: "renamed" }, diff },
  ] });
  a.item("completed", { type: "fileChange", id: "patch", changes: [], status: "completed" });
  expect([...a.mapper.finish("completed")]).toEqual([]);
  expect([...a.mapper.items.values()]).toMatchObject([{ kind: "move", content: [
    { path: "renamed", additions: 1, deletions: 1, hunks: [{ oldText: "old\n", newText: "new\n" }] },
  ] }]);
  const b = lane();
  b.emit("turn/diff/updated", { diff: aggregate });
  expect([...b.mapper.finish("completed")]).toMatchObject([{ item: { kind: "edit", content: [{ path: "a" }] } }]);
  expect(unifiedDiff("a", "@@ -0,0 +1,2 @@\n+one\r\n+two\n\\ No newline at end of file\n"))
    .toMatchObject({ additions: 2, hunks: [{ oldStart: 1, newStart: 1, oldText: "", newText: "one\r\ntwo" }] });
});

it("Codex 命令终稿修正增量，保留退出码和用量窗口，MCP 与搜索支持引用", () => {
  const { emit, item, events, mapper } = lane();
  const cmd = { id: "c", type: "commandExecution", command: "pwd", cwd: "/here" };
  item("started", cmd);
  emit("item/commandExecution/outputDelta", { itemId: "c", delta: "stale" });
  item("completed", { ...cmd, aggregatedOutput: "real\n", exitCode: 2 });
  item("completed", { type: "webSearch", id: "web", query: "test", action: { url: "https://example.org" } });
  item("completed", { type: "mcpToolCall", id: "mcp", server: "docs", tool: "read_file", arguments: ["p"],
    result: { content: [{ type: "text", text: "OK" }, { type: "resource_link", uri: "file:///p", name: "p" }] } });
  emit("thread/tokenUsage/updated", { tokenUsage: {
    total: { inputTokens: 300, outputTokens: 50, totalTokens: 350 }, last: { totalTokens: 44 }, modelContextWindow: 128000,
  } });
  expect(events.at(-1)).toMatchObject({ contextUsedTokens: 44, contextLimitTokens: 128000, inputTokens: 300, outputTokens: 50 });
  expect([...mapper.items.values()]).toMatchObject([
    { output: "real\n", exitCode: 2, status: "failed" },
    { kind: "search", content: [{ type: "ref", uri: "https://example.org" }] },
    { kind: "read", rawInput: ["p"], content: [{ type: "markdown", text: "OK" }, { type: "ref" }] },
  ]);
});

it("Codex 子线程没有原文时，回答的回显不当作任务", () => {
  const mapper = new CodexItems("child");
  const message = (id: string, text: string, clientId?: string) =>
    [...mapper.item({ type: "userMessage", id, clientId, content: [{ type: "text", text }] }, true)];
  message("echo", "yes", "answer");
  expect(mapper.task).toBeUndefined();
  message("input", "check docs");
  expect(mapper.task).toBe("check docs");
});
