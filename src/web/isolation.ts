/**
 * Cross-origin isolation on hosts that can't send COOP/COEP headers:
 * install public/sw.js, which adds them, then reload once so the page
 * itself is served through it. If that doesn't work the app still runs;
 * audio.ts falls back to postMessage delivery.
 */
export function ensureIsolation(): void {
  if (import.meta.env.DEV || crossOriginIsolated || !("serviceWorker" in navigator)) return;
  const TRIED = "tsnes-isolation-reload";
  navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}sw.js`)
    .then(() => navigator.serviceWorker.ready)
    .then(() => {
      if (sessionStorage.getItem(TRIED)) return; // once per tab: never loop
      sessionStorage.setItem(TRIED, "1");
      location.reload();
    })
    .catch(() => {}); // private mode etc. — carry on without
}
