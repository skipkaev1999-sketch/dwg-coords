// The cloud on an ordinary server: HTTP in front of src/index.js, SQLite for the database, a folder for the drawings.
// It listens on this machine only, HTTPS from outside is Caddy's work (deploy/Caddyfile). No packages needed, only Node.
// Settings: PORT, DATA (folder for the database and files), ORIGINS (sites allowed to call it), SPACE_GB (room for drawings).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import app from './src/index.js';

const PORT = +process.env.PORT || 8787, DATA = path.resolve(process.env.DATA || path.join(import.meta.dirname, 'data'));
const MAXBODY = 5 * 1048576;

// ---- the database: the calls src/index.js makes (prepare, bind, first, all, run, batch) over node:sqlite ----
export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const cache = new Map();
  const stmt = sql => { let s = cache.get(sql); if (!s) { if (cache.size > 300) cache.clear(); cache.set(sql, s = db.prepare(sql)); } return s; };
  const query = (sql, args = []) => ({
    bind: (...a) => query(sql, a),
    first: async () => stmt(sql).get(...args) ?? null,
    all: async () => ({ results: stmt(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(stmt(sql).run(...args).changes) } }),
    now() { const s = stmt(sql); return s.columns().length ? { results: s.all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(s.run(...args).changes) } }; }
  });
  return {
    raw: db,
    prepare: sql => query(sql),
    // all or nothing; nothing here waits, so no other request gets in between
    async batch(list) {
      db.exec('BEGIN IMMEDIATE');
      try { const r = list.map(q => q.now()); db.exec('COMMIT'); return r; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    }
  };
}

// ---- the drawings' bytes: the key v:<version>:<part> is the file <version>/<part> ----
export function openFiles(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const at = key => { const m = /^v:([A-Za-z0-9_-]{8,40}):(\d{1,3})$/.exec(key); if (!m) throw new Error('bad file key ' + key); return path.join(dir, m[1], m[2]); };
  return {
    // written aside and renamed, so a power cut never leaves half a part under its name
    async put(key, buf) {
      const f = at(key), tmp = `${f}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await fs.promises.mkdir(path.dirname(f), { recursive: true });
      try {
        const h = await fs.promises.open(tmp, 'w');
        try { await h.writeFile(new Uint8Array(buf)); await h.sync(); } finally { await h.close(); }
        await fs.promises.rename(tmp, f);
      } catch (e) { await fs.promises.rm(tmp, { force: true }); throw e; }
    },
    async get(key) { try { return await fs.promises.readFile(at(key)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } },
    async delete(key) { const f = at(key); await fs.promises.rm(f, { force: true }); await fs.promises.rmdir(path.dirname(f)).catch(() => { }); }
  };
}

// the body in full, or null when it is bigger than allowed
async function bodyOf(req) {
  if (+req.headers['content-length'] > MAXBODY) return null;
  const parts = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > MAXBODY) return null; parts.push(c); }
  return Buffer.concat(parts, n);
}

export function serve(env, port) {
  const server = http.createServer(async (req, res) => {
    try {
      const has = req.method !== 'GET' && req.method !== 'HEAD', body = has ? await bodyOf(req) : undefined;
      if (body === null) { res.writeHead(413, { connection: 'close' }).end(); return; }
      const headers = {}; for (const k of ['origin', 'authorization', 'content-type']) if (req.headers[k]) headers[k] = req.headers[k];
      const r = await app.fetch(new Request(new URL(req.url, 'http://localhost'), { method: req.method, headers, body: body && body.length ? body : undefined }), env);
      const out = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, { ...Object.fromEntries(r.headers), 'content-length': out.length }).end(out);
    } catch (e) {
      if (e.code !== 'ECONNRESET') console.error(e && e.stack || e); // a phone that lost its connection is no error
      if (!res.headersSent) res.writeHead(500); res.end();
    }
  });
  server.requestTimeout = 10 * 60e3; // a part of 4 MB over a poor mobile connection
  return new Promise(ok => server.listen(port, '127.0.0.1', () => ok(server)));
}

if (import.meta.filename === process.argv[1]) {
  fs.mkdirSync(DATA, { recursive: true });
  const db = openDb(path.join(DATA, 'cloud.db'));
  const env = { DB: db, FILES: openFiles(path.join(DATA, 'files')), ORIGINS: process.env.ORIGINS || 'http://localhost:8765', SPACE: (+process.env.SPACE_GB || 20) * 1024 ** 3 };
  const server = await serve(env, PORT);
  console.log(`cloud: http://127.0.0.1:${PORT}, data in ${DATA}`);
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(() => { db.raw.close(); process.exit(0); }); server.closeIdleConnections(); setTimeout(() => process.exit(0), 8000).unref(); });
}
