/**
 * CP, the command processor, and PE, the pixel engine: the graphics chip as
 * programs see it. CP reads commands from a ring buffer in RAM and passes
 * them on (../gx/parser.ts). PE tells the processor how far drawing has come:
 *
 *   - "finish": everything before this command has been drawn;
 *   - a "token", a number of the program's choice, has gone by.
 *
 * Commands are executed here as soon as they arrive, so the buffer is always
 * empty, which is allowed: it only means a very fast graphics chip.
 *
 * == The ring buffer ==
 *
 * It's a piece of RAM. PI writes to it (pi.ts), CP reads from it, and both begin
 * again at its start when they come to its end:
 *
 *   start          read            write          end
 *   |    old       |  not read yet  |    old       |
 *                  <-- distance --->
 *
 * So processor and graphics chip needn't wait for each other. CP knows how far
 * PI is because they are LINKED: PI tells it about each 32 bytes. A program can
 * also set a BREAKPOINT, an address where CP stops until it's told to go on.
 */

import type { Parser } from "../gx/parser";
import { type Device, Event, Irq, type Machine } from "./machine";

const STATUS = 0x00;
const CONTROL = 0x02;
const CLEAR = 0x04; // resets warnings that never come here
const RING_START = 0x20; // from here on in pairs, the LOWER half first
const RING_END = 0x24;
const DISTANCE = 0x30;
const RING_WRITE = 0x34;
const RING_READ = 0x38;
const BREAKPOINT = 0x3c;

/** Control. */
const READ_ALLOWED = 0x01;
const BREAK_ALLOWED = 0x02;
const LINKED = 0x10;
const BREAK_IRQ = 0x20;

export class CommandProcessor implements Device {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x40);
  /** It has stopped at the breakpoint. */
  private atBreak = false;

  constructor(private readonly m: Machine, private readonly parser: Parser) {}

  private wide(reg: number): number { // low half first, unlike the others
    return ((this.regs[(reg >> 1) + 1] << 16) | this.regs[reg >> 1]) >>> 0;
  }
  private setWide(reg: number, v: number): void {
    this.regs[reg >> 1] = v;
    this.regs[(reg >> 1) + 1] = v >>> 16;
  }

  read(reg: number): number {
    // Idle, twice: reading, and executing. And the buffer is nearly empty.
    if (reg === STATUS) return 0x0c | (this.wide(DISTANCE) === 0 ? 2 : 0) | (this.atBreak ? 0x10 : 0);
    return this.regs[(reg & 0x7f) >> 1];
  }

  write(reg: number, v: number): void {
    if (reg === STATUS || reg === CLEAR) return;
    // Addresses in the ring buffer are those of lines of 32 bytes. What is
    // below that doesn't exist: programs give the end as that of the last word.
    this.regs[(reg & 0x7f) >> 1] = reg >= RING_START && !(reg & 2) ? v & ~31 : v;
    if (reg === CONTROL) {
      // Switching the breakpoint off is how a program lets CP go on.
      if (!(v & BREAK_ALLOWED)) this.atBreak = false;
      this.update();
      this.run();
    }
  }

  /** PI has written 32 bytes. */
  burst(): void {
    // Not linked: the program is making a display list somewhere else.
    if (!(this.regs[CONTROL >> 1] & LINKED)) return;
    const at = this.wide(RING_WRITE);
    this.setWide(RING_WRITE, at === this.wide(RING_END) ? this.wide(RING_START) : at + 32);
    this.setWide(DISTANCE, this.wide(DISTANCE) + 32);
    this.waiting = true;
  }
  /** Something new has arrived. */
  waiting = false;

  /** Read and execute what is there. */
  run(): void {
    const control = this.regs[CONTROL >> 1];
    if (!(control & READ_ALLOWED)) return;
    this.waiting = false;
    let distance = this.wide(DISTANCE);
    let at = this.wide(RING_READ);
    const end = this.wide(RING_END) + 32; // (the register has the last line)
    while (distance >= 32 && !this.atBreak) {
      // As much as possible in one piece: to the last that was written, the end
      // of the buffer, the breakpoint, or what the parser takes at once.
      let count = Math.min(distance, end - at, 0x8000);
      if (count <= 0) break;
      const stop = this.wide(BREAKPOINT);
      if (control & BREAK_ALLOWED && stop >= at && stop < at + count) {
        count = stop - at;
        this.atBreak = true;
      }
      if (count) this.parser.feed(at, count);
      distance -= count;
      at += count;
      if (at === end) at = this.wide(RING_START);
    }
    this.setWide(DISTANCE, distance);
    this.setWide(RING_READ, at);
    this.update();
  }
  private update(): void {
    this.m.irq(Irq.Command, this.atBreak && (this.regs[CONTROL >> 1] & BREAK_IRQ) !== 0);
  }
}

/** Bits 0 and 1: token and finish may interrupt. 2 and 3: they have happened. */
const PE_STATUS = 0x0a;
const PE_TOKEN = 0x0e;
/** How long after the command the interrupt comes, in cycles. Not at once, as
 *  the real chip would still be drawing. */
const DELAY = 500;

/** Most of its other registers say how pixels are written, for a processor that
 *  draws some by itself. They only keep what they are given. */
export class PixelEngine implements Device {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x80);
  /** The token that comes with the next interrupt. */
  private nextToken = 0;
  /** Pictures sent to the screen. */
  pictures = 0;

  constructor(private readonly m: Machine) {
    m.events.handle(Event.Finish, () => {
      this.regs[PE_STATUS >> 1] |= 8;
      this.update();
    });
    m.events.handle(Event.Token, () => {
      this.regs[PE_TOKEN >> 1] = this.nextToken;
      this.regs[PE_STATUS >> 1] |= 4;
      this.update();
    });
  }

  read(reg: number): number {
    return this.regs[(reg & 0xff) >> 1];
  }
  write(reg: number, v: number): void {
    const i = (reg & 0xff) >> 1;
    if (reg === PE_STATUS) {
      this.regs[i] = (v & 3) | (this.regs[i] & 12 & ~v);
      this.update();
    } else if (reg !== PE_TOKEN) this.regs[i] = v;
  }

  /** From the parser: a pixel register was written. These aren't those above:
   *  they are set by graphics commands (BP, see ../gx/parser.ts), so this comes
   *  when all commands before it are done. */
  pixel(reg: number, value: number): void {
    if (reg === 0x45 && value & 2) this.m.events.at(Event.Finish, this.m.now + DELAY);
    else if (reg === 0x47) this.regs[PE_TOKEN >> 1] = value; // a token without interrupt
    else if (reg === 0x48) {
      this.nextToken = value & 0xffff;
      this.m.events.at(Event.Token, this.m.now + DELAY);
    } else if (reg === 0x52 && value & 0x4000) this.pictures++; // copy it to the frame buffer
  }

  private update(): void {
    const s = this.regs[PE_STATUS >> 1];
    this.m.irq(Irq.Token, (s & 5) === 5);
    this.m.irq(Irq.Finish, (s & 10) === 10);
  }
}
