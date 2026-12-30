/**
 * The cartridge prefetch buffer.
 *
 * Cartridges are slow: 3 to 9 cycles for 16 bits, where internal memory takes
 * one. But a program that runs from there doesn't need the cartridge all the
 * time. While it multiplies, or loads something from internal memory, the
 * cartridge would be idle. If bit 14 of WAITCNT is set, the GBA uses that time
 * to read ahead: it assumes that the program will go on with the next
 * instructions, and collects up to eight units of 16 bits. When the CPU then
 * asks for one of them, it is there in one cycle.
 *
 * It helps a lot, and practically every game switches it on.
 *
 * == What happens to it ==
 *
 *  - The program jumps: what was collected is worthless. It starts again behind
 *    the new address. Only a unit that needs just one more cycle is still
 *    finished first.
 *  - The program, or a DMA, reads *data* from the cartridge: there is only one
 *    set of lines to it, so the reading ahead is broken off, and the buffer is
 *    lost.
 *  - The buffer is full: it pauses, and doesn't go on until the program has
 *    used up everything and asks for more. By then the cartridge has forgotten
 *    where it was, so the next access is a slow one.
 *  - It reaches the end of a block of 128 KB: the cartridge can't count beyond
 *    it (cart/cart.ts), and has to be told the address. So this takes as long as
 *    a first access. When the CPU gets there, it does the same, and doesn't look
 *    into the buffer.
 *
 * (Test ROMs: alyosha's prefetcher/.)
 *
 * Like the timers, this isn't simulated cycle by cycle. We know when the unit
 * that is being read will be complete (`arrives`), and catch up when somebody
 * asks.
 *
 * カートリッジのプリフェッチバッファ。
 *
 * カートリッジは遅い。内蔵メモリなら 1 サイクルのところ、16 ビットに 3〜9
 * サイクルかかる。しかし、そこから実行されるプログラムも、常にカートリッジを
 * 使っているわけではない。乗算をしている間や、内蔵メモリから何かを読んでいる
 * 間は、カートリッジが空いている。WAITCNT のビット 14 が立っていると、GBA
 * はこの時間に先読みをする。プログラムがそのまま次の命令へ進むと見込んで、16
 * ビットの単位を 8 個まで集めておく。その後 CPU がその 1 つを求めれば、1
 * サイクルで渡せる。
 *
 * 効果は大きく、ほぼすべてのゲームがオンにしている。
 *
 * == バッファに起きること ==
 *
 *  - プログラムがジャンプする: 集めたものは無駄になり、新しいアドレスの
 *    次からやり直す。ただし、あと 1 サイクルで終わる単位だけは、先に
 *    読み終える。
 *  - プログラムか DMA が、カートリッジから *データ* を読む: カートリッジへの
 *    線は 1 組しかないので、先読みは打ち切られ、バッファの中身は失われる。
 *  - バッファが一杯になる: 休止し、プログラムがすべて使い切って次を求めるまで
 *    再開しない。そのころにはカートリッジが読んでいた位置を忘れているので、次の
 *    アクセスは遅い方になる。
 *  - 128 KB のブロックの終わりに達する: カートリッジはそれより先を数えられない
 *    （cart/cart.ts）ので、アドレスを送り直す必要がある。そのため、最初の
 *    アクセスと同じだけかかる。CPU もここに来ると同じことをして、バッファは
 *    見ない。
 *
 * （テスト ROM: alyosha の prefetcher/）
 *
 * タイマーと同じく、1 サイクルずつは動かさない。読んでいる途中の単位がいつ
 * 届くか（`arrives`）はわかっているので、必要になったときに追いつけばよい。
 */

import type { StateReader, StateWriter } from "../shared/serialize";

const CAPACITY = 8;
/** At multiples of this, the cartridge has to be told the address again.
 *  この倍数のアドレスでは、カートリッジにアドレスを送り直す必要がある。 */
const BLOCK = 0x20000;

export class Prefetch {
  /** Bit 14 of WAITCNT. / WAITCNT のビット 14。 */
  enabled = false;
  /** Is there anything in the buffer, or on its way?
   *  バッファに何かが入っているか、読んでいる途中か。 */
  private active = false;
  /** Address of the first unit in the buffer: what the CPU asks for next, if it
   *  doesn't jump.
   *  バッファの先頭の単位のアドレス。CPU は、ジャンプしなければ次にこれを
   *  求める。 */
  private head = 0;
  /** Units in the buffer. / バッファに入っている単位の数。 */
  private count = 0;
  /** When the next one is complete. Infinity: it is pausing.
   *  次の単位が届く時刻。Infinity は休止中。 */
  private arrives = 0;
  /** The CPU has fetched one instruction after the other since it jumped,
   *  without a pause. So there was no time to read ahead: in truth, it has done
   *  all the reading itself. That makes a difference for the next jump.
   *  CPU がジャンプしてからずっと、間を空けずに命令を読み続けている。
   *  先読みをする時間はなかったので、実際には CPU がすべて自分で
   *  読んだことになる。これが次のジャンプで違いを生む。 */
  private inStep = false;
  /** What an access costs in this part of the cartridge: the first, and those
   *  in sequence.
   *  カートリッジのこの領域での、1 回のアクセスにかかる時間。最初のものと、
   *  連続したもの。 */
  private first = 0;
  private following = 0;

