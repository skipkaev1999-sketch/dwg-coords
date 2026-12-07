// Reads DWG/DXF with LibreDWG (WebAssembly) off the main thread.
// Also importable from the page as a fallback when module workers are unavailable.
// The library comes from ./lib when that folder sits next to this file (local setup),
// otherwise from jsDelivr at a pinned version, kept in the Cache API so it also works offline.
import { flatten } from './geom.js';

const LOCAL = new URL('./lib/', import.meta.url).href;
const CDN = 'https://cdn.jsdelivr.net/npm/@mlightcad/libredwg-web@0.9.7/';
const CACHE = 'libredwg-web-0.9.7';
const WASM_SIZE = 7879352;
let lib = null, loading = null, Dwg_File_Type = null;

async function cached(url) {
  let c = null;
  try { c = await caches.open(CACHE); const hit = await c.match(url); if (hit) return hit; } catch (e) { c = null; }
  const res = await fetch(url);
  if (!res.ok) throw new Error('нет файла (' + res.status + ')');
  if (c) c.put(url, res.clone()).catch(() => { });
  return res;
}

async function locate() {
  let why = null;
  try {
    const res = await fetch(LOCAL + 'wasm/libredwg-web.wasm');
    if (res.ok) return { mod: await import(LOCAL + 'dist/libredwg-web.js'), res, base: LOCAL };
  } catch (e) { why = e; }
  try {
    // modules from cache as blob: URLs, so a second visit needs no network
    const glue = await (await cached(CDN + 'wasm/libredwg-web.js')).text();
    const dist = await (await cached(CDN + 'dist/libredwg-web.js')).text();
    const blob = t => URL.createObjectURL(new Blob([t], { type: 'text/javascript' }));
    const gURL = blob(glue);
    const mod = await import(blob(dist.split('"../wasm/libredwg-web.js"').join(JSON.stringify(gURL))));
    return { mod, res: await cached(CDN + 'wasm/libredwg-web.wasm'), base: CDN };
  } catch (e) { why = e; }
  try {
    const res = await fetch(CDN + 'wasm/libredwg-web.wasm');
    if (!res.ok) throw new Error('нет файла (' + res.status + ')');
    return { mod: await import(CDN + 'dist/libredwg-web.js'), res, base: CDN };
  } catch (e) { why = e; }
  throw new Error('модуль чтения DWG не загрузился (' + (why && why.message || why) + ')');
}

async function init(post) {
  if (lib) return lib;
  if (!loading) loading = (async () => {
    const { mod, res, base } = await locate();
    const total = +res.headers.get('content-length') || WASM_SIZE;
    let bin;
    if (res.body && res.body.getReader) {
      const rd = res.body.getReader(), parts = [];
      let got = 0;
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        parts.push(value); got += value.length;
        post({ t: 'progress', stage: 'wasm', got, total });
      }
      bin = new Uint8Array(got);
      let o = 0;
      for (const p of parts) { bin.set(p, o); o += p.length; }
    } else bin = new Uint8Array(await res.arrayBuffer());
    const inst = await mod.createModule({ wasmBinary: bin, locateFile: f => base + 'wasm/' + f });
    Dwg_File_Type = mod.Dwg_File_Type;
    lib = mod.LibreDwg.createByWasmInstance(inst);
    return lib;
  })();
  try { return await loading; } finally { loading = null; }
}

// ---------- text of a UTF-8 DXF (2007 and later) ----------
// LibreDWG reads such a file as if it were in the 1251 code page, so «Вынос» arrives as «Р’С‹РЅРѕСЃ».
// A string whose 1251 bytes form valid UTF-8 is turned back; ordinary Russian text never does, its small letters break UTF-8.
let W1251 = null;
export function fixUtf8(root) {
  if (!W1251) { const d = new TextDecoder('windows-1251'); W1251 = new Map(); for (let b = 128; b < 256; b++) W1251.set(d.decode(new Uint8Array([b])), b); }
  const dec = new TextDecoder('utf-8', { fatal: true });
  const fix = s => {
    if (!/[^\x00-\x7f]/.test(s)) return s;
    const u = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 128) u[i] = c; else { const b = W1251.get(s[i]); if (b === undefined) return s; u[i] = b; } }
    try { return dec.decode(u); } catch (e) { return s; }
  };
  const seen = new Set(), stack = [root];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object' || seen.has(o) || ArrayBuffer.isView(o)) continue;
    seen.add(o);
    for (const k in o) { const v = o[k]; if (typeof v === 'string') o[k] = fix(v); else if (v && typeof v === 'object') stack.push(v); }
  }
}

