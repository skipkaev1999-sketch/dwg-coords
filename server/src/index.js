// Cloud of «Координаты с чертежа»: sign-in with passkeys, objects shared by an invite link,
// stakeout marks synced between phones, and a log of every change with the server's own time.
// Cloudflare Worker + D1. Only the sites listed in ORIGINS may call it.

const enc = new TextEncoder();
const b64u = u8 => { let s = ''; for (const c of u8) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const ub64u = v => {
  let s = String(v || '').replace(/-/g, '+').replace(/_/g, '/');
  s += '='.repeat((4 - s.length % 4) % 4);
  let b; try { b = atob(s); } catch (e) { fail(400, 'неверные данные'); }
  const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u;
};
const rnd = n => b64u(crypto.getRandomValues(new Uint8Array(n)));
const sha = async d => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof d === 'string' ? enc.encode(d) : d));
const hex = u8 => [...u8].map(b => b.toString(16).padStart(2, '0')).join('');
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
function fail(status, msg) { throw new HttpError(status, msg); }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const str = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
const num = v => v === null || v === undefined || v === '' || !Number.isFinite(+v) ? null : +v;
const EPS = 6e-4, COLORS = 8, TTL = 5 * 60e3, MAXCH = 500;
// the people of an object: members in the order they joined, then those who left but staked marks
const PEOPLE = `SELECT u.id, u.name, u.color, m.joined FROM users u LEFT JOIN members m ON m.user_id = u.id AND m.object_id = ?1
  WHERE m.object_id IS NOT NULL OR u.id IN (SELECT staker FROM marks WHERE object_id = ?1 AND staker IS NOT NULL)
  ORDER BY m.joined IS NULL, m.joined`;

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const ok = (env.ORIGINS || '').split(',').map(s => s.trim()).includes(origin);
    const cors = ok ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'content-type, authorization', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } : { Vary: 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { status: ok ? 204 : 403, headers: cors });
    let res;
    try {
      const url = new URL(req.url);
      if (url.pathname === '/api/health') res = json({ ok: true });
      else { if (!ok) fail(403, 'запрос не с сайта приложения'); res = await route(req, env.DB, url, origin); }
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e && e.stack || e);
      res = json({ error: e instanceof HttpError ? e.message : 'ошибка на сервере' }, e instanceof HttpError ? e.status : 500);
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  }
};

