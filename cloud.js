// Cloud for the app: sign-in with a passkey (Face ID, fingerprint), folders shared by a link, drawings kept in them,
// marks synced between phones.
// The server is a Cloudflare Worker, its code is in server/. Without it everything still works, marks just stay on the phone.

// person colours: light theme, dark theme, AutoCAD colour index for DXF, name
export const PAL = [
  ['#16a34a', '#34c771', 3, 'зелёный'],
  ['#2563eb', '#6f9bff', 5, 'синий'],
  ['#9333ea', '#c084fc', 200, 'фиолетовый'],
  ['#db2777', '#f472b6', 6, 'розовый'],
  ['#0d9488', '#2dd4bf', 4, 'бирюзовый'],
  ['#b45309', '#f59e0b', 32, 'коричневый'],
  ['#4d7c0f', '#a3e635', 82, 'оливковый'],
  ['#1f2937', '#e5e7eb', 7, 'чёрный']
];

export const LS = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { } }
};

// objects: drawings, dirs: folders, people: { top folder id: its members }, space: the server's room for files
export const C = { base: '', token: '', me: null, objects: [], dirs: [], people: {}, space: null, pre: {} };
export const signedIn = () => !!(C.base && C.token && C.me);
export function initCloud(base) {
  C.base = base;
  C.token = LS.get('dwgc.token', '') || '';
  C.me = C.token ? LS.get('dwgc.me', null) : null;
  C.objects = C.me ? LS.get('dwgc.objs', []) || [] : [];
  C.dirs = C.me ? LS.get('dwgc.dirs', []) || [] : [];
  C.people = C.me ? LS.get('dwgc.ppl', {}) || {} : {};
}

const b64u = buf => { const u = new Uint8Array(buf); let s = ''; for (const c of u) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const ub64u = v => { let s = String(v).replace(/-/g, '+').replace(/_/g, '/'); s += '='.repeat((4 - s.length % 4) % 4); return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };

export async function call(path, body, method) {
  let r;
  try {
    r = await fetch(C.base + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(C.token ? { authorization: 'Bearer ' + C.token } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (e) { const er = new Error('нет связи с сервером'); er.offline = true; throw er; }
  let data = null;
  try { data = await r.json(); } catch (e) { }
  if (!r.ok) { const er = new Error(data && data.error || 'сервер ответил ' + r.status); er.status = r.status; throw er; }
  return data;
}

// ---- passkeys ----
export const passkeys = () => !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create);
// the challenge is fetched ahead, so that a tap starts Face ID at once: Safari wants the tap right before it
export function prepare(kind) { C.pre[kind] = { at: Date.now(), p: call(`/api/${kind}/start`, {}).catch(e => ({ error: e })) }; }
async function challenge(kind) {
  const pre = C.pre[kind]; C.pre[kind] = null;
  const r = pre && Date.now() - pre.at < 4 * 60e3 ? await pre.p : await call(`/api/${kind}/start`, {});
  if (r.error) throw r.error;
  return r;
}
function keep(r) { C.token = r.token; C.me = r.me; LS.set('dwgc.token', r.token); LS.set('dwgc.me', r.me); }
export async function signUp(name, color) {
  const st = await challenge('reg');
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Координаты с чертежа', id: location.hostname },
      user: { id: ub64u(st.uid), name, displayName: name },
      challenge: ub64u(st.challenge),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' },
      attestation: 'none', timeout: 120000
    }
  });
  const r = cred.response, pk = r.getPublicKey ? r.getPublicKey() : null;
  if (!pk) throw new Error('браузер не отдал ключ, обновите систему телефона');
  keep(await call('/api/reg/finish', { cid: st.cid, id: cred.id, spki: b64u(pk), alg: r.getPublicKeyAlgorithm(), cdj: b64u(r.clientDataJSON), ad: r.getAuthenticatorData ? b64u(r.getAuthenticatorData()) : '', name, color }));
  await refreshMe().catch(() => { });
}
export async function signIn() {
  const st = await challenge('login');
  const a = await navigator.credentials.get({ publicKey: { challenge: ub64u(st.challenge), rpId: location.hostname, userVerification: 'preferred', timeout: 120000 } });
  const r = a.response;
  keep(await call('/api/login/finish', { cid: st.cid, id: a.id, ad: b64u(r.authenticatorData), cdj: b64u(r.clientDataJSON), sig: b64u(r.signature) }));
  await refreshMe().catch(() => { });
}
export function forget() { C.token = ''; C.me = null; C.objects = []; C.dirs = []; C.people = {}; for (const k of ['token', 'me', 'objs', 'dirs', 'ppl']) LS.del('dwgc.' + k); }
export async function signOut() { try { await call('/api/logout', {}); } catch (e) { } forget(); }
export async function refreshMe() {
  const r = await call('/api/me');
  C.me = r.me; C.objects = r.objects || []; C.dirs = r.dirs || []; C.people = r.people || {}; C.space = r.space || null;
  LS.set('dwgc.me', C.me); LS.set('dwgc.objs', C.objects); LS.set('dwgc.dirs', C.dirs); LS.set('dwgc.ppl', C.people);
  return r;
}
export async function updateMe(p) { const r = await call('/api/me', p, 'PATCH'); C.me = r.me; LS.set('dwgc.me', C.me); }

