/**
 * A ring buffer of sound between two threads: the emulator writes, the audio
 * thread (public/audio-worklet.js) reads.
 *
 * Sound is in stereo and comes in pairs, one sample for the left speaker and
 * one for the right. All positions and counts are in pairs, so left and right
 * can't get swapped, whatever is dropped.
 *
 * It lives in a SharedArrayBuffer, memory that several threads have at the
 * same time. The writer can be the page, or a worker that was handed the
 * same buffer; then sound gets from the emulator to the speaker without the
 * page having to do anything, however busy it is.
 *
 * Four 32-bit numbers, then the pairs:
 *
 *   0  where the reader is      only the reader changes it
 *   1  where the writer is      only the writer changes it
 *   2  gaps                     times the reader found nothing to play
 *   3  flushed                  set by flush(): this gap is intended, and the
 *                               reader lets some sound collect before going on
 *
 * One reader and one writer, each with a position of its own, is what makes
 * this safe without locks. An audio thread must never wait for a lock: it has
 * to deliver 128 pairs every 2.7 ms.
 *
 * 2 つのスレッドの間で音を受け渡すリングバッファ。エミュレーターが書き込み、
 * オーディオスレッド（public/audio-worklet.js）が読み出す。
 *
 * 音はステレオで、左スピーカー用と右スピーカー用のサンプルが 1 つずつの組に
 * なっている。位置も個数もすべて組単位で数えるので、どこかでデータを捨てても
 * 左右が入れ替わることはない。
 *
 * 置き場所は SharedArrayBuffer、つまり複数のスレッドから同時に見えるメモリ。
 * 書き込む側は、ページでも、同じバッファを渡されたワーカーでもよい。ワーカーの
 * 場合、音はページを通らずにエミュレーターからスピーカーまで届くので、ページが
 * どれだけ忙しくても影響を受けない。
 *
 * 先頭に 32 ビットの数が 4 つあり、その後にサンプルの組が続く。
 *
 *   0  読み出し位置            変更するのは読む側だけ
 *   1  書き込み位置            変更するのは書く側だけ
 *   2  gaps（音切れ）          読む側に再生するものがなかった回数
 *   3  flushed（破棄済み）     flush() が立てる。この音切れは意図したもので、
 *                              読む側は音が少したまるのを待ってから再開する
 *
 * 読む側と書く側が 1 つずつで、それぞれが自分の位置だけを変更する。だからロック
 * なしでも安全に動く。オーディオスレッドは 128 組を 2.7 ms ごとに渡さなければ
 * ならず、ロックを待つことは許されない。
 */

const READ = 0;
const WRITE = 1;
const GAPS = 2;
const FLUSHED = 3;
const HEADER_BYTES = 16;

export class AudioRing {
  private readonly at: Int32Array;
  private readonly samples: Float32Array;
  /** Pairs there is room for. / 入る組の数。 */
  private readonly size: number;

  constructor(readonly buffer: SharedArrayBuffer) {
    this.at = new Int32Array(buffer, 0, 4);
    this.samples = new Float32Array(buffer, HEADER_BYTES);
    this.size = this.samples.length / 2;
  }

  static withRoomFor(pairs: number): AudioRing {
    return new AudioRing(new SharedArrayBuffer(HEADER_BYTES + pairs * 8));
  }

  /** Queue the first n pairs. What doesn't fit is dropped.
   *  先頭の n 組をキューに入れる。入りきらない分は捨てる。 */
  push(from: Float32Array, n: number): void {
    const { at, samples, size } = this;
    let w = Atomics.load(at, WRITE);
    // One slot always stays free, so that equal positions mean "empty".
    // 常に 1 つ空けておく。こうすると、2 つの位置が等しいときは必ず「空」を意味
    // する。
    const free = (Atomics.load(at, READ) - w - 1 + size) % size;
    const count = Math.min(n, free);
    for (let i = 0; i < count; i++) {
      samples[2 * w] = from[2 * i];
      samples[2 * w + 1] = from[2 * i + 1];
      w = (w + 1) % size;
    }
    // Publish the new position only after the samples are in place. Atomics
    // guarantees that the other thread sees them in that order; with plain
    // writes, compiler and processor would be free to swap the two.
    // 新しい位置を公開するのは、サンプルを書き終えてから。Atomics を使えば、
    // もう一方のスレッドからも必ずこの順序で見える。普通の書き込みでは、
    // コンパイラやプロセッサが 2 つの順序を入れ替えることがある。
    Atomics.store(at, WRITE, w);
  }

  /** Pairs waiting to be played. / 再生を待っている組の数。 */
  get waiting(): number {
    const { at, size } = this;
    return (Atomics.load(at, WRITE) - Atomics.load(at, READ) + size) % size;
  }

  /** Times the sound broke off because nothing was waiting.
   *  待っているサンプルがなくなり、音が途切れた回数。 */
  get gaps(): number {
    return Atomics.load(this.at, GAPS);
  }

  /** Throw away what is waiting. (Moves the reader's position, against the
   *  rule above. At worst a few old samples still get played.)
   *  待っている音を捨てる。（上の規則に反して、読み出し位置をここで動かして
   *  いる。最悪でも、古いサンプルが少し再生されるだけで済む。） */
  flush(): void {
    Atomics.store(this.at, FLUSHED, 1);
    Atomics.store(this.at, READ, Atomics.load(this.at, WRITE));
  }
}
