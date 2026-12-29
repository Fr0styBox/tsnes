/**
 * The ten buttons.
 *
 * All of them are bits of one register, with 0 for "held down". They can also
 * request an interrupt, either when any of the chosen buttons is held or only
 * when all of them are. Its real purpose is waking a console that was put in
 * stop mode, from which nothing else wakes it.
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { type Interrupts, Irq } from "./irq";

/** As in KEYINPUT, except that 1 is "held down" for us. */
export const GbaButton = {
  A: 0x001,
  B: 0x002,
  Select: 0x004,
  Start: 0x008,
  Right: 0x010,
  Left: 0x020,
  Up: 0x040,
  Down: 0x080,
  R: 0x100,
  L: 0x200,
} as const;

const ALL = 0x3ff;
/** KEYCNT: request interrupts; and only if all chosen buttons are held. */
const INTERRUPT = 0x4000;
const TOGETHER = 0x8000;

export class Keypad {
  /** Buttons held down. */
  held = 0;
  /** KEYCNT. */
  private control = 0;

  constructor(private readonly irq: Interrupts) {}

  press(buttons: number): void {
    this.held = buttons & ALL;
    this.check();
  }

  /** Are the buttons held that the program waits for? */
  private check(): void {
    if (!(this.control & INTERRUPT)) return;
    const chosen = this.control & ALL;
    const held = this.held & chosen;
    if (this.control & TOGETHER ? held === chosen : held !== 0) this.irq.request(Irq.Keypad);
  }

  read(address: number): number {
    return address === 0x130 ? ~this.held & ALL : this.control;
  }

  write(address: number, value: number, mask: number): void {
    if (address !== 0x132) return;
    this.control = ((this.control & ~mask) | (value & mask)) & 0xc3ff;
    this.check();
  }

  saveState(w: StateWriter): void {
    w.u16(this.held);
    w.u16(this.control);
  }

  loadState(r: StateReader): void {
    this.held = r.u16();
    this.control = r.u16();
  }
}
