/* Fuel Run — offline support.
   The game page: newest version from the internet when there is a connection (max 4 s),
   otherwise the copy kept on this device. Fonts, icons and three.js are kept too.
   Database, payments and other online services are never cached. */
const CACHE = 'fuelrun-v1';
const CORE = ['./', './index.html', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png'];
const EXTRA = ['https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
  'https://fonts.googleapis.com/css2?family=Silkscreen&family=Chakra+Petch:wght@400;600&display=swap'];
const KEEP_HOSTS = ['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(CORE);
    for (const u of EXTRA) { try { await c.add(new Request(u, { mode: 'no-cors' })); } catch (err) {} }
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url), same = url.origin === self.location.origin;

  // the game page itself: network first, then the kept copy
  if (req.mode === 'navigate' || (same && /\/(index\.html)?$/.test(url.pathname))) {
    e.respondWith((async () => {
      const c = await caches.open(CACHE);
      try {
        const r = await timeout(fetch(req, { cache: 'no-store' }), 4000);
        if (r && r.ok) { c.put('./index.html', r.clone()); return r; }
        throw new Error('bad response');
      } catch (err) {
        return (await c.match('./index.html')) || (await c.match('./')) || new Response('Offline', { status: 503 });
      }
    })());
    return;
  }

  // icons, manifest, fonts and three.js: the kept copy at once, refreshed in the background
  if ((same && !url.pathname.endsWith('sw.js')) || KEEP_HOSTS.includes(url.hostname)) {
    e.respondWith((async () => {
      const c = await caches.open(CACHE);
      const hit = await c.match(req, { ignoreSearch: same });
      const net = fetch(req).then(r => { if (r && (r.ok || r.type === 'opaque')) c.put(req, r.clone()); return r; }).catch(() => null);
      return hit || (await net) || new Response('', { status: 504 });
    })());
  }
  // everything else (database, payments, location, YouTube): straight to the internet
});
