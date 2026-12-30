import type {
  CallPluginTool, PluginToolResult, ReadPeerWorkbench, SendTurn, Session, SteerTurn, WorkbenchSession,
} from "@tenonade/protocol";
import { argumentError } from "../plugins/tools.js";
import { workbench } from "../plugins/workbench.js";
import { publishArtifact, readArtifact } from "./artifacts.js";
import type { Core } from "./core.js";
import { fail } from "./errors.js";
import { shorten } from "./note-fetch.js";
import { readNotes, saveNote } from "./notes.js";
import { promptTitle } from "./titles.js";
import { listTodos, todoTool } from "./todos.js";

function text(result: unknown): PluginToolResult {
  return { type: "PluginToolResult", text: JSON.stringify(result) };
}

// 对方只执行本机的只读工具，不再转发，也没有当前项目。
export async function readWorkbench(core: Core, { tool, arguments: args }: ReadPeerWorkbench, session?: Session) {
  if (!session) {
    const definition = workbench.contributes.session!.tools!.find(t => t.name === tool)!;
    const wrong = argumentError(definition, args);
    if (wrong) fail("InvalidArguments", wrong);
    if (args.projectId === "current") fail("InvalidArguments", "Specify a remote project ID");
  }
  const computers = session && tool.startsWith("list_") && !args.computer ? core.resources?.linked().map(p => p.name) : undefined;
  const extra = computers?.length ? { computers } : undefined;
  switch (tool) {
    case "list_todos": return text({ ...listTodos(core, args, session), ...extra });
    case "list_notes": return text({ ...readNotes(core, tool, args, session), ...extra });
    case "read_note": return text(readNotes(core, tool, args));
    case "list_artifacts": {
      const artifacts = core.store.artifacts.list(args);
      return text(extra ? { artifacts, ...extra } : artifacts);
    }
    case "read_artifact": return text(await readArtifact(core, args as Parameters<typeof readArtifact>[1]));
  }
}

export async function workbenchTool(core: Core, session: Session, { name, arguments: input }: CallPluginTool, signal: AbortSignal) {
  const { computer, ...args } = input;
  const target = typeof computer === "string" && computer !== core.deviceId
    ? core.resources?.resolve(computer, true) ?? fail("PeerNotLinked", "No computers connected") : undefined;
  const source = target?.deviceId === core.deviceId ? undefined : target;
  if (!source) core.plugins.requireWorkbench();
  switch (name) {
    case "list_todos": case "list_notes": case "read_note": case "list_artifacts": case "read_artifact": {
      const command: ReadPeerWorkbench = { type: "ReadPeerWorkbench", tool: name, arguments: input };
      return source ? core.resources!.call(source.peerId, command, signal) : readWorkbench(core, command, session);
    }
    case "update_todo": case "create_todos": return text(await todoTool(core, session, name, args, signal, source));
    case "save_note": return text(await saveNote(core, session, args, signal));
    case "publish_artifact": return text(await publishArtifact(core, { ...args as { path: string }, sessionId: session.id }, signal, source));
    default: fail("InvalidArguments", "Unknown workbench tool");
  }
}

export async function recordRemoteUses(core: Core, session: Session, command: SendTurn | SteerTurn,
  signal: AbortSignal, attachment?: string) {
  const refs = command.resourceReferences!;
  const start = refs.find(r => r.start);
  const first = command.type === "SendTurn" && core.store.workbench.firstTurn(session.id);
  const naming = command.type === "SendTurn" && !session.delegatedFrom && !session.titleSource;
  const title = session.title || start?.title || (naming && (promptTitle(command.text) || attachment));
  const usage = (fallback: string): WorkbenchSession => ({
    deviceId: core.deviceId, sessionId: session.id, title: shorten(title || fallback), usedAt: Date.now(),
  });
  const channel = core.resources ?? fail("PeerNotLinked", "No computers connected");
  for (const { source, kind, id, title } of refs) {
    if (!source || kind !== "note") continue;
    const project = first ? core.notes.localProject(session.projectId) : undefined;
    await channel.call(channel.resolve(source.deviceId).peerId, { type: "UseNote", noteId: id, session: usage(title), project }, signal);
  }
  if (start?.source) {
    const { peerId } = channel.resolve(start.source.deviceId);
    return (await channel.call(peerId, { type: "StartTodo", todoId: start.id, session: usage(start.title) }, signal)).todo;
  }
}
