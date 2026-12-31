/**
 * sw.js — offline app shell + the Web Push receiver.
 *
 * Phase 7C made this a real app-shell service worker, not only a push receiver:
 *   · navigation requests are network-first, so a deploy is picked up immediately; when the
 *     network fails the cached shell (or the offline page) is returned;
 *   · same-origin static assets are cache-first after their first fetch (Vite hashes /assets,
 *     so a cached file is immutable);
 *   · /api, /sw.js, range requests and cross-origin requests are never intercepted — the app's
 *     money and auth routes stay server-authoritative;
 *   · a new shell waits until the page sends SKIP_WAITING (PwaUpdatePrompt), so a deploy never
 *     swaps the running asset graph out from under an open tab.
 *
 * Push delivery is unchanged: show the server payload and open the in-app URL on click.
 */

const CACHE_VERSION = 'cv-shell-v3';
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const RUNTIME_CACHE = `${CACHE_VERSION}-runtime`;
// Opt-in learning-content cache. It is intentionally outside the shell/runtime caches so a
// shell update cannot delete a learner's saved content; it is replaced only by a new save.
const OFFLINE_ACADEMY_CACHE = 'cv-academy-offline-v1';
const PRECACHE_MANIFEST = '/precache-manifest.json';
const CORE_ASSETS = [
  '/',
  '/index.html',
  '/offline.html',
  '/site.webmanifest',
  '/favicon.svg',
  '/favicon.ico',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // One missing optional icon must not abort the whole install; the required shell files are
    // cached individually and the offline page is the safety net.
    await Promise.all(CORE_ASSETS.map(async (url) => {
      try { await cache.add(url); } catch { /* optional/core file unavailable */ }
    }));
    // The app shell is index.html PLUS the hashed entry JS/CSS and the chunks it imports
    // statically. Caching only the HTML is what used to make an offline reload blank.
    try {
      const response = await fetch(PRECACHE_MANIFEST, { cache: 'no-store' });
      if (response.ok) {
        const manifest = await response.json();
        const files = Array.isArray(manifest.files) ? manifest.files : [];
        await Promise.all(files.map(async (url) => {
          try {
            // Reuse the HTTP cache entry the page already fetched. A plain cache.add()
            // refetches the same hashed bundle while the first screen is still painting,
            // which doubled the boot transfer on a throttled connection.
            const response = await fetch(url, { cache: 'force-cache' });
            if (response.ok) await cache.put(url, response);
          } catch { /* one chunk missing must not abort install */ }
        }));
      }
    } catch {
      // No build manifest (for example a dev server): at least cache the entry assets the
      // cached index.html names, if it has already been stored.
      try {
        const html = await (await cache.match('/index.html', { ignoreVary: true }))?.text();
        if (html) {
          const urls = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
          await Promise.all(urls.map(async (url) => {
            try {
              const response = await fetch(url, { cache: 'force-cache' });
              if (response.ok) await cache.put(url, response);
            } catch { /* ignore */ }
          }));
        }
      } catch { /* ignore */ }
    }
    // A new shell waits until the page asks for it (PwaUpdatePrompt). A first install has
    // no active worker to wait behind, so the browser activates it without a prompt.
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith('cv-') && key !== SHELL_CACHE && key !== RUNTIME_CACHE && key !== OFFLINE_ACADEMY_CACHE)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function cacheAcademyOffline() {
  const manifestResponse = await fetch('/academy-offline-manifest.json', { cache: 'no-store' });
  if (!manifestResponse.ok) throw new Error(`offline manifest HTTP ${manifestResponse.status}`);
  const manifest = await manifestResponse.json();
  // Only same-origin build assets from the generated manifest are cached; /api and foreign
  // URLs can never enter this cache even if the manifest were tampered with.
  const files = (Array.isArray(manifest.files) ? manifest.files : [])
    .filter((url) => typeof url === 'string' && (url === '/' || url.startsWith('/assets/')));
  await caches.delete(OFFLINE_ACADEMY_CACHE);
  const cache = await caches.open(OFFLINE_ACADEMY_CACHE);
  let saved = 0;
  let failed = 0;
  await Promise.all(files.map(async (url) => {
    try {
      const response = await fetch(url, { cache: 'force-cache' });
      if (!response || !response.ok) throw new Error('bad response');
      await cache.put(url, response);
      saved += 1;
    } catch {
      failed += 1;
    }
  }));
  return { ok: files.length > 0 && failed === 0, saved, failed, total: files.length };
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
    return;
  }
  const data = event.data || {};
  if (data.type === 'CACHE_ACADEMY_OFFLINE') {
    const port = event.ports && event.ports[0];
    event.waitUntil((async () => {
      try {
        const result = await cacheAcademyOffline();
        if (port) port.postMessage(result);
      } catch (error) {
        if (port) port.postMessage({
          ok: false, saved: 0, failed: 1, total: 0,
          error: String(error && error.message || error).slice(0, 160),
        });
      }
    })());
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try { url = new URL(request.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return;
  if (request.headers.has('range')) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response && response.ok) {
          const cache = await caches.open(SHELL_CACHE);
          await cache.put('/index.html', response.clone());
        }
        return response;
      } catch {
        const shell = await caches.open(SHELL_CACHE);
        // ignoreVary: the preview origin sends `Vary: Origin` on assets, and a module
        // script's request does not always carry the same Origin as the install fetch.
        // Without this the cache entry exists but never matches while offline.
        const cached = (await shell.match('/index.html', { ignoreVary: true }))
          || (await shell.match('/offline.html', { ignoreVary: true }));
        if (cached) return cached;
        return new Response('You are offline. Reconnect and try again.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cached = await caches.match(request, { ignoreVary: true });
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response && response.ok && response.type === 'basic') {
        const cache = await caches.open(RUNTIME_CACHE);
        await cache.put(request, response.clone());
      }
      return response;
    } catch {
      return new Response('', { status: 504, statusText: 'Offline' });
    }
  })());
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'CryptoVerse HQ', body: event.data ? event.data.text() : '' };
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'CryptoVerse HQ';
  const body = typeof data.body === 'string' ? data.body : '';
  const url = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/events';
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      data: { url },
      tag: `cv-${title}-${body}`.slice(0, 120),
      icon: '/icon-192.png',
      badge: '/favicon.ico',
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data && typeof event.notification.data.url === 'string'
    ? event.notification.data.url
    : '/events';
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if ('focus' in client) {
        if ('navigate' in client) {
          try { await client.navigate(url); } catch { /* keep the existing page */ }
        }
        return client.focus();
      }
    }
    return self.clients.openWindow(url);
  })());
});
