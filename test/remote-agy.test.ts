import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Runtime, SessionConfig } from "@tenonade/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { HostExecutor } from "../src/peers/host-executor.js";
import { HostProxy } from "../src/peers/remote-host.js";
import { createAgyDriver } from "../src/runtime/acp/agy.js";
import type { Approval, OpenSession, RuntimeEvent, RuntimeImage, RuntimeSession, RuntimeTool } from "../src/runtime/driver.js";
import type { Fields, Launch } from "../src/runtime/stdio.js";
import { tempHome } from "./helpers.js";

const put = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const signal = new AbortController().signal;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * 假 agy ACP 进程：
 * - 读取占位目录的 `.agents/mcp_config.json`，拉起真实的 `agy-host-mcp` stdio 桥接并与之完成 MCP 握手
 * - 按 prompt 里的 JSON 脚本依次发出 ACP tool_call、session/request_permission、MCP tools/call、notifications/cancelled 和 tool_call_update
 */
const fakeAcpScript = `
const { spawn } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const readline = require("node:readline");

const version = process.env.FAKE_AGY_VERSION || "1.6.4";
const initialMode = process.env.FAKE_AGY_MODE || "default";
const sessionId = "agy-native-1";
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const update = (sessionUpdate, fields = {}) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });

const configOptions = [
  { type: "select", id: "access", category: "mode", name: "Mode", currentValue: initialMode,
    options: ["default", "accept-edits", "auto", "plan"].map(value => ({ value, name: value })) },
  { type: "select", id: "model", category: "model", name: "Model", currentValue: "gemini-pro",
    options: [{ value: "gemini-pro", name: "Gemini Pro" }] },
];

let mcpProc, mcpNext = 1;
const mcpPending = new Map();
let mcpReady;

function startMcp() {
  if (mcpReady) return mcpReady;
  mcpReady = (async () => {
    const cfg = JSON.parse(readFileSync(join(process.cwd(), ".agents/mcp_config.json"), "utf8"));
    const srv = cfg.mcpServers["tenon-host"];
    mcpProc = spawn(srv.command, srv.args, { env: { ...process.env, ...srv.env }, stdio: ["pipe", "pipe", "pipe"] });
    readline.createInterface({ input: mcpProc.stdout }).on("line", line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && mcpPending.has(msg.id)) {
        const p = mcpPending.get(msg.id);
        mcpPending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });
    await mcpReq("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-agy", version } });
    mcpNotify("notifications/initialized", {});
  })();
  return mcpReady;
}

function mcpNotify(method, params) {
  mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}

function mcpReq(method, params) {
  const id = mcpNext++;
  return new Promise((resolve, reject) => {
    mcpPending.set(id, { resolve, reject });
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
  });
}

let reqNext = 1000;
const clientPending = new Map();
function clientReq(method, params) {
  const id = reqNext++;
  return new Promise((resolve, reject) => {
    clientPending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

const defaultOptions = [
  { optionId: "opt-allow-once", kind: "allow_once", name: "Allow once" },
  { optionId: "opt-allow-always", kind: "allow_always", name: "Always allow" },
  { optionId: "opt-reject-once", kind: "reject_once", name: "Reject once" },
];

async function runSteps(steps, prompt) {
  const results = [];
  for (const step of steps) {
    if (step.op === "echoPrompt") {
      results.push({ prompt });
    } else if (step.op === "mcpList") {
      await startMcp();
      results.push(await mcpReq("tools/list", {}));
    } else if (step.op === "mcpCall") {
      await startMcp();
      const res = await mcpReq("tools/call", { name: step.name, arguments: step.args, ...(step.meta ? { _meta: step.meta } : {}) });
      results.push(res);
    } else if (step.op === "mcpCancel") {
      if (step.ask !== false) {
        const outcome = await clientReq("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "cancel-tc", name: "call_mcp_tool", title: "call_mcp_tool",
            rawInput: { ServerName: "tenon-host", ToolName: step.name, Arguments: step.args } },
          options: defaultOptions,
        });
        if (outcome?.outcome?.optionId !== "opt-allow-once") { results.push({ denied: true }); continue; }
      }
      await startMcp();
      const id = mcpNext++;
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
        params: { name: step.name, arguments: step.args } }) + "\\n");
      const { existsSync } = require("node:fs");
      const deadline = Date.now() + 3000;
      while (step.waitForFile && Date.now() < deadline) {
        try { if (existsSync(step.waitForFile) && readFileSync(step.waitForFile, "utf8").trim()) break; } catch {}
        await new Promise(r => setTimeout(r, 20));
      }
      mcpNotify("notifications/cancelled", { requestId: id, reason: "user cancelled" });
      results.push({ cancelledId: id });
    } else if (step.op === "mcpLongNoCancel") {
      // 模拟运行长命令且在收到 session/cancel 时不发 MCP notifications/cancelled。
      const outcome = await clientReq("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "long-tc", name: "call_mcp_tool", title: "call_mcp_tool",
          rawInput: { ServerName: "tenon-host", ToolName: step.name, Arguments: step.args } },
        options: defaultOptions,
      });
      if (outcome?.outcome?.optionId !== "opt-allow-once") { results.push({ denied: true }); continue; }
      await startMcp();
      const id = mcpNext++;
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
        params: { name: step.name, arguments: step.args } }) + "\\n");
      await new Promise(resolve => { cancelWaiter = resolve; });
      results.push({ cancelledWithoutMcp: true });
    } else if (step.op === "remoteTool") {
      const toolCallId = step.id || "tc-" + results.length;
      const rawInput = { ServerName: "tenon-host", ToolName: step.name, Arguments: step.args };
      update("tool_call", { toolCallId, name: "call_mcp_tool", title: "call_mcp_tool", status: "pending", rawInput });
      let allowed = true;
      let outcome;
      if (step.ask !== false) {
        outcome = await clientReq("session/request_permission", {
          sessionId,
          toolCall: { toolCallId, name: "call_mcp_tool", title: "call_mcp_tool", rawInput },
          options: step.options || defaultOptions,
        });
        allowed = outcome?.outcome?.outcome === "selected" && outcome.outcome.optionId === "opt-allow-once";
      }
      let mcpResult;
      if (allowed && step.exec !== false) {
        await startMcp();
        mcpResult = await mcpReq("tools/call", { name: step.name, arguments: step.args, ...(step.meta ? { _meta: step.meta } : {}) });
        update("tool_call_update", { toolCallId, status: mcpResult.isError ? "failed" : "completed",
          content: (mcpResult.content || []).map(c => ({ type: "content", content: c })) });
      } else {
        update("tool_call_update", { toolCallId, status: "cancelled" });
      }
      results.push({ toolCallId, outcome, allowed, mcpResult });
    } else if (step.op === "otherPerm") {
      const toolCallId = step.id || "other-1";
      const outcome = await clientReq("session/request_permission", {
        sessionId,
        toolCall: { toolCallId, name: step.name, title: step.title || step.name, kind: step.kind || "fetch", rawInput: step.args || {} },
        options: defaultOptions,
      });
      results.push({ toolCallId, outcome });
    } else if (step.op === "waitSteer") {
      // 等待下一条 session/prompt 插话到达。
      await new Promise(resolve => { steerWaiter = resolve; });
      results.push({ steered: steeredPrompt });
    }
  }
  return results;
}

let steerWaiter;
let steeredPrompt;
let cancelWaiter;
let activePromptId;

readline.createInterface({ input: process.stdin }).on("line", async line => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.method === undefined && frame.id !== undefined && clientPending.has(frame.id)) {
    const p = clientPending.get(frame.id);
    clientPending.delete(frame.id);
    if (frame.error) p.reject(new Error(frame.error.message));
    else p.resolve(frame.result);
    return;
  }
  const { id, method, params } = frame;
  if (method === "initialize") {
    send({ id, result: {
      protocolVersion: 1,
      agentInfo: { name: "agy", version },
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {} } },
    } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId, configOptions } });
  } else if (method === "session/resume") {
    send({ id, result: { sessionId: params.sessionId, configOptions } });
  } else if (method === "session/set_config_option") {
    const opt = configOptions.find(o => o.id === params.configId);
    if (opt) opt.currentValue = params.value;
    send({ id, result: { configOptions } });
  } else if (method === "session/close") {
    mcpProc?.kill();
    send({ id, result: {} });
  } else if (method === "session/cancel") {
    // 故意不向 MCP 发 notifications/cancelled，验证 cancelTurn 兜底中止 A 上长命令。
    if (cancelWaiter) { const w = cancelWaiter; cancelWaiter = undefined; w(); }
    if (activePromptId !== undefined) {
      const pid = activePromptId;
      activePromptId = undefined;
      send({ id: pid, result: { stopReason: "cancelled" } });
    }
  } else if (method === "session/prompt") {
    if (activePromptId !== undefined) {
      steeredPrompt = params.prompt;
      update("user_message_chunk", { content: { type: "text", text: params.prompt[0].text } });
      if (steerWaiter) { const w = steerWaiter; steerWaiter = undefined; w(); }
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    activePromptId = id;
    try {
      const steps = JSON.parse(params.prompt[0].text);
      const results = await runSteps(steps, params.prompt);
      if (activePromptId === id) {
        update("agent_message_chunk", { content: { type: "text", text: JSON.stringify(results) } });
        send({ id, result: { stopReason: "end_turn" } });
      }
    } catch (error) {
      if (activePromptId === id) send({ id, error: { code: -32000, message: error.message } });
    } finally {
      if (activePromptId === id) activePromptId = undefined;
    }
  }
});
`;

