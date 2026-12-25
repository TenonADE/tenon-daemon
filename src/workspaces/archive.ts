import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkspaceNotice } from "@tenonade/protocol";
import type { Store } from "../storage/store.js";
import { removeWorkspace } from "./remove.js";

export function workspaceRoot(config: string) {
  return join(dirname(config), "data", "workspaces");
}

// 同一工作区可以被下级委派和分叉共用。只清理这次归档后无人使用的工作区。
export async function archiveWorkspaces(store: Store, ids: string[], config: string, archive: boolean) {
  const notices: WorkspaceNotice[] = [];
  const workspaces = new Set(ids.map(id => store.session(id).workspaceId).filter(id => id !== undefined));
  if (!workspaces.size) return notices;
  const shared = archive && new Set(store.listSessions().map(session => session.workspaceId));
  for (const id of workspaces) {
    const record = store.getWorkspace(id);
    if (!record) continue;
    const { path } = record;
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        if (!archive) notices.push({ path, reason: "missing" });
        continue;
      }
    } catch {
      notices.push({ path, reason: "unavailable" });
      continue;
    }
    if (!archive) continue;
    const reason = shared && shared.has(id) ? "shared" : await removeWorkspace(record, workspaceRoot(config));
    if (reason) notices.push({ path, reason });
  }
  return notices;
}
