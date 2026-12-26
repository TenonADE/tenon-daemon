import type { ChildProcess } from "node:child_process";
import type { HostChunk, HostExit } from "@tenonade/protocol";
import type { RemoteHost } from "../driver.js";

/** 扩展经 Node 的 IPC 通道访问 A。文件内容用 base64，保留原始字节。 */
export type HostCall = { id: string } & (
  | { type: "project"; rules: string[]; skillDirs: string[] }
  | { type: "read"; path: string }
  | { type: "write"; path: string; text: string; expected?: string }
  | { type: "exec"; command: string; timeoutMs: number }
  | { type: "cancel" });
export type HostReply = { id: string } & (
  | { type: "part"; part: HostChunk | HostExit }
  | { type: "done"; result?: unknown }
  | { type: "error"; message: string });

/** 替 Pi 进程里的扩展访问 A。返回的 cwd 是 A 的项目目录，扩展加载后才有值。 */
export function serveHost(child: ChildProcess, host: RemoteHost) {
  const served: { cwd?: string } = {};
  const commands = new Set<string>();
  const send = (reply: HostReply) => { if (child.connected) child.send(reply, () => {}); };
  const execute = async (call: HostCall) => {
    switch (call.type) {
      case "project": {
        const project = await host.project(call.rules, call.skillDirs);
        served.cwd = project.cwd;
        return project;
      }
      case "read": return (await host.readBinary(call.path)).toString("base64");
      case "write": return host.writeFile(call.path, call.text, call.expected);
      case "cancel": return host.cancel(call.id);
      case "exec":
        commands.add(call.id);
        try {
          for await (const part of host.exec(call.id, call.command, call.timeoutMs)) send({ id: call.id, type: "part", part });
        } finally { commands.delete(call.id); }
    }
  };
  child.on("message", (call: HostCall) => {
    void execute(call).then(result => { if (call.type !== "cancel") send({ id: call.id, type: "done", result }); },
      error => send({ id: call.id, type: "error", message: (error as Error).message }));
  });
  // Pi 被强制结束时来不及取消，A 上的命令也要停。
  child.once("disconnect", () => { for (const id of commands) host.cancel(id); });
  return served;
}
