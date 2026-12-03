// Cloud for the app: sign-in with a passkey (Face ID, fingerprint), objects shared by a link, marks synced between phones.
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

export const C = { base: '', token: '', me: null, objects: [], pre: {} };
export const signedIn = () => !!(C.base && C.token && C.me);
export function initCloud(base) {
  C.base = base;
  C.token = LS.get('dwgc.token', '') || '';
  C.me = C.token ? LS.get('dwgc.me', null) : null;
  C.objects = C.me ? LS.get('dwgc.objs', []) || [] : [];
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
export function forget() { C.token = ''; C.me = null; C.objects = []; LS.del('dwgc.token'); LS.del('dwgc.me'); LS.del('dwgc.objs'); }
export async function signOut() { try { await call('/api/logout', {}); } catch (e) { } forget(); }
export async function refreshMe() { const r = await call('/api/me'); C.me = r.me; C.objects = r.objects || []; LS.set('dwgc.me', C.me); LS.set('dwgc.objs', C.objects); return r; }
export async function updateMe(p) { const r = await call('/api/me', p, 'PATCH'); C.me = r.me; LS.set('dwgc.me', C.me); }

// ---- objects ----
export async function createObject(name, file) { const r = await call('/api/objects', { name, file }); C.objects.unshift(r.object); LS.set('dwgc.objs', C.objects); return r.object; }
export const inviteInfo = code => call('/api/invite/' + encodeURIComponent(code));
export async function join(code) { const r = await call('/api/join', { code }); await refreshMe().catch(() => { }); return r.object; }
export const inviteCode = (oid, renew) => call(`/api/o/${oid}/invite`, { renew: !!renew }).then(r => r.code);
export const renameObject = (oid, name) => call(`/api/o/${oid}`, { name }, 'PATCH');
export const leaveObject = oid => call(`/api/o/${oid}/leave`, {});
export const addFile = (oid, name) => call(`/api/o/${oid}/files`, { name });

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
