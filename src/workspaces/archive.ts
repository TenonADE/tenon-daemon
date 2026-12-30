import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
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
  const active = archive ? store.listSessions() : [];
  for (const id of workspaces) {
    const record = store.getWorkspace(id);
    if (!record) continue;
    const { path } = record;
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        if (!archive) notices.push({ path, reason: "missing" });
        continue;
      }
      // 手动添加为项目或导入的会话可能没有 workspaceId。仍在用其中任一子目录也要保留。
      const root = realpathSync.native(path);
      if (active.some(session => session.workspaceId === id || session.workspace?.path === root ||
          session.workspace?.path.startsWith(root + sep))) {
        notices.push({ path, reason: "shared" });
        continue;
      }
    } catch {
      notices.push({ path, reason: "unavailable" });
      continue;
    }
    if (!archive) continue;
    const reason = await removeWorkspace(record, workspaceRoot(config));
    if (reason) notices.push({ path, reason });
  }
  return notices;
}
