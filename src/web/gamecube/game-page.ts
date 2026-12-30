/**
 * gamecube.html: is this device fast enough for a real game's processor work,
 * and for drawing it? Two workers do that, and the page only shows what they
 * report. Like gekko.html, it isn't linked from the app.
 *
 *   game-worker.ts     runs the game and measures it
 *   render-worker.ts   draws, the same as in the app
 *
 * The page connects them with a channel, gives the first one the disc and the
 * memory for sound, and the second one a canvas. It can be used to compare
 * devices, browsers, and versions of the emulator.
 *
 * For development: #skip=1000 goes to that field as fast as possible, and
 * #slow=90 makes reading the disc's file take 90 ms longer.
 *
 * gamecube.html: 実際のゲームのプロセッサの処理と描画をこなせるほど、この端末が
 * 速いかどうかを調べるページ。2 つのワーカーが実行し、ページはその報告を表示
 * するだけ。gekko.html と同じく、アプリからはリンクしていない。
 *
 *   game-worker.ts     ゲームを動かし、時間を測る
 *   render-worker.ts   描画する。アプリで使うものと同じ
 *
 * ページは 2 つをチャンネルでつなぎ、前者にはディスクと音声用のメモリを、後者に
 * はキャンバスを渡す。端末、ブラウザ、エミュレーターのバージョンを比べるのに
 * 使える。
 *
 * 開発用: #skip=1000 を付けると、そのフィールドまでできるだけ速く進む。#slow=90
 * を付けると、ディスクのファイルの読み込みが 90 ms 遅くなる。
 */

import { AudioPlayer } from "../audio";
import { ensureIsolation } from "../isolation";
import type { DiscSource } from "./disc-file";
import { keptDiscs } from "./discs";
import type { Message, StartGame } from "./game-worker";
import { KeepAwake } from "./keep-awake";
import type { RenderMessage, Start } from "./render-worker";
import { PLAIN } from "./renderer";

const find = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const now = find("now");
const report = find("report");
const copy = find<HTMLButtonElement>("copy");
const choose = find("choose");
const file = find<HTMLInputElement>("file");
const served = find<HTMLButtonElement>("served");
const kept = find("kept");
const stop = find<HTMLButtonElement>("stop");
const draw = find<HTMLInputElement>("draw");
const loud = find<HTMLInputElement>("loud");
const minutes = find<HTMLSelectElement>("minutes");
const options = find("options");
const screenPlace = find("screen");
const drawingNow = find("drawing");

/** Where the development server offers a disc image (vite.config.ts).
 *  開発用サーバーがディスクイメージを提供する場所（vite.config.ts）。 */
const DISC = "/gamecube-disc";
/** Milliseconds that a field may take, for a game with 60 pictures per second;
 *  twice that for 30. There are 16.7, but a device needs some reserve: it gets
 *  hot, and other scenes are more work. A little more than this can still be
 *  playable, as the sound that is waiting makes up for single slow fields.
 *  毎秒 60 枚の画像を出すゲームで、1 フィールドにかけてよい時間（ミリ秒）。毎秒
 *  30 枚ならその 2 倍。実際には 16.7 ms あるが、端末は熱くなるし、もっと重い
 *  場面もあるので、余裕が必要になる。これを少し超えても遊べることはある。たまに
 *  遅いフィールドがあっても、再生待ちの音声が埋め合わせるため。 */
const LIMIT = 12;

/** What the result means. `slow`: 19 of 20 fields took less, in ms.
 *  結果の意味。`slow`: 20 フィールドのうち 19 は、この時間（ms）より短かった。 */
function verdict(slow: number, minutes: number): string {
  if (Number.isNaN(slow)) return "No result.";
  const meaning = slow <= LIMIT ? "fast enough" : slow <= 2 * LIMIT ? "fast enough for games with 30 pictures per second" : "too slow";
  return `19 of 20 fields took less than ${slow.toFixed(1)} ms: ${meaning}.` + (minutes >= 10 ? "" : " (A short run: it doesn't show if the device slows down when it gets hot.)");
}

const audio = new AudioPlayer();
/** Browsers only let a page make sound after a tap or a click, so call this
 *  right then. Null if there is to be none, or if it can't be.
 *  ブラウザは、タップかクリックのあとでなければページに音を出させない。
 *  そのため、操作の直後に呼ぶこと。音を出さない設定のとき、または出せないときは
 *  null。 */
async function startSound(): Promise<StartGame["sound"]> {
  if (!loud.checked) return null;
  try {
    await audio.init();
  } catch (error) {
    report.textContent += `no sound: ${error instanceof Error ? error.message : String(error)}\n`;
  }
  audio.resume();
  // Without shared memory (see isolation.ts), sound would have to go through
  // the page. The app can do that; this test doesn't.
  // 共有メモリがなければ（isolation.ts を参照）、音声はページを経由するしか
  // ない。アプリはそれに対応しているが、このテストは対応していない。
  if (!audio.ring) report.textContent += "No sound: this page has no shared memory.\n";
  audio.ring?.flush();
  return audio.ring && { ring: audio.ring.buffer, rate: audio.sampleRate };
}

