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
 *
 * 静的ホスティング（GitHub Pages）用のサービスワーカー。
 *
 * 1. クロスオリジン分離。遅延の少ない音声用リングバッファには SharedArrayBuffer
 *    が必要だが、ブラウザがこれを許可するのは、COOP/COEP ヘッダ付きで配信された
 *    ページだけ。ページが自分でヘッダを付けることはできないが、サービスワーカー
 *    なら、ページに届く途中のすべての応答にヘッダを追加できる。
 * 2. オフラインでのプレイ。まずネットワークから読み込むので、新しい版を公開
 *    すると次の読み込みで反映される。キャッシュを使うのは、ネットワークから取得
 *    できないときだけ。
 *
 * 登録するのは src/web/isolation.ts。サーバーがすでにこのヘッダを送っている場合
 * は登録しない（そのため、開発用サーバーやプレビューでは使われない）。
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
