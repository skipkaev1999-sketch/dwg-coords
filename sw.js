// Offline copy of the app: the page and its scripts come from the network when it answers, the rest from the cache at once.
// The DWG library itself is cached by worker.js (cache "libredwg-web-…").
const V = 'dwgc-shell-v15';
const SHELL = ['./', './index.html', './geom.js', './worker.js', './api.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];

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
  // the page and its scripts: network first, so a new page never runs with scripts of an older version; the copy answers offline
  if (u.origin === location.origin && (req.mode === 'navigate' || u.pathname.endsWith('.js'))) {
    e.respondWith((async () => {
      const c = await caches.open(V);
      try {
        const r = await Promise.race([fetch(req, { cache: req.mode === 'navigate' ? 'no-store' : 'no-cache' }), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 3500))]);
        if (r.ok) { c.put(req, r.clone()); if (req.mode === 'navigate') c.put('./index.html', r.clone()); }
        return r;
      } catch (err) {
        return (await c.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' && await c.match('./index.html')) || Response.error();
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
