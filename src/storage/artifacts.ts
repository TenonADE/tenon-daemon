import type { DatabaseSync } from "node:sqlite";
import type { ArtifactDetail, ArtifactSummary, ArtifactVersionInfo, ListArtifacts } from "@tenonade/protocol";
import { fail } from "../core/errors.js";

const metadata = `entry, file_count AS fileCount, total_bytes AS totalBytes, CAST(created_at AS INTEGER) AS createdAt`;
const summary = `SELECT id, title, kind, latest_version AS latestVersion, ${metadata},
  source_session_id AS sourceSessionId, project_id AS projectId, CAST(updated_at AS INTEGER) AS updatedAt FROM artifacts`;

export class ArtifactStore {
  constructor(private readonly db: DatabaseSync) {}

  list({ projectId, sessionId, query, limit }: Omit<ListArtifacts, "type">) {
    return this.db.prepare(`${summary}
      WHERE ($project IS NULL OR project_id = $project) AND ($session IS NULL OR source_session_id = $session)
      AND instr(lower(title), lower($query)) > 0
      ORDER BY updatedAt DESC, rowid DESC LIMIT $limit`).all({
      project: projectId ?? null, session: sessionId ?? null, query: query?.trim() ?? "", limit: limit ?? -1,
    }) as unknown as ArtifactSummary[];
  }

  find(id: string) {
    return this.db.prepare(summary + " WHERE id = ?").get(id) as unknown as ArtifactSummary | undefined;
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
  save(a: ArtifactSummary) {
    this.db.prepare(`INSERT INTO artifacts (id, title, kind, latest_version, entry, file_count, total_bytes,
      source_session_id, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, kind=excluded.kind, latest_version=excluded.latest_version,
      entry=excluded.entry, file_count=excluded.file_count, total_bytes=excluded.total_bytes, updated_at=excluded.updated_at`)
      .run(a.id, a.title, a.kind, a.latestVersion, a.entry, a.fileCount, a.totalBytes, a.sourceSessionId ?? null,
        a.projectId ?? null, String(a.createdAt), String(a.updatedAt));
    this.db.prepare(`INSERT INTO artifact_versions (artifact_id, version, entry, file_count, total_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(a.id, a.latestVersion, a.entry, a.fileCount, a.totalBytes, String(a.updatedAt));
  }

  delete(id: string) {
    this.db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);
  }
}
