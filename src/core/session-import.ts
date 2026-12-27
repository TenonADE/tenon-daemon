import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { ImportableSession, ImportSession, ListImportableSessionsResult, Request, Session } from "@tenonade/protocol";
import { prepareProject } from "../paths.js";
import type { ExternalTurn, RuntimeDriver } from "../runtime/driver.js";
import type { NewEvent } from "../storage/store.js";
import { projectRoots, workspace } from "../workspaces/metadata.js";
import { checkCancelled, fail } from "./errors.js";
import type { Runs } from "./runs.js";
import { clean as cleanTitle, promptTitle } from "./titles.js";

function scope(runs: Runs, projectId: string) {
  const project = runs.projects().find(p => p.id === projectId && p.kind !== "scratch");
  if (!project) fail("NotFound", "Unknown project");
  return { project, roots: projectRoots(project.path) };
}

async function candidates(roots: ReturnType<typeof projectRoots>, runtimeId: string, driver: RuntimeDriver, signal: AbortSignal) {
  const sessions = new Map<string, ImportableSession & Pick<Session, "titleSource">>();
  for (const [cwd, repo] of roots) {
    const entries = await driver.listExternalSessions!(cwd, signal);
    for (const entry of entries) {
      const { nativeSessionId, updatedAt, firstPrompt, customTitle } = entry;
      const prompt = promptTitle(firstPrompt);
      if (!prompt || sessions.has(nativeSessionId)) continue;
      let path;
      try { path = realpathSync.native(entry.cwd); } catch { continue; }
      if (path !== cwd) continue;
      const title = cleanTitle(customTitle);
      sessions.set(nativeSessionId, { runtimeId, nativeSessionId, updatedAt, cwd,
        title: title || prompt, titleSource: title ? "user" : "prompt",
        worktree: repo?.worktree ?? false, ...(repo?.branch && { branch: repo.branch }) });
    }
  }
  return sessions;
}

export async function listImportableSessions(runs: Runs, projectId: string, signal: AbortSignal): Promise<ListImportableSessionsResult> {
  const { roots } = scope(runs, projectId);
  const failedRuntimeIds: string[] = [];
  const sessions: ImportableSession[] = [];
  await Promise.all(runs.registry.importDrivers().map(async ({ driver, runtime: { id } }) => {
    const entries = await candidates(roots, id, driver, signal).catch(() => undefined);
    checkCancelled(signal);
    if (!entries) {
      failedRuntimeIds.push(id);
      return;
    }
    const known = runs.store.nativeSessions(id);
    for (const { titleSource: _, ...entry } of entries.values()) {
      const prior = known.get(entry.nativeSessionId);
      if (!prior || prior.archived && prior.imported) sessions.push(entry);
    }
  }));
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return { type: "ListImportableSessionsResult", sessions, failedRuntimeIds };
}

function history(session: Session, nativeSessionId: string, turns: ExternalTurn[]) {
  const runId = session.importedRunId!;
  const drafts: NewEvent[] = [
    { type: "SessionCreated", session },
    { type: "RunStarted", run: { type: "Run", id: runId, sessionId: session.id, runtimeId: session.runtimeId,
      nativeSessionId, status: "running" } },
  ];
  for (const { text, startedAt, endedAt, status, items } of turns) {
    const turnId = randomUUID();
    drafts.push({ type: "TurnStarted", turn: { type: "Turn", id: turnId, runId, text, startedAt, status: "running", config: {} } },
      { type: "ItemAdded", item: { type: "userMessage", id: randomUUID(), turnId, text, startedAt, status: "completed" } });
    for (const item of items) {
      drafts.push({ type: "ItemAdded", item: { ...item, id: turnId + ":" + item.id, turnId,
        ...(item.parentItemId && { parentItemId: turnId + ":" + item.parentItemId }) } });
    }
    drafts.push({ type: "TurnEnded", turnId, status, endedAt });
  }
  drafts.push({ type: "RunEnded", runId, status: "completed" });
  return drafts;
}

export async function importSession(runs: Runs, request: Request, command: ImportSession, signal: AbortSignal) {
  const { store, registry } = runs;
  const { runtimeId, nativeSessionId, projectId } = command;
  const { roots } = scope(runs, projectId);
  const driver = registry.importDrivers().find(e => e.runtime.id === runtimeId)?.driver;
  if (!driver) fail("NotFound", "Runtime does not support session import");
  const entry = (await candidates(roots, runtimeId, driver, signal)).get(nativeSessionId);
  if (!entry) fail("NotFound", "External session not found in this project");
  const { cwd, title, titleSource } = entry;
  const prior = store.nativeSessions(runtimeId).get(nativeSessionId);
  const turns = prior ? [] : await driver.readExternalSession!(cwd, nativeSessionId, signal);
  checkCancelled(signal);
  // 读取期间可能移除了项目或工作树，也可能有另一请求先完成了同一条导入。
  const current = scope(runs, projectId);
  if (!current.roots.has(cwd)) fail("NotFound", "Project directory changed");
  const known = prior ?? store.nativeSessions(runtimeId).get(nativeSessionId);
  const { project, save } = realpathSync.native(current.project.path) === cwd
    ? { project: current.project, save: undefined }
    : prepareProject(runs.config, cwd, registry.deviceId);
  let session: Session;
  let drafts: NewEvent[];
  if (known) {
    if (!known.imported) fail("AlreadyExists", "Session already belongs to Tenon");
    session = store.session(known.id);
    delete session.archived;
    drafts = [{ type: "SessionUpdated", session }];
  } else {
    if (!turns.length) fail("NotFound", "External session has no conversation");
    session = { type: "Session", id: randomUUID(), projectId: project.id, runtimeId, title, titleSource,
      importedRunId: randomUUID(), kind: "main", readOnly: false, canDelegate: false, config: {},
      workspace: workspace(cwd, project.id), createdAt: turns[0]!.startedAt, updatedAt: turns.at(-1)!.endedAt };
    drafts = history(session, nativeSessionId, turns);
  }
  store.commitBatch([{ sessionId: session.id, drafts, history: true }], { request, result: session }, save);
  if (save) store.lists.emit("changed", "projects");
  return session;
}
