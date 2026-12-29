// vitest/config re-exports Vite's defineConfig with the `test` key typed.
import { defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";
import tailwindcss from "@tailwindcss/vite";

/**
 * COOP/COEP headers make the page "cross-origin isolated", which is the
 * browser's precondition for SharedArrayBuffer. We use a SharedArrayBuffer
 * as a lock-free audio ring buffer between the main thread (where the APU
 * synthesizes samples) and the AudioWorklet thread (which feeds the audio
 * hardware). Without isolation the emulator still works — audio.ts falls
 * back to postMessage delivery — but SAB gives the lowest latency/jitter.
 */
const crossOriginIsolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig(({ command }) => ({
  // Relative URLs, so a build works at any path (GitHub Pages serves
  // project sites from /<repo>/).
  base: command === "build" ? "./" : "/",
  plugins: [preact(), tailwindcss()],
  server: { headers: crossOriginIsolation },
  preview: { headers: crossOriginIsolation },
  build: {
    target: "es2022",
    // The app, and a speed test for the GameCube feasibility study.
    rollupOptions: { input: ["index.html", "gekko.html"] },
  },
  test: {
    // The emulator core is DOM-free by design, so accuracy tests run in
    // plain node — no browser, no jsdom. See tests/.
    environment: "node",
    // Test-ROM suites emulate minutes of NES time; give them headroom.
    testTimeout: 120_000,
  },
}));
