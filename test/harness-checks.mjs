// 只做握手。输出缺失或类型变化的字段路径，不落盘原生帧、账号或配置。
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

const commands = { claude: [], codex: ["app-server", "--stdio"], agy: ["acp"], cursor: ["--trust", "acp"], grok: ["agent", "stdio"],
  pi: ["--mode", "rpc", "--no-session"] };
const clientInfo = { name: "tenon-daemon", version: "0.1.0" };

export async function handshake(name, request, cwd) {
  if (name === "claude") return { init: await request("initialize") };
  if (name === "pi") return { state: await request("get_state") };
  if (name === "codex") {
    const init = await request("initialize", { clientInfo, capabilities: { experimentalApi: true, requiredHumanApproval: true } });
    await request("initialized");
    const auth = await request("account/read", { refreshToken: false });
    const models = [];
    let cursor;
    do {
      const page = await request("model/list", { cursor, includeHidden: false });
      if (!Array.isArray(page.data)) return { init, auth, models: page.data };
      models.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return { init, auth, models };
  }
  const init = await request("initialize", {
    protocolVersion: 1, clientInfo, clientCapabilities: {
      ...(name === "cursor" && { _meta: { parameterizedModelPicker: true } }),
      elicitation: { form: {}, url: {} }, session: { compaction: {}, notices: {}, configOptions: { boolean: {} } }, plan: {},
    },
  });
  try {
    if (name === "cursor") return { init, models: (await request("cursor/list_available_models", {})).models };
    return { init, session: await request("session/new", { cwd, mcpServers: [] }) };
  } catch (error) {
    if (/^ACP (?:session\/new|cursor\/list_available_models): Authentication required\b/i.test(error.message)) return { init, loginRequired: true };
    throw error;
  }
}

export function checkFields(name, { init, auth, models, session, state, loginRequired }) {
  const diff = [];
  const check = (path, ok) => { if (!ok) diff.push(path); };
  const text = (path, value) => check(path, typeof value === "string" && value.length > 0);
  const list = (path, value, visit) => {
    if (!Array.isArray(value)) return diff.push(path);
    value.forEach((row, index) => visit(path + "[" + index + "]", row));
  };
  if (name === "claude") {
    check("initialize.account", !!init.account && typeof init.account === "object");
    text("initialize.current_permission_mode", init.current_permission_mode);
    list("initialize.models", init.models, (path, row) => {
      text(path + ".value", row?.value);
      text(path + ".displayName", row?.displayName);
      if (row?.supportsEffort) list(path + ".supportedEffortLevels", row.supportedEffortLevels, text);
      for (const key of ["supportsAutoMode", "supportsFastMode", "supportsEffort"]) {
        if (row?.[key] != null) check(path + "." + key, typeof row[key] === "boolean");
      }
    });
  } else if (name === "codex") {
    check("account/read.requiresOpenaiAuth", typeof auth?.requiresOpenaiAuth === "boolean");
    check("account/read.account", auth?.account === null || !!auth?.account && typeof auth.account === "object");
    text("initialize.userAgent", init.userAgent);
    list("model/list.data", models, (path, row) => {
      text(path + ".model", row?.model);
      text(path + ".displayName", row?.displayName);
      text(path + ".defaultReasoningEffort", row?.defaultReasoningEffort);
      list(path + ".supportedReasoningEfforts", row?.supportedReasoningEfforts, (p, v) => text(p + ".reasoningEffort", v?.reasoningEffort));
      list(path + ".serviceTiers", row?.serviceTiers, (p, v) => {
        text(p + ".id", v?.id);
        text(p + ".name", v?.name);
      });
    });
  } else if (name === "pi") {
    text("get_state.sessionId", state.sessionId);
    text("get_state.thinkingLevel", state.thinkingLevel);
    text("get_state.model.provider", state.model?.provider);
    text("get_state.model.id", state.model?.id);
    check("get_state.model.contextWindow", Number.isSafeInteger(state.model?.contextWindow));
  } else {
    check("initialize.protocolVersion", init.protocolVersion === 1);
    if (name === "cursor") {
      const caps = init.agentCapabilities;
      check("initialize.agentCapabilities.loadSession", caps?.loadSession === true);
      check("initialize.agentCapabilities.sessionCapabilities.list", !!caps?.sessionCapabilities?.list);
      check("initialize.agentCapabilities.promptCapabilities.image", caps?.promptCapabilities?.image === true);
      if (!loginRequired) list("cursor/list_available_models.models", models, (path, row) => {
        text(path + ".value", row?.value);
        text(path + ".name", row?.name);
        list(path + ".configOptions", row?.configOptions, (p, option) => {
          text(p + ".id", option?.id);
          text(p + ".type", option?.type);
        });
      });
      return diff;
    }
    if (name === "agy") text("initialize.agentInfo.version", init.agentInfo?.version);
    else text("initialize._meta.agentVersion", init._meta?.agentVersion);
    const caps = init.agentCapabilities;
    check("initialize.agentCapabilities.sessionCapabilities.resume | loadSession", caps?.sessionCapabilities?.resume || caps?.loadSession === true);
    if (loginRequired) return diff;
    text("session/new.sessionId", session.sessionId);
    const options = session.configOptions;
    if (options != null) list("session/new.configOptions", options, (path, row) => {
      text(path + ".id", row?.id);
      text(path + ".type", row?.type);
      check(path + ".currentValue", ["string", "boolean"].includes(typeof row?.currentValue));
      if (row?.type === "select") check(path + ".options", Array.isArray(row.options));
    });
    const has = category => Array.isArray(options) && options.some(row => (row?.category ?? row?.id) === category);
    if (!has("model")) list("session/new.models.availableModels", session.models?.availableModels,
      (path, row) => text(path + ".modelId", row?.modelId));
    // Grok 用 _meta.agentVersion 协商权限，1.0.116 的 session/new 没有模式清单。
    if (!has("mode") && (name === "agy" || session.modes != null)) list("session/new.modes.availableModes", session.modes?.availableModes,
      (path, row) => text(path + ".id", row?.id));
  }
  return diff;
}

async function probe(name, binary, cwd, { Stdio, untilAbort }, env) {
  const signal = AbortSignal.timeout(60_000);
  if (name === "claude") {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const prompt = new PassThrough({ objectMode: true });
    const sdk = query({ prompt, options: {
      cwd, env, pathToClaudeCodeExecutable: binary, persistSession: false, settingSources: ["user"],
      systemPrompt: { type: "preset", preset: "claude_code" },
    } });
    try {
      return await handshake(name, () => untilAbort(sdk.initializationResult(), signal), cwd);
    } finally {
      prompt.end();
      const deadline = AbortSignal.timeout(60_000);
      try {
        while (!(await untilAbort(sdk.next(), deadline)).done) { /* 等待 CLI 正常退出。 */ }
      } catch {
        if (deadline.aborted) await sdk.return();
      }
    }
  }
  const protocol = name === "codex" ? "Codex" : name === "pi" ? "Pi" : "ACP";
  const rpc = new Stdio(spawn(binary, commands[name], { cwd, env }), protocol);
  try {
    return await handshake(name, (method, params) => {
      signal.throwIfAborted();
      if (method === "initialized") return rpc.write({ method });
      return untilAbort(rpc.request(method, params, 60_000), signal);
    }, cwd);
  } finally {
    await rpc.close();
  }
}

if (import.meta.main) {
  const stdio = await import("../dist/runtime/stdio.js");
  const { probeEnv } = await import("../dist/runtime/discovery.js");
  const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(commands);
  for (const name of names) {
    if (!Object.hasOwn(commands, name)) throw new Error("Expected claude, codex, agy, cursor, grok or pi");
    const binary = stdio.executable(name === "cursor" ? "cursor-agent" : name);
    if (!binary) {
      console.log(JSON.stringify({ name, status: "skipped" }));
      continue;
    }
    const cwd = await mkdtemp(join(tmpdir(), "tenon-check-"));
    try {
      const response = await probe(name, binary, cwd, stdio, probeEnv(name));
      const diff = checkFields(name, response);
      const count = response.models?.length ?? response.init?.models?.length;
      console.log(JSON.stringify({ name, status: diff.length ? "diff" : response.loginRequired ? "not-logged-in" : "ok", count, diff }));
      if (diff.length) process.exitCode = 1;
    } catch (error) {
      const stage = /\b(initialize|cursor\/list_available_models|model\/list|session\/new|get_state)\b/.exec(error.message)?.[1];
      console.log(JSON.stringify({ name, status: "error", stage, error: error.name }));
      process.exitCode = 1;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
