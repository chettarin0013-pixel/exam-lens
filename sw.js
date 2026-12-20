// App code: network first (updates arrive automatically), cache as offline fallback.
// Heavy assets (images, OCR data, database): cache first.
const CACHE = 'exam-lens-v3';
const CORE = ['./', 'index.html', 'style.css', 'app.js', 'matcher.js', 'ai.js', 'vendor/genai.mjs',
  'manifest.webmanifest', 'data/db.json', 'vendor/tesseract.min.js', 'vendor/worker.min.js',
  'lang/tha.traineddata.gz', 'lang/eng.traineddata.gz'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
function put(req, res) {
  if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
  return res;
}
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;   // AI calls etc. go straight to the network
  const code = !url.pathname.includes('/vendor/') && (e.request.mode === 'navigate' || /\.(html|js|mjs|css|webmanifest)$/.test(url.pathname) || url.pathname.endsWith('/'));
  if (code) {
    e.respondWith(fetch(e.request).then(res => put(e.request, res)).catch(() => caches.match(e.request)));
  } else {
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(res => put(e.request, res))));
  }
});
