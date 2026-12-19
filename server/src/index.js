// Cloud of «Координаты с чертежа»: sign-in with passkeys, folders shared by an invite link, drawings kept in them,
// stakeout marks synced between phones, and a log of every change with the server's own time.
// The requests themselves; node.js next to it gives them the database (env.DB) and the place for files (env.FILES).
// Only the sites listed in ORIGINS may call it.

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
// drawings go up and down in parts of 4 MB; env.SPACE is the room for all of them in bytes
const PART = 4 * 1048576, MAXFILE = 100 * 1048576;
const space = env => +env.SPACE || 950 * 1048576;
const ID = '[A-Za-z0-9_-]{8,40}';
// the people of a drawing or folder: members of it and of its top folder in the order they joined, then those who left but staked marks
const PEOPLE = `SELECT u.id, u.name, u.color, m.joined FROM users u
  LEFT JOIN (SELECT user_id, min(joined) AS joined FROM members WHERE object_id IN (?1, ?2) GROUP BY user_id) m ON m.user_id = u.id
  WHERE m.joined IS NOT NULL OR u.id IN (SELECT staker FROM marks WHERE object_id = ?1 AND staker IS NOT NULL)
  ORDER BY m.joined IS NULL, m.joined`;
// what one person sees: their top folders and everything under them, and drawings shared with them on their own
const VISIBLE = `SELECT id FROM objects WHERE gone IS NULL AND (id IN (SELECT object_id FROM members WHERE user_id = ?1) OR root IN (SELECT object_id FROM members WHERE user_id = ?1))`;
const baseName = n => n.replace(/\.(dwg|dxf)$/i, '') || n;

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const ok = (env.ORIGINS || '').split(',').map(s => s.trim()).includes(origin);
    const cors = ok ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'content-type, authorization', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } : { Vary: 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { status: ok ? 204 : 403, headers: cors });
    let res;
    try {
      const url = new URL(req.url);
      if (url.pathname === '/api/health') res = json({ ok: true });
      else { if (!ok) fail(403, 'запрос не с сайта приложения'); res = await route(req, env, url, origin); }
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e && e.stack || e);
      res = json({ error: e instanceof HttpError ? e.message : 'ошибка на сервере' }, e instanceof HttpError ? e.status : 500);
    }
    res = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  }
};