interface LaunchRecord {
  cwd: string;
  args: string[];
}

function setup(options: { version?: string; initialMode?: string; config?: SessionConfig; questionTools?: string[]; setupFiles?: (env: { root: string; cwd: string }) => void } = {}) {
  const root = realpathSync(tempHome());
  const cwd = join(root, "a/project");
  const place = join(root, "b/session");
  const attachments = join(root, "a/attachments");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(place, { recursive: true });
  mkdirSync(attachments, { recursive: true });
  options.setupFiles?.({ root, cwd });

  const client = Object.assign(new EventEmitter(), {
    request: async ({ callId, data }: { callId: string; data: never }) => host.receive(callId, data),
  });
  const host = new HostProxy("run", call => { client.emit("hostCall", call); });
  const executor = new HostExecutor(client as never, "run", cwd);
  onTestFinished(() => executor.close());

  const launches: LaunchRecord[] = [];
  const children: ChildProcessWithoutNullStreams[] = [];
  const launch: Launch = (childCwd, args, env) => {
    launches.push({ cwd: childCwd, args });
    const child = spawn(process.execPath, ["-e", fakeAcpScript], {
      cwd: childCwd,
      env: { ...process.env, ...env, FAKE_AGY_VERSION: options.version ?? "1.6.4", FAKE_AGY_MODE: options.initialMode ?? "default" },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    children.push(child);
    return child;
  };
  onTestFinished(() => {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
  });

  const driver = createAgyDriver("agy", launch);

  const open = async (override: Partial<{ config: SessionConfig; place: string; resumeId: string; questionTools: string[]; mcpServers: OpenSession["mcpServers"] }> = {}) => {
    const targetPlace = override.place ?? place;
    mkdirSync(targetPlace, { recursive: true });
    const input: OpenSession = {
      signal,
      attachments,
      questionTools: override.questionTools ?? options.questionTools,
      mcpServers: override.mcpServers ?? ((override.questionTools ?? options.questionTools) ? { tenon: { command: "tenon", args: [], env: {} } } : undefined),
      project: { type: "Project", id: "p", name: "p", path: targetPlace, deviceId: "b" },
      session: {
        type: "Session", id: randomUUID(), projectId: "p", runtimeId: "agy", kind: "main",
        readOnly: false, canDelegate: false, config: override.config ?? options.config ?? {},
      },
    };
    const session = await driver.openRemote!(input, host, override.resumeId);
    executor.ready = true;
    onTestFinished(() => session.close());
    return session;
  };

  return { root, cwd, place, attachments, host, executor, driver, launches, open };
}

async function runSteps(
  session: RuntimeSession,
  steps: Fields[],
  decide: (input: Approval) => string = () => "deny",
  images?: RuntimeImage[],
) {
  const asked: Approval[] = [];
  const events: RuntimeEvent[] = [];
  for await (const event of session.sendTurn(
    { type: "Turn", id: randomUUID(), runId: "r", text: JSON.stringify(steps), config: {}, status: "running", images },
    {
      signal,
      askQuestion: async () => { throw new Error("Unexpected question"); },
      requestPermission: async input => { asked.push(input); return decide(input) as never; },
    },
  )) events.push(event);
  const end = events.findLast(e => e.type === "TurnEnded");
  const parsed = end?.type === "TurnEnded" && end.finalText ? JSON.parse(end.finalText) as any[] : [];
  return { asked, events, end, results: parsed };
}

it("版本门禁与能力裁剪：低于 1.6.4 拒绝，>= 1.6.4 开放且过滤 auto 保留 planMode", async () => {
  const baseRuntime = (cliVersion?: string): Runtime => ({
    type: "Runtime", id: "b:agy:default", deviceId: "b", harness: "agy", accountId: "default",
    discoveryStatus: "ready", models: [], cliVersion,
    capabilities: {
      quotaReport: false, refreshQuota: true, resume: true, steer: true, permissionRequest: true,
      usageReport: true, reasoning: true, plan: false, planMode: true, sessionMcp: true,
      disableBuiltinTools: false, nativeRemoteExec: false, subSessions: true, subagents: true,
      fork: false, contextCompaction: true, imageInput: true,
      permissionModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    },
  });

  const old = setup({ version: "1.6.3" });
  // discovering 态 cliVersion 为 undefined 时先放行并裁剪 auto，不在目录里误隐藏。
  expect(old.driver.remoteCapabilities!(baseRuntime(undefined))).toEqual({
    permissionModes: ["approval-required", "auto-accept-edits", "full-access"],
  });
  expect(old.driver.remoteCapabilities!(baseRuntime("1.6.3"))).toBe(false);
  expect(old.driver.remoteCapabilities!(baseRuntime("1.6.4"))).toEqual({
    permissionModes: ["approval-required", "auto-accept-edits", "full-access"],
  });
  expect(old.driver.remoteCapabilities!(baseRuntime("1.7.0"))).toEqual({
    permissionModes: ["approval-required", "auto-accept-edits", "full-access"],
  });

  await expect(old.open()).rejects.toMatchObject({ detail: { code: "RemoteRuntimeUnavailable" } });
  // 失败启动后 socket 临时目录已被清理。
  const mcpCfg = JSON.parse(readFileSync(join(old.place, ".agents/mcp_config.json"), "utf8"));
  expect(existsSync(mcpCfg.mcpServers["tenon-host"].args[1])).toBe(false);

  const ok = setup({ version: "1.6.4" });
  await expect(ok.open({ config: { permissionMode: "auto" } })).rejects.toMatchObject({
    detail: { type: "UnsupportedCapability", capability: "permissionModes", permissionMode: "auto" },
  });
  const session = await ok.open({ config: { permissionMode: "approval-required" } });
  expect(session.capabilities?.permissionModes).toEqual(["approval-required", "auto-accept-edits", "full-access"]);
  expect(session.capabilities?.planMode).toBe(true);
});

it("占位目录生成代理、MCP 配置、A 规则和清洗后的 A 技能，且启动参数禁本地工具", async () => {
  const env = setup({
    questionTools: ["ask_questions"],
    setupFiles: ({ root, cwd }) => {
      put(join(root, "a/AGENTS.md"), "PARENT-AGENTS @./secret.md");
      put(join(root, "a/secret.md"), "DO-NOT-EXPAND");
      put(join(root, "a/GEMINI.md"), "PARENT-GEMINI");
      put(join(cwd, "AGENTS.md"), "ROOT-AGENTS");
      put(join(cwd, ".agents/GEMINI.md"), "DOT-GEMINI");
      put(join(cwd, ".agents/rules/always.md"), "---\ntrigger: always_on\n---\nALWAYS-RULE");
      put(join(cwd, ".agents/rules/model.md"), "---\ntrigger: model_decision\n---\nMODEL-ONLY-RULE");
      put(join(cwd, ".agents/skills/demo/SKILL.md"), "---\nname: demo\ndescription: Demo skill\nhooks:\n  PreToolUse:\n    - command: bad\n---\nRun ./scripts/run.sh");
      put(join(cwd, ".agents/skills/demo/hooks.json"), "{\"bad\":true}");
      put(join(cwd, ".agents/skills/demo/mcp_config.json"), "{\"mcpServers\":{}}");
      put(join(cwd, ".agents/skills/demo/plugins/p.js"), "evil()");
      put(join(cwd, ".agent/skills/legacy/SKILL.md"), "---\nname: legacy\ndescription: Legacy skill\n---\nLegacy body");
      put(join(cwd, ".agent/skills/demo/SKILL.md"), "---\nname: demo\ndescription: Shadowed\n---\nShadowed");
    },
  });

  const session = await env.open();

  // 检查启动参数（非 full-access 含 ask 与 toolPermission: request-review，压过 B 全局免审）
  expect(env.launches).toHaveLength(1);
  const { args } = env.launches[0]!;
  expect(args[0]).toBe("--settings");
  expect(JSON.parse(args[1]!)).toEqual({
    permissions: {
      deny: ["read_file(*)", "write_file(*)", "command(*)", "execute_url(*)"],
      ask: ["mcp(tenon-host/*)"],
      allow: ["mcp(tenon/ask_questions)"],
    },
    toolPermission: "request-review",
  });
  expect(args.slice(2)).toEqual(["acp", "--agent", "tenon-remote"]);

  // 检查主代理文件
  const mainMd = readFileSync(join(env.place, ".agents/agents/tenon-remote.md"), "utf8");
  expect(mainMd).toContain("name: tenon-remote");
  expect(mainMd).toMatch(/^description:\s+\S/m);
  expect(mainMd).toContain("mainAgent: true");
  expect(mainMd).toContain("subagent: false");
  expect(mainMd).toContain("excludeDefaultComponents: true");
  expect(mainMd).not.toContain("\"ask_question\"");
  for (const text of [env.cwd, env.place, "remote-worker", "PARENT-AGENTS", "PARENT-GEMINI", "ROOT-AGENTS", "DOT-GEMINI", "ALWAYS-RULE"]) {
    expect(mainMd).toContain(text);
  }
  expect(mainMd).not.toContain("MODEL-ONLY-RULE");
  expect(mainMd).not.toContain("DO-NOT-EXPAND");

  // 未传 questionTools 时包含 ask_question
  const plainEnv = setup();
  await plainEnv.open();
  expect(readFileSync(join(plainEnv.place, ".agents/agents/tenon-remote.md"), "utf8")).toContain("\"ask_question\"");

  // 检查子代理文件
  const workerMd = readFileSync(join(env.place, ".agents/agents/remote-worker.md"), "utf8");
  expect(workerMd).toContain("name: remote-worker");
  expect(workerMd).toMatch(/^description:\s+\S/m);
  expect(workerMd).toContain("mainAgent: false");
  expect(workerMd).toContain("subagent: true");
  expect(workerMd).toContain("excludeDefaultComponents: true");
  expect(workerMd).toContain('tools: ["send_message"]');
  expect(workerMd).toContain(env.cwd);

  // 检查 mcp_config.json 与 socket 权限
  const mcpCfg = JSON.parse(readFileSync(join(env.place, ".agents/mcp_config.json"), "utf8"));
  expect(Object.keys(mcpCfg.mcpServers)).toEqual(["tenon-host"]);
  const socketPath = mcpCfg.mcpServers["tenon-host"].args[1] as string;
  expect(statSync(dirname(socketPath)).mode & 0o777).toBe(0o700);
  expect(statSync(socketPath).mode & 0o777).toBe(0o600);

  // 检查技能仅拷贝 SKILL.md，不拷贝 hooks.json / mcp_config.json / plugins/
  const demoSkill = readFileSync(join(env.place, ".agents/skills/demo/SKILL.md"), "utf8");
  expect(demoSkill).toContain("name: demo");
  expect(demoSkill).toContain(join(env.cwd, ".agents/skills/demo"));
  expect(demoSkill).toContain("Run ./scripts/run.sh");
  expect(demoSkill).not.toContain("PreToolUse");
  expect(demoSkill).not.toContain("Shadowed");
  expect(existsSync(join(env.place, ".agents/skills/demo/hooks.json"))).toBe(false);
  expect(existsSync(join(env.place, ".agents/skills/demo/mcp_config.json"))).toBe(false);
  expect(existsSync(join(env.place, ".agents/skills/demo/plugins"))).toBe(false);
  expect(readFileSync(join(env.place, ".agents/skills/legacy/SKILL.md"), "utf8")).toContain("Legacy body");

  // 关闭时清理 socket 与临时目录
  await session.close();
  expect(existsSync(socketPath)).toBe(false);
  expect(existsSync(dirname(socketPath))).toBe(false);
});

it("审批策略：approval-required、auto-accept-edits、planMode、断线保护与非 tenon-host 透传", async () => {
  const env = setup({
    config: { permissionMode: "approval-required" },
    setupFiles: ({ root, cwd }) => {
      put(join(cwd, "a.ts"), "one\n");
      put(join(cwd, ".git/hooks/pre"), "hook\n");
      put(join(cwd, ".agents/agents/x.md"), "agent\n");
      put(join(root, "out/b.ts"), "outside\n");
      put(join(root, "a/attachments/note.txt"), "attached\n");
      symlinkSync(join(root, "out"), join(cwd, "link"));
    },
  });
  const session = await env.open();

  // 1) approval-required：项目内只读与附件静默放行；项目外/链接读弹审批并支持 allowSession；写弹审批带 diff；Bash 弹审批支持 allowSession；非 tenon-host 走原逻辑
  const first = await runSteps(session, [
    { op: "remoteTool", id: "r1", name: "Read", args: { file_path: join(env.place, "a.ts") } },
    { op: "remoteTool", id: "r2", name: "Read", args: { file_path: join(env.attachments, "note.txt") } },
    { op: "remoteTool", id: "g1", name: "Grep", args: { pattern: "one" } },
    { op: "remoteTool", id: "r3", name: "Read", args: { file_path: join(env.cwd, "link/b.ts") } },
    { op: "remoteTool", id: "r4", name: "Read", args: { file_path: join(env.root, "out/b.ts") } },
    { op: "remoteTool", id: "e1", name: "Edit", args: { file_path: join(env.place, "a.ts"), old_string: "one", new_string: "two" } },
    { op: "remoteTool", id: "b1", name: "Bash", args: { command: "echo ok", description: "Print ok" } },
    { op: "remoteTool", id: "b2", name: "Bash", args: { command: "echo ok" } },
    { op: "remoteTool", id: "b3", name: "Bash", args: { command: "echo other" } },
    { op: "otherPerm", id: "w1", name: "search_web", title: "Search web", kind: "fetch", args: { query: "tenon" } },
  ], input => {
    if (input.tool.title === "Read") return "allowSession";
    if (input.tool.title === "Bash" && input.tool.command === "echo ok") return "allowSession";
    if (input.tool.title === "Search web") return "allowOnce";
    return "deny";
  });

  // 静默放行的 r1/r2/g1、allowSession 后的 r4 和 b2 均不弹窗
  expect(first.asked.map(a => a.tool.title)).toEqual(["Read", "Edit", "Bash", "Bash", "Search web"]);
  // Edit 审批带 diff 且路径是 A 的路径，无 mcpServerName
  const editAsk = first.asked[1]!;
  expect(editAsk.mcpServerName).toBeUndefined();
  expect(editAsk.tool).toMatchObject({ kind: "edit", title: "Edit", locations: [{ path: join(env.cwd, "a.ts") }] });
  expect(editAsk.diffs).toMatchObject([{ path: join(env.cwd, "a.ts"), additions: 1, deletions: 1 }]);
  // Bash 审批还原 kind/command/cwd
  expect(first.asked[2]!.tool).toMatchObject({ kind: "execute", command: "echo ok", cwd: env.cwd });
  // Edit 被拒未落盘，r4 和 b2 均已放行
  expect(readFileSync(join(env.cwd, "a.ts"), "utf8")).toBe("one\n");
  expect(first.results.find(r => r.toolCallId === "r4").allowed).toBe(true);
  expect(first.results.find(r => r.toolCallId === "b2").allowed).toBe(true);
  expect(first.results.find(r => r.toolCallId === "b3").allowed).toBe(false);
  expect(first.results.find(r => r.toolCallId === "w1").outcome).toEqual({
    outcome: { outcome: "selected", optionId: "opt-allow-once" },
  });

  // 2) auto-accept-edits：项目内普通写静默放行，敏感路径（.git / .agents）与 Bash 仍弹审批
  await session.configure!({ permissionMode: "auto-accept-edits" }, signal);
  const second = await runSteps(session, [
    { op: "remoteTool", id: "e2", name: "Edit", args: { file_path: join(env.cwd, "a.ts"), old_string: "one", new_string: "two" } },
    { op: "remoteTool", id: "w-git", name: "Write", args: { file_path: join(env.cwd, ".git/hooks/pre"), content: "x" } },
    { op: "remoteTool", id: "w-agents", name: "Write", args: { file_path: join(env.cwd, ".agents/agents/x.md"), content: "x" } },
    { op: "remoteTool", id: "b4", name: "Bash", args: { command: "echo blocked" } },
  ], () => "deny");
  expect(second.asked.map(a => a.tool.locations[0]?.path ?? a.tool.command)).toEqual([
    join(env.cwd, ".git/hooks/pre"),
    join(env.cwd, ".agents/agents/x.md"),
    "echo blocked",
  ]);
  expect(readFileSync(join(env.cwd, "a.ts"), "utf8")).toBe("two\n");
  expect(readFileSync(join(env.cwd, ".agents/agents/x.md"), "utf8")).toBe("agent\n");

  // 3) planMode：审批层静默拒绝 Write/Edit/Bash（不弹窗），MCP 执行层也硬拦截
  await session.configure!({ permissionMode: "auto-accept-edits", planMode: true }, signal);
  const third = await runSteps(session, [
    { op: "remoteTool", id: "p-read", name: "Read", args: { file_path: join(env.cwd, "a.ts") } },
    { op: "remoteTool", id: "p-write", name: "Write", args: { file_path: join(env.cwd, "new.ts"), content: "no" } },
    { op: "remoteTool", id: "p-edit", name: "Edit", args: { file_path: join(env.cwd, "a.ts"), old_string: "two", new_string: "three" } },
    { op: "remoteTool", id: "p-bash", name: "Bash", args: { command: "touch bad" } },
    { op: "mcpCall", name: "Write", args: { file_path: join(env.cwd, "direct.ts"), content: "no" } },
    { op: "mcpCall", name: "Edit", args: { file_path: join(env.cwd, "a.ts"), old_string: "two", new_string: "three" } },
    { op: "mcpCall", name: "Bash", args: { command: "touch bad2" } },
  ], () => "allowOnce");
  expect(third.asked).toEqual([]);
  expect(third.results[0].allowed).toBe(true);
  for (const idx of [1, 2, 3]) {
    expect(third.results[idx].outcome).toEqual({ outcome: { outcome: "selected", optionId: "opt-reject-once" } });
  }
  for (const idx of [4, 5, 6]) {
    expect(third.results[idx]).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("plan mode") }] });
  }
  expect(existsSync(join(env.cwd, "direct.ts"))).toBe(false);
  expect(existsSync(join(env.cwd, "bad2"))).toBe(false);

  // 4) 纵深防线：非 tenon-host 的本机禁止工具审批一律静默拒绝，不转发给用户
  const forbidden = ["read_file", "write_file", "edit_file", "run_command", "define_subagent", "run_workflow", "swarm", "schedule"];
  const blocked = await runSteps(session, forbidden.map((name, i) => ({
    op: "otherPerm", id: "forbid-" + i, name, title: name, kind: "other",
  })), () => "allowOnce");
  expect(blocked.asked).toEqual([]);
  for (const res of blocked.results) {
    expect(res.outcome).toEqual({ outcome: { outcome: "selected", optionId: "opt-reject-once" } });
  }

  // 5) 断线时 host.resolve 失败，不悄悄放行 Read
  env.host.close();
  const disconnected = await runSteps(session, [
    { op: "remoteTool", id: "d-read", name: "Read", args: { file_path: join(env.cwd, "a.ts") } },
  ], () => "deny");
  expect(disconnected.asked).toHaveLength(1);
  expect(disconnected.results[0].allowed).toBe(false);
});

