/**
 * gekko.html: is this device fast enough for a GameCube's processor? The
 * page only starts the worker and shows what it reports. It isn't linked
 * from the app.
 *
 * It needs no game, as it runs programs of its own (bench/programs.ts in the
 * core). bench-worker.ts says how to read the results.
 *
 * gekko.html: この端末がゲームキューブのプロセッサを動かせるほど速いかどうかを
 * 調べるページ。ページ自体はワーカーを起動し、報告された内容を表示するだけ。
 * アプリからはリンクしていない。
 *
 * ゲームは必要ない。専用のプログラム（コアの bench/programs.ts）を実行する。
 * 結果の読み方は bench-worker.ts に書いてある。
 */

import type { Message } from "./bench-worker";
import { KeepAwake } from "./keep-awake";

const find = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const now = find("now");
const report = find("report");
const copy = find<HTMLButtonElement>("copy");
const buttons = [find<HTMLButtonElement>("quick"), find<HTMLButtonElement>("full")];

/**
 * What the result means. A field, a 60th of a second, has 16.7 ms. If the
 * processor may have 12 of them, and a demanding game executes 4 to 6 million
 * instructions, that makes 2 to 3 ns for each. A game with 30 pictures per
 * second has twice the time for each picture. `sustained`: it was the full
 * test, long enough for the device to get hot.
 *
 * 結果の意味。1 フィールド（60 分の 1 秒）は 16.7 ms。このうち 12 ms を
 * プロセッサに使え、重いゲームが 400 万〜600 万命令を実行するとすれば、1 命令
 * あたり 2〜3 ns になる。毎秒 30 枚の画像を出すゲームなら、1 枚に使える時間は 2
 * 倍になる。`sustained` は、端末が熱くなるまで続く長いほうのテストだったか
 * どうか。
 */
function verdict(ns: number, sustained: boolean): string {
  if (Number.isNaN(ns)) return "No result.";
  const meaning = ns <= 2 ? "fast enough to go on" : ns <= 3.5 ? "enough for 30 fps or lighter games" : "too slow so far";
  return `${ns.toFixed(2)} ns per instruction: ${meaning}.` + (sustained ? "" : " Only the full test decides.");
}

function start(full: boolean): void {
  for (const b of buttons) b.disabled = true;
  copy.hidden = true;
  report.hidden = false;
  report.textContent = `${navigator.userAgent}\n${new Date().toISOString()}, ${navigator.hardwareConcurrency} cores\n\n`;
  const awake = new KeepAwake();
  void awake.start().then((method) => {
    if (!method) report.textContent += "This browser can't keep the screen on. Please touch it now and then.\n";
  });
  // Browsers slow down pages that nobody sees, which spoils the result.
  // 誰も見ていないページはブラウザが遅くするので、測定結果が正しくなくなる。
  let hidden = document.hidden;
  const watch = (): void => void (hidden ||= document.hidden);
  document.addEventListener("visibilitychange", watch);
  const worker = new Worker(new URL("./bench-worker.ts", import.meta.url), { type: "module" });
  const finish = (text: string): void => {
    now.textContent = text;
    report.textContent += `\n${text}\n`;
    if (hidden) report.textContent += "The page was in the background for a while: please repeat.\n";
    for (const b of buttons) b.disabled = false;
    copy.hidden = false;
    document.removeEventListener("visibilitychange", watch);
    awake.stop();
    worker.terminate();
  };
  worker.onmessage = (e: MessageEvent<Message>) => {
    const m = e.data;
    if (m.type === "now") now.textContent = m.text;
    else if (m.type === "line") report.textContent += `${m.text}\n`;
    else finish(verdict(m.ns, m.sustained));
  };
  worker.onerror = (e) => finish(`Failed: ${e.message}`);
  worker.postMessage({ full });
}

buttons.forEach((b, i) => (b.onclick = () => start(i === 1)));
copy.onclick = () => {
  // The clipboard API needs a secure page; selecting the text always works.
  // クリップボード API はセキュアなページでしか使えない。文字列を選択するだけ
  // なら、いつでもできる。
  const select = (): void => getSelection()?.selectAllChildren(report);
  if (navigator.clipboard) navigator.clipboard.writeText(report.textContent ?? "").then(() => (copy.textContent = "Copied"), select);
  else select();
};
