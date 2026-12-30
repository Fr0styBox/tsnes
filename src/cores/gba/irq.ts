/**
 * The interrupt controller.
 *
 * An interrupt pulls the CPU out of whatever it is doing and into a handler,
 * because something can't wait: the picture is finished, a timer ran over, a
 * DMA is done. The CPU has a single wire for this. The controller collects the
 * wishes of 14 sources and decides whether the wire is active, with three
 * registers:
 *
 *   IF   which sources have asked. A program confirms having seen one by
 *        writing a 1 to its bit, which *clears* it. That sounds backwards, but
 *        this way a handler can clear "its" bit with a single write, without
 *        disturbing one that arrives in the same moment.
 *   IE   which sources the program is interested in
 *   IME  bit 0 switches all of them on or off
 *
 * The CPU can also refuse, with a flag in its status register, and it does so
 * by itself while a handler runs.
 *
 * == Halt ==
 *
 * A program with nothing left to do until the next picture halts the CPU,
 * which saves batteries. (HALTCNT, usually by way of the BIOS.) It wakes up as
 * soon as a source from IE has asked. IME and the CPU's flag don't matter for
 * that: a program can sleep until something happens without having a handler.
 *
 * == The delay ==
 *
 * The CPU doesn't notice at once. The request passes through a few flip-flops
 * on its way, each of which hands it on once per cycle. We keep what is in them
 * as the bits of one number, `history`. And they stand still while the CPU
 * does, because it is halted, or waits for a DMA to give back the bus. That has
 * a visible effect: an interrupt that arrives in that time is served one or two
 * instructions after it, not immediately. (Test ROMs: alyosha's irq/halt_pc and
 * Interactions/.)
 *
 * 割り込みコントローラー。
 *
 * 割り込みは、CPU がしていることを中断させ、ハンドラへ移らせる。画面を
 * 描き終えた、タイマーがあふれた、DMA が終わったなど、待てない
 * 用事ができたときに使う。CPU 側には、このための線が 1 本しかない。
 * コントローラーは 14 の要求元をまとめ、線を有効にするかどうかを 3 つの
 * レジスタで決める。
 *
 *   IF   どの要求元が要求したか。プログラムは、確認したビットに 1 を書いて知らせ
 *        る。すると、そのビットは *消える*。逆のように見えるが、これなら 1 回の
 *        書き込みで自分の担当のビットだけを消せる。同じ瞬間に届いた別の要求には
 *        影響しない。
 *   IE   プログラムが受け取りたい要求元
 *   IME  ビット 0 で、全体をオンまたはオフにする
 *
 * CPU の側でも、ステータスレジスタのフラグで断ることができる。ハンドラの
 * 実行中は、自動的にそうなる。
 *
 * == Halt ==
 *
 * 次の画面まですることがなくなったプログラムは、CPU を止めて電池を節約する
 * （HALTCNT。普通は BIOS を通して使う）。IE で選んだ要求元のどれかが
 * 要求すると、すぐに目を覚ます。このとき、IME と CPU のフラグは関係ない。
 * そのため、ハンドラを用意しなくても、何かが起きるまで眠ることができる。
 *
 * == 遅れ ==
 *
 * CPU はすぐには気づかない。要求は途中でいくつかのフリップフロップを通り、1
 * サイクルに 1 つずつ先へ進む。その中身を、`history` という 1 つの数の
 * ビットとして持つ。CPU が止まっている間（Halt 中や、DMA がバスを返すのを待つ
 * 間）は、フリップフロップも止まる。これは外から見える違いになる。その間に
 * 届いた割り込みは、直後ではなく、1〜2 命令あとに処理される。（テスト ROM:
 * alyosha の irq/halt_pc と Interactions/）
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import type { Timeline } from "./events";

/** Bit numbers in IE and IF. / IE と IF でのビット番号。 */
export const enum Irq {
  VBlank = 0,
  HBlank = 1,
  /** The line chosen in DISPSTAT has been reached.
   *  DISPSTAT で選んだ走査線に達した。 */
  Line = 2,
  /** The first of four: timer n is 3 + n.
   *  4 つのうちの最初。タイマー n は 3 + n。 */
  Timer = 3,
  Serial = 7,
  /** The first of four: DMA channel n is 8 + n.
   *  4 つのうちの最初。DMA チャンネル n は 8 + n。 */
  Dma = 8,
  Keypad = 12,
  /** A chip in the cartridge. The clock in some games can use it.
   *  カートリッジ内のチップ。一部のゲームの時計が使うことがある。 */
  Cartridge = 13,
}

