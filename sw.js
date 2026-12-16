const CACHE_NAME = 'vav-app-v6';
const CORE = ['./', './index.html', './builder.html', './app.js', './vav-spec.js', './vav-archive.js', './xz-decompress.min.js', './lzma-wasm.js', './manifest.json', './icon-192.png', './icon-512.png'];
const JSZIP = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(CORE);
    try { await cache.add(new Request(JSZIP, { mode: 'cors' })); } catch (e) { /* retried at runtime */ }
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});


// ---------- Per-app identity: /__vav/<id>/manifest.json and icons, built from the library ----------
function getApp(id) {
  return new Promise((resolve) => {
    const r = indexedDB.open('vav-library', 1);
    r.onupgradeneeded = () => r.transaction.abort();          // DB doesn't exist yet: don't create it
    r.onerror = () => resolve(null);
    r.onsuccess = () => {
      const db = r.result;
      const g = db.transaction('apps', 'readonly').objectStore('apps').get(id);
      g.onsuccess = () => { db.close(); resolve(g.result || null); };
      g.onerror = () => { db.close(); resolve(null); };
    };
  });
}

function buildManifest(app, scope) {
  const enc = encodeURIComponent(app.id);
  const isSvg = app.icon && app.icon.type === 'image/svg+xml';
  const icons = isSvg
    ? [{ src: `${scope}__vav/${enc}/icon.svg`, sizes: 'any', type: 'image/svg+xml', purpose: 'any' }]
    : [192, 512].map((n) => ({ src: `${scope}__vav/${enc}/icon-${n}.png`, sizes: `${n}x${n}`, type: 'image/png', purpose: 'any' }));
  return {
    id: `${scope}index.html?app=${enc}`,
    name: app.name,
    short_name: app.name.length > 12 ? app.name.slice(0, 12) : app.name,
    description: app.description || '',
    start_url: `${scope}index.html?app=${enc}`,
    scope,
    display: 'standalone',
    background_color: '#121212',
    theme_color: app.themeColor || '#121212',
    icons
  };
}

async function squarePng(blob, size) {
  const bmp = await createImageBitmap(blob);
  const c = new OffscreenCanvas(size, size);
  const s = Math.min(bmp.width, bmp.height);
  c.getContext('2d').drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, size, size);
  return c.convertToBlob({ type: 'image/png' });
}

async function handleAppAsset(url) {
  const m = url.pathname.match(/\/__vav\/([^/]+)\/(manifest\.json|icon-(192|512)\.png|icon\.svg)$/);
  if (!m) return new Response('Not found', { status: 404 });
  const app = await getApp(decodeURIComponent(m[1]));
  if (!app) return new Response('Not found', { status: 404 });
  const headers = { 'Cache-Control': 'no-cache' };
  if (m[2] === 'manifest.json') {
    const scope = new URL('./', self.registration.scope).href;
    return new Response(JSON.stringify(buildManifest(app, scope)), { headers: { ...headers, 'Content-Type': 'application/manifest+json' } });
  }
  if (m[2] === 'icon.svg') return new Response(app.icon, { headers: { ...headers, 'Content-Type': 'image/svg+xml' } });
  try {
    return new Response(await squarePng(app.icon, Number(m[3])), { headers: { ...headers, 'Content-Type': 'image/png' } });
  } catch (e) {
    return new Response(app.icon, { headers: { ...headers, 'Content-Type': app.icon.type || 'image/png' } });
  }
}

// Stale-while-revalidate: instant from cache, refreshed in the background
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin && req.url !== JSZIP) return;
  if (url.origin === location.origin && url.pathname.includes('/__vav/')) { event.respondWith(handleAppAsset(url)); return; }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req, { ignoreSearch: true });
    const network = fetch(req).then((res) => {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    if (cached) { event.waitUntil(network); return cached; }
    const res = await network;
    if (res) return res;
    if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
    return Response.error();
  })());
});
