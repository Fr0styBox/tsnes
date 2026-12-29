/**
 * PI, the processor interface: collects all interrupts, and takes what the
 * processor writes to the graphics pipe to where it should go.
 *
 * == The pipe ==
 *
 * Graphics commands are written to 0xCC008000, all to the same address. The
 * processor collects 32 bytes and sends them at once; PI writes them to a
 * ring buffer in RAM. CP (cp.ts) reads that at its own pace. While a program
 * makes a display list, PI writes to another buffer, which CP doesn't read.
 *
 * Here the bytes wait in PIPE (../memory.ts) until something needs to know.
 */

import { PENDING, PIPE, PIPE_COUNT, type GameCubeMemory } from "../memory";
import { type Device, Irq } from "./machine";

const CAUSE = 0x00;
const MASK = 0x04;
const RING_START = 0x0c;
const RING_END = 0x10;
const RING_WRITE = 0x14;
const REVISION = 0x2c;
/** In CAUSE: the reset button isn't held down. */
const NOT_PRESSED = 0x10000;

export class ProcessorInterface implements Device {
  readonly width = 4;
  private cause = NOT_PRESSED;
  private mask = 0;
  private start = 0;
  private end = 0;
  private at = 0;
  private readonly view: DataView;
  /** 32 bytes more have arrived in RAM. */
  onBurst: () => void = () => {};
  /** The processor should be interrupted. */
  onPending: () => void = () => {};

  constructor(private readonly mem: GameCubeMemory) {
    this.view = new DataView(mem.memory.buffer);
  }

  irq(line: Irq, on: boolean): void {
    this.cause = on ? this.cause | (1 << line) : this.cause & ~(1 << line);
    this.update();
  }

  /** The button on the console. It doesn't reset anything: it only asks for an
   *  interrupt, and the game is expected to start itself again. */
  resetButton(down: boolean): void {
    this.cause = down ? this.cause & ~NOT_PRESSED : this.cause | NOT_PRESSED;
    if (down) this.irq(Irq.Reset, true); // until the program has seen it
  }

  private update(): void {
    const pending = this.cause & this.mask & 0x3fff ? 1 : 0;
    const at = PENDING >> 2;
    const { i32 } = this.mem;
    const before = i32[at];
    i32[at] = (before & ~1) | pending; // bit 1 is the decrementer's
    if (pending && !(before & 1)) this.onPending();
  }

  read(reg: number): number {
    switch (reg) {
      case CAUSE: return this.cause;
      case MASK: return this.mask;
      case RING_START: return this.start;
      case RING_END: return this.end;
      case RING_WRITE: return this.at;
      case REVISION: return 0x246500b1;
    }
    return 0;
  }

  write(reg: number, v: number): void {
    switch (reg) {
      case CAUSE: this.cause &= ~(v & 3); break; // others go away at their source
      case MASK: this.mask = v; break;
      case RING_START: this.start = v & 0x3ffffe0; return;
      case RING_END: this.end = v & 0x3ffffe0; return;
      case RING_WRITE: this.at = v & 0x3ffffe0; return; // (a 1 on top: it went around)
      default: return;
    }
    this.update();
  }

  /** Move what is in the pipe to RAM, as far as it makes up 32 bytes. */
  drain(): void {
    const { u32, u8 } = this.mem;
    const count = u32[PIPE_COUNT >> 2];
    const whole = count & ~31;
    if (!whole) return;
    for (let i = 0; i < whole; i += 32) {
      for (let k = 0; k < 32; k += 4) this.mem.writePhysical(this.at + k, this.view.getUint32(PIPE + i + k));
      this.at = this.at === this.end ? this.start : this.at + 32;
      this.onBurst();
    }
    u8.copyWithin(PIPE, PIPE + whole, PIPE + count);
    u32[PIPE_COUNT >> 2] = count - whole;
  }
}
