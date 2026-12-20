const CACHE_NAME = 'nexa-pwa-__NEXA_CACHE_VERSION__';
const CACHE_PREFIX = 'nexa-pwa-';
const PRECACHE_URLS = __NEXA_PRECACHE__;
const APP_SHELL_URL = '/index.html';
const STATIC_DESTINATIONS = new Set(['script', 'style', 'font', 'image', 'manifest']);

const OFFLINE_FALLBACK = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="theme-color" content="#101010" />
    <title>NEXA Smart Home — Offline</title>
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #101010; color: #ffffff; font-family: "Segoe UI", sans-serif; text-align: center; }
      main { max-width: 420px; border: 1px solid rgba(255,255,255,.12); border-radius: 28px; padding: 32px 24px; background: rgba(255,255,255,.04); }
      .mark { width: 56px; height: 56px; margin: 0 auto 20px; display: grid; place-items: center; border-radius: 18px; border: 1px solid rgba(212,175,55,.4); color: #D4AF37; font: 700 24px/1 sans-serif; }
      h1 { margin: 0; font-size: 26px; letter-spacing: -0.03em; }
      p { margin: 12px 0 0; color: rgba(255,255,255,.58); font-size: 14px; line-height: 1.6; }
    </style>
  </head>
  <body>
    <main>
      <div class="mark">N</div>
      <h1>You’re offline</h1>
      <p>NEXA could not load the cached interface. Live controls will return automatically when your connection is restored.</p>
    </main>
  </body>
</html>`;

function isExcludedRequest(request, url) {
  if (url.pathname === '/sw.js') return true;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws' || url.pathname.startsWith('/ws/')) return true;
  if (request.headers.has('authorization')) return true;
  return false;
}

async function handleNavigation(request) {
  const cache = await caches.open(CACHE_NAME);

  try {
    const response = await fetch(request);
    if (response.ok) {
      void cache.put(APP_SHELL_URL, response.clone()).catch(() => {});
      return response;
    }
    if (response.status >= 500) {
      const cached = await cache.match(APP_SHELL_URL);
      if (cached) return cached;
    }
    return response;
  } catch {
    const cached = await cache.match(APP_SHELL_URL);
    if (cached) return cached;
    return new Response(OFFLINE_FALLBACK, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }
}

async function handleStatic(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response.ok && response.type === 'basic' && !response.redirected) {
      void cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    return Response.error();
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const requests = PRECACHE_URLS.map((url) => new Request(url, { cache: 'reload' }));
      await cache.addAll(requests);
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'NEXA_SKIP_WAITING') {
    void self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isExcludedRequest(request, url)) return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request));
    return;
  }

  if (STATIC_DESTINATIONS.has(request.destination)) {
    event.respondWith(handleStatic(request));
  }
});
