/**
 * The Audio Interface: plays 16-bit stereo samples from RDRAM.
 *
 * There is no sound chip with voices and envelopes. A game mixes everything
 * itself, on the RSP, and hands over finished pieces of a fraction of a frame
 * each. The AI takes two at a time: one that is playing and one that is next,
 * so there is no gap as long as the game delivers in time. Whenever a piece
 * begins to play, an interrupt says that there is room for another.
 *
 * Here a piece is taken out of RDRAM as soon as it is queued. What comes out,
 * `samples`, is a continuous stream: where a game sends nothing, silence.
 * The page depends on that, because it lets the sound set the pace.
 *
 * オーディオインターフェース（AI: Audio Interface）。RDRAM にある 16
 * ビットステレオのサンプルを再生する。
 *
 * ボイスやエンベロープを持つ音源チップはない。ゲームが RSP を使って自分ですべて
 * をミックスし、できあがった音を、1 フレームに満たない長さのブロックに分けて
 * 渡す。AI が受け取れるのは、再生中のものと次に再生するものの 2 つまで。ゲーム
 * が遅れずに渡していれば、音は途切れない。ブロックの再生が始まるたびに割り込み
 * が起き、次の 1 つを受け取れるようになったことを知らせる。
 *
 * ここでは、渡された音をキューに入れた時点で RDRAM から取り出す。出力の
 * `samples` は途切れのない流れで、ゲームが何も送っていない間は無音になる。
 * ウェブページ側は音に合わせて全体の速さを決めているので、途切れないことが前提
 * になっている。
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { type N64Memory, RDRAM_MASK } from "./memory";
import type { TvStandard } from "./rom";

const CPU_HZ = 93750000;

export class AudioInterface {
  private address = 0;
  private enabled = 0;
  private rate = 0;
  /** Bytes of the piece that is playing and of the next one.
   *  再生中のブロックと、次のブロックのバイト数。 */
  private readonly lengths: number[] = [];
  /** When the current one began and will end, in CPU cycles.
   *  再生中のブロックが始まった時刻と終わる時刻。単位は CPU サイクル。 */
  private begun = 0;
  private ends = 0;

  /** Left, right, left, right... and how many of them there are.
   *  左、右、左、右…の順に並んだサンプルと、その個数。 */
  readonly samples = new Float32Array(0x20000);
  count = 0;
  /** The cycle up to which `samples` is complete.
   *  `samples` がどのサイクルの分までそろっているか。 */
  private filled = 0;

  constructor(
    private readonly mem: N64Memory,
    private readonly tv: TvStandard,
    private readonly interrupt: () => void,
  ) {}

  /**
   * The sample rate the game has chosen. It can't be exact, as it is a
   * whole-number division of the video clock.
   *
   * ゲームが選んだサンプリング周波数。映像用のクロックを整数で割って作るので、
   * ぴったりの値にはならない。
   */
  get hz(): number {
    // Before the game has set anything, or if it is absurd: about 48 kHz.
    // ゲームがまだ何も設定していないときや、ありえない値のときは、約 48 kHz に
    // する。
    return this.tv.clock / (this.rate < 100 ? 1014 : this.rate + 1);
  }

  /** The cycle at which something happens here next.
   *  ここで次に何かが起きるサイクル。 */
  get nextEvent(): number {
    return this.lengths.length ? this.ends : Infinity;
  }

  read(reg: number, now: number): number {
    if (reg === 3) { // AI_STATUS
      const full = this.lengths.length > 1 ? 1 : 0;
      const busy = this.lengths.length > 0 ? 1 : 0;
      return ((full << 31) | (busy << 30) | (this.enabled << 25) | 0x01100000 | full) >>> 0;
    }
    // All others read as the length register: bytes still to be played of the
    // current piece. Games use it to keep just enough queued.
    // ほかはどれを読んでも長さレジスタの値になる。再生中のブロックの残りバイト
    // 数で、ゲームはこれを見て、必要な分だけがキューにたまっているようにする。
    if (this.lengths.length === 0) return 0;
    const played = 4 * Math.floor(((now - this.begun) * this.hz) / CPU_HZ);
    return Math.max(0, this.lengths[0] - played) & ~7;
  }

  write(reg: number, v: number, now: number): void {
    switch (reg) {
      case 0: this.address = v & 0xfffff8; return;
      case 1: this.queue(v & 0x3fff8, now); return;
      case 2: this.enabled = v & 1; return;
      case 4: this.rate = v & 0x3fff; return;
    }
  }

  private queue(length: number, now: number): void {
    const { lengths, mem, samples } = this;
    if (length === 0 || lengths.length === 2) return;
    const start = lengths.length ? this.ends : now;
    this.silence(start);
    for (let at = this.address; at < this.address + length && this.count < samples.length; at += 4) {
      const pair = mem.i32[(at & RDRAM_MASK) >> 2]; // left in the high half / 左は上位半分にある
      samples[this.count++] = (pair >> 16) / 32768;
      samples[this.count++] = ((pair << 16) >> 16) / 32768;
    }
    this.filled = start + this.duration(length);
    lengths.push(length);
    if (lengths.length === 1) this.begin(now);
  }

  /** The first in the queue starts playing. / キューの先頭の再生が始まる。 */
  private begin(now: number): void {
    this.begun = now;
    this.ends = now + this.duration(this.lengths[0]);
    this.interrupt();
  }

  /** Call this at nextEvent. / nextEvent の時刻に呼ぶ。 */
  finish(): void {
    this.lengths.shift();
    // The next one starts where this one ended, not where we noticed, or the
    // sample rate would drift.
    // 次のブロックは、前のブロックが終わった時刻から始める。終わったことに気づ
    // いた時刻から始めると、サンプリング周波数がずれていく。
    if (this.lengths.length) this.begin(this.ends);
  }

  /** How long a piece plays, in CPU cycles.
   *  ブロック 1 つの再生にかかる時間。単位は CPU サイクル。 */
  private duration(length: number): number {
    return Math.max(1, Math.round(((length >>> 2) * CPU_HZ) / this.hz));
  }

  /** Nothing was playing up to now. / 今まで何も再生されていなかった分を無音で埋める。 */
  silence(now: number): void {
    const { samples } = this;
    const n = Math.floor(((now - this.filled) * this.hz) / CPU_HZ);
    if (n <= 0) return;
    const end = Math.min(this.count + 2 * n, samples.length);
    samples.fill(0, this.count, end);
    this.count = end;
    this.filled += (n * CPU_HZ) / this.hz;
  }

  /** The reset button, or IPL when the console is switched on.
   *  リセットボタンが押されたとき。または、本体の電源を入れたときの IPL。 */
  reset(): void {
    this.lengths.length = 0;
    this.address = this.enabled = 0;
  }

  saveState(w: StateWriter): void {
    w.u32(this.address);
    w.u32(this.enabled);
    w.u32(this.rate);
    w.u8(this.lengths.length);
    for (const l of this.lengths) w.u32(l);
    w.f64(this.begun);
    w.f64(this.ends);
  }

  loadState(r: StateReader): void {
    this.address = r.u32();
    this.enabled = r.u32();
    this.rate = r.u32();
    const n = r.u8();
    this.lengths.length = 0;
    for (let i = 0; i < n; i++) this.lengths.push(r.u32());
    this.begun = r.f64();
    this.ends = r.f64();
  }

  /** Begin the stream here. After loading a state: what is in the queue has
   *  been heard before.
   *  サンプルの流れをここから始める。ステートを読み込んだ後に使う。キューに
   *  残っている分は、すでに一度再生されているため。 */
  restart(now: number): void {
    this.count = 0;
    this.filled = now;
  }
}
