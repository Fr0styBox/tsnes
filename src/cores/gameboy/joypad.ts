/**
 * The buttons, all in one register: P1, also called JOYP, at $FF00.
 *
 *            bit 3   bit 2   bit 1   bit 0
 *   bit 5=0  Start   Select  B       A
 *   bit 4=0  Down    Up      Left    Right
 *
 * Eight buttons share four wires. A program pulls one of two lines low by
 * writing a 0 there, and then sees that row, where 0 means "pressed". It does
 * so twice, once for each row. With both selected, a wire is low if either of
 * its buttons is down.
 *
 * When one of the four wires goes from 1 to 0, an interrupt is requested. Few
 * games use that, but it is also what wakes the console from STOP.
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { type Interrupts, Irq } from "./interrupts";

/** The bits of a pad word, in the order of the table above. */
export const GameBoyButton = {
  A: 0x01,
  B: 0x02,
  Select: 0x04,
  Start: 0x08,
  Right: 0x10,
  Left: 0x20,
  Up: 0x40,
  Down: 0x80,
} as const;

export class Joypad {
  private held = 0;
  /** Bits 4 and 5 as written. */
  private selected = 0;

  constructor(private readonly irq: Interrupts) {}

  get buttons(): number {
    return this.held;
  }

  setButtons(buttons: number): void {
    this.change(() => (this.held = buttons & 0xff));
  }

  /** The four wires: 0 where something is pressed in a selected row. */
  wires(): number {
    let low = 0;
    if (!(this.selected & 0x20)) low |= this.held & 0xf;
    if (!(this.selected & 0x10)) low |= this.held >> 4;
    return ~low & 0xf;
  }

  read(): number {
    return 0xc0 | this.selected | this.wires();
  }

  write(value: number): void {
    this.change(() => (this.selected = value & 0x30));
  }

  private change(action: () => void): void {
    const before = this.wires();
    action();
    if (before & ~this.wires()) this.irq.request(Irq.Joypad);
  }

  saveState(w: StateWriter): void {
    w.u8(this.held);
    w.u8(this.selected);
  }

  loadState(r: StateReader): void {
    this.held = r.u8();
    this.selected = r.u8();
  }
}
