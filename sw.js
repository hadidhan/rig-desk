// Offline cache: app files, shaders, Cubism Core and the face-tracking runtime.
const VERSION = 'rigdesk-v1';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png',
  'Shaders/WebGL/fragshadersrcalphablend.frag', 'Shaders/WebGL/fragshadersrccolorblend.frag', 'Shaders/WebGL/fragshadersrccopy.frag',
  'Shaders/WebGL/fragshadersrcmaskinvertedpremultipliedalpha.frag', 'Shaders/WebGL/fragshadersrcmaskpremultipliedalpha.frag',
  'Shaders/WebGL/fragshadersrcpremultipliedalpha.frag', 'Shaders/WebGL/fragshadersrcpremultipliedalphablend.frag',
  'Shaders/WebGL/fragshadersrcsetupmask.frag', 'Shaders/WebGL/vertshadersrc.vert', 'Shaders/WebGL/vertshadersrcblend.vert',
  'Shaders/WebGL/vertshadersrccopy.vert', 'Shaders/WebGL/vertshadersrcmasked.vert', 'Shaders/WebGL/vertshadersrcsetupmask.vert'];
const CORE = 'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js';

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    await c.addAll(SHELL);
    try { await c.add(new Request(CORE, { mode: 'no-cors' })); } catch (_) {}
    self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const runtime = url.origin === self.location.origin || /cubism\.live2d\.com|cdn\.jsdelivr\.net|storage\.googleapis\.com/.test(url.host);
  if (!runtime) return;
  // network first (so updates arrive), cache as the offline fallback
  e.respondWith((async () => {
    const c = await caches.open(VERSION);
    try {
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') c.put(req, res.clone());
      return res;
    } catch (_) {
      const hit = await c.match(req, { ignoreSearch: true });
      if (hit) return hit;
      throw _;
    }
  })());
});
