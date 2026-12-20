// Cache-first service worker: app works offline after the first visit
const CACHE = 'exam-lens-v1';
const CORE = ['./', 'index.html', 'style.css', 'app.js', 'matcher.js', 'manifest.webmanifest',
  'data/db.json', 'vendor/tesseract.min.js', 'vendor/worker.min.js',
  'lang/tha.traineddata.gz', 'lang/eng.traineddata.gz'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
    if (res.ok && new URL(e.request.url).origin === location.origin) {
      const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy));
    }
    return res;
  })));
});
