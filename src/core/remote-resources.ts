import type {
  ArtifactPublished, Command, Ok, PublishArtifactVersion, ResourceCommand, ResourceKind, ResourceSource, SendTurn, Session,
  SteerTurn, TodoSummary, WorkbenchSession,
} from "@tenonade/protocol";
import type { Result } from "../api/client.js";
import type { Core } from "./core.js";
import { fail } from "./errors.js";
import { shorten } from "./note-fetch.js";
import { promptTitle } from "./titles.js";

// 工具只给 ID。本机工作台关闭时连同名条目也不能读。
export function resourceSource(core: Core, sessionId: string, kind: ResourceKind, id?: string) {
  const local = core.plugins.workbenchEnabled();
  const { workbench, artifacts, work } = core.store;
  if (local && (!id || (kind === "todo" ? workbench.find(id) : kind === "note" ? workbench.note(id) : artifacts.find(id)))) return;
  const source = id && work.resourceSource(sessionId, kind, id);
  if (source) return source;
  if (!local) fail("PermissionDenied", "Only the individual items mentioned by the user in this session are available");
}

// ResourceChannel 已按命令核对结果类型和目标。
export function useResource<C extends ResourceCommand>(core: Core, source: ResourceSource, command: C, signal: AbortSignal) {
  const channel = core.resources ?? fail("TargetOffline", "Resource computer is offline");
  return channel.use(source.deviceId, source.grant, command, signal) as Promise<
    C extends Command ? Result<C> : C extends PublishArtifactVersion ? ArtifactPublished : Ok>;
}

export async function checkResources(core: Core, session: Session, command: SendTurn | SteerTurn,
  signal: AbortSignal, attachment?: string) {
  const refs = command.resourceReferences!;
  const start = refs.find(r => r.start);
  let todo: TodoSummary | undefined;
  if (start && !start.source) todo = core.store.workbench.get(start.id);
  // StartTodo 只返回 Ok。先读最新内容用于命名，写状态留到最后。
  for (const { source, kind, id, start } of refs) {
    if (!source) continue;
    if (kind === "todo") {
      const result = await useResource(core, source, { type: "GetTodo", todoId: id }, signal);
      if (start) todo = result.todo;
    } else if (kind === "artifact") {
      await useResource(core, source, { type: "GetArtifact", artifactId: id }, signal);
    }
  }
  const first = command.type === "SendTurn" && core.store.workbench.firstTurn(session.id);
  const naming = command.type === "SendTurn" && !session.delegatedFrom && !session.titleSource;
  const title = session.title || todo?.title || (naming && (promptTitle(command.text) || attachment));
  const usage = (fallback: string): WorkbenchSession => ({
    deviceId: core.deviceId, sessionId: session.id, title: shorten(title || fallback), usedAt: Date.now(),
  });
  for (const { source, kind, id, title } of refs) {
    if (!source || kind !== "note") continue;
    const project = first ? core.notes.localProject(session.projectId) : undefined;
    await useResource(core, source, { type: "UseNote", noteId: id, session: usage(title), project }, signal);
  }
  if (start?.source) {
    await useResource(core, start.source, { type: "StartTodo", todoId: start.id, session: usage(todo!.title) }, signal);
  }
  return { todo };
}
