/**
 * db.js — SQLite 数据库初始化
 * 使用 Node.js 22.5+ 内置的 node:sqlite，无需任何原生编译依赖
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'nav-panel.db'));

// 建表（首次运行自动创建）
db.exec(`
PRAGMA busy_timeout = 3000;
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin      INTEGER NOT NULL DEFAULT 0,
  settings      TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS groups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  name       TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  group_id    INTEGER NOT NULL,
  title       TEXT NOT NULL,
  icon_type   TEXT NOT NULL DEFAULT 'iconify',  -- iconify | url | image
  icon_value  TEXT NOT NULL DEFAULT '',
  desc        TEXT NOT NULL DEFAULT '',
  inner_url   TEXT NOT NULL DEFAULT '',
  outer_url   TEXT NOT NULL DEFAULT '',
  open_widget INTEGER NOT NULL DEFAULT 0,
  sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  content     TEXT NOT NULL DEFAULT '',
  auto_title  INTEGER,
  schedule    TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_groups_user ON groups(user_id);
CREATE INDEX IF NOT EXISTS idx_items_user  ON items(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_notes_user ON notes(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_items_group_order ON items(user_id, group_id, sort_order);
`);

// 升级已有数据库时只新增可空列，原便签内容和版本均不变。
const noteColumns = db.prepare('PRAGMA table_info(notes)').all().map(c => c.name);
if (!noteColumns.includes('schedule')) {
  db.exec('ALTER TABLE notes ADD COLUMN schedule TEXT');
}
if (!noteColumns.includes('auto_title')) {
  db.exec('ALTER TABLE notes ADD COLUMN auto_title INTEGER');
}

// node:sqlite 的 DatabaseSync 没有 .transaction() 助手，这里手写事务：fn 抛错自动回滚
function runInTx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (e) { try { db.exec('ROLLBACK'); } catch { /* 连接异常时忽略 */ } throw e; }
}

module.exports = { db, DATA_DIR, runInTx };
