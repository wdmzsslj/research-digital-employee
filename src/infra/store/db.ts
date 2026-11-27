import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS tasks (
      id                  TEXT PRIMARY KEY,
      employee_id         TEXT NOT NULL,
      goal                TEXT NOT NULL,
      status              TEXT NOT NULL,
      current_step        INTEGER NOT NULL DEFAULT 0,
      lease_owner         TEXT,
      lease_expires_at    INTEGER,
      total_input_tokens  INTEGER NOT NULL DEFAULT 0,
      total_cached_tokens INTEGER NOT NULL DEFAULT 0,
      total_output_tokens INTEGER NOT NULL DEFAULT 0,
      compaction_count    INTEGER NOT NULL DEFAULT 0,
      final_report_path   TEXT,
      failure_reason      TEXT,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS task_checkpoints (
      task_id       TEXT NOT NULL,
      step          INTEGER NOT NULL,
      messages_json TEXT NOT NULL,
      plan_snapshot TEXT,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (task_id, step),
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS task_events (
      seq          INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id      TEXT NOT NULL,
      step         INTEGER NOT NULL,
      kind         TEXT NOT NULL,
      duration_ms  INTEGER,
      payload_json TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_task_events_task_seq
      ON task_events(task_id, seq);

    CREATE TABLE IF NOT EXISTS tool_cache (
      task_id     TEXT NOT NULL,
      cache_key   TEXT NOT NULL,
      tool_name   TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (task_id, cache_key),
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );
  `);
  return db;
}