async function route(req, db, url, origin) {
  const p = url.pathname, m = req.method;
  const body = m === 'POST' || m === 'PATCH' ? await req.json().catch(() => fail(400, 'неверный запрос')) || {} : {};
  const rpId = new URL(origin).hostname;

  // ---- passkeys: a challenge first, then the phone's answer ----
  if ((p === '/api/reg/start' || p === '/api/login/start') && m === 'POST') {
    await db.prepare('DELETE FROM challenges WHERE created < ?').bind(Date.now() - 2 * TTL).run();
    const kind = p.includes('reg') ? 'reg' : 'login', id = rnd(16), challenge = rnd(32), uid = kind === 'reg' ? rnd(16) : null;
    await db.prepare('INSERT INTO challenges (id, value, kind, user_id, created) VALUES (?, ?, ?, ?, ?)').bind(id, challenge, kind, uid, Date.now()).run();
    return json({ cid: id, challenge, uid });
  }
  if (p === '/api/reg/finish' && m === 'POST') {
    const ch = await takeChallenge(db, body.cid, 'reg');
    clientData(body.cdj, 'webauthn.create', ch.value, origin);
    const name = str(body.name, 40); if (!name) fail(400, 'нужно имя');
    const alg = +body.alg; if (alg !== -7 && alg !== -257) fail(400, 'ключ такого типа не поддерживается');
    const spki = ub64u(body.spki); await importKey(spki, alg);
    if (body.ad) await checkAuthData(ub64u(body.ad), rpId);
    const credId = str(body.id, 1400); if (!credId) fail(400, 'нет ключа');
    const uid = ch.user_id, now = Date.now(), color = Math.max(0, Math.min(COLORS - 1, body.color | 0));
    await db.batch([
      db.prepare('INSERT INTO users (id, name, color, created) VALUES (?, ?, ?, ?)').bind(uid, name, color, now),
      db.prepare('INSERT INTO creds (id, user_id, spki, alg, created) VALUES (?, ?, ?, ?, ?)').bind(credId, uid, b64u(spki), alg, now)
    ]);
    return json({ token: await newSession(db, uid), me: { id: uid, name, color } });
  }
  if (p === '/api/login/finish' && m === 'POST') {
    const ch = await takeChallenge(db, body.cid, 'login');
    clientData(body.cdj, 'webauthn.get', ch.value, origin);
    const cred = await db.prepare('SELECT * FROM creds WHERE id = ?').bind(str(body.id, 1400)).first();
    if (!cred) fail(401, 'этот ключ входа на сервере не найден');
    const ad = ub64u(body.ad);
    await checkAuthData(ad, rpId);
    const signed = new Uint8Array(ad.length + 32); signed.set(ad); signed.set(await sha(ub64u(body.cdj)), ad.length);
    const key = await importKey(ub64u(cred.spki), cred.alg);
    const sig = cred.alg === -7 ? derToRaw(ub64u(body.sig)) : ub64u(body.sig);
    const good = await crypto.subtle.verify(cred.alg === -7 ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' }, key, sig, signed);
    if (!good) fail(401, 'подпись ключа не сошлась');
    await db.prepare('UPDATE creds SET used = ? WHERE id = ?').bind(Date.now(), cred.id).run();
    const u = await db.prepare('SELECT id, name, color FROM users WHERE id = ?').bind(cred.user_id).first();
    if (!u) fail(401, 'пользователь не найден');
    return json({ token: await newSession(db, u.id), me: u });
  }
  // what an invite link leads to, shown before signing in
  let mm = p.match(/^\/api\/invite\/([A-Za-z0-9_-]{8,40})$/);
  if (mm && m === 'GET') {
    const o = await db.prepare('SELECT o.id, o.name, u.name AS owner, (SELECT count(*) FROM members x WHERE x.object_id = o.id) AS n FROM objects o LEFT JOIN users u ON u.id = o.owner WHERE o.invite = ?').bind(mm[1]).first();
    if (!o) fail(404, 'приглашение не найдено, попросите новую ссылку');
    // colours as the phones show them: everyone keeps their own, a clash goes to whoever joined later
    const colors = [];
    for (const r of (await db.prepare(PEOPLE).bind(o.id).all()).results) {
      let c = (r.color | 0) % COLORS;
      if (colors.includes(c)) { const f = [...Array(COLORS).keys()].find(i => !colors.includes(i)); if (f !== undefined) c = f; }
      colors.push(c);
    }
    return json({ name: o.name, owner: o.owner || '', n: o.n, colors });
  }

  const me = await auth(req, db);
  if (p === '/api/me' && m === 'GET') return json({ me, objects: await objectsOf(db, me.id) });
  if (p === '/api/me' && m === 'PATCH') {
    const name = str(body.name, 40) || me.name, color = body.color == null ? me.color : Math.max(0, Math.min(COLORS - 1, body.color | 0));
    await db.prepare('UPDATE users SET name = ?, color = ? WHERE id = ?').bind(name, color, me.id).run();
    return json({ me: { id: me.id, name, color } });
  }
  if (p === '/api/logout' && m === 'POST') {
    await db.prepare('DELETE FROM sessions WHERE hash = ?').bind(me.hash).run();
    return json({ ok: true });
  }
  if (p === '/api/objects' && m === 'POST') {
    const id = rnd(12), name = str(body.name, 80) || 'Объект', file = str(body.file, 200), now = Date.now();
    const q = [
      db.prepare('INSERT INTO objects (id, name, owner, created) VALUES (?, ?, ?, ?)').bind(id, name, me.id, now),
      db.prepare('INSERT INTO members (object_id, user_id, joined) VALUES (?, ?, ?)').bind(id, me.id, now)
    ];
    if (file) q.push(db.prepare('INSERT OR IGNORE INTO files (object_id, name) VALUES (?, ?)').bind(id, file));
    await db.batch(q);
    return json({ object: { id, name, owner: me.id, files: file ? [file] : [], n: 1 } });
  }
  if (p === '/api/join' && m === 'POST') {
    const o = await db.prepare('SELECT id FROM objects WHERE invite = ?').bind(str(body.code, 40)).first();
    if (!o) fail(404, 'приглашение не найдено, попросите новую ссылку');
    await db.prepare('INSERT OR IGNORE INTO members (object_id, user_id, joined) VALUES (?, ?, ?)').bind(o.id, me.id, Date.now()).run();
    return json({ object: (await objectsOf(db, me.id)).find(x => x.id === o.id) });
  }

  // ---- one object: only its members ----
  mm = p.match(/^\/api\/o\/([A-Za-z0-9_-]{8,40})(?:\/(sync|invite|leave|files|log))?$/);
  if (mm) {
    const oid = mm[1], sub = mm[2] || '';
    const mem = await db.prepare('SELECT 1 FROM members WHERE object_id = ? AND user_id = ?').bind(oid, me.id).first();
    if (!mem) fail(403, 'вы не участник этого объекта');
    if (!sub && m === 'PATCH') {
      const name = str(body.name, 80); if (!name) fail(400, 'нужно название');
      await db.prepare('UPDATE objects SET name = ? WHERE id = ?').bind(name, oid).run();
      return json({ ok: true, name });
    }
    if (sub === 'sync' && m === 'POST') return json(await sync(db, oid, me, body));
    if (sub === 'invite' && m === 'POST') {
      let o = await db.prepare('SELECT invite FROM objects WHERE id = ?').bind(oid).first();
      let code = o && o.invite;
      if (!code || body.renew) { code = rnd(12); await db.prepare('UPDATE objects SET invite = ? WHERE id = ?').bind(code, oid).run(); }
      return json({ code });
    }
    if (sub === 'leave' && m === 'POST') {
      await db.prepare('DELETE FROM members WHERE object_id = ? AND user_id = ?').bind(oid, me.id).run();
      return json({ ok: true });
    }
    if (sub === 'files' && m === 'POST') {
      const name = str(body.name, 200);
      if (name) await db.prepare('INSERT OR IGNORE INTO files (object_id, name) VALUES (?, ?)').bind(oid, name).run();
      return json({ ok: true });
    }
    if (sub === 'log' && m === 'GET') {
      const mark = url.searchParams.get('mark') || '';
      const rows = (await db.prepare('SELECT l.seq, l.mark_id, l.act, l.t, l.srv, l.n, l.note, u.name AS who FROM log l LEFT JOIN users u ON u.id = l.user_id WHERE l.object_id = ? AND (? = \'\' OR l.mark_id = ?) ORDER BY l.seq DESC LIMIT 500').bind(oid, mark, mark).all()).results;
      return json({ log: rows });
    }
  }
  fail(404, 'нет такого адреса');
}

async function objectsOf(db, uid) {
  const rows = (await db.prepare(`SELECT o.id, o.name, o.owner, m.joined,
      (SELECT group_concat(f.name, char(10)) FROM files f WHERE f.object_id = o.id) AS files,
      (SELECT count(*) FROM members x WHERE x.object_id = o.id) AS n
    FROM members m JOIN objects o ON o.id = m.object_id WHERE m.user_id = ? ORDER BY m.joined DESC`).bind(uid).all()).results;
  return rows.map(o => ({ id: o.id, name: o.name, owner: o.owner, files: o.files ? o.files.split('\n') : [], n: o.n }));
}

// ---- sync: the phone sends what changed on it and gets everything changed since its cursor ----
async function sync(db, oid, me, body) {
  const alias = {}, changes = Array.isArray(body.changes) ? body.changes.slice(0, MAXCH) : [];
  for (const c of changes) if (c && typeof c === 'object') await apply(db, oid, me, c, alias);
  const since = Math.max(0, Math.floor(+body.since || 0));
  const rows = (await db.prepare(`SELECT * FROM marks WHERE object_id = ? AND seq > ? ${since ? '' : "AND st != 'del'"} ORDER BY seq LIMIT 5000`).bind(oid, since).all()).results;
  const top = await db.prepare('SELECT max(seq) AS s FROM marks WHERE object_id = ?').bind(oid).first();
  const more = rows.length === 5000;
  const people = (await db.prepare(PEOPLE).bind(oid).all()).results.map(r => ({ id: r.id, name: r.name, color: r.color, member: r.joined != null }));
  const o = await db.prepare('SELECT name FROM objects WHERE id = ?').bind(oid).first();
  return { alias, marks: rows.map(out), cursor: more ? rows[rows.length - 1].seq : Math.max(since, top && top.s || 0), more, people, name: o && o.name };
}
const out = r => ({ id: r.id, x: r.x, y: r.y, z: r.z, k: r.k, ln: r.ln || '', n: r.n || '', note: r.note || '', st: r.st, t: r.t || '', ts: r.ts || 0, t0: r.t0 || '', by: r.staker || '', pb: r.planner || '', srv: r.srv, seq: r.seq });

// one change, last writer wins; a new mark on top of a live one at the same spot joins it instead of doubling it
async function apply(db, oid, me, c, alias) {
  let id = str(c.id, 40);
  if (!id) return;
  const st = c.st === 'done' ? 'done' : c.st === 'del' ? 'del' : 'todo';
  let cur = await db.prepare('SELECT * FROM marks WHERE id = ? AND object_id = ?').bind(id, oid).first(), merge = false;
  if (!cur) {
    if (st === 'del') return; // removed before it ever reached the server
    const x = num(c.x), y = num(c.y);
    if (x === null || y === null) return;
    const cid = id;
    if (await db.prepare('SELECT 1 FROM marks WHERE id = ?').bind(id).first()) { id = rnd(16); alias[cid] = id; }
    const now = Date.now(), done = st === 'done', t = done ? str(c.t, 40) || new Date(now).toISOString() : '';
    // the check for a live mark at the same spot and the insert are one statement, so two phones at once cannot double a point;
    // the log line is written only when the mark went in
    const r = await db.batch([
      db.prepare("UPDATE counters SET value = value + 1 WHERE name = 'seq'"),
      db.prepare(`INSERT INTO marks (id, object_id, x, y, z, k, ln, n, note, st, t, ts, t0, staker, planner, editor, srv, seq)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT value FROM counters WHERE name = 'seq')
        WHERE NOT EXISTS (SELECT 1 FROM marks WHERE object_id = ? AND st != 'del' AND x BETWEEN ? AND ? AND y BETWEEN ? AND ?)`)
        .bind(id, oid, x, y, num(c.z), num(c.k), str(c.ln, 120), str(c.n, 40), str(c.note, 300), st, t, done ? now : null, str(c.t0, 40), done ? me.id : null, me.id, me.id, now, oid, x - EPS, x + EPS, y - EPS, y + EPS),
      db.prepare(`INSERT INTO log (seq, object_id, mark_id, user_id, act, t, srv, x, y, n, note)
        SELECT (SELECT value FROM counters WHERE name = 'seq'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM marks WHERE id = ? AND seq = (SELECT value FROM counters WHERE name = 'seq'))`)
        .bind(oid, id, me.id, done ? 'done' : 'plan', t || str(c.t0, 40), now, x, y, str(c.n, 40), str(c.note, 300), id)
    ]);
    if (r[1].meta.changes) return;
    // a live mark is already at this spot: the change joins it
    cur = await db.prepare("SELECT * FROM marks WHERE object_id = ? AND st != 'del' AND x BETWEEN ? AND ? AND y BETWEEN ? AND ? ORDER BY seq LIMIT 1").bind(oid, x - EPS, x + EPS, y - EPS, y + EPS).first();
    if (!cur) return;
    alias[cid] = cur.id; merge = true;
  }
  const nx = { st: cur.st, t: cur.t || '', ts: cur.ts, staker: cur.staker, n: cur.n || '', note: cur.note || '' };
  const now = Date.now();
  let act = '';
  if (merge) {
    if (st === 'done' && cur.st !== 'done') { nx.st = 'done'; nx.t = str(c.t, 40) || new Date(now).toISOString(); nx.ts = now; nx.staker = me.id; act = 'done'; }
    if (!nx.note && str(c.note, 300)) { nx.note = str(c.note, 300); act ||= 'note'; }
    if (!nx.n && str(c.n, 40)) { nx.n = str(c.n, 40); act ||= 'edit'; }
  } else {
    if (st !== cur.st) {
      if (st === 'done') { nx.st = 'done'; nx.t = str(c.t, 40) || new Date(now).toISOString(); nx.ts = now; nx.staker = me.id; act = 'done'; }
      else if (st === 'todo') { act = cur.st === 'del' ? 'restore' : 'undo'; nx.st = 'todo'; nx.t = ''; nx.ts = null; nx.staker = null; }
      else { nx.st = 'del'; act = 'del'; }
    }
    if (st !== 'del') {
      const note = str(c.note, 300), n = str(c.n, 40);
      if (note !== nx.note) { nx.note = note; act ||= 'note'; }
      if (n !== nx.n) { nx.n = n; act ||= 'edit'; }
    }
  }
  if (!act) return;
  await write(db, [
    'UPDATE marks SET st = ?, t = ?, ts = ?, staker = ?, n = ?, note = ?, editor = ?, srv = ?, seq = (SELECT value FROM counters WHERE name = \'seq\') WHERE id = ?',
    [nx.st, nx.t, nx.ts, nx.staker, nx.n, nx.note, me.id, now, cur.id]
  ], [oid, cur.id, me.id, act, act === 'done' ? nx.t : str(c.u, 40), now, cur.x, cur.y, nx.n, nx.note]);
}
// the sequence number, the mark and its log line in one transaction, so no phone can read a gap in the sequence
async function write(db, [sql, binds], logBinds) {
  await db.batch([
    db.prepare("UPDATE counters SET value = value + 1 WHERE name = 'seq'"),
    db.prepare(sql).bind(...binds),
    db.prepare("INSERT INTO log (seq, object_id, mark_id, user_id, act, t, srv, x, y, n, note) VALUES ((SELECT value FROM counters WHERE name = 'seq'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(...logBinds)
  ]);
}

// ---- sign-in helpers ----
async function auth(req, db) {
  const h = req.headers.get('Authorization') || '', token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) fail(401, 'нужно войти');
  const hash = hex(await sha(token));
  const s = await db.prepare('SELECT s.user_id, s.seen, u.name, u.color FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.hash = ?').bind(hash).first();
  if (!s) fail(401, 'вход устарел, войдите снова');
  if (!s.seen || Date.now() - s.seen > 864e5) await db.prepare('UPDATE sessions SET seen = ? WHERE hash = ?').bind(Date.now(), hash).run();
  return { id: s.user_id, name: s.name, color: s.color, hash };
}
async function newSession(db, uid) {
  const token = rnd(32);
  await db.prepare('INSERT INTO sessions (hash, user_id, created, seen) VALUES (?, ?, ?, ?)').bind(hex(await sha(token)), uid, Date.now(), Date.now()).run();
  return token;
}
async function takeChallenge(db, id, kind) {
  const ch = await db.prepare('SELECT * FROM challenges WHERE id = ? AND kind = ?').bind(str(id, 40), kind).first();
  if (!ch) fail(400, 'вход устарел, попробуйте ещё раз');
  await db.prepare('DELETE FROM challenges WHERE id = ?').bind(ch.id).run();
  if (Date.now() - ch.created > TTL) fail(400, 'вход устарел, попробуйте ещё раз');
  return ch;
}
function clientData(b64, type, challenge, origin) {
  let cd;
  try { cd = JSON.parse(new TextDecoder().decode(ub64u(b64))); } catch (e) { fail(400, 'неверный ответ ключа'); }
  if (!cd || cd.type !== type || cd.challenge !== challenge || cd.origin !== origin) fail(401, 'ответ ключа не подходит к этому входу');
  return cd;
}
async function checkAuthData(ad, rpId) {
  if (ad.length < 37) fail(400, 'неверный ответ ключа');
  const h = await sha(rpId);
  for (let i = 0; i < 32; i++) if (ad[i] !== h[i]) fail(401, 'ключ выдан другому сайту');
  if (!(ad[32] & 1)) fail(401, 'вход не подтверждён на телефоне');
}
async function importKey(spki, alg) {
  try {
    return await crypto.subtle.importKey('spki', spki, alg === -7 ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  } catch (e) { fail(400, 'ключ не читается'); }
}
// WebAuthn gives ES256 signatures in DER, WebCrypto wants r and s as 32 bytes each
function derToRaw(der) {
  let i = 2;
  if (der[0] !== 0x30) fail(400, 'неверная подпись');
  if (der[1] & 0x80) i = 2 + (der[1] & 0x7f);
  const part = () => {
    if (der[i++] !== 2) fail(400, 'неверная подпись');
    const n = der[i++]; let v = der.slice(i, i + n); i += n;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    if (v.length > 32) fail(400, 'неверная подпись');
    const o = new Uint8Array(32); o.set(v, 32 - v.length); return o;
  };
  const raw = new Uint8Array(64); raw.set(part()); raw.set(part(), 32); return raw;
}