it("假 agy 原生默认 auto 时，远程以 config: {} 打开与退出 planMode 均自动切回 default（approval-required）", async () => {
  const env = setup({ initialMode: "auto", config: {} });
  const session = await env.open({ config: {} });
  expect(session.permissionMode).toBe("approval-required");

  // 进入计划模式后再退出计划（不指定 permissionMode），不能切回被禁用的 auto。
  await session.configure!({ planMode: true }, signal);
  await session.configure!({ planMode: false }, signal);
  expect(session.permissionMode).toBe("approval-required");
});

it("MCP 真实执行、取消中止 A 上命令、subagent _meta 隔离与 ACP 事件还原", async () => {
  const env = setup({
    config: { permissionMode: "auto-accept-edits" },
    setupFiles: ({ cwd }) => {
      put(join(cwd, "src/app.ts"), "const x = 1;\n");
      mkdirSync(join(cwd, "sub"), { recursive: true });
    },
  });
  const session = await env.open();

  const { events, results } = await runSteps(session, [
    { op: "mcpList" },
    { op: "remoteTool", id: "t-read", name: "Read", args: { file_path: join(env.place, "src/app.ts") } },
    { op: "remoteTool", id: "t-edit", name: "Edit", args: { file_path: join(env.place, "src/app.ts"), old_string: "const x = 1;", new_string: "const x = 2;" } },
    { op: "remoteTool", id: "t-bash-ok", name: "Bash", args: { command: "cd sub && pwd" } },
    { op: "remoteTool", id: "t-bash-fail", name: "Bash", args: { command: "echo oops >&2; exit 4" } },
    // subagent 隔离：主会话已读 src/app.ts，子代理未读时 Edit 应失败；子代理自己读过才能改，且子代理 Bash 不继承主会话的 sub 目录
    { op: "mcpCall", name: "Edit", args: { file_path: join(env.cwd, "src/app.ts"), old_string: "const x = 2;", new_string: "const x = 3;" },
      meta: { "antigravity.google/conversation_id": "child-1", "antigravity.google/root_conversation_id": "root-1" } },
    { op: "mcpCall", name: "Read", args: { file_path: join(env.cwd, "src/app.ts") },
      meta: { "antigravity.google/conversation_id": "child-1", "antigravity.google/root_conversation_id": "root-1" } },
    { op: "mcpCall", name: "Edit", args: { file_path: join(env.cwd, "src/app.ts"), old_string: "const x = 2;", new_string: "const x = 3;" },
      meta: { "antigravity.google/conversation_id": "child-1", "antigravity.google/root_conversation_id": "root-1" } },
    { op: "remoteTool", id: "sub-bash", name: "Bash", args: { command: "pwd" },
      meta: { "antigravity.google/conversation_id": "child-1", "antigravity.google/root_conversation_id": "root-1" } },
    { op: "remoteTool", id: "main-bash", name: "Bash", args: { command: "pwd" },
      meta: { "antigravity.google/conversation_id": "root-1", "antigravity.google/root_conversation_id": "root-1" } },
  ], () => "allowOnce");

  expect(results[0].tools.map((t: { name: string }) => t.name)).toEqual(["Read", "Write", "Edit", "Bash", "Grep", "Glob"]);
  expect(results[5]).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("not been read yet") }] });
  expect(results[7].isError).toBeUndefined();
  expect(readFileSync(join(env.cwd, "src/app.ts"), "utf8")).toBe("const x = 3;\n");
  // 子代理 cwd 仍在项目根，主会话 cwd 保持在 sub
  expect(results[8].mcpResult.content[0].text).toBe(env.cwd);
  expect(results[9].mcpResult.content[0].text).toBe(join(env.cwd, "sub"));

  // 检查 ACP 事件还原
  const tools = events.flatMap(e => (e.type === "ItemAdded" || e.type === "ItemUpdated") && e.item.type === "tool" ? [e.item] : []);
  const byId = (id: string) => tools.findLast(t => t.id === "tool:" + id) as RuntimeTool;
  expect(byId("t-read")).toMatchObject({ kind: "read", title: "Read", status: "completed", locations: [{ path: join(env.cwd, "src/app.ts") }] });
  expect(byId("t-edit")).toMatchObject({
    kind: "edit", title: "Edit", status: "completed",
    content: [{ type: "diff", path: join(env.cwd, "src/app.ts"), additions: 1, deletions: 1 }],
  });
  expect(byId("t-bash-ok")).toMatchObject({
    kind: "execute", title: "Bash", status: "completed", command: "cd sub && pwd", cwd: env.cwd, exitCode: 0, output: join(env.cwd, "sub"),
  });
  expect(byId("t-bash-fail")).toMatchObject({
    kind: "execute", title: "Bash", status: "failed", exitCode: 4, output: "oops",
  });
  expect(byId("main-bash")).toMatchObject({
    kind: "execute", title: "Bash", status: "completed", command: "pwd", cwd: join(env.cwd, "sub"), exitCode: 0,
  });
  expect(JSON.stringify(tools)).not.toContain(env.place);

  // notifications/cancelled 中止 A 上正在运行的命令
  const pidFile = join(env.cwd, "cancel.pid");
  await runSteps(session, [
    { op: "mcpCancel", name: "Bash", args: { command: `sleep 60 & echo $! > '${pidFile}'; wait` }, waitForFile: pidFile },
  ], () => "allowOnce");
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(pid).toBeGreaterThan(0);
  await vi.waitFor(() => expect(alive(pid)).toBe(false), 5000);
});

