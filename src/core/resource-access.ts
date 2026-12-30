import { createHmac, timingSafeEqual } from "node:crypto";
import {
  resourceCommandTarget, type GrantResource, type ResourceGranted, type ResourceKind, type ResourceResult, type UseResource,
} from "@tenonade/protocol";
import type { PeerManager } from "../peers/manager.js";
import { readArtifactFile } from "./artifact-files.js";
import { ArtifactUploads } from "./artifact-uploads.js";
import type { Core } from "./core.js";
import { checkCancelled, fail } from "./errors.js";
import { notifyTodo, recordStart, updateTodo } from "./todos.js";

export class ResourceAccess {
  private readonly uploads: ArtifactUploads;

  constructor(private readonly core: Core, private readonly peers: PeerManager) {
    this.uploads = new ArtifactUploads(core);
  }

  private sign(kind: ResourceKind, id: string, peerId: string) {
    const key = createHmac("sha256", this.peers.lan.secretKey).update("tenon/workbench/grant/v1").digest();
    return createHmac("sha256", key).update(JSON.stringify([kind, id, peerId])).digest("base64url");
  }

  grant({ kind, id, deviceId }: GrantResource): ResourceGranted {
    this.core.plugins.requireWorkbench();
    const { workbench, artifacts } = this.core.store;
    switch (kind) {
      case "todo": workbench.get(id); break;
      case "note": workbench.getNote(id); break;
      case "artifact": artifacts.get(id); break;
    }
    const peerId = this.peers.resourcePeer(deviceId) ?? fail("PeerNotLinked", "Link the other computer first");
    const source = this.peers.lan.device;
    return { type: "ResourceGranted", source: { deviceId: source.id, name: source.name, grant: this.sign(kind, id, peerId) } };
  }

  async execute(peerId: string, deviceId: string, connection: AbortSignal, { command, grant }: UseResource,
    signal: AbortSignal): Promise<ResourceResult> {
    checkCancelled(signal);
    const target = resourceCommandTarget(command);
    if (!target) fail("PermissionDenied", "Invalid resource target");
    const signature = Buffer.from(this.sign(target.kind, target.id, peerId));
    const token = Buffer.from(grant);
    if (signature.length !== token.length || !timingSafeEqual(signature, token)) fail("PermissionDenied", "Resource grant mismatch");
    this.core.plugins.requireWorkbench();
    const { core } = this;
    const { store, notes } = core;
    if ((command.type === "StartTodo" || command.type === "UseNote") && command.session.deviceId !== deviceId ||
        command.type === "UseNote" && command.project && command.project.deviceId !== deviceId) {
      fail("PermissionDenied", "Unexpected resource session or project device");
    }
    const type = "ResourceResult";
    switch (command.type) {
      case "GetTodo": return { type, result: { type: "TodoResult", todo: store.workbench.get(command.todoId) } };
      case "UpdateTodo": return { type, result: updateTodo(core, command) };
      case "GetNote": return { type, result: { type: "NoteDetailResult", note: notes.detail(command.noteId) } };
      case "GetArtifact": return { type, result: { type: "ArtifactDetailResult", artifact: store.artifacts.detail(command.artifactId) } };
      case "ReadArtifactFile": return { type, result: await readArtifactFile(core, command) };
      case "StartTodo": {
        const todo = store.workbench.get(command.todoId);
        if (todo.sessions.some(s => s.deviceId === deviceId && s.sessionId === command.session.sessionId)) break;
        store.commitBatch([], undefined, () => recordStart(core, todo, command.session));
        notifyTodo(core, todo);
        break;
      }
      case "UseNote": {
        const { noteId, session, project } = command;
        const note = store.workbench.getNote(noteId);
        if (note.sessions.some(s => s.deviceId === deviceId && s.sessionId === session.sessionId) &&
            (!project || note.projects.some(p => p.deviceId === deviceId && p.projectId === project.projectId))) break;
        store.commitBatch([], undefined, () => notes.recordUse(note, session, project));
        notes.notify(note);
        break;
      }
      case "UploadArtifactFile":
        store.artifacts.get(command.artifactId);
        this.uploads.append(peerId, connection, command);
        break;
      case "PublishArtifactVersion":
        store.artifacts.get(command.artifactId);
        return { type, result: { type: "ArtifactPublished", artifact: await this.uploads.publish(peerId, command, signal) } };
    }
    return { type, result: { type: "Ok" } };
  }
}
