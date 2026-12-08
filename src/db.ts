// Tiny D1-like adapter over better-sqlite3 (synchronous).
// Mirrors the subset of the D1 API the ported code uses:
//   db.prepare(sql).bind(...args).first()   -> row | null
//   db.prepare(sql).bind(...args).all()     -> { results: rows[] }
//   db.prepare(sql).bind(...args).run()     -> void
// `?` placeholders and INSERT OR REPLACE / ON CONFLICT syntax work as-is
// in SQLite, so the ported queries need no changes.

import Database from "better-sqlite3";
import * as fs from "fs";
import * as path from "path";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'owner',
  role TEXT NOT NULL DEFAULT 'owner',
  owner_id TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  platform TEXT NOT NULL,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  token_enc TEXT,
  token_hint TEXT,
  link_finder_url TEXT,
  channel_link TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, platform)
);
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  source TEXT NOT NULL DEFAULT 'panel',
  telegram_message_id INTEGER,
  text TEXT NOT NULL DEFAULT '',
  kind TEXT,
  file_key TEXT,
  file_name TEXT,
  file_size INTEGER,
  platform_texts TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft',
  scheduled_at INTEGER,
  missing_files TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS post_files (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id),
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  file_name TEXT NOT NULL,
  size INTEGER NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id),
  platform TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  external_id TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE(post_id, platform)
);
CREATE TABLE IF NOT EXISTS settings (
  user_id TEXT NOT NULL REFERENCES users(id),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE TABLE IF NOT EXISTS smart_state (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  telegram_offset INTEGER NOT NULL DEFAULT 0,
  forwarded_ids TEXT NOT NULL DEFAULT '[]',
  pending_queue TEXT NOT NULL DEFAULT '[]',
  last_run_at INTEGER,
  last_note TEXT,
  poll_lock_until INTEGER NOT NULL DEFAULT 0,
  webhook_active INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_posts_user_created ON posts(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deliveries_post ON deliveries(post_id);
CREATE INDEX IF NOT EXISTS idx_posts_tg_msg ON posts(telegram_message_id);
CREATE INDEX IF NOT EXISTS idx_users_owner ON users(owner_id);
CREATE INDEX IF NOT EXISTS idx_post_files_post ON post_files(post_id);
`;

export interface D1Stmt {
  bind(...args: unknown[]): {
    first(): any;
    all(): { results: any[] };
    run(): void;
  };
}

export interface D1Like {
  prepare(sql: string): D1Stmt;
}

export function openDb(dataDir: string): { db: D1Like; raw: Database.Database } {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "publisher.db");
  const raw = new Database(file);
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");
  raw.exec(SCHEMA);
  const db: D1Like = {
    prepare(sql: string): D1Stmt {
      const stmt = raw.prepare(sql);
      return {
        bind(...args: unknown[]) {
          return {
            first() {
              const row = stmt.get(...args) as any;
              return row === undefined ? null : row;
            },
            all() {
              return { results: stmt.all(...args) as any[] };
            },
            run() {
              stmt.run(...args);
            },
          };
        },
      };
    },
  };
  return { db, raw };
}