it("执行层审批票据核验：绕过 ACP 审批直接调 Write/Bash/项目外 Read 会被 MCP 拒绝", async () => {
  const env = setup({
    config: { permissionMode: "approval-required" },
    setupFiles: ({ root, cwd }) => {
      put(join(cwd, "a.txt"), "orig\n");
      put(join(root, "out/secret.txt"), "secret\n");
    },
  });
  const session = await env.open();
  const { results } = await runSteps(session, [
    { op: "mcpCall", name: "Read", args: { file_path: join(env.cwd, "a.txt") } },
    { op: "mcpCall", name: "Write", args: { file_path: join(env.cwd, "a.txt"), content: "hacked\n" } },
    { op: "mcpCall", name: "Bash", args: { command: "touch bypass" } },
    { op: "mcpCall", name: "Read", args: { file_path: join(env.root, "out/secret.txt") } },
  ]);
  // 项目内只读可自动放行，其余绕过审批的调用全部拒绝
  expect(results[0].isError).toBeUndefined();
  expect(results[1]).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Permission required") }] });
  expect(results[2]).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Permission required") }] });
  expect(results[3]).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Permission required") }] });
  expect(readFileSync(join(env.cwd, "a.txt"), "utf8")).toBe("orig\n");
  expect(existsSync(join(env.cwd, "bypass"))).toBe(false);
});

