/**
 * Service worker for static hosting (GitHub Pages).
 *
 * 1. Cross-origin isolation. The low-latency audio ring needs
 *    SharedArrayBuffer, which browsers only allow on pages served with
 *    COOP/COEP headers. Pages can't set headers, but a service worker can
 *    add them to every response on its way to the page.
 * 2. Offline play. Network first, so a deploy shows up on the next load;
 *    the cache only answers when the network can't.
 *
 * Registered by src/web/isolation.ts, and only where the server doesn't
 * already send the headers (so never in dev or preview).
 */

const CACHE = "tsnes";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

function isolated(res) {
  const headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

self.addEventListener("fetch", (e) => {
  const { request } = e;
  if (request.method !== "GET" || new URL(request.url).origin !== location.origin) return;
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await fetch(request);
        if (res.status === 200) e.waitUntil(cache.put(request, res.clone()));
        return res.status === 0 ? res : isolated(res);
      } catch (err) {
        const hit = await cache.match(request);
        if (hit) return isolated(hit);
        throw err;
      }
    })(),
  );
});
