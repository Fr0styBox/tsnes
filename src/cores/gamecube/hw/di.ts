/**
 * DI, the disc interface. A command is three words; the drive answers with
 * one word, or by writing the data it read into RAM by itself (DMA) and
 * interrupting when it's done.
 */

import type { Disc } from "../disc";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

const STATUS = 0x00;
const COVER = 0x04;
const COMMAND = 0x08;
const ADDRESS = 0x14;
const LENGTH = 0x18;
const CONTROL = 0x1c;
const ANSWER = 0x20;

/** Status: pairs of "allowed" and "has happened", for three interrupts. */
const DONE = 0x10;
const HAPPENED = 0x54;

/** A real drive reads 2 to 3 MB per second, after moving its head for up to
 *  a fifth of a second. This one is faster, for shorter waits. */
const BYTES_PER_SECOND = 8_000_000;
const DELAY = CLOCK * 0.0002;

export class DiscInterface implements Device {
  readonly width = 4;
  private readonly regs = new Uint32Array(16);
  /** Bytes read so far. */
  total = 0;

  constructor(private readonly m: Machine, private readonly disc: Disc) {
    m.events.handle(Event.Disc, () => this.finish());
  }

  read(reg: number): number {
    return this.regs[(reg & 0x3f) >> 2];
  }

  write(reg: number, v: number): void {
    const { regs } = this;
    const i = (reg & 0x3f) >> 2;
    if (reg === STATUS) {
      // Writing a one to "has happened" clears it.
      regs[i] = (v & 0x2b) | (regs[i] & HAPPENED & ~v);
      this.update();
    } else if (reg === COVER) regs[i] = (v & 2) | (regs[i] & 4 & ~v);
    else {
      regs[i] = v;
      if (reg === CONTROL && v & 1) this.start();
    }
  }

  private start(): void {
    const { regs } = this;
    const bytes = regs[COMMAND >> 2] >>> 24 === 0xa8 ? regs[LENGTH >> 2] : 0;
    this.m.events.at(Event.Disc, this.m.now + DELAY + (bytes / BYTES_PER_SECOND) * CLOCK);
  }

  private finish(): void {
    const { regs } = this;
    const { mem } = this.m;
    const command = regs[COMMAND >> 2];
    switch (command >>> 24) {
      case 0x12: { // who are you? The drive's type and date
        mem.store(regs[ADDRESS >> 2], new Uint8Array(32));
        mem.writePhysical(regs[ADDRESS >> 2] + 4, 0x20020402);
        mem.writePhysical(regs[ADDRESS >> 2] + 8, 0x61000000);
        break;
      }
      case 0xa8: { // read. Offsets are in words, for discs of up to 16 GB
        const length = regs[LENGTH >> 2];
        const offset = command & 0x40 ? 0 : 4 * regs[(COMMAND >> 2) + 1]; // 0x40: the disc's header
        mem.store(regs[ADDRESS >> 2], this.disc.read(offset, length));
        this.total += length;
        break;
      }
      // Seek, error (none), and playing music straight from the disc, which
      // is always at its end here.
      default: regs[ANSWER >> 2] = 0;
    }
    regs[LENGTH >> 2] = 0;
    regs[CONTROL >> 2] &= ~1;
    regs[STATUS >> 2] |= DONE;
    this.update();
  }

  private update(): void {
    const s = this.regs[STATUS >> 2];
    this.m.irq(Irq.Disc, (s & (s << 1) & HAPPENED) !== 0);
  }
}
