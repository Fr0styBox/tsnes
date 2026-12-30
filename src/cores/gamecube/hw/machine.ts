/**
 * What the pieces of hardware need from each other, and the clock that all of
 * them go by.
 *
 * == Registers ==
 *
 * Programs talk to hardware by reading and writing special addresses from
 * 0xCC000000 on, one block of them per device:
 *
 *   0000 CP  graphics: command processor     5000 DSP sound processor, ARAM
 *   1000 PE  graphics: pixel engine          6000 DI  disc drive
 *   2000 VI  video output                    6400 SI  controllers
 *   3000 PI  processor interface             6800 EXI memory cards, clock
 *   4000 MI  memory protection               6C00 AI  sound output
 *                                            8000 the graphics pipe
 *
 * Some have 16-bit registers and some 32-bit ones, but programs access them in
 * either size, so machine-wide code (../gamecube.ts) takes care of that.
 *
 * == Interrupts ==
 *
 * A device that wants something raises its interrupt line, and PI (pi.ts)
 * passes that on to the processor. Nearly all devices do it in the same way.
 * For each reason to interrupt, a register has two bits: "allowed", which the
 * program sets, and "has happened", which the device sets. The line is up as
 * long as both are 1 for any of its reasons. The program takes "has happened"
 * back by writing a 1 to it. So it can take back one of them without touching
 * the others, by writing zeros there.
 *
 * == Time ==
 *
 * Devices don't run all the time. When one begins something, it calculates when
 * that will be done, and has the scheduler call it then.
 *
 * ハードウェアの各部品が互いに必要とするものと、すべての部品が従う時計。
 *
 * == レジスタ ==
 *
 * プログラムは、0xCC000000 から始まる特別なアドレスを読み書きして、ハードウェア
 * とやり取りする。デバイスごとに 1 つのブロックがある。
 *
 *   0000 CP  コマンドプロセッサ（描画）   5000 DSP サウンドプロセッサ、ARAM
 *   1000 PE  ピクセルエンジン（描画）     6000 DI  ディスクドライブ
 *   2000 VI  映像出力                     6400 SI  コントローラー
 *   3000 PI  プロセッサインターフェース   6800 EXI メモリーカード、時計
 *   4000 MI  メモリの保護                 6C00 AI  音声出力
 *                                         8000 グラフィックスパイプ
 *
 * レジスタが 16 ビットのデバイスと 32 ビットのデバイスがあるが、プログラムは
 * どちらの幅でもアクセスする。その違いは、本体全体のコード（../gamecube.ts）が
 * 吸収する。
 *
 * == 割り込み ==
 *
 * 用のあるデバイスは割り込み線をアサートし、PI（pi.ts）がそれをプロセッサに
 * 伝える。仕組みは、ほとんどのデバイスで同じ。割り込みの理由ごとに、レジスタに
 * 2 つのビットがある。プログラムがセットする「許可」と、デバイスがセットする
 * 「発生した」で、どれか 1 つの理由で両方が 1 になっている間、線はアサートされ
 * たままになる。「発生した」は、プログラムがそのビットに 1 を書くと消える。0 を
 * 書いたビットは変わらないので、ほかに触れずに 1 つだけ消せる。
 *
 * == 時間 ==
 *
 * デバイスは、常に動いているわけではない。何かを始めるときに、それが終わる時刻
 * を計算し、その時刻にスケジューラから呼び出してもらう。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import type { GameCubeMemory } from "../memory";

/** What has registers. `reg` is the address within the device's block.
 *  レジスタを持つもの。`reg` は、デバイスのブロック内でのアドレス。 */
export interface Device {
  /** Bytes per register. / レジスタ 1 個のバイト数。 */
  readonly width: 2 | 4;
  read(reg: number): number;
  write(reg: number, v: number): void;
}

/** Things that can ask for an interrupt: their bits in PI's registers.
 *  割り込みを要求できるもの。値は、PI のレジスタでのビット番号。 */
export const enum Irq { Error, Reset, Disc, Serial, Exi, Audio, Dsp, Memory, Video, Token, Finish, Command }

/** Things that happen at a certain time. (Count isn't one: it's how many there
 *  are.)
 *  決まった時刻に起きること。（Count はその 1 つではなく、種類の数。） */
export const enum Event { Video, Decrementer, Disc, Serial, Exi, AudioDma, AudioCount, Aram, Dsp, Finish, Token, Count }

/** What devices know of the machine they are in (../gamecube.ts).
 *  デバイスから見た、自分が入っている本体（../gamecube.ts）。 */
export interface Machine {
  readonly mem: GameCubeMemory;
  readonly events: Scheduler;
  /** Cycles since power on. / 電源投入からのサイクル数。 */
  readonly now: number;
  /** Raise or lower an interrupt line. / 割り込み線をアサートする、または取り下げる。 */
  irq(line: Irq, on: boolean): void;
}

/** The processor's clock. All times are in its cycles.
 *  プロセッサのクロック。時刻はすべて、このサイクル数で表す。 */
export const CLOCK = 486_000_000;

/**
 * What happens next, and when. There are few kinds of events and each can
 * be waiting only once, so a table is enough: for each kind the time when it's
 * due, or Infinity.
 *
 * 次に何が、いつ起きるか。イベントの種類は少なく、それぞれ 1 つしか待てない
 * ので、表が 1 つあれば足りる。種類ごとに予定の時刻が入り、予定がなければ
 * Infinity。
 */
export class Scheduler implements Serializable {
  private readonly times = new Float64Array(Event.Count).fill(Infinity);
  private readonly actions: (() => void)[] = [];
  /** The earliest time in the table. / 表の中で、いちばん早い時刻。 */
  next = Infinity;
  /** Told when something has been scheduled that is earlier than the rest.
   *  ほかのどれよりも早い予定が入ったときに呼ばれる。 */
  onEarlier: () => void = () => {};

  /** What to do each time when this event is due.
   *  このイベントの時刻が来るたびに実行する処理。 */
  handle(event: Event, action: () => void): void {
    this.actions[event] = action;
  }
  /** It's due at this time, instead of any time that was set before.
   *  この時刻に起きるようにする。前に設定した時刻は置き換わる。 */
  at(event: Event, time: number): void {
    this.times[event] = time;
    const before = this.next;
    this.findNext();
    if (this.next < before) this.onEarlier();
  }
  cancel(event: Event): void {
    this.times[event] = Infinity;
    this.findNext();
  }
  waiting(event: Event): boolean {
    return this.times[event] !== Infinity;
  }
  private findNext(): void {
    let next = Infinity;
    for (let i = 0; i < Event.Count; i++) if (this.times[i] < next) next = this.times[i];
    this.next = next;
  }
  /** Do everything that is due, in order. An action may well set the time for
   *  the next event, of its own kind or another.
   *  時刻が来たものを、順にすべて実行する。その処理の中で、同じ種類や別の種類の
   *  次のイベントの時刻を設定してもよい。 */
  run(now: number): void {
    while (this.next <= now) {
      let first = 0;
      for (let i = 1; i < Event.Count; i++) if (this.times[i] < this.times[first]) first = i;
      this.times[first] = Infinity;
      this.findNext();
      this.actions[first]();
    }
  }

  saveState(w: StateWriter): void {
    w.array(this.times);
  }
  loadState(r: StateReader): void {
    r.array(this.times);
    this.findNext();
  }
}
