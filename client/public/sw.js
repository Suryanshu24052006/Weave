// Keeps a copy of the app itself, so it opens with no connection. Documents live in IndexedDB, not here.
const CACHE = 'weave-shell';
self.addEventListener('install', (e) => e.waitUntil((async () => {
  const cache = await caches.open(CACHE), page = await fetch('/', { cache: 'no-cache' });
  const files = [...(await page.clone().text()).matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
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
      if (page.ok) { const copy = page.clone(); e.waitUntil(caches.open(CACHE).then((c) => c.put('/', copy))); }
      return page;
    } catch { return (await caches.match('/')) ?? Response.error(); }
  })());
  else if (url.pathname.startsWith('/assets/') || url.pathname === '/favicon.svg') e.respondWith((async () => {
    const saved = await caches.match(e.request); if (saved) return saved;
    const file = await fetch(e.request); if (file.ok) { const copy = file.clone(); e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy))); }
    return file;
  })());
});
