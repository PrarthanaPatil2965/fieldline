const CACHE_NAME = 'fieldline-shell-v11';
const SHELL = ['./', './index.html', './app.html', './mobile.css', './mobile.js', './voice.js', './intro3d.js', './styles.css', './app.js', './flood.js', './i18n.js', './shared.js', './manifest.json', './fieldline.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith('fieldline-shell-') && key !== CACHE_NAME).map((key) => caches.delete(key)))));
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // API responses must always be live: never serve the coordinator stale data from cache.
  if (url.pathname.includes('/api/')) return;
  const networkResponse = fetch(event.request);
  event.respondWith(networkResponse.catch(async () => {
    const cached = await caches.match(event.request);
    if (cached) return cached;
    if (event.request.mode === 'navigate') {
      const shell = await caches.match('./index.html');
      if (shell) return shell;
    }
    return new Response('Fieldline is offline and this file is not cached.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }));
  event.waitUntil(networkResponse.then(async (response) => {
    if (response && response.ok) await caches.open(CACHE_NAME).then((cache) => cache.put(event.request, response.clone()));
  }).catch(() => {}));
});
