// Keeps a copy of the app itself, so it opens with no connection. Documents live in IndexedDB, not here.
const CACHE = 'weave-shell';
const refs = async (page) => [...(await page.text()).matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
/** Saves the newest page and drops files that only older versions used. */
async function keep(page) {
  const cache = await caches.open(CACHE), wanted = new Set(['/', ...await refs(page.clone())]);
  await cache.put('/', page);
  for (const r of await cache.keys()) if (!wanted.has(new URL(r.url).pathname)) await cache.delete(r);
}
self.addEventListener('install', (e) => e.waitUntil((async () => {
  const cache = await caches.open(CACHE), page = await fetch('/', { cache: 'no-cache' });
  const files = await refs(page.clone());
  await cache.put('/', page); await cache.addAll(files); await self.skipWaiting();
})()));
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  // Pages: newest version when online, saved version when not. Built files never change, so the saved copy is always right.
  if (e.request.mode === 'navigate') e.respondWith((async () => {
    try {
      const page = await fetch(e.request);
      if (page.ok && page.headers.get('content-type')?.startsWith('text/html')) e.waitUntil(keep(page.clone()));
      return page;
    } catch { return (await caches.match('/')) ?? Response.error(); }
  })());
  else if (url.pathname.startsWith('/assets/') || url.pathname === '/favicon.svg') e.respondWith((async () => {
    const saved = await caches.match(e.request); if (saved) return saved;
    const file = await fetch(e.request); if (file.ok) { const copy = file.clone(); e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy))); }
    return file;
  })());
});
