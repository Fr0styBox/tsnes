/**
 * The filters with which AX changes a sound's pitch.
 *
 * To play a sound at another pitch, its samples are read faster or slower. The
 * new samples then fall between old ones, and have to be worked out from their
 * neighbours. A straight line between two of them is the simple way, and it
 * sounds dull and a bit rough. The good way is a weighted sum of more
 * neighbours. The weights depend on how far between two samples the new one is,
 * so there is a table of them, for 128 positions, with 4 weights each:
 *
 *      old:   a       b       c       d
 *      new:               x                x = a*w0 + b*w1 + c*w2 + d*w3
 *                     |<->|  this distance picks the weights
 *
 * If a sound is played faster, its highest tones would end up beyond what 32
 * thousand samples per second can carry, and come back as wrong, lower ones. So
 * there are three tables, which let through tones up to 8, 12.8 and 16 kHz, and
 * the game picks one for each voice.
 *
 * == Not the original ==
 *
 * The console has these tables in a ROM inside the DSP. That belongs to
 * Nintendo, so these are calculated. The textbook says what the weights have to
 * be: sin(x) / x, stretched to the highest tone wanted. It goes on for ever, so
 * it's faded out over the 4 weights there are (a "window").
 *
 * AX が音のピッチを変えるのに使うフィルタ。
 *
 * 音を別のピッチで再生するには、サンプルを速く読んだり、遅く読んだりする。
 * すると、新しいサンプルの位置は元のサンプルの間になるので、周りのサンプルから
 * 計算しなければならない。簡単なのは 2 つのサンプルを直線で結ぶ方法だが、音がこ
 * もって、少しざらつく。良い方法は、もっと多くの周りのサンプルに重みを付けて足
 * し合わせること。重みは、新しいサンプルが 2 つのサンプルの間のどこにあるか
 * によって変わる。そこで、128 か所の位置について、重みを 4 つずつ入れた表が
 * ある。
 *
 *      元:    a       b       c       d
 *      新:                x                x = a*w0 + b*w1 + c*w2 + d*w3
 *                     |<->|  この距離で重みを選ぶ
 *
 * 音を速く再生すると、最も高い音はサンプリング周波数 32 kHz で表せる範囲を超
 * え、本来とは違う低い音になって現れる。そこで表は 3 つあり、それぞれ 8、12.8、
 * 16 kHz までの音を通す。ゲームはボイスごとに、どれを使うかを選ぶ。
 *
 * == 実機の表との違い ==
 *
 * 実機では、これらの表は DSP の中の ROM にある。その内容は任天堂のものなので、
 * ここでは計算で作っている。重みの求め方は教科書に載っていて、sin(x) / x を、通
 * したい最も高い音に合わせて引き伸ばせばよい。この関数はどこまでも続くので、
 * 使える 4 つの重みの範囲で徐々に 0 にする（「窓関数」）。
 */

/** Positions between two samples, and weights for each.
 *  2 つのサンプルの間の位置の数と、それぞれの重みの数。 */
export const PHASES = 128;
export const TAPS = 4;

/** Highest tone of each table, as part of the highest one possible.
 *  各表が通す最も高い音。表せる最も高い音に対する比。 */
const CUTOFFS = [8 / 16, 12.8 / 16, 16 / 16];

/** The three tables one after the other, in 32768ths.
 *  3 つの表を順に並べたもの。単位は 32768 分の 1。 */
export function makeFilters(): Int16Array {
  const out = new Int16Array(CUTOFFS.length * PHASES * TAPS);
  const weights = new Float64Array(TAPS);
  CUTOFFS.forEach((cutoff, table) => {
    for (let phase = 0; phase < PHASES; phase++) {
      let sum = 0;
      for (let tap = 0; tap < TAPS; tap++) {
        // The new sample is between the second and the third.
        // 新しいサンプルは、2 つ目と 3 つ目の間にある。
        const x = tap - 1 - phase / PHASES;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x * cutoff) / (Math.PI * x * cutoff);
        // The window: 1 in the middle, and 0 two samples away from it.
        // 窓関数。中央で 1、そこから 2 サンプル離れると 0 になる。
        const window = Math.cos((Math.PI * x) / TAPS) ** 2;
        weights[tap] = sinc * window;
        sum += weights[tap];
      }
      // Together they must make 1, or the volume would tremble.
      // 合計は 1 にする。そうしないと、音量が細かく揺れてしまう。
      for (let tap = 0; tap < TAPS; tap++) {
        out[TAPS * (PHASES * table + phase) + tap] = Math.min(Math.round((weights[tap] / sum) * 32768), 32767);
      }
    }
  });
  return out;
}
