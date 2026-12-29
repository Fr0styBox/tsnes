/**
 * From the console's samples to the speaker's: games play 32 or 48 thousand
 * per second, browsers mostly want 48 or 44.1 thousand.
 *
 * The new samples fall between old ones. As in filters.ts, each is a weighted
 * sum of its neighbours, but with 16 of them, which is good enough for the
 * highest tones not to be heard as something else.
 *
 * Both rates are whole numbers, so there are only so many places between two
 * old samples where a new one can be: from 32 to 48 kHz just three.
 *
 *      old   |     |     |     |     |        3 new ones for 2 old ones,
 *      new   |   |   |   |   |   |   |        then it repeats
 *
 * So all weights can be calculated beforehand, and nothing is rounded: after
 * hours, not a single sample is missing.
 *
 * This isn't part of the console. ../hw/dsp.ts passes on what the speakers would
 * get (`onSound`), and whoever plays it converts it with this.
 *
 * 本体のサンプルを、スピーカー用のサンプルに変換する。ゲームは 32 kHz か 48 kHz
 * で再生するが、ブラウザはたいてい 48 kHz か 44.1 kHz を求める。
 *
 * 新しいサンプルの位置は、元のサンプルの間になる。filters.ts と同じく、周りの
 * サンプルに重みを付けて足し合わせるが、こちらは 16 個を使う。これだけあれば、
 * 最も高い音が別の音に聞こえることはない。
 *
 * どちらの周波数も整数なので、元の 2 サンプルの間で新しいサンプルが来る位置は限
 * られている。32 kHz から 48 kHz への変換なら 3 か所しかない。
 *
 *      元    |     |     |     |     |        元の 2 個から新しい 3 個ができ、
 *      新    |   |   |   |   |   |   |        あとはその繰り返し
 *
 * そのため、重みはすべて前もって計算でき、位置を丸める必要もない。何時間たって
 * も、サンプルは 1 つも欠けない。
 *
 * これは本体の機能ではない。スピーカーに送られる音は../hw/dsp.ts が渡し
 * （`onSound`）、再生する側がこれを使って変換する。
 */

const TAPS = 16;
/** Where the filter lets half of a tone through, as part of the highest tone
 *  that the lower rate can carry. The change is gradual: at 0.7 nearly
 *  everything passes, at 1.2 nothing.
 *  フィルタが音を半分だけ通す位置。低いほうの周波数で表せる最も高い音に対する比
 *  で表す。変化はゆるやかで、0.7 ではほぼすべてを通し、1.2 では何も通さない。 */
const HIGHEST = 0.92;

/** Greatest common divisor: of 32000 and 48000 it's 16000.
 *  最大公約数。32000 と 48000 なら 16000。 */
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

export class RateConverter {
  /** What came out, left and right in turn. / 変換した結果。左右交互に並ぶ。 */
  out = new Float32Array(4096);
  /** The last old samples, which the next ones still need.
   *  元のサンプルの最後の部分。次のサンプルを作るのにまだ必要になる。 */
  private readonly past = new Float32Array(2 * TAPS);
  /** Those, and the new ones behind them.
   *  上のサンプルと、その後ろに続く新しく届いたサンプル。 */
  private samples = new Float32Array(0);
  /** The rates that everything below is for, in samples per second.
   *  以下の値の前提となる周波数。1 秒あたりのサンプル数。 */
  private from = 0;
  private to = 0;
  /** Places between two old samples, and how many of them from one new sample
   *  to the next.
   *  元の 2 サンプルの間にある位置の数と、新しいサンプル 1 つごとに進む位置の
   *  数。 */
  private places = 1;
  private step = 1;
  /** The place of the next new sample. / 次の新しいサンプルの位置。 */
  private at = 0;
  /** 16 for each place. / 位置ごとに 16 個。 */
  private weights = new Float32Array(0);

  /** Calculate the weights for a pair of rates. This is slow, but games change
   *  their rate rarely, if ever.
   *  周波数の組に対する重みを計算する。時間はかかるが、ゲームが周波数を変える
   *  ことはほとんどない。 */
  private setRates(from: number, to: number): void {
    [this.from, this.to] = [from, to];
    const common = gcd(from, to);
    this.places = to / common;
    this.step = from / common;
    this.at = 0;
    // To a lower rate, tones that it can't carry have to go.
    // 低い周波数に変換するときは、そこで表せない音を取り除く必要がある。
    const cutoff = HIGHEST * Math.min(1, to / from);
    this.weights = new Float32Array(this.places * TAPS);
    for (let place = 0; place < this.places; place++) {
      let sum = 0;
      for (let tap = 0; tap < TAPS; tap++) {
        const x = tap - (TAPS / 2 - 1) - place / this.places;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x * cutoff) / (Math.PI * x * cutoff);
        // Blackman's window: fades the endless sin(x) / x out over 16 weights.
        // ブラックマン窓。どこまでも続く sin(x) / x を、重み 16 個の範囲で
        // 徐々に 0 にする。
        const t = x / (TAPS / 2);
        const window = Math.abs(t) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * t) + 0.08 * Math.cos(2 * Math.PI * t);
        sum += this.weights[place * TAPS + tap] = sinc * window;
      }
      // Together they make 1, or the volume would tremble.
      // 合計は 1 にする。そうしないと、音量が細かく揺れてしまう。
      for (let tap = 0; tap < TAPS; tap++) this.weights[place * TAPS + tap] /= sum * 32768; // to -1 ... 1
                                                                                            // -1〜1 にする
    }
  }

  /** Convert `count` pairs. Returns how many pairs are in `out`.
   *  サンプルを `count` 組変換する。`out` に入っている組の数を返す。 */
  convert(input: Int16Array, count: number, from: number, to: number): number {
    if (from !== this.from || to !== this.to) this.setRates(from, to);
    const { past, places, step, weights } = this;
    // The past and the new ones in one piece.
    // 以前のサンプルと新しいサンプルを、ひと続きにする。
    if (this.samples.length < 2 * (TAPS + count)) this.samples = new Float32Array(2 * (TAPS + count));
    const { samples } = this;
    samples.set(past);
    for (let i = 0; i < 2 * count; i++) samples[2 * TAPS + i] = input[i];

    // Room for all that can come out.
    // 最も多く出てきた場合でも入る大きさにする。
    const most = 2 * (Math.ceil((count * places) / step) + 1);
    if (this.out.length < most) this.out = new Float32Array(most);
    const { out } = this;
    let { at } = this; // place, counted from the start of `samples` / 位置。`samples` の先頭から数える
    let n = 0;
    for (; at < count * places; at += step) {
      const place = at % places;
      let i = 2 * ((at - place) / places);
      let w = place * TAPS;
      let [left, right] = [0, 0];
      for (let tap = 0; tap < TAPS; tap++, w++, i += 2) {
        left += samples[i] * weights[w];
        right += samples[i + 1] * weights[w];
      }
      out[n++] = left;
      out[n++] = right;
    }
    // The next call begins `count` samples further on.
    // 次の呼び出しは、`count` サンプル先から始まる。
    this.at = at - count * places;
    past.set(samples.subarray(2 * count, 2 * (count + TAPS)));
    return n / 2;
  }
}
