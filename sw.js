/* RITUAL service worker: keeps the app opening offline and shows reminder notifications. */
const CACHE = 'ritual-v1';
const SHELL = ['/', '/app.html', '/css/app.css', '/js/app.js', '/js/calc.js', '/js/theme.js', '/manifest.webmanifest',
  '/assets/logo.webp', '/assets/icon-192.png', '/assets/icon-badge-96.png',
  '/assets/fonts/satoshi-400.woff2', '/assets/fonts/satoshi-500.woff2', '/assets/fonts/satoshi-700.woff2', '/assets/fonts/satoshi-900.woff2'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Network first so updates arrive at once; the cache is only the offline fallback. API calls are never cached.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || caches.match('/app.html'))),
  );
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'RITUAL', {
    body: d.body || '',
    icon: '/assets/icon-192.png',
    badge: '/assets/icon-badge-96.png',
    tag: d.tag,                      // a newer reminder of the same kind replaces the old one
    data: { url: d.url || '/app.html#/today' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || '/app.html', location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((c) => c.url.startsWith(location.origin));
    if (open) { open.navigate(target).catch(() => {}); return open.focus(); }
    return self.clients.openWindow(target);
  }));
});
