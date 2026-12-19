// A copy of the cloud for each day, the last 14 are kept in DATA/backup/<date>. Drawings are hard links, so they take room
// only once, and a drawing deleted by mistake is still in the copies. Same disk: this does not help if the server is lost.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATA = process.env.DATA, KEEP = 14;
if (!DATA) throw new Error('DATA is not set');
const root = path.join(DATA, 'backup'), day = new Date().toISOString().slice(0, 10), tmp = path.join(root, day + '.tmp'), dir = path.join(root, day);
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
// the database first: every file it names is then already there to be linked
const db = new DatabaseSync(path.join(DATA, 'cloud.db'));
db.prepare('VACUUM INTO ?').run(path.join(tmp, 'cloud.db'));
db.close();
const from = path.join(DATA, 'files');
let n = 0;
for (const v of fs.existsSync(from) ? fs.readdirSync(from) : []) {
  fs.mkdirSync(path.join(tmp, 'files', v), { recursive: true });
  for (const p of fs.readdirSync(path.join(from, v))) {
    if (p.endsWith('.tmp')) continue;
    try { fs.linkSync(path.join(from, v, p), path.join(tmp, 'files', v, p)); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
const copy = new DatabaseSync(path.join(tmp, 'cloud.db'));
const ok = copy.prepare('PRAGMA integrity_check').get().integrity_check;
copy.close();
if (ok !== 'ok') throw new Error('the copy of the database is damaged: ' + ok);
fs.rmSync(dir, { recursive: true, force: true });
fs.renameSync(tmp, dir);
const days = fs.readdirSync(root).filter(d => /^\d{4}-\d\d-\d\d$/.test(d)).sort();
for (const d of days.slice(0, -KEEP)) fs.rmSync(path.join(root, d), { recursive: true, force: true });
console.log(`${dir}: ${n} file parts, copies kept: ${Math.min(days.length, KEEP)}`);
