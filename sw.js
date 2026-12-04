// Service worker of the /mio site (docs/mio-site-plan.md §3): scope = this folder (/i2c-stick/mio/), never above it.
// Same-origin GETs in scope: network first (an online start always gets the latest pages), falling back to the cache
// after NET_TIMEOUT_MS or on error. The shell is cached at install, so the site also starts offline once installed.
// console/ has its own worker (scope console/), which takes over its pages once registered.
const VERSION = '03b0efd7';  // CI replaces it with the commit SHA (phase 2)
const CACHE = 'mio-site-' + VERSION;
const NET_TIMEOUT_MS = 4000;
const SHELL = [
  './', 'mlx905xx/', 'mlx905xx/page.js', 'mlx905xx/page.css', 'mlx905xx/chip.js', 'mlx905xx/hist.js', 'mlx905xx/units.js',
  'mlx90901/', 'mlx90901/page.js', 'mlx90901/page.css', 'mlx90901/sensor.js',
  'css/mio.css', 'js/mio.js', 'js/mio-link.js', 'js/mio-console.js',
  'fonts/lato-300.woff2', 'fonts/lato-400.woff2', 'fonts/lato-700.woff2', 'fonts/lato-900.woff2',
  'fonts/source-code-pro-400.woff2', 'fonts/source-code-pro-700.woff2',
  'img/wordmark-white.svg', 'img/m-blue.svg', 'img/m-green.svg', 'img/icon-192.png',
  'manifest.webmanifest', 'products.json', 'vendor/web-serial-polyfill.js', 'fw/boards.json',
];
const SCOPE = new URL('./', self.location).pathname;
const OWN = (url) => url.origin === self.location.origin && url.pathname.startsWith(SCOPE) && !url.pathname.startsWith(SCOPE + 'console/');

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    // One by one, each with a time limit: a missing file must not stop the install.
    await Promise.allSettled(SHELL.map((u) => Promise.race([
      c.add(new Request(u, { cache: 'no-store' })),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), NET_TIMEOUT_MS)),
    ])));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('mio-site-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || !OWN(new URL(req.url))) return;
  e.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await Promise.race([
      fetch(req),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), NET_TIMEOUT_MS)),
    ]);
    if (res.ok && res.type === 'basic') cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}