// ---------- the whole drawing as DXF with the stakeout marks added on their own layers ----------
// The file is handled as a byte string so that everything not touched stays byte for byte as LibreDWG wrote it.
const binStr = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return s; };
const strBin = s => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
const esc16 = ch => { const c = ch.codePointAt(0); return c > 0xffff ? '?' : '\\U+' + c.toString(16).toUpperCase().padStart(4, '0'); };
const enc = {
  utf8: s => binStr(new TextEncoder().encode(s)),
  cp1251: s => s.replace(/[^\x00-\x7fЁА-яё№°]/gu, esc16).replace(/[^\x00-\x7f]/g, ch => { const c = ch.charCodeAt(0); return String.fromCharCode(c >= 0x410 && c <= 0x44f ? c - 0x350 : c === 0x401 ? 0xa8 : c === 0x451 ? 0xb8 : c === 0x2116 ? 0xb9 : 0xb0); }),
  ascii: s => s.replace(/[^\x00-\x7f]/gu, esc16)
};
const num = v => { v = Number.isFinite(v) ? v : 0; const s = v.toFixed(8).replace(/\.?0+$/, ''); return s === '-0' ? '0' : s; };
// P: { marks: [{ x, y, z, L: layer, t1, t2 }], h: text height, r: circle radius, layers: [{ name, aci }] }
export function mergeMarks(bytes, P) {
  const s = binStr(bytes);
  const NL = s.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const at = (re, from = 0) => { re.lastIndex = from; return re.exec(s); };
  const ver = (/\$ACADVER\r?\n *1\r?\n(AC\d{4})/.exec(s) || [])[1] || 'AC1009';
  const cp = (/\$DWGCODEPAGE\r?\n *3\r?\n([^\r\n]*)/.exec(s) || [])[1] || '';
  const E = ver >= 'AC1021' ? enc.utf8 : /1251/.test(cp) ? enc.cp1251 : enc.ascii;
  const seed = /(\$HANDSEED\r?\n *5\r?\n)([0-9A-Fa-f]+)(\r?\n)/.exec(s);
  const modern = !!seed && ver > 'AC1009';
  const ent = at(/\n *2\r?\nENTITIES\r?\n/g);
  if (!ent) throw new Error('в DXF нет раздела объектов');
  const entEnd = at(/\n *0\r?\nENDSEC\r?\n/g, ent.index + 1);
  if (!entEnd) throw new Error('раздел объектов в DXF не закрыт');
  // handles: past every handle in the file, the seed itself included (LibreDWG writes the last used one there)
  let next = 0;
  if (modern) {
    let mx = parseInt(seed[2], 16);
    const re = /\n *(?:5|105)\r?\n([0-9A-Fa-f]{1,13})\r?\n/g;
    for (let m; (m = re.exec(s));) { const v = parseInt(m[1], 16); if (v > mx) mx = v; }
    next = mx + 1;
  }
  const H = () => (next++).toString(16).toUpperCase();
  const out = [];
  const g = (code, v) => out.push(String(code).padStart(3, ' '), E(String(v)));
  // the layer table, read pair by pair: its handle, the names already there, plot style and material of layer 0
  let layIns = -1, layText = '';
  const lt = at(/\n *0\r?\nTABLE\r?\n *2\r?\nLAYER\r?\n/g);
  if (lt) {
    const end = at(/\n *0\r?\nENDTAB\r?\n/g, lt.index + 1);
    const L = s.slice(lt.index + 1, end.index).split(/\r?\n/), names = new Set();
    let th = '', l0 = null, cur = null;
    for (let i = 0; i + 1 < L.length; i += 2) {
      const c = +L[i], v = L[i + 1];
      if (c === 0) { cur = v === 'LAYER' ? {} : null; continue; }
      if (!cur) { if (c === 5 && !th) th = v; continue; }
      if (c === 2) { names.add(v); if (v === '0') l0 = cur; }
      cur[c] = v;
    }
    for (const { name, aci } of P.layers) {
      if (names.has(E(name))) continue;
      g(0, 'LAYER');
      if (modern) { g(5, H()); if (th) g(330, th); g(100, 'AcDbSymbolTableRecord'); g(100, 'AcDbLayerTableRecord'); }
      g(2, name); g(70, 0); g(62, aci); g(6, modern ? 'Continuous' : 'CONTINUOUS');
      if (modern) { g(370, -3); if (l0 && l0[390]) g(390, l0[390]); if (l0 && l0[347]) g(347, l0[347]); }
    }
    layIns = end.index + 1; layText = out.join(NL) + (out.length ? NL : ''); out.length = 0;
  }
  // model space owner for the new objects
  let ms = '';
  if (modern) {
    const m = at(/\n *2\r?\n\*Model_Space\r?\n/gi);
    if (m) { const b = s.lastIndexOf('BLOCK_RECORD', m.index); const h = b >= 0 && /^BLOCK_RECORD\r?\n *5\r?\n([0-9A-Fa-f]+)/.exec(s.slice(b, b + 64)); if (h) ms = h[1]; }
    if (!ms) throw new Error('в DXF не нашлось пространства модели');
  }
  const head = (type, sub, layer) => { g(0, type); if (modern) { g(5, H()); g(330, ms); g(100, 'AcDbEntity'); } g(8, layer); if (modern) g(100, sub); };
  for (const m of P.marks) {
    const L = m.L;
    head('POINT', 'AcDbPoint', L); g(10, num(m.x)); g(20, num(m.y)); g(30, num(m.z));
    head('CIRCLE', 'AcDbCircle', L); g(10, num(m.x)); g(20, num(m.y)); g(30, 0); g(40, num(P.r));
    const text = (str, x, y, h) => { head('TEXT', 'AcDbText', L); g(10, num(x)); g(20, num(y)); g(30, 0); g(40, num(h)); g(1, str.replace(/[\r\n]+/g, ' ')); if (modern) g(100, 'AcDbText'); };
    if (m.t1) text(m.t1, m.x + P.r * 1.4, m.y + P.r * 0.3, P.h);
    if (m.t2) text(m.t2, m.x + P.r * 1.4, m.y - P.r * 0.3 - P.h * 0.7, P.h * 0.7);
  }
  for (const sh of P.shapes || []) {
    const L = 'Рисование', hd = (type, sub) => { head(type, sub, L); g(62, sh.c); };
    if (sh.t === 'point') { hd('POINT', 'AcDbPoint'); g(10, num(sh.x)); g(20, num(sh.y)); g(30, num(sh.z)); }
    else if (sh.t === 'circle' || sh.t === 'arc') {
      hd(sh.t === 'arc' ? 'ARC' : 'CIRCLE', 'AcDbCircle'); g(10, num(sh.x)); g(20, num(sh.y)); g(30, 0); g(40, num(sh.r));
      if (sh.t === 'arc') { if (modern) g(100, 'AcDbArc'); g(50, num(sh.a0)); g(51, num(sh.a1)); }
    }
    else if (sh.t === 'text') { hd('TEXT', 'AcDbText'); g(10, num(sh.x)); g(20, num(sh.y)); g(30, 0); g(40, num(sh.h)); g(1, String(sh.s).replace(/[\r\n]+/g, ' ')); if (modern) g(100, 'AcDbText'); }
    else if (sh.p.length === 2 && !sh.cl) { hd('LINE', 'AcDbLine'); g(10, num(sh.p[0][0])); g(20, num(sh.p[0][1])); g(30, 0); g(11, num(sh.p[1][0])); g(21, num(sh.p[1][1])); g(31, 0); }
    else if (modern) { hd('LWPOLYLINE', 'AcDbPolyline'); g(90, sh.p.length); g(70, sh.cl ? 1 : 0); for (const v of sh.p) { g(10, num(v[0])); g(20, num(v[1])); } }
    else { head('POLYLINE', '', L); g(62, sh.c); g(66, 1); g(10, 0); g(20, 0); g(30, 0); g(70, sh.cl ? 1 : 0); for (const v of sh.p) { g(0, 'VERTEX'); g(8, L); g(10, num(v[0])); g(20, num(v[1])); g(30, 0); } g(0, 'SEQEND'); g(8, L); }
  }
  const entText = out.join(NL) + NL;
  // splice from the end of the file backwards so earlier offsets stay valid
  const parts = [];
  let tail = s.length;
  const cut = (pos, ins, skip = 0) => { parts.push(s.slice(pos + skip, tail), ins); tail = pos; };
  const edits = [[entEnd.index + 1, entText, 0]];
  if (layIns >= 0) edits.push([layIns, layText, 0]);
  if (modern) edits.push([seed.index + seed[1].length, next.toString(16).toUpperCase(), seed[2].length]);
  // the point style chosen on the phone goes into the header, where the file has these variables
  if (P.pd) for (const [name, code, v] of [['PDMODE', 70, P.pd.mode], ['PDSIZE', 40, P.pd.size]]) {
    const m = new RegExp('(\\$' + name + '\\r?\\n *' + code + '\\r?\\n *)([^\\r\\n]*)').exec(s);
    if (m) edits.push([m.index + m[1].length, num(v), m[2].length]);
  }
  edits.sort((a, b) => b[0] - a[0]);
  for (const [pos, ins, skip] of edits) cut(pos, ins, skip);
  parts.push(s.slice(0, tail));
  return strBin(parts.reverse().join(''));
}