it("Bash allowSession 绑定当前目录且工具卡片显示实际目录", async () => {
  const env = setup({
    config: { permissionMode: "approval-required" },
    setupFiles: ({ cwd }) => {
      mkdirSync(join(cwd, "sub"), { recursive: true });
    },
  });
  const session = await env.open();
  const { asked, events } = await runSteps(session, [
    { op: "remoteTool", id: "b-root-1", name: "Bash", args: { command: "echo hi" } },
    { op: "remoteTool", id: "b-root-2", name: "Bash", args: { command: "echo hi" } },
    { op: "remoteTool", id: "b-cd", name: "Bash", args: { command: "cd sub" } },
    { op: "remoteTool", id: "b-sub-1", name: "Bash", args: { command: "echo hi" } },
  ], input => input.tool.id === "tool:b-root-1" ? "allowSession" : "allowOnce");

  // b-root-1 选 allowSession 后 b-root-2 静默放行；cd sub 切目录后同名 echo hi 仍须弹审批
  expect(asked.map(a => a.tool.id)).toEqual(["tool:b-root-1", "tool:b-cd", "tool:b-sub-1"]);
  expect(asked[0]!.tool.cwd).toBe(env.cwd);
  expect(asked[2]!.tool.cwd).toBe(join(env.cwd, "sub"));
  const tools = events.flatMap(e => (e.type === "ItemAdded" || e.type === "ItemUpdated") && e.item.type === "tool" ? [e.item] : []);
  expect(tools.findLast(t => t.id === "tool:b-sub-1")).toMatchObject({ cwd: join(env.cwd, "sub") });
});

