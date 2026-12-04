-- Folders and drawings kept on the server. Run once on a database made by the first schema.sql.
-- objects become a tree: kind 'dir' is a folder, 'dwg' a drawing with its marks; root is the top folder, whose members see everything in it
ALTER TABLE objects ADD COLUMN kind TEXT NOT NULL DEFAULT 'dwg';
ALTER TABLE objects ADD COLUMN parent TEXT;
ALTER TABLE objects ADD COLUMN root TEXT;
ALTER TABLE objects ADD COLUMN gone INTEGER;
UPDATE objects SET root = id WHERE root IS NULL;
CREATE INDEX IF NOT EXISTS objects_root ON objects (root);
CREATE INDEX IF NOT EXISTS objects_parent ON objects (parent);
-- every upload of a drawing; the bytes are in KV under v:<id>:<part>, got is a bit per part received
CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY, object_id TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, sha TEXT, parts INTEGER NOT NULL,
  by TEXT NOT NULL, created INTEGER NOT NULL, ready INTEGER NOT NULL DEFAULT 0, got INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS versions_obj ON versions (object_id, created);
