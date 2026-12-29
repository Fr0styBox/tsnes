/**
 * AI, the audio interface: sends samples to the speakers. This half of it
 * mixes in music that plays straight from the disc, and counts its samples.
 * The other half, with the DMA from RAM, is among the DSP's registers (dsp.ts).
 *
 * Music from the disc isn't built, so there is nothing to mix in. But the
 * counter works. It's a clock that goes as fast as the sound does, and it can
 * interrupt when it gets to a certain number, so that programs know how much
 * has been played.
 *
 * AI（audio interface）は、サンプルをスピーカーに送る装置。ここで扱うのはその
 * 半分で、ディスクから直接再生する音楽を混ぜ、そのサンプル数を数える。残りの
 * 半分である RAM からの DMA は、DSP のレジスタの中にある（dsp.ts）。
 *
 * ディスクからの音楽は実装していないので、混ぜるものはない。ただしカウンタは
 * 動く。これは音と同じ速さで進む時計で、決められた数に達したときに割り込みを
 * 起こせる。プログラムはこれを使って、どこまで再生されたかを知る。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

const CONTROL = 0x0; // AICR
const COUNT = 0x8; //   AISCNT: samples since the last reset / AISCNT: 前回のリセットからのサンプル数
const COMPARE = 0xc; // AIIT: interrupt when the count gets here / AIIT: カウントがこの値になったら割り込む

/** Control. / コントロールレジスタ。 */
const PLAY = 1; //       music from the disc plays, and the counter counts
                //       ディスクの音楽を再生し、カウンタを進める
const FAST = 2; //       48 kHz instead of 32 / 32 kHz ではなく 48 kHz
const IRQ_ALLOWED = 4;
const IRQ = 8; //        has happened; writing a one takes it back / 割り込みが発生した。1 を書くと取り下げる
const IRQ_HOLD = 0x10; // leave IRQ as it is, whatever the count / カウントに関係なく、IRQ をそのままにする
const RESET = 0x20; //   the counter goes to 0 / カウンタを 0 に戻す
export const DMA_SLOW = 0x40; // the DMA's rate: 32 kHz instead of 48
                              // DMA のサンプリング周波数。48 kHz ではなく 32 kHz

export class AudioInterface implements Device, Serializable {
  readonly width = 4;
  private readonly regs = new Uint32Array(4);
  /** The count at a time, from which it goes on by itself: nobody has to add
   *  anything up while it runs.
   *  ある時刻でのカウント。その後の値は経過時間からわかるので、動いている間に足
   *  していく必要はない。 */
  private base = 0;
  private since = 0;

  constructor(private readonly m: Machine) {
    m.events.handle(Event.AudioCount, () => {
      if (!(this.regs[0] & IRQ_HOLD)) this.regs[0] |= IRQ;
      this.update();
    });
  }

  get control(): number {
    return this.regs[0];
  }
  private get cyclesPerSample(): number {
    return CLOCK / (this.regs[0] & FAST ? 48000 : 32000);
  }
  private count(): number {
    if (!(this.regs[0] & PLAY)) return this.base;
    return (this.base + Math.floor((this.m.now - this.since) / this.cyclesPerSample)) >>> 0;
  }

  read(reg: number): number {
    return reg === COUNT ? this.count() : this.regs[(reg & 0xf) >> 2];
  }

  write(reg: number, v: number): void {
    if (reg === CONTROL) {
      // It may stop, or go at another speed from now on. So begin again from
      // the count that it has now.
      // ここで止まったり、速さが変わったりすることがある。そのため、いまの
      // カウントを起点にして数え直す。
      this.base = v & RESET ? 0 : this.count();
      this.since = this.m.now;
      this.regs[0] = (v & ~(RESET | IRQ)) | (this.regs[0] & IRQ & ~v);
      this.update();
    } else if (reg !== COUNT) this.regs[(reg & 0xf) >> 2] = v;
    // When will it get to the number it should interrupt at? (It has 32 bits
    // and goes around, so any number is ahead of it.)
    // 割り込みを起こす値になるのはいつか。（カウンタは 32 ビットで折り返す
    // ので、どの値も必ずこの先にある。）
    const { events, now } = this.m;
    const ahead = (this.regs[COMPARE >> 2] - this.count()) >>> 0;
    if (this.regs[0] & PLAY && ahead > 0) events.at(Event.AudioCount, now + ahead * this.cyclesPerSample);
    else events.cancel(Event.AudioCount);
  }

  private update(): void {
    this.m.irq(Irq.Audio, (this.regs[0] & IRQ) !== 0 && (this.regs[0] & IRQ_ALLOWED) !== 0);
  }

  saveState(w: StateWriter): void {
    w.array(this.regs);
    w.f64(this.base);
    w.f64(this.since);
  }
  loadState(r: StateReader): void {
    r.array(this.regs);
    this.base = r.f64();
    this.since = r.f64();
  }
}