// ---- objects ----
export async function createObject(name, file) { const r = await call('/api/objects', { name, file }); C.objects.unshift(r.object); LS.set('dwgc.objs', C.objects); return r.object; }
export const inviteInfo = code => call('/api/invite/' + encodeURIComponent(code));
export async function join(code) { const r = await call('/api/join', { code }); await refreshMe().catch(() => { }); return r.object; }
// the invite always leads to the top folder of what is asked for
export const inviteCode = (oid, renew) => call(`/api/o/${oid}/invite`, { renew: !!renew });
export const renameObject = (oid, name) => call(`/api/o/${oid}`, { name }, 'PATCH');
export const leaveObject = oid => call(`/api/o/${oid}/leave`, {});
export const addFile = (oid, name) => call(`/api/o/${oid}/files`, { name });

// ---- folders and the drawings in them ----
export const createDir = (name, parent) => call('/api/dirs', { name, parent: parent || '' }).then(r => r.dir);
export const moveItem = (id, parent) => call(`/api/o/${id}`, { parent }, 'PATCH');
export const deleteItem = id => call(`/api/o/${id}/delete`, {});
export const listVersions = id => call(`/api/o/${id}/versions`).then(r => r.versions);

async function raw(path, method, body) {
  let r;
  try { r = await fetch(C.base + path, { method, headers: { authorization: 'Bearer ' + C.token }, body }); }
  catch (e) { const er = new Error('нет связи с сервером'); er.offline = true; throw er; }
  if (!r.ok) { let d = null; try { d = await r.json(); } catch (e) { } const er = new Error(d && d.error || 'сервер ответил ' + r.status); er.status = r.status; throw er; }
  return r;
}
// a dropped connection on the way is tried again a couple of times before giving up
async function retry(f) {
  for (let k = 0; ; k++) {
    try { return await f(); }
    catch (e) { if (!e.offline || k >= 2) throw e; await new Promise(r => setTimeout(r, 1500 * (k + 1))); }
  }
}
const hashOf = async data => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map(b => b.toString(16).padStart(2, '0')).join('');
// a file goes up in parts of 4 MB; into: the drawing it is a new version of. Gives { oid, vid, dup }
export async function uploadFile(dir, name, data, { into, onProgress } = {}) {
  const sha = await hashOf(data);
  const st = await call(`/api/o/${dir}/upload`, { name, size: data.length, sha, into: into || '' });
  if (st.dup) return st;
  for (let i = 0; i < st.parts; i++) {
    const part = data.subarray(i * st.part, Math.min(data.length, (i + 1) * st.part));
    await retry(() => raw(`/api/v/${st.vid}/${i}`, 'PUT', part));
    onProgress && onProgress((i + 1) / st.parts);
  }
  await retry(() => call(`/api/v/${st.vid}/done`, {}));
  return st;
}
// v: { id, size, parts } from the list of drawings or of versions
export async function downloadFile(v, onProgress) {
  const out = new Uint8Array(v.size);
  let at = 0;
  for (let i = 0; i < v.parts; i++) {
    const b = new Uint8Array(await retry(async () => (await raw(`/api/v/${v.id}/${i}`, 'GET')).arrayBuffer()));
    if (at + b.length > v.size) throw new Error('файл пришёл не тот, что ожидался');
    out.set(b, at); at += b.length;
    onProgress && onProgress(at / v.size);
  }
  if (at !== v.size) throw new Error('файл пришёл не целиком');
  return out;
}

// ---- sync of one object ----
// st: { list, dirty: { id: time of the change }, gone: [ids removed here], cursor, people, name }
const wire = m => ({ id: m.id, x: m.x, y: m.y, z: Number.isFinite(m.z) ? m.z : null, k: m.k, ln: m.ln || '', n: m.n || '', note: m.note || '', st: m.t ? 'done' : 'todo', t: m.t || '', t0: m.t0 || '', u: m.u || '' });
export async function syncStore(oid, st) {
  let changed = false;
  for (let round = 0; round < 50; round++) {
    const sent = { ...st.dirty }, gone = [...st.gone];
    const changes = [...st.list.filter(m => sent[m.id] !== undefined).map(wire), ...gone.map(id => ({ id, st: 'del' }))];
    const r = await call(`/api/o/${oid}/sync`, { since: st.cursor || 0, changes });
    // what was sent and not touched again meanwhile is on the server now
    for (const id in sent) if (st.dirty[id] === sent[id]) delete st.dirty[id];
    st.gone = st.gone.filter(id => !gone.includes(id));
    for (const [from, to] of Object.entries(r.alias || {})) {
      const m = st.list.find(x => x.id === from); if (!m) continue;
      if (st.list.some(x => x.id === to)) st.list.splice(st.list.indexOf(m), 1); else m.id = to;
      if (st.dirty[from] !== undefined) { st.dirty[to] = st.dirty[from]; delete st.dirty[from]; }
      changed = true;
    }
    for (const s of r.marks || []) {
      const i = st.list.findIndex(x => x.id === s.id);
      if (i >= 0 && st.dirty[s.id] !== undefined) continue; // changed here after sending: this phone's version goes next time
      if (s.st === 'del') { if (i >= 0) { st.list.splice(i, 1); changed = true; } continue; }
      const m = {
        id: s.id, x: s.x, y: s.y, z: s.z == null ? NaN : s.z, k: s.k == null ? 0 : s.k, ln: s.ln, n: s.n, note: s.note,
        t: s.st === 'done' ? s.t || new Date(s.ts || s.srv).toISOString() : '', ts: s.ts || 0, t0: s.t0, by: s.by, pb: s.pb, srv: s.srv,
        u: (i >= 0 && st.list[i].u) || new Date(s.srv).toISOString()
      };
      if (i >= 0) st.list[i] = m; else st.list.push(m);
      changed = true;
    }
    st.cursor = r.cursor;
    if (r.people) st.people = r.people;
    if (r.name && r.name !== st.name) { st.name = r.name; changed = true; }
    if (!r.more) break;
  }
  return changed;
}
