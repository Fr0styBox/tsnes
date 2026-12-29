// vitest/config re-exports Vite's defineConfig with the `test` key typed.
import { defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";
import tailwindcss from "@tailwindcss/vite";
import { closeSync, openSync, readSync } from "node:fs";
import type { Connect, Plugin } from "vite";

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

/**
 * GAMECUBE_DISC=<path of a disc image> npm run dev -- --host
 *
 * makes that file available to gamecube.html on another device, such as a
 * phone, without copying 1.4 GB there. Anyone in the same network can read
 * it while the server is running. Only ranges of up to 1 MB are served, and
 * never from a build.
 */
function gamecubeDisc(): Plugin {
  const path = process.env.GAMECUBE_DISC;
  const serve: Connect.NextHandleFunction = (request, response, next) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
    if (!path || !range) return next();
    const from = Number(range[1]);
    const bytes = Buffer.alloc(Math.min(Number(range[2]) - from + 1, 0x100000));
    const file = openSync(path, "r");
    const length = readSync(file, bytes, 0, bytes.length, from);
    closeSync(file);
    response.writeHead(206, { "Content-Type": "application/octet-stream", "Content-Length": length, "Cache-Control": "no-store" });
    response.end(bytes.subarray(0, length));
  };
  return {
    name: "gamecube-disc",
    configureServer: (server) => void server.middlewares.use("/gamecube-disc", serve),
    configurePreviewServer: (server) => void server.middlewares.use("/gamecube-disc", serve),
  };
}

export default defineConfig(({ command }) => ({
  // Relative URLs, so a build works at any path (GitHub Pages serves
  // project sites from /<repo>/).
  base: command === "build" ? "./" : "/",
  plugins: [preact(), tailwindcss(), gamecubeDisc()],
  server: { headers: crossOriginIsolation },
  preview: { headers: crossOriginIsolation },
  build: {
    target: "es2022",
    // The app, and three speed tests for the GameCube, which it doesn't link to.
    rollupOptions: { input: ["index.html", "gekko.html", "gamecube.html", "webgpu.html"] },
  },
  test: {
    // The emulator core is DOM-free by design, so accuracy tests run in
    // plain node — no browser, no jsdom. See tests/.
    environment: "node",
    // Not the copies in other worktrees of this repository.
    include: ["tests/**/*.spec.ts"],
    // Test-ROM suites emulate minutes of NES time; give them headroom.
    testTimeout: 120_000,
    setupFiles: ["tests/setup.ts"],
  },
}));