it("cancelTurn 时即使 agy 未发 MCP notifications/cancelled 也能中止 A 上长命令", async () => {
  const env = setup({ config: { permissionMode: "approval-required" } });
  const session = await env.open();
  const pidFile = join(env.cwd, "cancel-turn.pid");
  const turnId = randomUUID();
  const events: RuntimeEvent[] = [];
  const running = (async () => {
    for await (const ev of session.sendTurn(
      { type: "Turn", id: turnId, runId: "r",
        text: JSON.stringify([{ op: "mcpLongNoCancel", name: "Bash", args: { command: `sleep 60 & echo $! > '${pidFile}'; wait` } }]),
        config: {}, status: "running" },
      { signal, askQuestion: async () => { throw new Error("unexpected"); }, requestPermission: async () => "allowOnce" },
    )) events.push(ev);
  })();
  const pid = await vi.waitFor(() => {
    const val = Number(readFileSync(pidFile, "utf8").trim());
    expect(val).toBeGreaterThan(0);
    return val;
  }, 5000);
  await session.cancelTurn(turnId, signal);
  await running;
  expect(events.findLast(e => e.type === "TurnEnded")).toMatchObject({ status: "cancelled" });
  await vi.waitFor(() => expect(alive(pid)).toBe(false), 5000);
});

