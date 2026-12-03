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

export async function handle(msg, post) {
  try {
    if (msg.t === 'init') { await init(post); post({ t: 'ready' }); return; }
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
