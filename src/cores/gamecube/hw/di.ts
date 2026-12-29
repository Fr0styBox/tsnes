/**
 * DI, the disc interface. A command is three words; the drive answers with
 * one word, or by writing the data it read into RAM by itself (DMA) and
 * interrupting when it's done.
 *
 * To read, a program writes
 *
 *   COMMAND       A8000000
 *   + 4           where on the disc, in words of 4 bytes
 *   + 8           how many bytes
 *   ADDRESS       where to put them in RAM
 *   LENGTH        how many bytes, again
 *   CONTROL       3: start (1), with DMA (2)
 *
 * and does something else until the interrupt.
 */

import type { Disc } from "../disc";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

const STATUS = 0x00;
const COVER = 0x04; //   the lid: 0 is closed; 4: it has been opened or closed
const COMMAND = 0x08; // three words
const ADDRESS = 0x14;
const LENGTH = 0x18;
const CONTROL = 0x1c;
const ANSWER = 0x20;

/** Status: pairs of "allowed" and "has happened", for three interrupts: an
 *  error, "done", and "interrupted as you wanted". Only the second comes here. */
const DONE = 0x10;
const HAPPENED = 0x54;

/** A real drive reads 2 to 3 MB per second. Before that, it moves its head to
 *  the right place, which takes a tenth of a second or so, but only if it isn't
 *  there already: the disc keeps turning, so what comes next on it is read
 *  without a break. That matters a lot. Melee loads a fight in 300 pieces of
 *  16 KB, nearly all right behind each other: 2 seconds, but 11 if the head
 *  "moved" for each of them.
 *
 *  We could be faster, but the time for a move is useful: the file with the
 *  disc's contents may be slow as well, and we ask it at the start of the
 *  command (Disc.prepare). A phone needs 90 ms for a piece of a file. Games
 *  know that drives are slow, and do something else meanwhile, so while the
 *  emulated drive moves its head, nobody has to wait for the real file. It has
 *  to be longer than a field, as whoever runs the machine can only wait for
 *  the file between two fields. */
const BYTES_PER_SECOND = 3_000_000;
const MOVE = CLOCK * 0.1;
/** Commands that don't read. */
const SHORT = CLOCK * 0.0002;

export class DiscInterface implements Device {
  readonly width = 4;
  private readonly regs = new Uint32Array(16);
  /** Bytes read so far. */
  total = 0;
  /** Where the drive's head is: behind what it read last. */
  private head = -1;
  /** When the current read ends, and needs its data. */
  due = Infinity;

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

  /** A command begins. What it does is all done at its end, in finish(): a
   *  program can't look at the data before that. */
  private start(): void {
    const { regs } = this;
    const reads = regs[COMMAND >> 2] >>> 24 === 0xa8;
    const bytes = regs[LENGTH >> 2];
    let time = SHORT;
    if (reads) {
      const offset = this.offset();
      this.disc.prepare(offset, bytes);
      time = (offset === this.head ? 0 : MOVE) + (bytes / BYTES_PER_SECOND) * CLOCK;
      this.head = offset + bytes;
      this.due = this.m.now + time;
    }
    this.m.events.at(Event.Disc, this.m.now + time);
  }

  /** Where to read. The register counts in words, for discs of up to 16 GB.
   *  With bit 6 in the command, it's the disc's header. */
  private offset(): number {
    return this.regs[COMMAND >> 2] & 0x40 ? 0 : 4 * this.regs[(COMMAND >> 2) + 1];
  }

  /** The time is up: carry out the command, and say so. */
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
      case 0xa8: { // read
        const length = regs[LENGTH >> 2];
        mem.store(regs[ADDRESS >> 2], this.disc.read(this.offset(), length));
        this.total += length;
        this.due = Infinity;
        break;
      }
      // Seek, error (none), and playing music straight from the disc, which
      // is always at its end here.
      default: regs[ANSWER >> 2] = 0;
    }
    regs[LENGTH >> 2] = 0; // it counts down to nothing
    regs[CONTROL >> 2] &= ~1; // not busy any more
    regs[STATUS >> 2] |= DONE;
    this.update();
  }

  private update(): void {
    const s = this.regs[STATUS >> 2];
    this.m.irq(Irq.Disc, (s & (s << 1) & HAPPENED) !== 0);
  }
}
