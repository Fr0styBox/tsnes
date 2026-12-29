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
 */

import type { Parser } from "../gx/parser";
import { type Device, Event, Irq, type Machine } from "./machine";

const STATUS = 0x00;
const CONTROL = 0x02;
const CLEAR = 0x04;
const RING_START = 0x20;
const RING_END = 0x24;
const DISTANCE = 0x30;
const RING_WRITE = 0x34;
const RING_READ = 0x38;
const BREAKPOINT = 0x3c;

const READ_ALLOWED = 0x01;
const BREAK_ALLOWED = 0x02;
const LINKED = 0x10;
const BREAK_IRQ = 0x20;

export class CommandProcessor implements Device {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x40);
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
      if (!(v & BREAK_ALLOWED)) this.atBreak = false;
      this.update();
      this.run();
    }
  }

  /** PI has written 32 bytes. */
  burst(): void {
    if (!(this.regs[CONTROL >> 1] & LINKED)) return;
    const at = this.wide(RING_WRITE);
    this.setWide(RING_WRITE, at === this.wide(RING_END) ? this.wide(RING_START) : at + 32);
    this.setWide(DISTANCE, this.wide(DISTANCE) + 32);
    this.waiting = true;
  }
  private waiting = false;

  /** Read and execute what is there. */
  run(): void {
    const control = this.regs[CONTROL >> 1];
    if (!(control & READ_ALLOWED)) return;
    this.waiting = false;
    let distance = this.wide(DISTANCE);
    let at = this.wide(RING_READ);
    const end = this.wide(RING_END) + 32;
    while (distance >= 32 && !this.atBreak) {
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
  /** Only if something new has arrived. */
  catchUp(): void {
    if (this.waiting) this.run();
  }

  private update(): void {
    this.m.irq(Irq.Command, this.atBreak && (this.regs[CONTROL >> 1] & BREAK_IRQ) !== 0);
  }
}

const PE_STATUS = 0x0a;
const PE_TOKEN = 0x0e;
/** How long after the command the interrupt comes. */
const DELAY = 500;

export class PixelEngine implements Device {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x80);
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

  /** From the parser: a pixel register was written. */
  pixel(reg: number, value: number): void {
    if (reg === 0x45 && value & 2) this.m.events.at(Event.Finish, this.m.now + DELAY);
    else if (reg === 0x47) this.regs[PE_TOKEN >> 1] = value; // a token without interrupt
    else if (reg === 0x48) {
      this.nextToken = value & 0xffff;
      this.m.events.at(Event.Token, this.m.now + DELAY);
    } else if (reg === 0x52 && value & 0x4000) this.pictures++;
  }

  private update(): void {
    const s = this.regs[PE_STATUS >> 1];
    this.m.irq(Irq.Token, (s & 5) === 5);
    this.m.irq(Irq.Finish, (s & 10) === 10);
  }
}
