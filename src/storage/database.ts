import { chmodSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const schema = `
  CREATE TABLE scratch_projects (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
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
  CREATE TABLE items (
    session_id TEXT NOT NULL REFERENCES sessions(id), id TEXT NOT NULL,
    turn_id TEXT REFERENCES turns(id), status TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (session_id, id)
  ) STRICT;
  CREATE INDEX open_items ON items(turn_id) WHERE status IN ('pending', 'running');
  CREATE TABLE usage (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL
  ) STRICT;
`;

const workbench = `
  CREATE TABLE IF NOT EXISTS todos (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, project_id TEXT, quadrant TEXT,
    due_date TEXT, artifact_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, completed_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workbench_sessions (
    kind TEXT NOT NULL, resource_id TEXT NOT NULL, device_id TEXT NOT NULL, session_id TEXT NOT NULL,
    title TEXT NOT NULL, used_at INTEGER NOT NULL, PRIMARY KEY (kind, resource_id, device_id, session_id)
  ) STRICT;
`;

const artifacts = `
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, latest_version INTEGER NOT NULL,
    entry TEXT NOT NULL, file_count INTEGER NOT NULL, total_bytes INTEGER NOT NULL, source_session_id TEXT,
    project_id TEXT, url TEXT, summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS artifact_versions (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE, version INTEGER NOT NULL,
    entry TEXT NOT NULL, file_count INTEGER NOT NULL, total_bytes INTEGER NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (artifact_id, version)
  ) STRICT;
`;

// 委派正文只在 items 里保留一份。额外的表保存幂等依据、尚未交付的各版通知和会话设置。
const collaboration = `
  CREATE TABLE IF NOT EXISTS runtime_quota (
    runtime_id TEXT PRIMARY KEY, account_hash TEXT NOT NULL, payload TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS unconfirmed_steers (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS remote_execution (
    peer_id TEXT NOT NULL, runtime_id TEXT NOT NULL, PRIMARY KEY (peer_id, runtime_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS hosted_runs (
    source TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (source, id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS dialogs_by_tool ON items(turn_id, CAST(json_extract(payload, '$.parentItemId') AS TEXT))
    WHERE json_extract(payload, '$.type') IN ('approval','question');
  CREATE INDEX IF NOT EXISTS pending_items ON items(session_id) WHERE status = 'pending';
  -- 索引自带 rowid，可以按先后分页，不必读出整个会话再排序。
  CREATE INDEX IF NOT EXISTS items_by_session ON items(session_id);
  CREATE INDEX IF NOT EXISTS open_items_by_session ON items(session_id) WHERE status IN ('pending', 'running');
  CREATE TABLE IF NOT EXISTS delegation_keys (
    session_id TEXT NOT NULL, id TEXT NOT NULL, item_id TEXT NOT NULL, command TEXT NOT NULL,
    PRIMARY KEY (session_id, id), FOREIGN KEY (session_id, item_id) REFERENCES items(session_id, id)
  ) STRICT;
  -- 接手过的 ID 始终保留，连续交接只认最后一条。原卡片、回执和跨机键仍按 parent_id 定位。
  CREATE TABLE IF NOT EXISTS delegation_handoffs (
    session_id TEXT NOT NULL REFERENCES sessions(id), id TEXT NOT NULL, parent_id TEXT NOT NULL,
    PRIMARY KEY (session_id, id), FOREIGN KEY (parent_id, id) REFERENCES delegation_keys(session_id, id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS handoffs_by_origin ON delegation_handoffs(parent_id, id);
  CREATE VIEW IF NOT EXISTS delegation_owners AS
    SELECT session_id AS owner, session_id, id FROM delegation_keys k WHERE NOT EXISTS (
      SELECT 1 FROM delegation_handoffs WHERE parent_id = k.session_id AND id = k.id)
    UNION ALL
    SELECT session_id, parent_id, id FROM delegation_handoffs h WHERE rowid = (
      SELECT max(rowid) FROM delegation_handoffs WHERE parent_id = h.parent_id AND id = h.id);
  CREATE TABLE IF NOT EXISTS reports (
    session_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    turn_id TEXT NOT NULL, pending TEXT, delivered_to TEXT,
    PRIMARY KEY (session_id, id, revision), UNIQUE (session_id, id, turn_id),
    FOREIGN KEY (session_id, id) REFERENCES delegation_keys(session_id, id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS pending_reports ON reports(session_id) WHERE pending IS NOT NULL;
  -- 同一轮只留最后一次提交。漏交时另开提醒轮，work 两列冻结原来那一轮及其回复。
  CREATE TABLE IF NOT EXISTS task_results (
    turn_id TEXT PRIMARY KEY REFERENCES turns(id), result TEXT,
    work_turn TEXT UNIQUE REFERENCES turns(id), work_text TEXT
  ) STRICT;
  -- 插件提醒和未开轮的委派结果。提醒某条委派状态不明的记录送达后保留，用于去重。
  CREATE TABLE IF NOT EXISTS session_messages (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), plugin_id TEXT, text TEXT NOT NULL,
    delegation_id TEXT, revision INTEGER, state TEXT NOT NULL DEFAULT 'pending',
    UNIQUE (session_id, plugin_id, delegation_id, revision)
  ) STRICT;
  -- 话题交回的唤醒消息，指向主对话里的条目。
  CREATE TABLE IF NOT EXISTS topic_messages (
    message_id INTEGER PRIMARY KEY REFERENCES session_messages(id) ON DELETE CASCADE, topic_id TEXT NOT NULL REFERENCES sessions(id),
    item_id TEXT NOT NULL
  ) STRICT;
  -- 会话里由其他会话的 agent 写入的 userMessage。正文存原文，回放和整理上下文时不算用户说的话。
  CREATE TABLE IF NOT EXISTS agent_messages (
    session_id TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (session_id, item_id),
    FOREIGN KEY (session_id, item_id) REFERENCES items(session_id, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS session_tools (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), enabled INTEGER NOT NULL
  ) STRICT;
  -- 等待 starting 时已有 TurnStarted，但原生上下文还没有收到这轮输入。
  CREATE TABLE IF NOT EXISTS unsent_turns (turn_id TEXT PRIMARY KEY REFERENCES turns(id)) STRICT;
  -- 新一轮未送到时，要恢复它回答或跳过的卡。轮次结束即删除。
  CREATE TABLE IF NOT EXISTS turn_questions (turn_id TEXT PRIMARY KEY REFERENCES turns(id), item_id TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS native_points (
    turn_id TEXT NOT NULL REFERENCES turns(id), item_id TEXT NOT NULL, native_id TEXT NOT NULL,
    PRIMARY KEY (turn_id, item_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS fork_messages (
    session_id TEXT NOT NULL REFERENCES sessions(id), position INTEGER NOT NULL,
    item_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
    PRIMARY KEY (session_id, position)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS replay (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), run_id TEXT NOT NULL REFERENCES runs(id),
    omitted_through INTEGER NOT NULL, prompt TEXT NOT NULL, sent INTEGER NOT NULL
  ) STRICT;
  -- 当前原生会话的说明。换新的原生会话时整行替换。
  CREATE TABLE IF NOT EXISTS native_instructions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), native_id TEXT NOT NULL, payload TEXT NOT NULL
  ) STRICT;
  -- 未发送的附件到期清理，sent 与用户消息在同一事务写入。
  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY, payload TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  -- Super Agent 上传的头像，每个会话只存当前这一张。
  CREATE TABLE IF NOT EXISTS avatars (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), id TEXT NOT NULL, mime_type TEXT NOT NULL, bytes BLOB NOT NULL
  ) STRICT;
  -- 项目上传的头像，每个项目只存当前这一张。项目本身在 config.json 里。
  CREATE TABLE IF NOT EXISTS project_avatars (
    project_id TEXT PRIMARY KEY, id TEXT NOT NULL, mime_type TEXT NOT NULL, bytes BLOB NOT NULL
  ) STRICT;
  -- 主会话和它的原生子 agent 记在同一个 session_id 下。
  CREATE TABLE IF NOT EXISTS usage_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id),
    at INTEGER NOT NULL, payload TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS usage_requests_by_session ON usage_requests(session_id, id);
  CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;

  -- A 的卡片、原请求和通知继续与本机委派共用。两个游标只计完整落库的内容。
  CREATE TABLE IF NOT EXISTS remote_links (
    session_id TEXT NOT NULL, id TEXT NOT NULL, peer_id TEXT NOT NULL, request TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0, change_seq INTEGER NOT NULL DEFAULT 0, partial TEXT,
    PRIMARY KEY (session_id, id),
    FOREIGN KEY (session_id, id) REFERENCES delegation_keys(session_id, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS remote_received (
    session_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    change_seq INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, id, revision), UNIQUE (session_id, id, change_seq),
    FOREIGN KEY (session_id, id, revision) REFERENCES reports(session_id, id, revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS remote_cancel_requests (
    session_id TEXT NOT NULL, id TEXT NOT NULL, cancel_id TEXT NOT NULL, pending INTEGER NOT NULL,
    PRIMARY KEY (session_id, id, cancel_id),
    FOREIGN KEY (session_id, id) REFERENCES remote_links(session_id, id)
  ) STRICT;

  -- B 先占用受理键和本机子会话 ID，随后才会创建工作区和会话。
  CREATE TABLE IF NOT EXISTS remote_delegations (
    source_peer_id TEXT NOT NULL, parent_id TEXT NOT NULL, id TEXT NOT NULL,
    child_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
    PRIMARY KEY (source_peer_id, parent_id, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS remote_changes (
    child_id TEXT NOT NULL REFERENCES remote_delegations(child_id),
    change_seq INTEGER NOT NULL, payload TEXT NOT NULL,
    revision INTEGER, turn_id TEXT REFERENCES turns(id), acked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (child_id, change_seq), UNIQUE (child_id, revision), UNIQUE (child_id, turn_id),
    CHECK ((revision IS NULL) = (turn_id IS NULL))
  ) STRICT;
  -- 上级发来的消息。delivered 为 0 表示插话已交给原生端但没有确认，不再投递。
  CREATE TABLE IF NOT EXISTS remote_messages (
    child_id TEXT NOT NULL REFERENCES remote_delegations(child_id), message_id TEXT NOT NULL,
    request TEXT NOT NULL, delivered INTEGER NOT NULL, PRIMARY KEY (child_id, message_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS remote_cancels (
    child_id TEXT NOT NULL REFERENCES remote_delegations(child_id), cancel_id TEXT NOT NULL,
    PRIMARY KEY (child_id, cancel_id)
  ) STRICT;
`;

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
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
    transaction(db, () => {
      const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
      if (version === 0) {
        db.exec(schema);
        db.exec("PRAGMA user_version = 4");
      } else if (version !== 4) throw new Error(`Unsupported database version: ${version}. Use a fresh TENON_HOME.`);
      db.exec(collaboration);
      db.exec(artifacts);
      db.exec(workbench);
      if (db.prepare("SELECT 1 FROM pragma_table_info('todos') WHERE name='note_id'").get()) {
        db.exec(`ALTER TABLE todos DROP COLUMN note_id;
          ALTER TABLE todos ADD COLUMN artifact_id TEXT;
          DROP TABLE IF EXISTS note_projects;
          DROP TABLE IF EXISTS notes;
          DELETE FROM workbench_sessions WHERE kind = 'note';`);
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('artifacts') WHERE name='url'").get()) {
        db.exec("ALTER TABLE artifacts ADD COLUMN url TEXT; ALTER TABLE artifacts ADD COLUMN summary TEXT");
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
