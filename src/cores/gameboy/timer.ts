/**
 * The timer: one 16-bit counter that everything slow is derived from.
 *
 *   DIV  $FF04  the upper half of the counter. Writing anything clears all of it
 *   TIMA $FF05  counts up at a chosen speed; asks for an interrupt when it
 *               goes past 255...
 *   TMA  $FF06  ...and starts again from this value
 *   TAC  $FF07  bit 2: TIMA runs. Bits 0-1: how fast
 *
 * The counter goes up with every clock and never stops. TIMA has no clock of
 * its own. It watches one bit of the counter, and moves when that bit falls
 * from 1 to 0, as every bit of a counter does regularly:
 *
 *   counter  15 14 13 12 11 10  9  8 | 7  6  5  4  3  2  1  0
 *            '------- DIV ---------'
 *   watched                     ^      ^     ^     ^
 *   TAC & 3                     0      3     2     1
 *   times per second        4,096  16,384 65,536 262,144
 *
 * That simple wiring explains all of the timer's oddities. What TIMA sees is
 * really "that bit AND the on switch", so everything that takes this signal
 * from 1 to 0 counts as a tick: clearing the counter through DIV while the bit
 * is 1, switching the timer off, choosing another bit that is 0 at the moment.
 *
 * The sound chip's envelopes (apu.ts) and the link cable's clock (serial.ts)
 * watch other bits of the same counter. So writing to DIV disturbs those too.
 *
 * Tests: mooneye acceptance/timer, 13 ROMs.
 *
 * タイマー。1 つの 16 ビットのカウンタで、ゆっくり動くものはすべてここから作
 * られる。
 *
 *   DIV  $FF04  カウンタの上位 8 ビット。何を書いても、カウンタ全体が 0 になる
 *   TIMA $FF05  選んだ速さで増えていく。255 を超えると割り込みを要求し…
 *   TMA  $FF06  …この値からまた始める
 *   TAC  $FF07  ビット 2: TIMA を動かす。ビット 0〜1: 速さ
 *
 * カウンタは毎クロック増え、決して止まらない。TIMA に自前のクロックはない。
 * カウンタの 1 ビットを見ていて、それが 1 から 0 になると進む。カウンタのどの
 * ビットでも、これは規則正しく起きる。
 *
 *   カウンタ  15 14 13 12 11 10  9  8 | 7  6  5  4  3  2  1  0
 *             '------- DIV ---------'
 *   見るビット                   ^      ^     ^     ^
 *   TAC & 3                      0      3     2     1
 *   1 秒間の回数            4,096  16,384 65,536 262,144
 *
 * タイマーの奇妙な動作は、すべてこの単純な配線で説明できる。TIMA が見ているの
 * は、正確には「そのビット AND オンのスイッチ」。だから、この信号を 1 から 0 に
 * するものは、何でも 1 回と数えられる。ビットが 1 のときに DIV でカウンタを 0
 * にすること、タイマーをオフにすること、今 0 になっている別のビットを選ぶこと。
 *
 * 音声のエンベロープなど（apu.ts）と、通信ケーブルのクロック（serial.ts）も、
 * 同じカウンタの別のビットを見ている。DIV に書き込むと、それらも乱れる。
 *
 * テスト: mooneye の acceptance/timer、13 個の ROM。
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { type Interrupts, Irq } from "./interrupts";

/** The bit TIMA watches, by the lower two bits of TAC.
 *  TIMA が見るビット。TAC の下位 2 ビットで選ぶ。 */
const WATCHED = [1 << 9, 1 << 3, 1 << 5, 1 << 7];

/** TIMA has gone past 255. It takes a while until that is dealt with.
 *  TIMA が 255 を超えた。その処理には少し時間がかかる。 */
const enum Overflow {
  None,
  /** For one M-cycle, TIMA is just 0. A write now prevents what follows.
   *  M サイクル 1 回の間、TIMA はただ 0 になっている。ここで書き込むと、この後
   *  の処理は起こらない。 */
  Waiting,
  /** In the next one, TMA is copied and the interrupt requested.
   *  次の M サイクルで、TMA がコピーされ、割り込みが要求される。 */
  Reloading,
}

export class Timer {
  /** All 16 bits. The CPU sees the upper half as DIV.
   *  16 ビット全体。CPU からは、上位 8 ビットが DIV として見える。 */
  counter = 0;
  tima = 0;
  tma = 0;
  tac = 0;
  private overflow = Overflow.None;

  constructor(private readonly irq: Interrupts) {}

  /**
   * One M-cycle: four clocks. Returns the bits of the counter that fell, for
   * the others who watch it.
   *
   * M サイクル 1 回、4 クロック分。0 になったカウンタのビットを返す。ほかにも
   * これを見ている回路がある。
   */
  step(): number {
    if (this.overflow === Overflow.Waiting) {
      this.overflow = Overflow.Reloading;
      this.tima = this.tma;
      this.irq.request(Irq.Timer);
    } else {
      this.overflow = Overflow.None;
    }
    return this.setCounter((this.counter + 4) & 0xffff);
  }

  private setCounter(v: number): number {
    const fell = this.counter & ~v;
    this.counter = v;
    if (this.tac & 4 && fell & WATCHED[this.tac & 3]) this.tick();
    return fell;
  }

  private tick(): void {
    this.tima = (this.tima + 1) & 0xff;
    if (this.tima === 0) this.overflow = Overflow.Waiting;
  }

  /** A write to DIV. Returns the bits that fell, as step() does.
   *  DIV への書き込み。step()と同じように、0 になったビットを返す。 */
  clear(): number {
    return this.setCounter(0);
  }

  read(addr: number): number {
    switch (addr) {
      case 0xff04: return this.counter >> 8;
      case 0xff05: return this.tima;
      case 0xff06: return this.tma;
      default: return this.tac | 0xf8; // bits that don't exist read as 1
                                       // 存在しないビットは 1 として読まれる
    }
  }

  /** TIMA, TMA or TAC. (DIV: see clear().)
   *  TIMA、TMA、TAC。（DIV は clear()を参照。） */
  write(addr: number, value: number): void {
    switch (addr) {
      case 0xff05:
        // While TMA is being copied, that wins over the CPU.
        // TMA をコピーしている間は、CPU の書き込みより優先される。
        if (this.overflow === Overflow.Reloading) return;
        this.tima = value;
        this.overflow = Overflow.None;
        break;
      case 0xff06:
        this.tma = value;
        // Whatever arrives in TMA during the copying goes right through.
        // コピー中に TMA に入った値は、そのまま TIMA に届く。
        if (this.overflow === Overflow.Reloading) this.tima = value;
        break;
      default: {
        const before = this.signal();
        this.tac = value & 7;
        if (before && !this.signal()) this.tick();
      }
    }
  }

  /** What TIMA is connected to. / TIMA につながっている信号。 */
  private signal(): boolean {
    return (this.tac & 4) !== 0 && (this.counter & WATCHED[this.tac & 3]) !== 0;
  }

  saveState(w: StateWriter): void {
    w.u16(this.counter);
    w.u8(this.tima);
    w.u8(this.tma);
    w.u8(this.tac);
    w.u8(this.overflow);
  }

  loadState(r: StateReader): void {
    this.counter = r.u16();
    this.tima = r.u8();
    this.tma = r.u8();
    this.tac = r.u8();
    this.overflow = r.u8();
  }
}