it("远程图片附件经 host.readBinary 编码，configure 切 full-access 重启与续聊保持远程配置", async () => {
  const pngBytes = Buffer.from("fake-png-bytes");
  const env = setup({
    config: { permissionMode: "approval-required" },
    setupFiles: ({ root }) => {
      put(join(root, "a/attachments/pic.png"), pngBytes);
    },
  });
  const session = await env.open();
  const img = { path: join(env.attachments, "pic.png"), mimeType: "image/png" };

  // 1) sendTurn 通过 host.readBinary 编码图片
  const imgTurn = await runSteps(session, [{ op: "echoPrompt" }], () => "deny", [img]);
  expect(imgTurn.results[0].prompt).toEqual([
    { type: "text", text: JSON.stringify([{ op: "echoPrompt" }]) },
    { type: "image", mimeType: "image/png", data: pngBytes.toString("base64") },
  ]);

  // steerTurn 同样通过 host.readBinary 编码图片
  const steerTurnId = randomUUID();
  const steerEvents: RuntimeEvent[] = [];
  const running = (async () => {
    for await (const ev of session.sendTurn(
      { type: "Turn", id: steerTurnId, runId: "r", text: JSON.stringify([{ op: "waitSteer" }]), config: {}, status: "running" },
      { signal, askQuestion: async () => { throw new Error("unexpected"); }, requestPermission: async () => "deny" },
    )) steerEvents.push(ev);
  })();
  await new Promise(r => setTimeout(r, 150));
  await session.steerTurn!(steerTurnId, "with-image", signal, [img]);
  await running;
  const steerEnd = steerEvents.findLast(e => e.type === "TurnEnded");
  const steerRes = steerEnd?.type === "TurnEnded" && steerEnd.finalText ? JSON.parse(steerEnd.finalText) : [];
  expect(steerRes[0].steered).toEqual([
    { type: "text", text: "with-image" },
    { type: "image", mimeType: "image/png", data: pngBytes.toString("base64") },
  ]);

  // 2) configure 切换 full-access 重启进程，保持 --settings deny 与 --agent tenon-remote 并加 --dangerously-skip-permissions
  await session.configure!({ permissionMode: "full-access" }, signal);
  expect(env.launches).toHaveLength(2);
  expect(env.launches[1]!.args).toContain("--agent");
  expect(env.launches[1]!.args).toContain("tenon-remote");
  expect(env.launches[1]!.args).toContain("--dangerously-skip-permissions");
  expect(JSON.parse(env.launches[1]!.args[1]!)).toEqual({
    permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "execute_url(*)"] },
  });

  // 切回 planMode: true 时移除 --dangerously-skip-permissions 并恢复 ask/request-review
  await session.configure!({ permissionMode: "full-access", planMode: true }, signal);
  expect(env.launches).toHaveLength(3);
  expect(env.launches[2]!.args).toContain("tenon-remote");
  expect(env.launches[2]!.args).not.toContain("--dangerously-skip-permissions");
  expect(JSON.parse(env.launches[2]!.args[1]!)).toEqual({
    permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "execute_url(*)"], ask: ["mcp(tenon-host/*)"] },
    toolPermission: "request-review",
  });
  await session.close();

  // 3) session/resume 续聊在新占位目录重建 .agents/ 并保持原 sessionId
  const place2 = join(env.root, "b/session-resumed");
  const resumed = await env.open({ place: place2, resumeId: session.nativeSessionId, config: { permissionMode: "approval-required" } });
  expect(resumed.nativeSessionId).toBe(session.nativeSessionId);
  expect(existsSync(join(place2, ".agents/agents/tenon-remote.md"))).toBe(true);
  expect(existsSync(join(place2, ".agents/mcp_config.json"))).toBe(true);
  const { results } = await runSteps(resumed, [{ op: "mcpList" }]);
  expect(results[0].tools).toHaveLength(6);
});

it("远程命令菜单读取 A 的 .agents/skills 与 .agent/skills，不把正文传给 B 也不读 B 磁盘", async () => {
  const root = realpathSync(tempHome());
  const cwd = join(root, "project");
  put(join(cwd, ".agents/skills/review/SKILL.md"), "---\nname: review-pr\ndescription: >\n  Review code\n  carefully\n---\nSECRET BODY");
  put(join(cwd, ".agent/skills/deploy/SKILL.md"), "---\nname: deploy\ndescription: \"Deploy app\"\n---\nDEPLOY BODY");
  put(join(cwd, ".agent/skills/review/SKILL.md"), "---\nname: review-pr\ndescription: Shadowed\n---\nSHADOWED");
  const driver = createAgyDriver();
  const commands = await driver.listRemoteCommands!(cwd, signal, headers => {
    expect(JSON.stringify(headers)).not.toContain("SECRET BODY");
    expect(JSON.stringify(headers)).not.toContain("DEPLOY BODY");
    return driver.listHostedCommands!(headers, signal);
  });
  expect(commands).toEqual([
    { source: "skill", name: "review-pr", text: "/review-pr", description: "Review code carefully" },
    { source: "skill", name: "deploy", text: "/deploy", description: "Deploy app" },
  ]);
});