  /**
   * The CPU wants an instruction from the cartridge, at the time `now`: how many
   * cycles does it take? `units` is 1 for Thumb and 2 for ARM; `direct` is
   * what it would take without the buffer; `begins` says that the CPU doesn't
   * continue a sequence, for example because it jumps.
   *
   * CPU が時刻 `now` に、カートリッジの命令を求めている。何サイクルかかるか。
   * `units` は、Thumb なら 1、ARM なら 2。`direct` は、バッファがない
   * 場合にかかる時間。`begins` は、ジャンプなどのために、CPU のアクセスが前から
   * 連続していないことを表す。
   */
  fetch(address: number, units: number, now: number, direct: number, first: number, following: number, begins: boolean): number {
    this.catchUp(now);
    // A jump to exactly the unit that we are beginning with in this cycle. The
    // CPU asks for it as after any jump, and waits for as long. If we were ahead,
    // we go on reading meanwhile. (Test ROMs: prefetcher_branch_thumb_2 to _4.)
    // ちょうどこのサイクルに読み始める単位へのジャンプ。CPU はほかのジャンプと
    // 同じように要求し、同じだけ待つ。こちらが先を読んでいた場合は、その間も
    // 読み続ける。（テスト ROM: prefetcher_branch_thumb_2〜_4）
    const together = begins && this.count === 0 && this.arrives === now + this.following;
    if (!this.active || address !== this.head || address % BLOCK === 0 || (together && this.inStep)) {
      // Not what we had expected: a jump. Start again behind it.
      // 予想と違うのでジャンプ。その次からやり直す。
      const wait = this.stop(now);
      this.active = true;
      this.first = first;
      this.following = following;
      this.head = address + 2 * units;
      this.count = 0;
      this.arrives = now + wait + direct;
      this.inStep = true;
      this.readOn();
      return wait + direct;
    }

    this.head += 2 * units;
    if (this.count >= units) {
      this.inStep = false;
      this.count -= units;
      return 1;
    }

    // It isn't complete yet. Wait for what is missing.
    // まだ届いていない。足りない分を待つ。
    const missing = units - this.count;
    if (this.arrives === Infinity) {
      // We were pausing, and now the buffer is empty. The CPU has to begin.
      // 休止しているうちにバッファが空になった。CPU の方から読み始める。
      this.arrives = now + this.first;
      this.inStep = true;
    } else if (this.count > 0 || this.arrives !== now + this.following) {
      this.inStep = false;
    }
    this.count = 0;
    const complete = this.arrives + (missing - 1) * this.following;
    this.arrives = complete;
    this.readOn();
    return together ? direct : complete - now;
  }

  /**
   * Somebody needs the cartridge for something else. If the current unit would
   * be complete with the next cycle, that cycle is waited for.
   *
   * 誰かが別の用でカートリッジを必要としている。読んでいる途中の単位が次の
   * サイクルで終わるなら、それだけは待つ。
   */
  stop(now: number): number {
    if (!this.active) return 0;
    this.catchUp(now);
    this.active = false;
    return this.arrives - now === 1 ? 1 : 0;
  }

  /** Collect what has arrived up to now. / 今までに届いたものを数える。 */
  private catchUp(now: number): void {
    while (this.active && this.arrives <= now) {
      this.count++;
      if (this.count === CAPACITY) this.arrives = Infinity;
      else this.readOn();
    }
  }

  /** A unit has just arrived: begin with the one behind it.
   *  1 つ届いたので、その次を読み始める。 */
  private readOn(): void {
    const next = this.head + 2 * this.count;
    this.arrives += next % BLOCK === 0 ? this.first : this.following;
  }

  /**
   * For waiting.ts: write down everything on which the next fetch depends, as
   * seen from the moment `now`. Returns the position behind it.
   *
   * waiting.ts 用。次の命令の読み込みを決めるものを、時刻 `now` から見た形で
   * すべて書き出す。戻り値は、その次の位置。
   */
  describe(into: Float64Array, i: number, now: number): number {
    // If nobody has asked for a while, more has arrived than we have counted.
    // しばらく誰も求めていなければ、数えたよりも多く届いている。
    this.catchUp(now);
    into[i++] = this.active ? 1 : 0;
    into[i++] = this.active ? this.head : 0;
    into[i++] = this.active ? this.count : 0;
    into[i++] = this.active ? this.arrives - now : 0;
    into[i++] = this.active && this.inStep ? 1 : 0;
    into[i++] = this.active ? this.first : 0;
    into[i++] = this.active ? this.following : 0;
    return i;
  }

  /** The same goes on for this many cycles. (waiting.ts)
   *  同じことが、このサイクル数だけ続く。（waiting.ts） */
  repeat(cycles: number): void {
    if (this.active) this.arrives += cycles;
  }

  saveState(w: StateWriter): void {
    w.bool(this.enabled);
    w.bool(this.active);
    w.u32(this.head);
    w.u8(this.count);
    w.f64(this.arrives);
    w.bool(this.inStep);
    w.u8(this.first);
    w.u8(this.following);
  }

  loadState(r: StateReader): void {
    this.enabled = r.bool();
    this.active = r.bool();
    this.head = r.u32();
    this.count = r.u8();
    this.arrives = r.f64();
    this.inStep = r.bool();
    this.first = r.u8();
    this.following = r.u8();
  }
}
