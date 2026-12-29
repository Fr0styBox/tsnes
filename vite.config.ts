// vitest/config re-exports Vite's defineConfig with the `test` key typed.
// vitest/config は、`test` キーの型が付いた Vite の defineConfig を再
// エクスポートしている。
import { defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";
import tailwindcss from "@tailwindcss/vite";
import { closeSync, openSync, readSync } from "node:fs";
import type { Connect, Plugin } from "vite";

/**
 * COOP/COEP headers make the page "cross-origin isolated". Browsers only offer
 * SharedArrayBuffer on such pages. We use one as a lock-free audio ring buffer
 * between the thread where the console runs (the main thread, or a worker for
 * the N64 and GameCube) and the AudioWorklet thread (which feeds the audio
 * hardware). Without isolation the emulator still works, because audio.ts then
 * sends the sound with postMessage, but a SharedArrayBuffer has the lowest
 * latency and jitter.
 *
 * COOP/COEP ヘッダを付けると、ページは「クロスオリジン分離」された状態になる。
 * ブラウザが SharedArrayBuffer を使わせるのは、そのようなページだけ。ここでは、
 * ゲーム機が動くスレッド（メインスレッド、N64 とゲームキューブではワーカー）と
 * AudioWorklet のスレッド（音声ハードウェアに音を送る）の間の、ロックを使わない
 * 音声用リングバッファに利用している。分離されていなくてもエミュレーターは
 * 動く。その場合 audio.ts は postMessage で音を渡すが、SharedArrayBuffer の
 * ほうが遅延も揺らぎも小さい。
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
 *
 * 次のように起動する。
 *
 * GAMECUBE_DISC=<ディスクイメージのパス> npm run dev -- --host
 *
 * すると、スマートフォンなどの別の端末から、gamecube.html でこのファイルを
 * 使える。1.4 GB をコピーする必要はない。サーバーが動いている間は、同じ
 * ネットワークにいる誰でもこのファイルを読める。配信するのは 1 回につき 1 MB
 * までの範囲だけで、ビルドしたものから配信することはない。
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
  // URL を相対パスにすることで、ビルドしたものをどのパスに置いても動く（GitHub
  // Pages はプロジェクトのサイトを/<repo>/から配信する）。
  base: command === "build" ? "./" : "/",
  plugins: [preact(), tailwindcss(), gamecubeDisc()],
  server: { headers: crossOriginIsolation },
  preview: { headers: crossOriginIsolation },
  build: {
    target: "es2022",
    // The app, and three speed tests for the GameCube, which it doesn't link to.
    // アプリ本体と、ゲームキューブ用の速度テスト 3 つ。アプリからテストへの
    // リンクはない。
    rollupOptions: { input: ["index.html", "gekko.html", "gamecube.html", "webgpu.html"] },
  },
  test: {
    // The emulator core doesn't use the DOM, so accuracy tests run in plain
    // node, without a browser or jsdom. See tests/.
    // エミュレーターのコアは DOM を使わないので、正確さのテストはブラウザも
    // jsdom もなしに、ただの node で動く。tests/を参照。
    environment: "node",
    // Not the copies in other worktrees of this repository.
    // このリポジトリの、別のワークツリーにあるコピーは対象にしない。
    include: ["tests/**/*.spec.ts"],
    // Test-ROM suites emulate minutes of NES time; give them headroom.
    // テスト ROM を使うテストは、NES の時間で数分間分をエミュレートするので、
    // 余裕を持たせる。
    testTimeout: 120_000,
    setupFiles: ["tests/setup.ts"],
  },
}));
