-- Cloud of «Координаты с чертежа»: people, their passkeys, folders and drawings, stakeout marks.
-- A new database: run this file. A database made before folders existed: run migrations/0002_folders_files.sql once.
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, color INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS creds (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, spki TEXT NOT NULL, alg INTEGER NOT NULL, created INTEGER NOT NULL, used INTEGER);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER);
CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, value TEXT NOT NULL, kind TEXT NOT NULL, user_id TEXT, created INTEGER NOT NULL);
-- a tree: kind 'dir' is a folder, 'dwg' a drawing with its marks; root is the top folder (or the drawing itself when it is in none),
-- members of the root see everything under it; gone is when it was removed
CREATE TABLE IF NOT EXISTS objects (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, invite TEXT UNIQUE, created INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'dwg', parent TEXT, root TEXT, gone INTEGER);
CREATE INDEX IF NOT EXISTS objects_root ON objects (root);
CREATE INDEX IF NOT EXISTS objects_parent ON objects (parent);
CREATE TABLE IF NOT EXISTS members (object_id TEXT NOT NULL, user_id TEXT NOT NULL, joined INTEGER NOT NULL, PRIMARY KEY (object_id, user_id));
-- file names a drawing is known by: a file with one of them opened from the phone gets the drawing's marks
CREATE TABLE IF NOT EXISTS files (object_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (object_id, name));
-- every upload of a drawing; the bytes are in KV under v:<id>:<part>, got is a bit per part received
CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY, object_id TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, sha TEXT, parts INTEGER NOT NULL,
  by TEXT NOT NULL, created INTEGER NOT NULL, ready INTEGER NOT NULL DEFAULT 0, got INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS versions_obj ON versions (object_id, created);
-- st: todo | done | del (kept so that every phone learns about a removal); seq orders all changes for syncing
CREATE TABLE IF NOT EXISTS marks (id TEXT PRIMARY KEY, object_id TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, z REAL, k INTEGER, ln TEXT, n TEXT, note TEXT,
  st TEXT NOT NULL, t TEXT, ts INTEGER, t0 TEXT, staker TEXT, planner TEXT, editor TEXT, srv INTEGER NOT NULL, seq INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS marks_seq ON marks (object_id, seq);
CREATE INDEX IF NOT EXISTS marks_x ON marks (object_id, x);
-- every change of a mark, never edited: who, what, phone time and server time
CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY, object_id TEXT NOT NULL, mark_id TEXT NOT NULL, user_id TEXT NOT NULL, act TEXT NOT NULL, t TEXT, srv INTEGER NOT NULL, x REAL, y REAL, n TEXT, note TEXT);
CREATE INDEX IF NOT EXISTS log_mark ON log (mark_id);
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT OR IGNORE INTO counters (name, value) VALUES ('seq', 0);
