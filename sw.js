/* Service worker: maakt de app offline bruikbaar */
const V = 'ritten-1.1.1';
const CORE = ['./', './app.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];
const EXT = ['https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
             'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js'];

// Hosts zoals Netlify sturen index.html door naar "/". Safari en Chrome weigeren een
// doorgestuurd antwoord van een service worker bij het (ver)laden van een pagina,
// dus we bewaren altijd een "schone" kopie zonder doorsturing.
async function clean(r) {
  if (!r || !r.redirected) return r;
  const body = await r.blob();
  return new Response(body, {status: r.status, statusText: r.statusText, headers: r.headers});
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(V);
    await Promise.all(CORE.map(async u => {
      const r = await fetch(u, {cache: 'reload'});
      if (!r.ok) throw new Error('Kon ' + u + ' niet laden');
      await c.put(u, await clean(r));
    }));
    // PDF-module ook offline beschikbaar maken; mislukt dit, dan later opnieuw
    await Promise.all(EXT.map(u => fetch(u, {mode: 'cors'}).then(r => r.ok && c.put(u, r)).catch(() => {})));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== V) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET') return;
  // adressen en synchronisatie altijd live, nooit uit de cache
  if (url.hostname.endsWith('pdok.nl') || url.hostname.includes('script.google')) return;

  if (EXT.includes(req.url)) {            // PDF-module: cache eerst
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => { const cp = r.clone(); caches.open(V).then(c => c.put(req, cp)); return r; })));
    return;
  }
  if (url.origin !== location.origin) return;

  const nav = req.mode === 'navigate';
  const key = nav ? './' : req;
  e.respondWith((async () => {
    const c = await caches.open(V);
    const hit = await c.match(key, {ignoreSearch: true});
    const net = fetch(nav ? './' : req).then(async r => { if (r.ok) { const cl = await clean(r.clone()); await c.put(key, cl.clone()); return cl; } return r; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    const fresh = await net;
    if (fresh) return nav ? clean(fresh) : fresh;
    return new Response('Offline en nog niet geladen. Open de app één keer met internet.', {status: 503, headers: {'Content-Type': 'text/plain; charset=utf-8'}});
  })());
});
