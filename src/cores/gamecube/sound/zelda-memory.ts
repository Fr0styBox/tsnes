/**
 * The DSP's own memory while the "Zelda" program (zelda.ts) runs: what is where
 * in its 4096 words of 16 bits, and the arithmetic on it.
 *
 * The DSP can't calculate with what is in RAM. Everything is copied here first,
 * by DMA. Our version keeps the same layout, because voices say with an ADDRESS
 * in here where their sound goes. It also makes mistakes the same way: a voice
 * that needs too many samples overwrites what comes after them.
 *
 * 「Zelda」プログラム（zelda.ts）が動いているときの、DSP 自身のメモリ。16
 * ビットのワードが 4096 個あり、その配置と、その上での計算をここにまとめる。
 *
 * DSP は、RAM にあるものを直接計算に使えない。すべて、まず DMA でここへコピーす
 * る。このエミュレーターでも同じ配置を守っている。ボイスが、音の送り先をこの
 * メモリのアドレスで指定するため。間違い方も同じになる。サンプルを多く必要とし
 * すぎるボイスは、その後ろにあるものを上書きしてしまう。
 */

import { type GameCubeMemory, RAM, RAM_MASK } from "../memory";

// Tables, which each game brings along: / 表。ゲームごとに用意されている:
export const TAPS = 0x000; //    weights for changing the pitch: 64 times 4 / ピッチを変えるときの重み。4 個ずつ 64 組
export const WAVES = 0x100; //   waves for simple sounds, 64 samples each / 単純な音の波形。64 サンプルずつ
export const NOISE = 0x180; //   two more, which this program makes itself / あと 2 つの波形。このプログラムが自分で作る
export const PAN = 0x200; //     128 volumes, from one side to the other / 片側からもう片側までの、128 段階の音量
export const PREDICT = 0x300; // 16 pairs of coefficients to unpack samples / サンプルを展開するための係数。16 組

/** The voice that is being played: see V in zelda-voice.ts.
 *  鳴らしているボイス。zelda-voice.ts の V を参照。 */
export const BLOCK = 0x400;

/** Samples in a frame. / 1 フレームのサンプル数。 */
export const FRAME = 80;

// Buffers for a frame. A voice's own samples:
// 1 フレーム分のバッファ。まず、ボイス自身のサンプル:
export const VOICE = 0x520; //  at the final pitch / 最終的なピッチになったもの
export const INPUT = 0x580; //  as they are stored / 保存されているとおりのもの
// Buses, to which voices are added: / ボイスを足し込むバス:
export const CENTER = 0x9a0; // both sides / 左右
export const CHORUS = 0xa00; // both sides, with a pitch that goes up and down / 左右。ピッチが上がり下がりする
export const REAR_2 = 0xc00; // a second pair for the rear / 後方用の、2 組目
export const REAR_3 = 0xc50;
export const REAR_RIGHT = 0xca0;
export const LEFT = 0xd00;
export const RIGHT = 0xd60;
export const ECHOES = 0xdc0; // four of them, 96 words apart / 4 つが 96 ワードおきに並ぶ
export const REAR_LEFT = 0xf40;
export const OPPOSITE = 0xfa0; // right only, with its sign changed / 右だけ。符号を反転する
/** For anything that is only needed for a moment.
 *  一時的にだけ必要なものを置く場所。 */
export const SCRATCH = 0xb00;

export const clamp16 = (v: number): number => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);

/**
 * A product of two fractions, as the DSP rounds it. Both have 15 bits behind the
 * point, so the result is a * b / 32768. What is exactly in the middle between
 * two numbers goes to the even one, so that sums don't drift upwards.
 *
 * `twice` is the product times two: the DSP does that by itself, and then only
 * looks at the upper 16 bits.
 *
 * 2 つの小数の積を、DSP と同じように丸める。どちらも小数部が 15 ビットなので、
 * 結果は a * b / 32768 になる。ちょうど中間の値は偶数の側に丸める。こうすると、
 * 足していっても合計が大きい側へずれていかない。
 *
 * `twice` は積を 2 倍したもの。DSP は自動的に 2 倍し、その上位 16 ビットだけを
 * 使う。
 */
