// Offline shell: network first (so updates show up on the next load), cache when offline.
// API calls (script.google.com) are never cached here; the app's outbox handles them.
const CACHE = 'vault-v4';
const SHELL = ['./', 'index.html', 'labels.html', 'poster.html', 'css/ui.css', 'js/app.js', 'js/api.js', 'js/scanner.js',
               'js/queue.js', 'js/mascot.js', 'js/store.js', 'js/game.js', 'manifest.webmanifest', 'icons/icon.svg'];
const CDN = /^https:\/\/(cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com)\//;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== location.origin && !CDN.test(request.url)) return;
  e.respondWith(caches.open(CACHE).then(async cache => {
    try {
      // no-cache: revalidate with the server so HTML, CSS and JS always come from the same deploy.
      const res = await fetch(request, url.origin === location.origin ? { cache: 'no-cache' } : {});
      if (res.ok || res.type === 'opaque') cache.put(request, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(request, { ignoreSearch: url.origin === location.origin });
      if (hit) return hit;
      throw err;
    }
  }));
});
