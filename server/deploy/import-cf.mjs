// The move from Cloudflare, once: copies the D1 database and the drawings in KV into a new data folder and checks every file.
//   CF_TOKEN=… node import-cf.mjs copy DIR    copy everything into DIR (can be run again: files already there are kept)
//   CF_TOKEN=… node import-cf.mjs close       the old server answers «переехал» and takes no more changes; its data stays
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, openFiles } from '../node.js';

const API = process.env.CF_API || 'https://api.cloudflare.com/client/v4', TOKEN = process.env.CF_TOKEN;
const DB = 'd6b67202-148e-4abe-aafa-d6b43485cf8d', KV = '59afee819e9a4b75816fa8b51ba96dbb', SCRIPT = 'dwg-coords', PART = 4 * 1048576;
const TABLES = ['users', 'creds', 'sessions', 'objects', 'members', 'files', 'versions', 'marks', 'log', 'counters'];
const [cmd, dir] = process.argv.slice(2);
if (!TOKEN || !(cmd === 'close' || (cmd === 'copy' && dir))) { console.error('CF_TOKEN=… node import-cf.mjs copy DIR | close'); process.exit(2); }

async function cf(p, opt = {}, raw) {
  for (let k = 0; ; k++) {
    let r; try { r = await fetch(API + p, { ...opt, headers: { authorization: 'Bearer ' + TOKEN, ...opt.headers } }); } catch (e) { if (k < 4) { await new Promise(s => setTimeout(s, 2000)); continue; } throw e; }
    if ((r.status === 429 || r.status >= 500) && k < 4) { await new Promise(s => setTimeout(s, 3000 * (k + 1))); continue; }
    if (raw && r.ok) return new Uint8Array(await r.arrayBuffer());
    const d = await r.json().catch(() => null);
    if (!r.ok || !d || !d.success) throw new Error(`Cloudflare ${r.status} ${p.replace(/accounts\/\w+/, 'accounts/…')}: ${JSON.stringify(d && d.errors)}`);
    return d.result;
  }
}
const accounts = await cf('/accounts');
if (!accounts.length) throw new Error('токен не видит ни одного аккаунта: нужно право Account Settings — Read');
let acc = '';
for (const a of accounts) if (await cf(`/accounts/${a.id}/d1/database/${DB}`).then(() => true, e => { if (accounts.length === 1) throw e; return false; })) acc = `/accounts/${a.id}`;
if (!acc) throw new Error('база не найдена ни в одном аккаунте');

if (cmd === 'close') {
  const code = `const cors = o => ({ 'Access-Control-Allow-Origin': o || '*', 'Access-Control-Allow-Headers': 'content-type, authorization', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS', Vary: 'Origin' });
export default { async fetch(req) {
  const h = cors(req.headers.get('Origin'));
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  return new Response(JSON.stringify({ error: 'сервер переехал, закройте приложение и откройте снова' }), { status: 503, headers: { ...h, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
} };`;
  const f = new FormData();
  f.set('metadata', new Blob([JSON.stringify({ main_module: 'moved.js', compatibility_date: '2026-11-01' })], { type: 'application/json' }));
  f.set('moved.js', new Blob([code], { type: 'application/javascript+module' }), 'moved.js');
  await cf(`${acc}/workers/scripts/${SCRIPT}`, { method: 'PUT', body: f });
  console.log('старый сервер больше не принимает изменения');
  process.exit(0);
}

const sql = (q, params = []) => cf(`${acc}/d1/database/${DB}/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sql: q, params }) }).then(r => r[0].results);
fs.mkdirSync(dir, { recursive: true });
for (const x of ['', '-wal', '-shm']) fs.rmSync(path.join(dir, 'cloud.db' + x), { force: true });
const db = openDb(path.join(dir, 'cloud.db')), files = openFiles(path.join(dir, 'files'));
db.raw.exec('DELETE FROM counters');
const n = {};
for (const t of TABLES) {
  const total = (await sql(`SELECT count(*) AS n FROM ${t}`))[0].n;
  let last = 0, got = 0;
  for (;;) {
    const rows = await sql(`SELECT rowid AS _rid, * FROM ${t} WHERE rowid > ? ORDER BY rowid LIMIT 500`, [last]);
    if (!rows.length) break;
    db.raw.exec('BEGIN');
    for (const { _rid, ...r } of rows) { const c = Object.keys(r); db.raw.prepare(`INSERT INTO ${t} (${c.join(', ')}) VALUES (${c.map(() => '?').join(', ')})`).run(...Object.values(r)); last = _rid; got++; }
    db.raw.exec('COMMIT');
  }
  if (got !== total) throw new Error(`${t}: на Cloudflare ${total}, получено ${got}; запустите ещё раз`);
  n[t] = got;
}
// uploads that never finished cannot be finished here
n.unfinished = Number(db.raw.prepare('DELETE FROM versions WHERE ready = 0').run().changes);
let bytes = 0, kept = 0, bad = 0;
const vs = db.raw.prepare('SELECT v.*, o.name AS oname FROM versions v LEFT JOIN objects o ON o.id = v.object_id ORDER BY v.created').all();
for (const v of vs) {
  const h = crypto.createHash('sha256'); let size = 0;
  for (let i = 0; i < v.parts; i++) {
    const key = `v:${v.id}:${i}`, want = i < v.parts - 1 ? PART : v.size - PART * (v.parts - 1);
    let b = await files.get(key);
    if (b && b.length === want) kept++;
    else { b = await cf(`${acc}/storage/kv/namespaces/${KV}/values/${encodeURIComponent(key)}`, {}, true).catch(e => { console.error(e.message); return null; }); if (b) await files.put(key, b); }
    if (b) { h.update(b); size += b.length; }
  }
  const ok = size === v.size && (!v.sha || h.digest('hex') === v.sha);
  if (!ok) { bad++; for (let i = 0; i < v.parts; i++) await files.delete(`v:${v.id}:${i}`); console.error(`НЕ СОШЁЛСЯ: «${v.oname}», ${v.name}, ${size} из ${v.size} байт; запустите ещё раз`); }
  bytes += size;
}
const ok = db.raw.prepare('PRAGMA integrity_check').get().integrity_check;
db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.raw.close();
console.log(JSON.stringify(n));
console.log(`файлов ${vs.length}, ${(bytes / 1048576).toFixed(1)} МБ, уже были ${kept} частей, не сошлось ${bad}, база ${ok}`);
process.exit(bad || ok !== 'ok' ? 1 : 0);
