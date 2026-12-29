/**
 * AI, the audio interface: sends samples to the speakers. This half of it
 * mixes in music that plays straight from the disc, and counts its samples.
 * The other half, with the DMA from RAM, is among the DSP's registers.
 */

import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

const CONTROL = 0x0;
const COUNT = 0x8;
const COMPARE = 0xc;

const PLAY = 1;
const FAST = 2; //       48 kHz instead of 32
const IRQ_ALLOWED = 4;
const IRQ = 8;
const IRQ_HOLD = 0x10;
const RESET = 0x20;
export const DMA_SLOW = 0x40; // the DMA's rate: 32 kHz instead of 48

export class AudioInterface implements Device {
  readonly width = 4;
  private readonly regs = new Uint32Array(4);
  /** The count at a time, from which it goes on by itself. */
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
      this.base = v & RESET ? 0 : this.count();
      this.since = this.m.now;
      this.regs[0] = (v & ~(RESET | IRQ)) | (this.regs[0] & IRQ & ~v);
      this.update();
    } else if (reg !== COUNT) this.regs[(reg & 0xf) >> 2] = v;
    const { events, now } = this.m;
    const ahead = (this.regs[COMPARE >> 2] - this.count()) >>> 0;
    if (this.regs[0] & PLAY && ahead > 0) events.at(Event.AudioCount, now + ahead * this.cyclesPerSample);
    else events.cancel(Event.AudioCount);
  }

  private update(): void {
    this.m.irq(Irq.Audio, (this.regs[0] & IRQ) !== 0 && (this.regs[0] & IRQ_ALLOWED) !== 0);
  }
}
