/**
 * Cross-origin isolation on hosts that can't send COOP/COEP headers: install
 * public/sw.js, which adds them, then reload once so the page itself is served
 * through it. If that doesn't work the app still runs, and audio.ts delivers
 * sound with postMessage instead.
 *
 * COOP/COEP ヘッダを送れないホスティング環境で、クロスオリジン分離を有効に
 * する。ヘッダを追加する public/sw.js を登録し、ページ自体もそれを通して配信さ
 * れるように 1 回だけ再読み込みする。うまくいかなくてもアプリは動き、その場合
 * audio.ts は postMessage で音を渡す。
 */
export function ensureIsolation(): void {
  if (import.meta.env.DEV || crossOriginIsolated || !("serviceWorker" in navigator)) return;
  const TRIED = "tsnes-isolation-reload";
  navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}sw.js`)
    .then(() => navigator.serviceWorker.ready)
    .then(() => {
      if (sessionStorage.getItem(TRIED)) return; // once per tab: never loop
                                                 // タブごとに 1 回だけ。再読み込みを繰り返さない
      sessionStorage.setItem(TRIED, "1");
      location.reload();
    })
    .catch(() => {}); // private browsing, for example: go on without it
                      // プライベートブラウズなど。なしで続ける
}
