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
  platformOs?: string;

  constructor(child: ChildProcessWithoutNullStreams, incoming: (message: Incoming) => void, disconnected: (error: Error) => void) {
    super(child, "Codex");
    this.disconnected = disconnected;
    this.incoming = ({ id, method, params }) => {
      if (id !== undefined && typeof id !== "number" && typeof id !== "string") throw new Error("Invalid Codex request ID");
      incoming({ method: String(method), id, params: fields(params ?? {}) });
    };
    this.ready = this.request("initialize", {
      clientInfo: { name: "tenon-daemon", title: "Tenon", version: "0.1.0" },
      capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
    }).then(result => {
      this.cliVersion = /^[^/]+\/(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/.exec(String(result.userAgent))?.[1];
      if (typeof result.platformOs === "string") this.platformOs = result.platformOs;
      this.write({ method: "initialized" });
    });
  }

  reply(id: RequestId, result: Fields) {
    this.write({ id, result });
  }

  reject(id: RequestId, message: string) {
    this.write({ id, error: { code: -32603, message } });
  }
}