/** How many cycles after a request the CPU's wire becomes active.
 *  要求から、CPU の線が有効になるまでのサイクル数。 */
const DELAY = 3;

/** The CPU still finishes an access before it stops.
 *  CPU は、止まる前にアクセスをもう 1 つ終わらせる。 */
const FALL_ASLEEP = 1;
/** It goes on this many cycles after the request, but sleeps for at least so
 *  many. (Test ROMs: hw-test's haltcnt, alyosha's irq/halt_pc.)
 *  要求からこのサイクル数だけ後に再開する。ただし、眠る時間には下限がある。
 *  （テスト ROM: hw-test の haltcnt、alyosha の irq/halt_pc） */
const WAKE_UP = 4;
const SHORTEST_SLEEP = 2;

export class Interrupts {
  /** IE. */
  private enabled = 0;
  /** IF. */
  private requested = 0;
  /** What was asked for last, and when. / 最後に要求されたものと、その時刻。 */
  private latest = 0;
  private latestAt = -1;
  /** IME. */
  private master = 0;

  /** The CPU is asleep. / CPU が眠っている。 */
  halted = false;
  private haltedAt = 0;
  /** When a source asked that the program is interested in, if none had before.
   *  プログラムが受け取りたい要求元が、最初に要求した時刻。 */
  private pendingSince = 0;

  /** Is there anything on its way to the CPU, or there already? While this is
   *  false, which is most of the time, nothing else has to be looked at.
   *  CPU に向かっている要求、またはすでに届いた要求があるか。ほとんどの
   *  時間は false で、その間はほかに何も調べなくてよい。 */
  active = false;
  /** What the wire was in the last 32 cycles, the latest in bit 0.
   *  過去 32 サイクルの線の状態。ビット 0 が最新。 */
  private history = 0;
  /** Up to when `history` goes. / `history` がどの時刻までのものか。 */
  private recorded = 0;
  /** The CPU stands still. / CPU が止まっている。 */
  private frozen = false;
  /** Since when the wire has been active, if that happened during a DMA.
   *  DMA 中に線が有効になった場合の、その時刻。 */
  private risen = Infinity;

  constructor(private readonly time: Timeline) {}

  /** Somebody wants the CPU's attention. / 誰かが CPU を呼んでいる。 */
  request(source: number): void {
    this.record();
    const before = this.pending;
    const { now } = this.time;
    if (now !== this.latestAt) this.latest = 0;
    this.latest |= (1 << source) & ~this.requested;
    this.latestAt = now;
    this.requested |= 1 << source;
    this.update(before);
  }

  // ---- halt / 停止 -----------------------------------------------------------------

  halt(): void {
    this.halted = true;
    this.haltedAt = this.time.now + FALL_ASLEEP;
    this.freeze();
  }

  /** There is a reason to wake up. When does the CPU go on?
   *  起きる理由ができた。CPU はいつ再開するか。 */
  get wakeUpTime(): number {
    return Math.max(this.pendingSince + WAKE_UP, this.haltedAt + SHORTEST_SLEEP);
  }

  wakeUp(): void {
    this.halted = false;
    this.thaw();
    this.time.latest = 1; // sleeping isn't an access / 眠っている時間はアクセスに数えない
  }

  // ---- the wire / CPU への線 -------------------------------------------------------

  /** Is a source asking that the program is interested in?
   *  プログラムが受け取りたい要求元のどれかが、要求しているか。 */
  get pending(): boolean {
    return (this.enabled & this.requested) !== 0;
  }

  /**
   * What the CPU finds when it looks at its wire, before an instruction.
   *
   * The last flip-flop belongs to the CPU, and gets its clock from it. But the
   * way in which memory makes the CPU wait is to hold up exactly this clock. So
   * if the last access took several cycles, what counts is how things were when
   * it began, and an interrupt that came later has to wait for another
   * instruction. (Test ROMs: alyosha's irq/IRQ_sub_2_slow, ppu/start_up_vbl_irq
   * and Interactions/Internal_Cycle_DMA_IRQ*.)
   *
   * CPU が命令の前に線を見たとき、そこにあるもの。
   *
   * 最後のフリップフロップは CPU の中にあり、CPU のクロックで動く。ところが、
   * メモリが CPU を待たせる方法は、まさにこのクロックを止めておくことである。
   * そのため、直前のアクセスに何サイクルもかかった場合は、それが始まったときの
   * 状態で決まる。その後に来た割り込みは、もう 1 命令待つことになる。（テスト
   * ROM: alyosha の irq/IRQ_sub_2_slow、ppu/start_up_vbl_irq、
   * Interactions/Internal_Cycle_DMA_IRQ*）
   */
  arrived(): boolean {
    this.record();
    const arrived = ((this.history >>> (DELAY - 2 + this.time.latest)) & 1) !== 0;
    // Nothing coming in and nothing under way?
    // 新しい要求も、途中の要求もないか。
    if (this.history === 0 && !this.wire) this.active = false;
    return arrived;
  }