/** Is there a disc on the computer that this page came from?
 *  このページを配信しているコンピューターにディスクがあるか。 */
let hasServed = false;
/** Start the worker that draws. Returns the other end of its channel.
 *  描画用のワーカーを起動する。戻り値はチャンネルの反対側の端。 */
function startDrawing(): { worker: Worker; pictures: MessagePort } {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 480;
  screenPlace.replaceChildren(canvas);
  const worker = new Worker(new URL("./render-worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (e: MessageEvent<RenderMessage>) => {
    if (e.data.type === "minute") report.textContent += `  pictures in time? ${e.data.text}\n`;
    else drawingNow.textContent = e.data.text;
    if (e.data.type === "failed") report.textContent += `drawing failed: ${e.data.text}\n`;
  };
  worker.onerror = (e) => (drawingNow.textContent = `Drawing failed: ${e.message}`);
  const { port1, port2 } = new MessageChannel();
  const offscreen = canvas.transferControlToOffscreen();
  const message: Start = { canvas: offscreen, pictures: port1, scale: 1, look: PLAIN };
  worker.postMessage(message, [offscreen, port1]);
  return { worker, pictures: port2 };
}

/** One test, from a tap on a button to the end of the report.
 *  1 回のテスト。ボタンのタップからレポートの終わりまで。 */
async function start(source: DiscSource): Promise<void> {
  choose.hidden = served.hidden = kept.hidden = copy.hidden = options.hidden = true;
  stop.hidden = report.hidden = false;
  report.textContent = `${navigator.userAgent}\n${new Date().toISOString()}, ${navigator.hardwareConcurrency} cores\n`;
  report.textContent += `disc: ${source instanceof File ? "a file" : typeof source === "string" ? "from the computer" : "the copy on this device"}\n\n`;
  const sound = startSound();
  const awake = new KeepAwake();
  void awake.start().then((method) => {
    if (!method) report.textContent += "This browser can't keep the screen on. Please touch it now and then.\n";
  });
  // Browsers slow down pages that nobody sees, which spoils the result.
  // 誰も見ていないページはブラウザが遅くするので、測定結果が正しくなくなる。
  let hidden = document.hidden;
  const watch = (): void => void (hidden ||= document.hidden);
  document.addEventListener("visibilitychange", watch);
  const worker = new Worker(new URL("./game-worker.ts", import.meta.url), { type: "module" });
  const drawing = draw.checked ? startDrawing() : null;
  const finish = (text: string): void => {
    now.textContent = text;
    if (drawing) report.textContent += `at the end: ${drawingNow.textContent}\n`;
    drawing?.worker.terminate();
    report.textContent += `\n${text}\n`;
    if (hidden) report.textContent += "The page was in the background for a while: please repeat.\n";
    choose.hidden = kept.hidden = copy.hidden = options.hidden = false;
    served.hidden = !hasServed;
    stop.hidden = true;
    document.removeEventListener("visibilitychange", watch);
    awake.stop();
    worker.terminate();
  };
  worker.onmessage = (e: MessageEvent<Message>) => {
    const m = e.data;
    if (m.type === "now") now.textContent = m.text;
    else if (m.type === "line") report.textContent += `${m.text}\n`;
    else finish(verdict(m.slow, m.minutes));
  };
  worker.onerror = (e) => finish(`Failed: ${e.message}`);
  stop.onclick = () => worker.postMessage("stop");
  const pictures = drawing?.pictures ?? null;
  const option = (name: string): number => Number(new RegExp(`${name}=(\\d+)`).exec(location.hash)?.[1] ?? 0);
  const message: StartGame = { source, minutes: Number(minutes.value), pictures, sound: await sound, skip: option("skip"), slow: option("slow") };
  worker.postMessage(message, pictures ? [pictures] : []);
}

file.onchange = () => file.files?.[0] && void start(file.files[0]);
served.onclick = () => void start(new URL(DISC, location.href).href);
// Ask for the first 4 bytes, to see whether there is one. (206: "partial
// content".)
// 最初の 4 バイトを要求して、ディスクがあるかどうかを確かめる。（206 は"partial
// content"、部分的な内容。）
void fetch(DISC, { headers: { Range: "bytes=0-3" } }).then((r) => {
  served.hidden = !(hasServed = r.status === 206);
}, () => {});
// Copies made in the app are there for this page as well: same site, same storage.
// アプリで作ったコピーは、このページからも使える。同じサイトなので、ストレージ
// も同じ。
void keptDiscs().then((discs) => {
  for (const disc of discs) {
    const button = document.createElement("button");
    button.textContent = `Use the copy on this device: ${disc.title}`;
    button.onclick = () => void start({ kept: disc.key });
    kept.append(button);
  }
}, () => {});
void ensureIsolation();
copy.onclick = () => {
  // The clipboard API needs a secure page; selecting the text always works.
  // クリップボード API はセキュアなページでしか使えない。文字列を選択するだけ
  // なら、いつでもできる。
  const select = (): void => getSelection()?.selectAllChildren(report);
  if (navigator.clipboard) navigator.clipboard.writeText(report.textContent ?? "").then(() => (copy.textContent = "Copied"), select);
  else select();
};
