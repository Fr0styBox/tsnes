/**
 * The speed test itself (see bench-page.ts), in a worker because that is
 * where a console would run, and so that the page stays responsive.
 *
 * The number that counts is that of the "wide" program after five minutes:
 * bench/programs.ts says why wide, and five minutes because a phone starts
 * out faster than it can stay without getting too hot.
 *
 * == Reading the results ==
 *
 * All are nanoseconds per PowerPC instruction, so less is better. Of each
 * program, there are the median and the fastest tenth of many short
 * measurements. If the two are far apart, something else kept the device busy.
 * The first seconds of "wide" are slow, as nothing is compiled yet, and each
 * place is interpreted until it has turned out to be worth it (jit/cpu.ts).
 *
 * 速度テストの本体（bench-page.ts を参照）。ワーカーで動かすのは、実際のゲーム
 * 機のエミュレーションもワーカーで動くからで、ページの反応が鈍くならないという
 * 利点もある。
 *
 * 重要なのは、5 分後の"wide"プログラムの値。なぜ"wide"なのかは
 * bench/programs.ts に書いてある。5 分後の値を見るのは、スマートフォンは最初の
 * うちだけ速く、そのままでは熱くなりすぎるので、その速さを保てないため。
 *
 * == 結果の読み方 ==
 *
 * 値はすべて PowerPC の 1 命令あたりのナノ秒で、小さいほどよい。プログラムごと
 * に短い測定を何度もくり返し、その中央値と、速いほうから 10 分の 1 の位置の値を
 * 示す。2 つが大きく離れていれば、端末がほかの処理で忙しかったということ。
 * "wide"の最初の数秒が遅いのは、まだ何もコンパイルされていないため。どの部分
 * も、コンパイルする価値があるとわかるまではインタプリタで実行する
 * （jit/cpu.ts）。
 */

import { Bench } from "../../cores/gamecube/bench/measure";
import { PROGRAMS } from "../../cores/gamecube/bench/programs";
import type { Options } from "../../cores/gamecube/jit/cpu-code";
import { optimizerWarning } from "./optimized";

export type Message =
  /** What it's doing at the moment. / いま何をしているか。 */
  | { type: "now"; text: string }
  /** For the report. / レポートに載せる 1 行。 */
  | { type: "line"; text: string }
  /** The end; `ns` is the wide program's median at the end.
   *  終了。`ns` は、最後の時点での"wide"プログラムの中央値。 */
  | { type: "done"; ns: number; sustained: boolean };

const send = (m: Message): void => postMessage(m);
/** Give the browser a turn, between two measurements: while a function runs, a
 *  worker does nothing else.
 *  測定と測定の間で、ブラウザに処理の機会を渡す。関数の実行中、ワーカーはほかの
 *  ことを何もしない。 */
const breathe = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

const named = (name: string): (typeof PROGRAMS)[number] => PROGRAMS.find((p) => p.name === name)!;

/** What is each of the compiler's tricks worth on this device? The same
 *  program again, each time with one of them switched off or changed. See
 *  Options in jit/cpu-code.ts.
 *  コンパイラの工夫のそれぞれが、この端末でどれだけ役に立っているか。同じ
 *  プログラムを、工夫を 1 つずつ無効にしたり変えたりしながら実行する。
 *  jit/cpu-code.ts の Options を参照。 */
const VARIANTS: [string, Partial<Options>][] = [
  ["as it is", {}],
  ["calls not nested", { nested: false }],
  ["no side exits", { sideExits: false }],
  ["no branch hints", { hints: false }],
  ["inexact NaNs", { exactNaN: false }],
  ["smaller regions", { limit: 200 }],
  ["inlining more", { inline: 48 }],
];

/** All measurements, 2 minutes or, if `full`, 7.
 *  すべての測定。2 分、`full` なら 7 分かかる。 */
async function test(full: boolean): Promise<void> {
  const clock = (): number => performance.now();
  const warning = optimizerWarning();
  if (warning) send({ type: "line", text: warning });
  send({ type: "line", text: "ns per instruction:  median (fastest tenth)" });
  for (const name of ["matrix", "copy", "branches", "small"]) {
    send({ type: "now", text: `Small program: ${name}` });
    await breathe();
    const bench = new Bench(named(name), clock);
    bench.run(1000); // to get everything compiled; doesn't count
                     // 全体をコンパイルさせるため。結果には含めない
    const r = bench.run(1500);
    send({ type: "line", text: `${name.padEnd(18)} ${r.median.toFixed(2)} (${r.best.toFixed(2)})` });
  }

  // The same amount of time for each, on a program small enough to be
  // compiled completely by then.
  // どれも同じ時間だけ測る。プログラムは、それまでに全体のコンパイルが終わる
  // 程度の小さなもの。
  for (const [name, options] of VARIANTS) {
    send({ type: "now", text: `Medium program, ${name}` });
    await breathe();
    const bench = new Bench(named("medium"), clock, options);
    bench.run(7000);
    const r = bench.run(3000);
    send({ type: "line", text: `medium, ${name.padEnd(16)} ${r.median.toFixed(2)} (${r.best.toFixed(2)})` });
  }

  const bench = new Bench(named("wide"), clock);
  const seconds = full ? 300 : 50;
  let last = 0;
  for (let t = 0; t < seconds; t += 10) {
    send({ type: "now", text: `Wide program: ${t} of ${seconds} seconds` });
    await breathe();
    const r = bench.run(10_000);
    last = r.median;
    if (t < 50 || t % 50 === 0 || t + 10 >= seconds) {
      const label = `wide, ${t}-${t + 10} s`;
      send({ type: "line", text: `${label.padEnd(18)} ${r.median.toFixed(2)} (${r.best.toFixed(2)}), average ${r.ns.toFixed(2)}` });
    }
  }
  const { stats } = bench.jit;
  send({
    type: "line",
    text: `compiled ${(stats.instructions / 256).toFixed(0)} KB of code to ${(stats.bytes / 1024 / 1024).toFixed(1)} MB in ` +
      `${stats.time.toFixed(0)} ms, longest pause ${stats.longest.toFixed(1)} ms`,
  });
  send({ type: "done", ns: last, sustained: full });
}

onmessage = (e: MessageEvent<{ full: boolean }>) => {
  test(e.data.full).catch((error: unknown) => {
    send({ type: "line", text: `failed: ${error instanceof Error ? error.message : String(error)}` });
    send({ type: "done", ns: NaN, sustained: false });
  });
};
