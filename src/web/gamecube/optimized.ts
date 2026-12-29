/**
 * Is the browser's optimizing compiler on?
 *
 * Browsers compile twice: quickly at first, and what runs often a second
 * time, well. Chrome lets people turn the second one off, per site, and
 * Android's most secure mode does it for all sites, since that compiler is
 * where many attacks begin. Then everything here is about ten times slower,
 * WebAssembly included, and no result means anything. No API tells, but a
 * loop does: well compiled, one round takes as long as one multiplication and
 * one addition, 4 cycles or so.
 *
 * Returns nanoseconds per round, of the fastest try: whatever else the device
 * is doing can only make a try slower.
 *
 * ブラウザの最適化コンパイラが有効かどうかを調べる。
 *
 * ブラウザは 2 段階でコンパイルする。最初は手早く済ませ、よく実行される部分だけ
 * を、あとでもう一度しっかりコンパイルする。Chrome では、この 2 段階目をサイト
 * ごとに無効にできる。Android の最も安全なモードでは、すべてのサイトで無効に
 * なる。このコンパイラが多くの攻撃の入り口になっているため。無効だと、
 * WebAssembly も含めてすべてが約 10 倍遅くなり、測定結果に意味がなくなる。これ
 * を知るための API はないが、ループを実行すればわかる。よくコンパイルされていれ
 * ば、1 周は掛け算 1 回と足し算 1 回と同じ時間、およそ 4 サイクルで終わる。
 *
 * 戻り値は、最も速かった回の 1 周あたりのナノ秒。端末がほかに何をしていても、遅
 * くなることはあっても速くなることはない。
 */
export function roundTime(): number {
  let best = Infinity;
  for (let i = 0; i < 12; i++) { // the first few aren't optimized yet / 最初の数回はまだ最適化されていない
    const start = performance.now();
    const x = loop(500_000);
    const ns = (performance.now() - start) * 2; // ms for half a million rounds
                                                // 50 万周にかかったミリ秒から換算する
    // The result has to be used for something, or a clever compiler would
    // leave out the loop. It's never 0.5.
    // 結果を何かに使わないと、賢いコンパイラはループごと省いてしまう。値が 0.5
    // になることはない。
    if (x !== 0.5 && ns < best) best = ns;
  }
  return best;
}

/** Each round needs the result of the one before, so the processor can't do
 *  several at once.
 *  どの周も 1 つ前の結果を必要とするので、プロセッサは複数の周を同時に進められ
 *  ない。 */
function loop(n: number): number {
  let x = 1;
  for (let i = 0; i < n; i++) x = (Math.imul(x, 1664525) + 1013904223) | 0;
  return x;
}

/** For the report; null if everything is as it should be.
 *  レポート用。問題がなければ null。 */
export function optimizerWarning(): string | null {
  const ns = roundTime();
  return ns < 4 ? null : `JavaScript optimization seems to be OFF for this site (${ns.toFixed(1)} ns per round instead of 1 to 2). ` +
    "Results are far too slow. In Chrome: site settings, \"JavaScript optimization and security\".";
}
