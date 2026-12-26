import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { fields, Stdio, type Fields } from "../stdio.js";

export { fields, untilAbort, type Fields } from "../stdio.js";
type RequestId = number | string;

export interface Incoming {
  method: string;
  params: Fields;
  id?: RequestId;
}

export function idOf(value: unknown) {
  if (typeof value !== "string" || !value) throw new Error("Missing Codex ID");
  return value;
}

export class AppServer extends Stdio {
  readonly ready: Promise<void>;
  cliVersion?: string;
  slowSkillsWatcher = false;
  invalidRules = false;

  constructor(child: ChildProcessWithoutNullStreams, incoming: (message: Incoming) => void, disconnected: (error: Error) => void) {
    super(child, "Codex");
    this.disconnected = disconnected;
    this.incoming = ({ id, method, params }) => {
      if (id !== undefined && typeof id !== "number" && typeof id !== "string") throw new Error("Invalid Codex request ID");
      const data = fields(params ?? {});
      // 解析失败时原生仍允许开线程，但会把整个规则集丢掉。
      if (method === "configWarning" && (/rules/i.test(String(data.summary)) || String(data.path).endsWith(".rules"))) this.invalidRules = true;
      incoming({ method: String(method), id, params: data });
    };
    this.ready = this.request("initialize", {
      clientInfo: { name: "tenon-daemon", title: "Tenon", version: "0.1.0" },
      capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
    }).then(result => {
      this.cliVersion = /^[^/]+\/(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/.exec(String(result.userAgent))?.[1];
      this.slowSkillsWatcher = result.platformOs === "macos" && this.cliVersion === "0.177.4";
      this.write({ method: "initialized" });
    });
  }

  resume(params: Fields & { threadId: string }) {
    // thread/resume 没有 environments 参数。线程已载入时，回执仍可能在等 macOS 注册 FSEvents。
    const loaded = async () => {
      const { data } = await this.request("thread/loaded/list", {}, 2_000);
      return Array.isArray(data) && data.includes(params.threadId);
    };
    return this.request("thread/resume", params, 30_000, this.slowSkillsWatcher ? loaded : undefined);
  }

  reply(id: RequestId, result: Fields) {
    this.write({ id, result });
  }

  reject(id: RequestId, message: string) {
    this.write({ id, error: { code: -32603, message } });
  }
}
