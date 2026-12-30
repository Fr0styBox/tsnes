/**
 * Reading samples: the DSP's "accelerator", a small machine of its own that
 * fetches a voice's samples from ARAM and unpacks them. The DSP's program only
 * tells it where a sound is, and then reads one sample after the other.
 *
 * == ADPCM ==
 *
 * Nearly all sounds are stored in 4 bits per sample. Neighbouring samples of
 * a sound are much alike, so it's enough to store how far each one is from a
 * guess that's made from the two before it:
 *
 *   sample = nibble * scale + (c1 * last + c2 * the one before) / 2048
 *
 * No single c1, c2 and scale fit a whole sound. So it's cut into frames of 8
 * bytes: a header with the number of one of 8 pairs of coefficients, which
 * come with the sound, and the scale, as a power of 2; and then 14 samples.
 *
 *   byte 0      1        2             7
 *   | n  scale | s0  s1 | s2  s3 |...| s12 s13 |
 *
 * Addresses count nibbles, so a frame has 16, and its first two aren't
 * samples: a sound that starts with a frame starts at address ...2.
 *
 * Sounds can also be stored as plain numbers of 8 or 16 bits. Then addresses
 * count those.
 *
 * == The end ==
 *
 * After the sample at the end address comes the one at the start address:
 * a loop. The DSP is interrupted each time. Its program then either lets it
 * go on, setting back `last` and `the one before` to what they were at the
 * start, or ends the voice. Until it has decided, there are only zeros.
 *
 * サンプルの読み込み。DSP の「アクセラレータ」（accelerator）に当たる。これは
 * DSP の中にある独立した小さな装置で、ボイスのサンプルを ARAM から読み込んで
 * 展開する。DSP のプログラムは音の場所を教えるだけで、あとはサンプルを 1 つずつ
 * 順に読めばよい。
 *
 * == ADPCM ==
 *
 * ほとんどの音は、1 サンプル 4 ビットで保存されている。隣り合うサンプルはよく似
 * ているので、直前の 2 サンプル（`last` と「その 1 つ前」）から値を予測し、その
 * 予測との差だけを保存すれば足りる。
 *
 *   sample = nibble * scale + (c1 * last + c2 * その 1 つ前) / 2048
 *
 * 1 組の c1、c2、scale で音全体に対応することはできない。そこで、音を 8 バイト
 * ずつのフレームに分ける。フレームの最初はヘッダで、音に付属する 8 組の係数の
 * うちどれを使うかの番号と、2 の累乗で表したスケールが入っている。その後に 14
 * 個のサンプルが続く。
 *
 *   バイト 0    1        2             7
 *   | n  scale | s0  s1 | s2  s3 |...| s12 s13 |
 *
 * アドレスはニブル（4 ビット）単位で数える。1 フレームは 16 ニブルで、最初の 2
 * つはサンプルではない。そのため、フレームの先頭から始まる音では、開始アドレス
 * の最後の桁が 2 になる（...2）。
 *
 * 音は、8 ビットか 16 ビットの普通の数値としても保存できる。その場合、アドレス
 * はその数値の単位で数える。
 *
 * == 音の終わり ==
 *
 * 終了アドレスのサンプルの次は、開始アドレスのサンプルになる。つまりループ
 * する。そのたびに DSP に割り込みが入る。DSP のプログラムは、`last` と「その 1
 * つ前」を開始位置での値に戻して続けるか、ボイスを終わらせるかを選ぶ。それが
 * 決まるまでは、0 しか出てこない。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";

/** Bits of the format. AX uses three: 00 is ADPCM, 0A 16 bits, 19 8 bits.
 *  形式を表すビット。AX が使うのは 3 種類で、00 が ADPCM、0A が 16 ビット、19
 *  が 8 ビット。 */
const PCM = 0x08; //  not ADPCM / ADPCM ではない
const WIDE = 0x02; // 16 bits instead of 8 / 8 ビットではなく 16 ビット
/** By bits 4 and 5: the gain counts in 2048ths, ones, or 65536ths. AX uses
 *  the first for 16 bits, and the second for 8, with a gain of 256.
 *  ビット 4 と 5 で決まるゲインの単位。2048 分の 1、1、65536 分の 1 がある。AX
 *  は、16 ビットでは 1 つ目を使い、8 ビットでは 2 つ目をゲイン 256 で使う。 */
const SHIFTS = [11, 0, 16, 11];

export class SampleReader implements Serializable {
  format = 0;
  /** Addresses, in units of the format. / アドレス。単位は形式によって変わる。 */
  start = 0;
  end = 0;
  at = 0;
  /** ADPCM: 8 pairs of coefficients, and the current frame's header.
   *  ADPCM 用。8 組の係数と、現在のフレームのヘッダ。 */
  readonly coefficients = new Int16Array(16);
  header = 0;
  /** The last sample, and the one before it.
   *  最後のサンプルと、その 1 つ前のサンプル。 */
  last = 0;
  before = 0;
  /** For the formats without compression: a factor. / 圧縮のない形式で掛ける倍率。 */
  gain = 0;

  /** After the last sample: go on? / 最後のサンプルの後に、続けるかどうか。 */
  onEnd: () => boolean = () => false;

  constructor(private readonly aram: Uint8Array) {}

