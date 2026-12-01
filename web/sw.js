// Offline shell: app files are served cache-first and refreshed in the background.
// API calls (script.google.com) are never cached here; the app's outbox handles them.
const CACHE = 'vault-v1';
const SHELL = ['./', 'index.html', 'labels.html', 'css/ui.css', 'js/app.js', 'js/api.js', 'js/scanner.js',
               'js/queue.js', 'js/mascot.js', 'js/store.js', 'manifest.webmanifest', 'icons/icon.svg'];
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
    const hit = await cache.match(request, { ignoreSearch: url.origin === location.origin });
    const net = fetch(request).then(res => {
      if (res.ok || res.type === 'opaque') cache.put(request, res.clone());
      return res;
    }).catch(() => hit);
    return hit || net;
  }));
});
