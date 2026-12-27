import { fail } from "../../core/errors.js";
import { probeEnv, runCli } from "../discovery.js";
import type { RuntimeEvent } from "../driver.js";
import { allowsTenonCall } from "../tenon-tools.js";
import { offered } from "./dialogs.js";
import { agyQuota } from "../quota.js";
import { object, string, type Fields, type Launch } from "../stdio.js";
import { agyLog, AgyReader } from "./agy-log.js";
import { AgyRemote, listAgyHostedCommands, listAgyRemoteCommands } from "./agy-remote.js";
import { AgyChildren } from "./children.js";
import { atLeast, createAcpDriver, type TurnLog } from "./client.js";

export function agyTurnUsage(meta: Fields) {
  return object(meta.antigravity).turnUsage;
}

const remoteDeny = ["read_file(*)", "write_file(*)", "command(*)", "execute_url(*)"];

export function createAgyDriver(command = "agy", launch?: Launch) {
  return createAcpDriver({
    harness: "agy", command, launch, fullAccessFlag: "--dangerously-skip-permissions",
    capabilities: { resume: true, plan: false, contextCompaction: false },
    turnUsage: agyTurnUsage,
    sessionLog: {
      kind: "prompts",
      path: async (_, id) => (await agyLog(id))?.path,
      text: userInput,
    },
    // agy 仍可能在启动规则命中后发来 ACP 请求。只处理自己的 MCP 包装和本次许可。
    allowTenon(params, tools) {
      const call = object(params.toolCall);
      const raw = object(call.rawInput);
      if (call.name !== "call_mcp_tool" || raw.ServerName !== "tenon" || typeof raw.ToolName !== "string") return;
      let args = raw.Arguments;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { return; }
      }
      if (!allowsTenonCall(tools, raw.ToolName, args)) return;
      const once = offered(params.options).get("allowOnce");
      if (once) return { outcome: { outcome: "selected", optionId: once.id } };
    },
    args(tools, remote, full) {
      const allow = tools?.map(name => `mcp(tenon/${name})`);
      if (!remote) {
        if (!allow?.length) return ["acp"];
        return ["--settings", JSON.stringify({ permissions: { allow } }), "acp"];
      }
      const permissions = {
        deny: remoteDeny,
        ...(!full ? { ask: ["mcp(tenon-host/*)"] } : {}),
        ...(allow?.length ? { allow } : {}),
      };
      const settings = {
        permissions,
        ...(!full ? { toolPermission: "request-review" } : {}),
      };
      return ["--settings", JSON.stringify(settings), "acp", "--agent", "tenon-remote"];
    },
    remoteCapabilities(runtime) {
      if (runtime.cliVersion !== undefined && !atLeast(runtime.cliVersion, 6, 4)) return false;
      return { permissionModes: runtime.capabilities.permissionModes.filter(mode => mode !== "auto") };
    },
    listRemoteCommands: listAgyRemoteCommands,
    listHostedCommands: listAgyHostedCommands,
    openRemote: (input, host) => AgyRemote.open(input, host),
    async refreshQuota(signal) {
      const { stdout } = await runCli(command, ["usage", "--json"], { signal, env: probeEnv("agy"), timeout: 30_000 });
      return agyQuota(JSON.parse(stdout));
    },
    initialize(info, _config, _tenonTools, remote) {
      const version = string(object(info.agentInfo).version);
      if (remote && !atLeast(version, 6, 4)) {
        fail("RemoteRuntimeUnavailable", "agy 1.6.4 or later is required for remote execution");
      }
      const native = atLeast(version, 6, 1);
      return {
        version, steer: native, contextCompaction: native, subagents: native,
        access: { defaultApproval: true, fullAccessFlag: atLeast(version, 5, 9), ...(remote ? { disallow: ["auto"] } : {}) },
        forkBoundary: native ? async id => (await agyLog(id))?.stamp : undefined,
        startLog: native ? startLog : undefined,
      };
    },
  });
}

function userInput(row: Fields) {
  if (row.type !== "USER_INPUT" || row.source !== "USER_EXPLICIT" || typeof row.content !== "string") return;
  return /^<USER_REQUEST>\n([\s\S]*)\n<\/USER_REQUEST>(?:\n|$)/.exec(row.content)?.[1];
}

async function startLog(sessionId: string, input: string): Promise<TurnLog> {
  const initial = await agyLog(sessionId);
  const children = new AgyChildren(sessionId, initial?.size ?? 0);
  const reader = new AgyReader(sessionId, initial?.size);
  let first = true;
  return {
    async readInputs(confirm) {
      await reader.read(row => {
        const text = userInput(row);
        if (text === undefined) return;
        if (first) {
          // 原生记录会截短较长的输入，首条就是本轮输入。
          if (text === input || row.truncated_fields) first = false;
        } else confirm(text);
      });
      return !first;
    },
    observe(update) {
      children.observe(update);
      return children.watching;
    },
    read: () => children.read(),
    async *finish(status, items) {
      yield* children.finish(status);
      // agy 压缩时不发 ACP 通知，只在自己的记录里写 CHECKPOINT。
      const compactions: RuntimeEvent[] = [];
      await new AgyReader(sessionId, initial?.size).read(row => {
        if (row.type === "CHECKPOINT" && row.source === "SYSTEM") {
          compactions.push(items.put({ type: "compaction", id: "compaction:" + row.step_index, status: "completed" }));
        }
      });
      yield* compactions;
    },
    async forkPoint() {
      const log = await agyLog(sessionId);
      if (log?.size && log.stamp !== initial?.stamp) return log.stamp;
    },
  };
}
