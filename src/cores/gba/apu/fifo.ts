/**
 * Sampled sound: channels A and B, which play recordings.
 *
 * A recording is a long row of numbers, each one saying where the loudspeaker
 * should be at that moment. A and B take signed bytes, -128 to 127, and hold each
 * of them until the next. Almost all music on the GBA comes through here: the
 * program mixes its instruments, all of them recordings, in memory, and has the
 * result played.
 *
 * == Three parts that work together ==
 *
 *   a timer  (0 or 1) overflows once for each sample. This sets the speed.
 *   a buffer of 32 bytes, here, from which each overflow takes the next sample.
 *   DMA      (channel 1 or 2) fills the buffer: when it is half empty, it is told
 *            to copy another 16 bytes. The program only has to say where in memory
 *            the sound begins.
 *
 * The buffer is needed because DMA can't always come at once, and a sample that is
 * late can be heard. It is a queue: first in, first out, hence "FIFO". It is filled
 * four bytes at a time, and the word at its front moves to a place of its own, from
 * where its bytes are played, the lowest one first.
 *
 * If nothing new comes, the last sample stays. That is silence, too: a loudspeaker
 * only makes a sound when it moves.
 *
 * サンプリング音声。録音を再生するチャンネル A と B。
 *
 * 録音とは、数を長く並べたもの。1 つ 1 つが、その瞬間にスピーカーがあるべき位置を
 * 表す。A と B は符号付きのバイト（-128〜127）を受け取り、次の値が来るまで保つ。
 * GBA の音楽はほとんどがここを通る。プログラムが、録音された楽器の音をメモリ上で
 * 混ぜ合わせ、その結果を再生させる。
 *
 * == 力を合わせる 3 つの部品 ==
 *
 *   タイマー  0 か 1。サンプル 1 つごとに 1 回オーバーフローする。これで速さが
 *             決まる。
 *   バッファ  ここにある 32 バイト。オーバーフローのたびに、次のサンプルが 1 つ
 *             取り出される。
 *   DMA       チャンネル 1 か 2。バッファを満たす。半分空くと、もう 16 バイト
 *             コピーするように合図が届く。プログラムは、音がメモリのどこから
 *             始まるかを教えるだけでよい。
 *
 * バッファが必要なのは、DMA がいつもすぐに来られるとは限らず、遅れたサンプルは耳に
 * 聞こえるから。先に入れたものが先に出る列（First In, First Out）なので「FIFO」と
 * 呼ぶ。入れるときは 4 バイトずつ。先頭のワードは専用の場所に移り、そこから 1 バイト
 * ずつ、下位から順に再生される。
 *
 * 新しいものが来なければ、最後のサンプルがそのまま残る。それも無音になる。
 * スピーカーは、動いたときにしか音を出さないため。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

const WORDS = 8;

export class Fifo {
  private readonly queue = new Uint32Array(WORDS);
  private first = 0;
  private count = 0;
  /** The lower half of a word, until the upper one has come.
   *  ワードの下位半分。上位半分が来るまで取っておく。 */
  private half = 0;
  /** The word that is being played, and how many of its bytes are left.
   *  再生中のワードと、その残りのバイト数。 */
  private playing = 0;
  private left = 0;
  /** The sample that can be heard now. / 今聞こえているサンプル。 */
  sample = 0;

  /** 16 of the 32 bits: the lower half first, then the upper. The word joins the
   *  queue when its upper half comes. (An assumption: DMA and all known programs
   *  write both.)
   *  32 ビットのうちの 16 ビット。下位が先、上位が後。上位半分が来たときに、ワード
   *  が列に加わる。（推定。DMA も、知られているプログラムも、必ず両方を書く） */
  write(upper: boolean, value: number, mask: number): void {
    if (!upper) {
      this.half = (this.half & ~mask) | (value & mask);
      return;
    }
    this.queue[(this.first + this.count) % WORDS] = this.half | (value << 16);
    // The chip only knows where the queue begins and where it ends. If it is
    // completely full, that is the same place, just as if it were empty. So there
    // is really only room for seven words.
    // (Test ROM: alyosha's fifo_dma/fifo_5.)
    // チップが知っているのは、列の始まりと終わりの位置だけ。完全に満杯になると、
    // その 2 つが同じ場所になり、空のときと区別できない。つまり、実際に入るのは 7
    // ワードまで。（テスト ROM: alyosha の fifo_dma/fifo_5）
    this.count = (this.count + 1) % WORDS;
  }

  /** The timer has overflowed: the next sample. Returns whether there is room for
   *  16 more bytes.
   *  タイマーがオーバーフローした。次のサンプルへ進む。あと 16 バイト入る空きが
   *  あるかどうかを返す。 */
  next(): boolean {
    const hungry = this.count < WORDS / 2;
    if (this.left === 0 && this.count > 0) {
      this.playing = this.queue[this.first];
      this.left = 4;
      this.first = (this.first + 1) % WORDS;
      this.count--;
    }
    if (this.left > 0) {
      this.sample = (this.playing << 24) >> 24;
      this.playing >>>= 8;
      this.left--;
    }
    return hungry;
  }

  clear(): void {
    this.first = this.count = this.half = 0;
    this.playing = this.left = this.sample = 0;
  }

  saveState(w: StateWriter): void {
    for (const word of this.queue) w.u32(word);
    w.u8(this.first);
    w.u8(this.count);
    w.u16(this.half);
    w.u32(this.playing);
    w.u8(this.left);
    w.i32(this.sample);
  }

  loadState(r: StateReader): void {
    for (let i = 0; i < WORDS; i++) this.queue[i] = r.u32();
    this.first = r.u8();
    this.count = r.u8();
    this.half = r.u16();
    this.playing = r.u32();
    this.left = r.u8();
    this.sample = r.i32();
  }
}
