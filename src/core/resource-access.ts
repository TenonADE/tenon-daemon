import type { SharedCommand } from "@tenonade/protocol";
import { readForPeer } from "./history.js";
import { readWorkbench } from "./remote-resources.js";
import { ArtifactUploads } from "./artifact-uploads.js";
import type { Core } from "./core.js";
import { checkCancelled, fail } from "./errors.js";
import { notifyTodo, recordStart, updateTodo } from "./todos.js";

export class ResourceAccess {
  private readonly uploads: ArtifactUploads;

  constructor(private readonly core: Core) {
    this.uploads = new ArtifactUploads(core);
  }

  async execute(peerId: string, connection: AbortSignal, command: SharedCommand, signal: AbortSignal) {
    checkCancelled(signal);
    const { core } = this;
    const { store } = core;
    if (command.type === "ReadPeerSession") {
      const { sessionId, projectIds, cursor } = command;
      const session = store.find(sessionId);
      if (!session || !core.runs.projects().some(p => p.id === session.projectId &&
          (!projectIds || p.kind !== "scratch" && projectIds.includes(p.id)))) fail("NotFound", "Unknown session");
      return readForPeer(store.work, sessionId, cursor);
    }
    core.plugins.requireWorkbench();
    switch (command.type) {
      case "ReadPeerWorkbench": return readWorkbench(core, command);
      case "UpdateTodo": return updateTodo(core, command);
      case "StartTodo": {
        const { session } = command;
        const todo = store.workbench.get(command.todoId);
        if (!todo.sessions.some(s => s.deviceId === session.deviceId && s.sessionId === session.sessionId)) {
          store.commitBatch([], undefined, () => recordStart(core, todo, session));
          notifyTodo(core, todo);
        }
        return { type: "TodoResult", todo } as const;
      }
      case "UseArtifact": {
        const { artifactId, session } = command;
        const artifact = store.artifacts.get(artifactId);
        if (artifact.sessions.some(s => s.deviceId === session.deviceId && s.sessionId === session.sessionId)) break;
        store.commitBatch([], undefined, () => store.workbench.used("artifact", artifactId, session));
        artifact.sessions = store.workbench.sessions("artifact", artifactId);
        store.lists.emit("artifacts", { type: "ArtifactUpdated", artifactId, artifact });
        break;
      }
      case "UploadArtifactFile":
        store.artifacts.get(command.artifactId);
        this.uploads.append(peerId, connection, command);
        break;
      case "PublishArtifactVersion":
        store.artifacts.get(command.artifactId);
        return { type: "ArtifactPublished", artifact: await this.uploads.publish(peerId, command, signal) } as const;
    }
    return { type: "Ok" } as const;
  }
}
