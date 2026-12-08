-- Publisher Panel (Render) — SQLite schema.
-- Same tables as the Cloudflare D1 migrations 0001-0004, merged into one
-- file and adapted: post_files stores a disk `path` instead of an R2 key,
-- users carries role/owner_id inline, smart_state carries pending_queue,
-- posts carries platform_texts. Applied automatically on startup
-- (CREATE TABLE IF NOT EXISTS in src/db.ts); this file is the reference.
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