  /** The CPU stands still from here on, and the flip-flops with it.
   *  ここから CPU が止まる。フリップフロップも一緒に止まる。 */
  freeze(): void {
    this.record();
    this.frozen = true;
    this.risen = this.wire ? -Infinity : Infinity;
  }

  thaw(): void {
    this.frozen = false;
    this.recorded = this.time.now;
  }

  /**
   * The exception: if the CPU was busy with itself when the DMA began, say
   * with a multiplication, it doesn't need the bus and carries on until it
   * does. The DMA has been dealt with in one go by then, so these cycles are
   * made up for afterwards, one by one. `when` is the time of such a cycle.
   * (Waking up from a halt has a cycle like that, too.)
   *
   * 例外。DMA が始まったときに CPU が内部の処理（たとえば乗算）をしていれば、
   * バスは必要ないので、必要になるまで動き続ける。その時点で DMA はもう一気に
   * 処理してあるため、このサイクルは後から 1 つずつ補う。`when` は、その
   * サイクルの時刻。（Halt から起きるときにも、このようなサイクルが 1 つある）
   */
  passMeanwhile(when: number): void {
    this.history = (this.history << 1) | (when >= this.risen ? 1 : 0);
  }

  private get wire(): boolean {
    return this.master !== 0 && (this.enabled & this.requested) !== 0;
  }

  /** Bring `history` up to date. The wire hasn't changed since the last time,
   *  or this would have been called.
   *  `history` を現在に合わせる。前回から線は変わっていない。
   *  変わっていれば、そのときに呼ばれているはず。 */
  private record(): void {
    if (this.frozen) return;
    const cycles = this.time.now - this.recorded;
    if (cycles <= 0) return;
    const wire = this.wire ? -1 : 0;
    this.history = cycles >= 32 ? wire : (this.history << cycles) | (wire >>> (32 - cycles));
    this.recorded = this.time.now;
  }

  /** IE, IF or IME has changed. `before`: what `pending` was.
   *  IE、IF、IME のどれかが変わった。`before` は、変わる前の `pending`。 */
  private update(before: boolean): void {
    if (this.pending && !before) this.pendingSince = this.time.now;
    if (!this.wire) return;
    this.active = true;
    if (this.frozen && this.risen === Infinity) this.risen = this.time.now;
  }

  // ---- registers / レジスタ --------------------------------------------------------

  read(address: number): number {
    switch (address) {
      case 0x200: return this.enabled;
      // A program that reads IF in the very cycle of a request doesn't see it
      // yet. (Test ROM: alyosha's irq/IF.)
      // 要求とちょうど同じサイクルに IF を読んでも、まだ見えない。（テスト ROM:
      // alyosha の irq/IF）
      case 0x202: return this.time.now === this.latestAt ? this.requested & ~this.latest : this.requested;
      case 0x208: return this.master;
      default: return 0;
    }
  }

  /** `mask` has the bits that are written: the lower or upper 8, or all.
   *  `mask` は、書き込むビット。下位 8 ビット、上位 8 ビット、または全部。 */
  write(address: number, value: number, mask: number): void {
    this.record();
    const before = this.pending;
    switch (address) {
      case 0x200: this.enabled = ((this.enabled & ~mask) | (value & mask)) & 0x3fff; break;
      case 0x202: this.requested &= ~(value & mask); break;
      case 0x208: if (mask & 1) this.master = value & 1; break;
    }
    this.update(before);
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    w.u16(this.enabled);
    w.u16(this.requested);
    w.u16(this.latest);
    w.f64(this.latestAt);
    w.u8(this.master);
    w.bool(this.halted);
    w.f64(this.haltedAt);
    w.f64(this.pendingSince);
    w.bool(this.active);
    w.i32(this.history);
    w.f64(this.recorded);
    w.f64(this.risen);
    w.bool(this.frozen);
  }

  loadState(r: StateReader): void {
    this.enabled = r.u16();
    this.requested = r.u16();
    this.latest = r.u16();
    this.latestAt = r.f64();
    this.master = r.u8();
    this.halted = r.bool();
    this.haltedAt = r.f64();
    this.pendingSince = r.f64();
    this.active = r.bool();
    this.history = r.i32();
    this.recorded = r.f64();
    this.risen = r.f64();
    this.frozen = r.bool();
  }
}
