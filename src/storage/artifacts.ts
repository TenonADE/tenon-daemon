import type { DatabaseSync } from "node:sqlite";
import type { ArtifactDetail, ArtifactList, ArtifactSummary, ArtifactVersionInfo, ListArtifacts } from "@tenonade/protocol";
import { page, type WorkbenchStore } from "./workbench.js";
import { fail } from "../core/errors.js";

const metadata = `entry, file_count AS fileCount, total_bytes AS totalBytes, CAST(created_at AS INTEGER) AS createdAt`;
const summary = `SELECT id, title, kind, url, summary, latest_version AS latestVersion, ${metadata},
  source_session_id AS sourceSessionId, project_id AS projectId, CAST(updated_at AS INTEGER) AS updatedAt FROM artifacts`;

export class ArtifactStore {
  constructor(private readonly db: DatabaseSync, private readonly workbench: WorkbenchStore) {}

  private summary(row: Record<string, unknown>) {
    const artifact = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as unknown as ArtifactSummary;
    artifact.sessions = this.workbench.sessions("artifact", artifact.id);
    return artifact;
  }

  list({ projectId, sessionId, kind, query, limit = 200, cursor }: Omit<ListArtifacts, "type">, requestId = "") {
    const rows = this.db.prepare(`${summary}
      WHERE ($project IS NULL OR project_id = $project) AND ($session IS NULL OR source_session_id = $session)
      AND ($kind IS NULL OR kind = $kind)
      AND instr(lower(title || ' ' || coalesce(summary, '') || ' ' || coalesce(url, '')), lower($query)) > 0
      AND ($cursor IS NULL OR (updatedAt, rowid) < (SELECT CAST(updated_at AS INTEGER), rowid FROM artifacts WHERE id = $cursor))
      ORDER BY updatedAt DESC, rowid DESC LIMIT 201`).iterate({
      project: projectId ?? null, session: sessionId ?? null, kind: kind ?? null, query: query?.trim() ?? "", cursor: cursor ?? null,
    });
    const result: ArtifactList = { type: "ArtifactList", artifacts: [] };
    page(requestId, result, result.artifacts, rows, row => this.summary(row), Math.min(limit, 200));
    return result;
  }

  // 回收 blob 必须遍历全部版本，不能受列表分页限制。
  versions() {
    return this.db.prepare("SELECT artifact_id AS id, version FROM artifact_versions").iterate() as Iterable<{ id: string; version: number }>;
  }

  find(id: string) {
    const row = this.db.prepare(summary + " WHERE id = ?").get(id);
    return row && this.summary(row);
  }

  get(id: string) {
    return this.find(id) ?? fail("NotFound", "Unknown artifact");
  }

  detail(id: string): ArtifactDetail {
    const artifact = this.get(id);
    const versions = this.db.prepare(`SELECT version, ${metadata} FROM artifact_versions
      WHERE artifact_id = ? ORDER BY version DESC`).all(id) as unknown as ArtifactVersionInfo[];
    return { ...artifact, versions };
  }

  // 由 Store.commitBatch 与对话卡片一起提交。追加版本保留最初的来源。
  save(a: ArtifactSummary, version = true) {
    this.db.prepare(`INSERT INTO artifacts (id, title, kind, latest_version, entry, file_count, total_bytes,
      source_session_id, project_id, url, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, kind=excluded.kind, latest_version=excluded.latest_version,
      project_id=excluded.project_id, url=excluded.url, summary=excluded.summary,
      entry=excluded.entry, file_count=excluded.file_count, total_bytes=excluded.total_bytes, updated_at=excluded.updated_at`)
      .run(a.id, a.title, a.kind, a.latestVersion, a.entry, a.fileCount, a.totalBytes, a.sourceSessionId ?? null,
        a.projectId ?? null, a.url ?? null, a.summary ?? null, String(a.createdAt), String(a.updatedAt));
    if (!version) return;
    this.db.prepare(`INSERT INTO artifact_versions (artifact_id, version, entry, file_count, total_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(a.id, a.latestVersion, a.entry, a.fileCount, a.totalBytes, String(a.updatedAt));
  }

  delete(id: string) {
    this.workbench.forget("artifact", id);
    this.workbench.unlinkArtifact(id);
    this.db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);
  }
}
