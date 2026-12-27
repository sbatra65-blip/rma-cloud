// Caches only the app shell (HTML, JS, CSS, fonts, icons). API data and files are never cached,
// so nothing private stays on the device after you sign out.
const CACHE = 'rma-shell-v13';
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/login', '/manifest.webmanifest', '/icons/icon-192.png'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/console')) return;
  if (e.request.mode === 'navigate') {
    // Offline: the app shell from /login ("/" can be the public landing page).
    // no-cache: a tab or app that the browser restores would otherwise open an old saved page.
    e.respondWith(fetch(e.request, { cache: 'no-cache' }).catch(() => fetch(e.request)).catch(() => caches.match('/login')));
    return;
  }
  if (/\.(js|css|woff2|png|svg|webmanifest)$/.test(url.pathname)) {
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    })));
  }
});
