// Offline copy of the app: answer from cache at once, refresh it in the background.
// The DWG library itself is cached by worker.js (cache "libredwg-web-…").
const V = 'dwgc-shell-v14';
const SHELL = ['./', './index.html', './geom.js', './worker.js', './cloud.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith('dwgc-shell-') && k !== V).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  const fonts = u.host === 'fonts.googleapis.com' || u.host === 'fonts.gstatic.com';
  if (u.origin !== location.origin && !fonts) return;
  if (u.origin === location.origin && u.pathname.includes('/lib/')) return;
  if (req.mode === 'navigate' && u.origin === location.origin) {
    // the page itself: network first, so an install from Safari never picks up a stale copy
    e.respondWith((async () => {
      const c = await caches.open(V);
      try {
        const r = await Promise.race([fetch(req, { cache: 'no-store' }), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 3500))]);
        if (r.ok) { c.put(req, r.clone()); c.put('./index.html', r.clone()); }
        return r;
      } catch (err) {
        return (await c.match(req, { ignoreSearch: true })) || (await c.match('./index.html')) || Response.error();
      }
    })());
    return;
  }
  const name = fonts ? 'dwgc-fonts' : V;
  e.respondWith(caches.open(name).then(async c => {
    const hit = await c.match(req, { ignoreSearch: true });
    const net = fetch(req).then(r => { if (r.ok || (fonts && r.type === 'opaque')) c.put(req, r.clone()); return r; });
    if (hit) { e.waitUntil(net.catch(() => { })); return hit; }
    try { return await net; }
    catch (err) {
      if (req.mode === 'navigate') { const page = await c.match('./index.html'); if (page) return page; }
      throw err;
    }
  }));
});