  /** The next n samples. / 次の n 個のサンプルを読む。 */
  read(out: Int16Array, from: number, n: number): void {
    const to = from + n;
    const { aram, coefficients, end } = this;
    const mask = aram.length - 1; // its length is a power of two / 長さは 2 の累乗
    // A voice has a few dozen samples per millisecond, and there are dozens
    // of voices. So all that changes is kept in local variables, which
    // compiled code can have in registers.
    // 1 つのボイスは 1 ミリ秒に数十サンプルを使い、ボイスも数十個ある。
    // そのため、変化する値はすべてローカル変数に入れておく。そうすれば、
    // コンパイルされたコードはそれをレジスタに置ける。
    let { at, last, before } = this;
    if (!(this.format & PCM)) {
      let { header } = this;
      let scale = 1 << (header & 15);
      let c1 = coefficients[(header >> 3) & 14];
      let c2 = coefficients[((header >> 3) & 14) + 1];
      while (from < to) {
        const byte = aram[(at >>> 1) & mask];
        // Shifted to the top and back, bit 3 becomes the sign.
        // 最上位までシフトしてから戻すと、ビット 3 が符号になる。
        const nibble = at & 1 ? (byte << 28) >> 28 : (byte << 24) >> 28;
        // 1024: half of 2048, for rounding.
        // 1024 は 2048 の半分で、丸めのために足す。
        let v = nibble * scale + ((c1 * last + c2 * before + 1024) >> 11);
        if (v > 32767) v = 32767;
        else if (v < -32768) v = -32768;
        out[from++] = v;
        before = last;
        last = v;
        const done = at++ === end;
        if ((at & 15) === 0) { // this frame is over / このフレームは終わり
          if (at === (end & ~1)) {
            // The end is in a header, where no sample can be. The chip goes
            // back to the start then, but doesn't tell the program, so it
            // has the wrong header and `last` there. And for some reason it
            // leaves out one sample if the end is a multiple of 16.
            // 終了アドレスがヘッダの中にあり、そこにはサンプルがない場合。
            // チップはこのときも開始位置に戻るが、プログラムには知らせない。
            // そのため、ヘッダと `last` がその位置に合わないままになる。また、
            // 理由はわからないが、終了アドレスが 16 の倍数だとサンプルが 1 つ
            // 抜ける。
            at = this.start + (end & 1 ? 0 : 1);
            continue;
          }
          // The next frame. Its header is read right away, even if no more
          // samples are needed for now, or if the sound is over.
          // 次のフレーム。そのヘッダは、いまはもうサンプルが必要ない場合や、音
          // が終わった場合でも、すぐに読まれる。
          header = aram[(at >>> 1) & mask];
          at += 2;
        } else if (!done) continue;
        if (done) {
          this.last = last;
          this.before = before;
          this.header = header;
          if (!this.wrap()) {
            out.fill(0, from, to);
            return;
          }
          ({ at, last, before, header } = this);
        }
        scale = 1 << (header & 15);
        c1 = coefficients[(header >> 3) & 14];
        c2 = coefficients[((header >> 3) & 14) + 1];
      }
      this.header = header;
    } else {
      const { gain } = this;
      const wide = (this.format & WIDE) !== 0;
      const shift = SHIFTS[(this.format >> 4) & 3];
      const c1 = coefficients[(this.header >> 3) & 14];
      const c2 = coefficients[((this.header >> 3) & 14) + 1];
      while (from < to) {
        const raw = wide
          ? ((aram[(2 * at) & mask] << 24) >> 16) | aram[(2 * at + 1) & mask]
          : aram[at & mask]; // (its sign is lost, unless the gain is 256)
                             // （ゲインが 256 でないと、符号は失われる）
        // What doesn't fit in 16 bits isn't limited here, but cut off. The
        // guess from the samples before works here as well, but AX leaves
        // its coefficients at 0.
        // ここでは、16 ビットに収まらない値は範囲内に抑えられず、上位が切り捨て
        // られる。以前のサンプルからの予測はこの形式でも働くが、AX は係数を 0
        // のままにしている。
        const v = ((((raw * gain) >> shift) + ((c1 * last) >> shift) + ((c2 * before) >> shift)) << 16) >> 16;
        out[from++] = v;
        before = last;
        last = v;
        if (at++ === end) {
          this.last = last;
          this.before = before;
          if (!this.wrap()) {
            out.fill(0, from, to);
            return;
          }
          ({ at, last, before } = this);
        }
      }
    }
    this.at = at;
    this.last = last;
    this.before = before;
  }

  /** Past the end: back to the start, and ask what to do.
   *  末尾を過ぎたので開始位置に戻り、どうするかを尋ねる。 */
  private wrap(): boolean {
    this.at = this.start;
    return this.onEnd();
  }

  saveState(w: StateWriter): void {
    w.array(this.coefficients);
    for (const v of [this.format, this.start, this.end, this.at, this.header, this.last, this.before, this.gain]) w.f64(v);
  }
  loadState(r: StateReader): void {
    r.array(this.coefficients);
    this.format = r.f64();
    this.start = r.f64();
    this.end = r.f64();
    this.at = r.f64();
    this.header = r.f64();
    this.last = r.f64();
    this.before = r.f64();
    this.gain = r.f64();
  }
}