export const round = (twice: number): number => (twice + (twice & 0x10000 ? 0x8000 : 0x7fff)) >> 16;

/** The same for sums of products that may not fit into 32 bits. The DSP's have
 *  40. What doesn't fit in the end is cut down to 16 bits.
 *  32 ビットに収まらないかもしれない、積の合計を丸める。DSP では 40 ビットあ
 *  る。最後に収まらない分は、16 ビットの範囲に切り詰める。 */
export function roundSum(twice: number): number {
  if (twice >= 0x7fff8000) return 32767;
  if (twice < -0x80000000) return -32768;
  return round(twice);
}

export class ZeldaMemory {
  readonly d = new Int16Array(0x1000);

  constructor(private readonly mem: GameCubeMemory) {}

  // ---- to and from RAM ---------------------------------------------------------------
  // DMA only knows addresses that are a multiple of 4. RAM has its words in our
  // order here, so the halves of each are swapped (../memory.ts).
  // RAM との転送。DMA のアドレスは 4 の倍数に限られる。ここでは RAM のワードを
  // こちらのバイト順で持っているので、上位と下位の半分が入れ替わっている
  // （../memory.ts）。

  load(at: number, to: number, count: number): void {
    const { d } = this;
    const { u16 } = this.mem;
    const from = (RAM + (at & RAM_MASK & ~3)) >> 1;
    for (let i = 0; i < count; i++) d[to + i] = u16[(from + i) ^ 1];
  }
  save(at: number, from: number, count: number): void {
    const { d } = this;
    const { u16 } = this.mem;
    const to = (RAM + (at & RAM_MASK & ~3)) >> 1;
    for (let i = 0; i < count; i++) u16[(to + i) ^ 1] = d[from + i];
  }

  /** Numbers of 32 bits have two words, the upper one first.
   *  32 ビットの数は 2 ワードで、上位が先。 */
  wide(at: number): number {
    return ((this.d[at] << 16) | (this.d[at + 1] & 0xffff)) >>> 0;
  }
  setWide(at: number, v: number): void {
    this.d[at] = v >>> 16;
    this.d[at + 1] = v;
  }

  // ---- arithmetic on buffers -------------------------------------------------------
  // バッファに対する計算

  /** Add a buffer to another one, with a volume. Nothing is limited: a sum that is
   *  too big goes around.
   *  バッファに音量を掛けて、別のバッファに足す。範囲の制限はない。大きすぎる
   *  合計は、反対側へ回り込む。 */
  add(to: number, from: number, count: number, volume: number): void {
    const { d } = this;
    for (let i = 0; i < count; i++) d[to + i] += round(2 * volume * d[from + i]);
  }

  /** A buffer times a volume. / バッファに音量を掛ける。 */
  scale(to: number, from: number, count: number, volume: number): void {
    const { d } = this;
    for (let i = 0; i < count; i++) d[to + i] = round(2 * volume * d[from + i]);
  }

  /**
   * A filter: each sample becomes a weighted sum of itself and the ones after it.
   * With the right weights, that lets only low tones through, or only high ones.
   * (A "finite impulse response" filter.) The buffer has `taps` more samples at its
   * end. There can be 2, 4 or 8 weights.
   *
   * フィルター。各サンプルを、自分とその後ろのサンプルの重み付きの和に置き換え
   * る。重みの選び方によって、低い音だけ、または高い音だけを通すことができる
   * （FIR フィルター）。バッファの末尾には、`taps` 個のサンプルが余分に必要。重
   * みの数は 2、4、8 のどれか。
   */
  filter(buffer: number, weights: number, taps: number): void {
    const { d } = this;
    for (let i = 0; i < FRAME; i++) {
      let sum = 0;
      for (let k = 0; k < taps; k++) sum = (sum + 2 * d[weights + k] * d[buffer + i + k]) | 0;
      d[buffer + i] = round(sum); // (what doesn't fit is cut off) / （収まらない分は切り捨てる）
    }
  }
}