export async function handle(msg, post) {
  try {
    if (msg.t === 'init') { await init(post); post({ t: 'ready' }); return; }
    if (msg.t === 'mkdxf') {
      let bytes;
      if (msg.dxf) bytes = new Uint8Array(msg.buf);
      else {
        const L = await init(post);
        post({ t: 'progress', stage: 'todxf', id: msg.id });
        try { bytes = L.dwg_write_dxf(msg.buf); } catch (e) { lib = null; throw e; }
        if (!bytes || !bytes.length) throw new Error('библиотека не смогла перевести чертёж в DXF');
      }
      post({ t: 'progress', stage: 'merge', id: msg.id });
      const out = mergeMarks(bytes, msg.P);
      post({ t: 'mkdxf', id: msg.id, data: out }, [out.buffer]);
      return;
    }
    if (msg.t !== 'open') return;
    const L = await init(post);
    post({ t: 'progress', stage: 'parse' });
    const head = new Uint8Array(msg.buf, 0, Math.min(32, msg.buf.byteLength));
    const sig = String.fromCharCode(...head.slice(0, 6));
    const isDwg = /^AC1\d{3}$/.test(sig);
    if (!isDwg && !/SECTION|AutoCAD Binary DXF/i.test(new TextDecoder('latin1').decode(head) + new TextDecoder('latin1').decode(new Uint8Array(msg.buf, 0, Math.min(400, msg.buf.byteLength))))) {
      throw new Error('это не DWG и не DXF');
    }
    let db;
    try {
      const ptr = L.dwg_read_data(msg.buf, isDwg ? Dwg_File_Type.DWG : Dwg_File_Type.DXF);
      if (!ptr) throw new Error('библиотека не смогла разобрать файл');
      post({ t: 'progress', stage: 'convert' });
      db = L.convert(ptr);
      try { L.dwg_free(ptr); } catch (e) { /* memory is reclaimed with the module */ }
    } catch (e) {
      lib = null; // a WebAssembly abort leaves the module unusable: start fresh next time
      throw e;
    }
    if (!isDwg) {
      const ver = /\$ACADVER\s*\r?\n\s*1\s*\r?\n\s*(AC\d{4})/.exec(new TextDecoder('latin1').decode(new Uint8Array(msg.buf, 0, Math.min(8192, msg.buf.byteLength))));
      if (ver && ver[1] >= 'AC1021') fixUtf8(db);
    }
    post({ t: 'progress', stage: 'geom' });
    const out = flatten(db);
    out.version = sig;
    const tr = [];
    for (const g of out.groups) tr.push(g.d.buffer);
    for (const k of Object.keys(out.snaps)) tr.push(out.snaps[k].buffer);
    for (const v of Object.values(out.geo)) if (v && v.buffer) tr.push(v.buffer);
    for (const v of Object.values(out.geo.grid)) if (v && v.buffer) tr.push(v.buffer);
    post({ t: 'done', id: msg.id, out }, tr);
  } catch (e) {
    post({ t: 'error', id: msg.id, msg: String(e && e.message || e).replace(/^Aborted\(\).*$/s, 'чтение прервалось внутри библиотеки') });
  }
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = ev => handle(ev.data, (m, tr) => self.postMessage(m, tr || []));
}