async function route(req, env, url, origin) {
  const db = env.DB, p = url.pathname, m = req.method;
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
  let mm = p.match(new RegExp(`^/api/invite/(${ID})$`));
  if (mm && m === 'GET') {
    const o = await db.prepare('SELECT o.id, o.name, o.kind, u.name AS owner, (SELECT count(*) FROM members x WHERE x.object_id = o.id) AS n FROM objects o LEFT JOIN users u ON u.id = o.owner WHERE o.invite = ? AND o.gone IS NULL').bind(mm[1]).first();
    if (!o) fail(404, 'приглашение не найдено, попросите новую ссылку');
    // colours as the phones show them: everyone keeps their own, a clash goes to whoever joined later
    const colors = [];
    for (const r of (await db.prepare(PEOPLE).bind(o.id, o.id).all()).results) {
      let c = (r.color | 0) % COLORS;
      if (colors.includes(c)) { const f = [...Array(COLORS).keys()].find(i => !colors.includes(i)); if (f !== undefined) c = f; }
      colors.push(c);
    }
    return json({ name: o.name, kind: o.kind, owner: o.owner || '', n: o.n, colors });
  }

  const me = await auth(req, db);
  if (p === '/api/me' && m === 'GET') return json({ me, ...await treeOf(db, me.id, space(env)) });
  if (p === '/api/me' && m === 'PATCH') {
    const name = str(body.name, 40) || me.name, color = body.color == null ? me.color : Math.max(0, Math.min(COLORS - 1, body.color | 0));
    await db.prepare('UPDATE users SET name = ?, color = ? WHERE id = ?').bind(name, color, me.id).run();
    return json({ me: { id: me.id, name, color } });
  }
  if (p === '/api/logout' && m === 'POST') {
    await db.prepare('DELETE FROM sessions WHERE hash = ?').bind(me.hash).run();
    return json({ ok: true });
  }
  // a drawing in no folder: made when marks of a drawing opened from the phone first go to the cloud
  if (p === '/api/objects' && m === 'POST') {
    const id = rnd(12), name = str(body.name, 80) || 'Объект', file = str(body.file, 200), now = Date.now();
    const q = [
      db.prepare("INSERT INTO objects (id, name, owner, created, kind, root) VALUES (?, ?, ?, ?, 'dwg', ?)").bind(id, name, me.id, now, id),
      db.prepare('INSERT INTO members (object_id, user_id, joined) VALUES (?, ?, ?)').bind(id, me.id, now)
    ];
    if (file) q.push(db.prepare('INSERT OR IGNORE INTO files (object_id, name) VALUES (?, ?)').bind(id, file));
    await db.batch(q);
    return json({ object: { id, name, owner: me.id, parent: '', root: id, files: file ? [file] : [], n: 1, ver: null, done: 0, total: 0 } });
  }
  // a folder: at the top it is shared on its own and gets its people by an invite, inside another it belongs to that one's people
  if (p === '/api/dirs' && m === 'POST') {
    const name = str(body.name, 80); if (!name) fail(400, 'нужно название папки');
    const id = rnd(12), now = Date.now();
    if (body.parent) {
      const up = await access(db, str(body.parent, 40), me.id);
      if (up.kind !== 'dir' || up.gone) fail(400, 'такой папки уже нет');
      await db.prepare("INSERT INTO objects (id, name, owner, created, kind, parent, root) VALUES (?, ?, ?, ?, 'dir', ?, ?)").bind(id, name, me.id, now, up.id, up.root).run();
      return json({ dir: { id, name, owner: me.id, parent: up.id, root: up.root } });
    }
    await db.batch([
      db.prepare("INSERT INTO objects (id, name, owner, created, kind, root) VALUES (?, ?, ?, ?, 'dir', ?)").bind(id, name, me.id, now, id),
      db.prepare('INSERT INTO members (object_id, user_id, joined) VALUES (?, ?, ?)').bind(id, me.id, now)
    ]);
    return json({ dir: { id, name, owner: me.id, parent: '', root: id } });
  }
  if (p === '/api/join' && m === 'POST') {
    const o = await db.prepare('SELECT id, name, kind FROM objects WHERE invite = ? AND gone IS NULL').bind(str(body.code, 40)).first();
    if (!o) fail(404, 'приглашение не найдено, попросите новую ссылку');
    await db.prepare('INSERT OR IGNORE INTO members (object_id, user_id, joined) VALUES (?, ?, ?)').bind(o.id, me.id, Date.now()).run();
    const files = o.kind === 'dwg' ? (await db.prepare('SELECT name FROM files WHERE object_id = ?').bind(o.id).all()).results.map(r => r.name) : [];
    return json({ object: { id: o.id, name: o.name, kind: o.kind, files } });
  }

  // ---- a drawing's file: parts go up one by one, then the upload is closed; parts come down the same way ----
  mm = p.match(new RegExp(`^/api/v/(${ID})/(\\d{1,3}|done)$`));
  if (mm) {
    const v = await db.prepare('SELECT * FROM versions WHERE id = ?').bind(mm[1]).first();
    if (mm[2] === 'done' && m === 'POST') {
      if (!v || v.by !== me.id) fail(404, 'загрузка не найдена, начните заново');
      if (!v.ready) {
        if (v.got !== 2 ** v.parts - 1) fail(400, 'дошли не все части файла, загрузите его ещё раз');
        await db.batch([
          db.prepare('UPDATE versions SET ready = 1, created = ? WHERE id = ?').bind(Date.now(), v.id),
          db.prepare('INSERT OR IGNORE INTO files (object_id, name) VALUES (?, ?)').bind(v.object_id, v.name)
        ]);
      }
      return json({ ok: true });
    }
    const i = +mm[2];
    if (m === 'PUT') {
      if (!v || v.by !== me.id || v.ready) fail(404, 'загрузка не найдена, начните заново');
      if (i >= v.parts) fail(400, 'лишняя часть файла');
      const buf = await req.arrayBuffer();
      if (buf.byteLength !== (i < v.parts - 1 ? PART : v.size - PART * (v.parts - 1))) fail(400, 'часть файла пришла не целиком');
      await env.FILES.put(`v:${v.id}:${i}`, buf);
      await db.prepare('UPDATE versions SET got = got | ? WHERE id = ?').bind(2 ** i, v.id).run();
      return json({ ok: true });
    }
    if (m === 'GET') {
      if (!v || !v.ready) fail(404, 'такой версии чертежа нет');
      await access(db, v.object_id, me.id);
      const s = i < v.parts ? await env.FILES.get(`v:${v.id}:${i}`, { type: 'arrayBuffer' }) : null;
      if (!s) fail(404, 'часть файла не найдена');
      return new Response(s, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private, max-age=31536000, immutable' } });
    }
  }

  // ---- one folder or drawing: only those who see it ----
  mm = p.match(new RegExp(`^/api/o/(${ID})(?:/(sync|invite|leave|files|log|upload|delete|versions))?$`));
  if (mm) {
    const oid = mm[1], sub = mm[2] || '';
    const o = await access(db, oid, me.id);
    if (!sub && m === 'PATCH') {
      const name = body.name === undefined ? '' : str(body.name, 80);
      if (body.name !== undefined && !name) fail(400, 'нужно название');
      if (body.parent !== undefined) await move(db, o, str(body.parent, 40), me.id);
      if (name) await db.prepare('UPDATE objects SET name = ? WHERE id = ?').bind(name, oid).run();
      return json({ ok: true, name: name || o.name });
    }
    if (sub === 'sync' && m === 'POST') return json(await sync(db, o, me, body));
    // the invite is always to the top folder: whoever joins sees all of it
    if (sub === 'invite' && m === 'POST') {
      const r = await db.prepare('SELECT id, name, kind, invite FROM objects WHERE id = ?').bind(o.root).first();
      let code = r.invite;
      if (!code || body.renew) { code = rnd(12); await db.prepare('UPDATE objects SET invite = ? WHERE id = ?').bind(code, r.id).run(); }
      return json({ code, root: r.id, name: r.name, kind: r.kind });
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
    if (sub === 'versions' && m === 'GET') {
      const rows = (await db.prepare('SELECT v.id, v.name, v.size, v.parts, v.created AS at, u.name AS who FROM versions v LEFT JOIN users u ON u.id = v.by WHERE v.object_id = ? AND v.ready = 1 ORDER BY v.created DESC').bind(oid).all()).results;
      return json({ versions: rows.map(r => ({ id: r.id, name: r.name, size: r.size, parts: r.parts, at: r.at, by: r.who || '' })) });
    }
    if (sub === 'upload' && m === 'POST') return json(await upload(env, o, me, body));
    if (sub === 'delete' && m === 'POST') {
      const now = Date.now();
      if (o.kind === 'dir') {
        const ch = await db.prepare('SELECT count(*) AS n FROM objects WHERE parent = ? AND gone IS NULL').bind(oid).first();
        if (ch.n) fail(409, 'в папке что-то есть: сначала удалите или перенесите это');
        await db.prepare('UPDATE objects SET gone = ? WHERE id = ?').bind(now, oid).run();
      } else {
        // the marks stay in the database with their log, the file goes
        const vs = (await db.prepare('SELECT id, parts FROM versions WHERE object_id = ?').bind(oid).all()).results;
        await db.batch([
          db.prepare('UPDATE objects SET gone = ? WHERE id = ?').bind(now, oid),
          db.prepare('DELETE FROM versions WHERE object_id = ?').bind(oid)
        ]);
        await dropParts(env, vs);
      }
      return json({ ok: true });
    }
  }
  fail(404, 'нет такого адреса');
}

// may this person open it: a member of it or of its top folder; a removed one stays reachable, so marks made meanwhile are not lost
async function access(db, oid, uid) {
  const o = await db.prepare(`SELECT o.*, EXISTS (SELECT 1 FROM members m WHERE m.user_id = ?1 AND m.object_id IN (o.id, coalesce(o.root, o.id))) AS ok
    FROM objects o WHERE o.id = ?2`).bind(uid, oid).first();
  if (!o || !o.ok) fail(403, 'вы не участник этой папки');
  o.root ||= o.id; o.parent ||= '';
  return o;
}

// into another folder, never inside itself; a top folder only while nobody else is in it, they would lose what is inside
async function move(db, o, to, uid) {
  const t = await access(db, to, uid), top = o.kind === 'dir' && o.root === o.id;
  if (t.kind !== 'dir' || t.gone) fail(400, 'перенести можно только в папку');
  if (t.id === o.parent) return;
  if (top) {
    if (o.owner !== uid) fail(403, 'эту папку может перенести только тот, кто её создал');
    if (await db.prepare('SELECT 1 AS y FROM members WHERE object_id = ? AND user_id != ? LIMIT 1').bind(o.id, uid).first()) fail(400, 'в этой папке есть напарники, её нельзя вложить в другую');
  }
  if (o.kind === 'dir') {
    const loop = await db.prepare(`WITH RECURSIVE up(id, parent) AS (SELECT id, parent FROM objects WHERE id = ?1
      UNION ALL SELECT x.id, x.parent FROM objects x JOIN up ON x.id = up.parent) SELECT 1 AS y FROM up WHERE id = ?2`).bind(t.id, o.id).first();
    if (loop) fail(400, 'папку нельзя перенести внутрь неё самой');
  }
  // the whole branch now belongs to the people of the new top folder; an invite to a former top folder stops working
  await db.batch([
    ...(top ? [db.prepare('DELETE FROM members WHERE object_id = ?').bind(o.id), db.prepare('UPDATE objects SET invite = NULL WHERE id = ?').bind(o.id)] : []),
    db.prepare('UPDATE objects SET parent = ? WHERE id = ?').bind(t.id, o.id),
    db.prepare(`WITH RECURSIVE sub(id) AS (SELECT ?1 UNION ALL SELECT x.id FROM objects x JOIN sub ON x.parent = sub.id)
      UPDATE objects SET root = ?2 WHERE id IN (SELECT id FROM sub)`).bind(o.id, t.root)
  ]);
}

// a file into a folder: a new version of the drawing named, or of the one with this file name in the folder, or a new drawing
async function upload(env, dir, me, body) {
  const db = env.DB;
  if (dir.kind !== 'dir' || dir.gone) fail(400, 'загрузить можно только в папку');
  const name = str(body.name, 200), size = Math.floor(+body.size || 0), hash = str(body.sha, 64);
  if (!/\.(dwg|dxf)$/i.test(name)) fail(400, 'загрузить можно только DWG или DXF');
  if (!(size > 0)) fail(400, 'файл пустой');
  if (size > MAXFILE) fail(413, 'файл больше 100 МБ');
  let d = null;
  if (body.into) { d = await access(db, str(body.into, 40), me.id); if (d.kind !== 'dwg') fail(400, 'это не чертёж'); }
  else d = await db.prepare(`SELECT o.* FROM objects o JOIN files f ON f.object_id = o.id
    WHERE o.parent = ? AND o.kind = 'dwg' AND o.gone IS NULL AND f.name = ? ORDER BY o.created LIMIT 1`).bind(dir.id, name).first();
  const now = Date.now(), q = [];
  let oid = d && d.id;
  if (d && (d.parent || '') !== dir.id) {
    // a drawing from elsewhere comes into this folder with its marks
    q.push(db.prepare('UPDATE objects SET parent = ?, root = ?, gone = NULL WHERE id = ?').bind(dir.id, dir.root, d.id));
  }
  if (d && hash) {
    const last = await db.prepare('SELECT id, sha FROM versions WHERE object_id = ? AND ready = 1 ORDER BY created DESC LIMIT 1').bind(d.id).first();
    if (last && last.sha === hash) { if (q.length) await db.batch(q); return { oid, vid: last.id, dup: true }; }
  }
  // uploads left unfinished for a day are cleared away
  const stale = (await db.prepare('SELECT id, parts FROM versions WHERE ready = 0 AND created < ?').bind(now - 864e5).all()).results;
  if (stale.length) { await db.prepare('DELETE FROM versions WHERE ready = 0 AND created < ?').bind(now - 864e5).run(); await dropParts(env, stale); }
  const used = await db.prepare('SELECT coalesce(sum(size), 0) AS s FROM versions').first();
  if (used.s + size > space(env)) fail(507, 'в облаке кончилось место: удалите ненужные чертежи');
  if (!d) {
    oid = rnd(12);
    q.push(db.prepare("INSERT INTO objects (id, name, owner, created, kind, parent, root) VALUES (?, ?, ?, ?, 'dwg', ?, ?)").bind(oid, baseName(name).slice(0, 80), me.id, now, dir.id, dir.root));
  }
  const vid = rnd(12), parts = Math.ceil(size / PART);
  q.push(db.prepare('INSERT INTO versions (id, object_id, name, size, sha, parts, by, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(vid, oid, name, size, hash || null, parts, me.id, now));
  await db.batch(q);
  return { oid, vid, parts, part: PART };
}
async function dropParts(env, vs) {
  for (const v of vs) for (let i = 0; i < v.parts; i++) await env.FILES.delete(`v:${v.id}:${i}`).catch(() => { });
}

// everything one person sees, in one go: folders, drawings with their latest file and counts of marks, people of the top folders
async function treeOf(db, uid, total) {
  const [objs, files, vers, marks, ppl, used] = (await db.batch([
    db.prepare(`SELECT id, kind, name, parent, root, owner, created FROM objects WHERE id IN (${VISIBLE}) ORDER BY created DESC`).bind(uid),
    db.prepare(`SELECT object_id, name FROM files WHERE object_id IN (${VISIBLE})`).bind(uid),
    db.prepare(`SELECT v.id, v.object_id, v.name, v.size, v.parts, v.created, u.name AS who, (SELECT count(*) FROM versions w WHERE w.object_id = v.object_id AND w.ready = 1) AS nv
      FROM versions v LEFT JOIN users u ON u.id = v.by WHERE v.ready = 1 AND v.object_id IN (${VISIBLE})
      AND v.created = (SELECT max(created) FROM versions w WHERE w.object_id = v.object_id AND w.ready = 1)`).bind(uid),
    db.prepare(`SELECT object_id, sum(st = 'done') AS d, sum(st != 'del') AS n FROM marks WHERE object_id IN (${VISIBLE}) GROUP BY object_id`).bind(uid),
    db.prepare(`SELECT m.object_id, u.id, u.name, u.color FROM members m JOIN users u ON u.id = m.user_id WHERE m.object_id IN (${VISIBLE}) ORDER BY m.joined`).bind(uid),
    db.prepare('SELECT coalesce(sum(size), 0) AS s FROM versions')
  ])).map(r => r.results);
  const P = {}, F = {}, V = {}, M = {};
  for (const r of ppl) (P[r.object_id] ||= []).push({ id: r.id, name: r.name, color: r.color });
  for (const r of files) (F[r.object_id] ||= []).push(r.name);
  for (const r of vers) V[r.object_id] = { id: r.id, name: r.name, size: r.size, parts: r.parts, at: r.created, by: r.who || '', nv: r.nv };
  for (const r of marks) M[r.object_id] = [r.d, r.n];
  const objects = [], dirs = [], people = {};
  for (const o of objs) {
    const root = o.root || o.id, n = new Set([...(P[o.id] || []), ...(P[root] || [])].map(x => x.id)).size;
    const it = { id: o.id, name: o.name, owner: o.owner, parent: o.parent || '', root, n, at: o.created };
    if (root === o.id) people[o.id] = P[o.id] || [];
    if (o.kind === 'dir') dirs.push(it);
    else objects.push({ ...it, files: F[o.id] || [], ver: V[o.id] || null, done: M[o.id] ? M[o.id][0] : 0, total: M[o.id] ? M[o.id][1] : 0 });
  }
  return { objects, dirs, people, space: { used: used[0].s, total } };
}

// ---- sync: the phone sends what changed on it and gets everything changed since its cursor ----
async function sync(db, o, me, body) {
  const oid = o.id, alias = {}, changes = Array.isArray(body.changes) ? body.changes.slice(0, MAXCH) : [];
  for (const c of changes) if (c && typeof c === 'object') await apply(db, oid, me, c, alias);
  const since = Math.max(0, Math.floor(+body.since || 0));
  const rows = (await db.prepare(`SELECT * FROM marks WHERE object_id = ? AND seq > ? ${since ? '' : "AND st != 'del'"} ORDER BY seq LIMIT 5000`).bind(oid, since).all()).results;
  const top = await db.prepare('SELECT max(seq) AS s FROM marks WHERE object_id = ?').bind(oid).first();
  const more = rows.length === 5000;
  const people = (await db.prepare(PEOPLE).bind(oid, o.root).all()).results.map(r => ({ id: r.id, name: r.name, color: r.color, member: r.joined != null }));
  return { alias, marks: rows.map(out), cursor: more ? rows[rows.length - 1].seq : Math.max(since, top && top.s || 0), more, people, name: o.name };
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
