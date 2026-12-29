/**
 * Entry point: index.html loads this file and Vite bundles everything it
 * imports. Good places to read on: app.tsx (the page), emu-host.ts (the
 * loop that runs a console in real time), ../cores (the consoles).
 *
 * エントリーポイント。index.html がこのファイルを読み込み、ここから import さ
 * れるものを Vite がすべてバンドルする。続けて読むなら、app.tsx（ページ）、
 * emu-host.ts（ゲーム機を実時間で動かすループ）、../cores（各ゲーム機）がよい。
 */

import { render } from "preact";
import { App } from "./app";
import { ensureIsolation } from "./isolation";

// Needed for sharing memory with the audio thread; may reload the page once.
// オーディオスレッドとメモリを共有するために必要。ページを 1 回再読み込みする
// ことがある。
ensureIsolation();

render(<App />, document.getElementById("app")!);
