/**
 * "Measure speed": how long one frame takes on this device, from
 * wherever the player is right now, and which processor it goes to.
 * Needs no DOM, so tests/bench.spec.ts uses it as well.
 *
 * 「Measure speed」ボタンの処理。プレイヤーが今いる場面から、この端末で 1
 * フレームに何 ms かかるか、その時間をどのプロセッサが使っているかを測る。DOM
 * を使わないので、tests/bench.spec.ts からも利用している。
 */

import type { Machine } from "../cores/machine";

export interface SpeedReport {
  frames: number;
  /** Milliseconds per emulated frame. / エミュレートした 1 フレームあたりのミリ秒。 */
  average: number;
  /** Average of the slowest 5%: what decides whether a game stutters.
   *  最も遅い 5% の平均。ゲームがカクつくかどうかはこの値で決まる。 */
  slowest: number;
  /** N64 only: milliseconds per frame by processor.
   *  N64 のみ: 1 フレームあたりのミリ秒をプロセッサ別に分けたもの。 */
  parts: { cpu: number; rsp: number; rdp: number; video: number } | null;
  /** N64 only: times WebAssembly was compiled, for any of the three
   *  processors and warm-up included. Total and longest, in ms.
   *  N64 のみ: WebAssembly をコンパイルした回数。3 つのプロセッサすべてを数え、
   *  ウォームアップ中の分も含む。total は合計、longest は最長の時間（ms）。 */
  compile: { count: number; total: number; longest: number } | null;
}

/** Run `machine` as fast as possible. Give it a copy: it ends up in the future.
 *  `pause` is awaited regularly so that a page can stay responsive.
 *  `machine` を全速力で動かす。測定が終わるとゲームが先まで進んでしまうので、
 *  コピーを渡すこと。`pause` を定期的に await するので、その間にページは操作に
 *  反応できる。 */
export async function measureSpeed(
  machine: Machine,
  frames = 300,
  pause: () => Promise<void> = async () => {},
): Promise<SpeedReport> {
  const samples = new Float32Array(16384);
  const times: number[] = [];
  const n64 = machine.system === "n64";
  if (n64) machine.stopwatch = () => performance.now();
  const atFirst = machine.meters();
  let before = atFirst;

  // The first frames are slower: the browser hasn't optimized our JavaScript
  // yet, and the recompilers meet the game's code for the first time.
  // 最初のうちは遅い。ブラウザがまだ JavaScript を最適化しておらず、再
  // コンパイラもゲームのコードを初めて処理するため。
  const warmUp = 60;
  for (let f = -warmUp; f < frames; f++) {
    if (f === 0) before = machine.meters();
    const t = performance.now();
    machine.runFrame();
    machine.drainSamples(samples);
    if (f >= 0) times.push(performance.now() - t);
    if (f % 10 === 0) await pause();
  }

  const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length;
  const average = mean(times);
  // The average hides stutter: sixty fast frames and three slow ones have a
  // good average, but one still sees three hitches.
  // 平均だけでは、カクつきが見えない。速い 60 フレームに遅い 3 フレームが混
  // ざっても平均は良いままだが、画面では 3 回の引っかかりが見える。
  const slowest = mean([...times].sort((a, b) => b - a).slice(0, Math.ceil(frames / 20)));
  const report: SpeedReport = { frames, average, slowest, parts: null, compile: null };
  if (n64) {
    // Meters only go up, so what counts is the difference. The CPU gets all that
    // isn't anybody else's.
    // 累計は増える一方なので、差をとる。ほかのどれにも入らない時間は、CPU の
    // ものとする。
    const after = machine.meters();
    const [rsp, rdp, video] = ["rsp", "rdp", "video"].map((name) => (after[name] - before[name]) / frames);
    report.parts = { cpu: average - rsp - rdp - video, rsp, rdp, video };
    report.compile = {
      count: after.compiled - atFirst.compiled,
      total: after.compiling - atFirst.compiling,
      longest: after.longest,
    };
  }
  return report;
}

export function describeSpeed(r: SpeedReport, nominalFps: number): string {
  const ms = (v: number): string => v.toFixed(1);
  let text = `${ms(r.average)} ms/frame, slowest 5% ${ms(r.slowest)} (full speed needs ${ms(1000 / nominalFps)})`;
  if (r.parts) text += ` · CPU ${ms(r.parts.cpu)}, RSP ${ms(r.parts.rsp)}, RDP ${ms(r.parts.rdp)}, video ${ms(r.parts.video)}`;
  if (r.compile) text += ` · compiled ${r.compile.count}x in ${ms(r.compile.total)} ms, longest ${ms(r.compile.longest)}`;
  return text;
}
