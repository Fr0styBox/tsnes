/**
 * The page's side of making a video: starts the worker, knows how far it is, and
 * gives the finished file to the player. export-worker.ts does the work.
 *
 * 動画作りの、ページ側の部分。ワーカーを起動し、進み具合を把握し、できあがったファ
 * イルをプレイヤーに渡す。実際の作業は export-worker.ts が行う。
 */

import type { MachineHandle } from "../../cores/machine";
import { download } from "../download";
import { cropRows } from "../video";
import type { ExportReply } from "./export-worker";
import type { FilmJob } from "./film";

/** How many times larger than the console's own picture. Video formats store
 *  color at half the resolution, which would blur single pixels, so 1 isn't
 *  offered.
 *  ゲーム機の元の画像の何倍にするか。動画の形式では、色は半分の解像度で記録される。
 *  そのままの大きさでは 1 ピクセルごとの色がにじむので、1 倍は選べない。 */
export const SCALES = [2, 3, 4, 6];

/** Size of a video of this console, in pixels.
 *  このゲーム機の動画の大きさ（ピクセル）。 */
export function videoSize(
  { screenWidth, screenHeight, displayAspect }: Pick<MachineHandle, "screenWidth" | "screenHeight" | "displayAspect">,
  overscan: boolean,
  scale: number,
): { width: number; height: number } {
  // The N64 changes the size of its picture, but always fills the same screen.
  // N64 では画像の大きさが変わるが、表示される画面の大きさはいつも同じ。
  if (displayAspect) return { width: Math.round(240 * displayAspect) * scale, height: 240 * scale };
  return { width: screenWidth * scale, height: (screenHeight - 2 * cropRows(overscan, screenWidth, screenHeight)) * scale };
}

export class VideoExporter {
  /** What the player has chosen. / プレイヤーが選んだ設定。 */
  scale = 4;
  extraSeconds = 10;

  /** From 0 to 1, or null if nothing is being made.
   *  0〜1。何も作っていなければ null。 */
  progress: number | null = null;
  /** How the last one went. / 前回の結果。 */
  result = "";
  failed = false;
  onChange: () => void = () => {};

  private worker: Worker | null = null;
  private started = 0;

  /** Are there encoders at all? Browsers only have them on secure pages.
   *  そもそもエンコーダーがあるか。ブラウザは、安全な接続のページでしか使わせない。 */
  static get supported(): boolean {
    return typeof VideoEncoder !== "undefined" && typeof AudioEncoder !== "undefined";
  }

  start(job: FilmJob, fileName: string): void {
    this.cancel();
    this.result = "";
    this.failed = false;
    this.progress = 0;
    this.started = performance.now();
    this.worker = new Worker(new URL("./export-worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = ({ data }: MessageEvent<ExportReply>) => {
      if (data.type === "progress") {
        this.progress = data.done;
        this.onChange();
      } else if (data.type === "failed") {
        this.end(`could not make the video: ${data.message}`, true);
      } else {
        download(data.file, fileName);
        this.end(`${fileName}, ${(data.file.size / 1e6).toFixed(1)} MB`);
      }
    };
    this.worker.onerror = (e) => this.end(`could not make the video: ${e.message || "its worker failed"}`, true);
    this.worker.postMessage(job);
    this.onChange();
  }

  cancel(): void {
    if (this.worker) this.end("");
  }

  private end(result: string, failed = false): void {
    this.worker?.terminate();
    this.worker = null;
    this.progress = null;
    this.result = result;
    this.failed = failed;
    this.onChange();
  }

  /** Seconds it will still take, going by how it went so far. Null: too early to
   *  say.
   *  これまでの進み方から見積もった、残りの秒数。null なら、まだわからない。 */
  get secondsLeft(): number | null {
    if (!this.progress || this.progress < 0.02) return null;
    const passed = (performance.now() - this.started) / 1000;
    return (passed * (1 - this.progress)) / this.progress;
  }
}
