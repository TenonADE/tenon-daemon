import { chmodSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const migrations = [
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload TEXT NOT NULL
  ) STRICT;
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    payload TEXT NOT NULL, status TEXT
  ) STRICT;
  CREATE INDEX runs_by_session ON runs(session_id);
  CREATE UNIQUE INDEX current_run ON runs(session_id) WHERE status IS NULL;
  CREATE TABLE turns (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
    payload TEXT NOT NULL, status TEXT
  ) STRICT;
  CREATE INDEX turns_by_run ON turns(run_id);
  CREATE UNIQUE INDEX current_turn ON turns(run_id) WHERE status IS NULL;
  CREATE TABLE events (
    session_id TEXT NOT NULL REFERENCES sessions(id), seq INTEGER NOT NULL CHECK(seq > 0),
    payload TEXT NOT NULL, PRIMARY KEY (session_id, seq)
  ) STRICT;
  CREATE TABLE commands (
    request_id TEXT PRIMARY KEY, command TEXT NOT NULL, response TEXT NOT NULL
  ) STRICT;
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    turn_id TEXT NOT NULL REFERENCES turns(id), kind TEXT NOT NULL,
    request TEXT NOT NULL, reply TEXT, closed INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX pending_approvals ON approvals(turn_id) WHERE closed = 0;
  `,
];

export function transaction<T>(db: DatabaseSync, work: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    if (path !== ":memory:") {
      for (const file of [path, path + "-wal", path + "-shm"]) {
        if (existsSync(file)) chmodSync(file, 0o600);
      }
    }
    db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
    transaction(db, () => {
      const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
      if (version > migrations.length) throw new Error(`Unsupported database version: ${version}`);
      for (const sql of migrations.slice(version)) db.exec(sql);
      db.exec(`PRAGMA user_version = ${migrations.length}`);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
