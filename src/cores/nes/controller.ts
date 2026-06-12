/**
 * Standard NES controller — at heart a 4021 8-bit parallel-in/serial-out
 * shift register on the end of a cable.
 *
 * The CPU interface ($4016 write, $4016/$4017 reads) works like this:
 *   - Writing bit 0 of $4016 drives the "strobe" line to both ports.
 *     While strobe is high the shift register continuously reloads from
 *     the live button states (so reads keep returning the A button).
 *   - When strobe drops, the register freezes a snapshot, and each read
 *     of $4016 (pad 1) / $4017 (pad 2) shifts out one bit in order:
 *     A, B, Select, Start, Up, Down, Left, Right.
 *   - After all 8 bits, official controllers return 1 forever (the shift
 *     register's serial input is tied high).
 *
 * Only bit 0 of a read carries pad data; the leftover high bits are CPU
 * open bus, which the Bus layer fills in. Games that read $4016 with LDA
 * absolute see $40 in those bits (the address's high byte) — a few games
 * depend on it.
 *
 * Button byte layout used throughout the emulator (and in TAS movies):
 * bit 0=A, 1=B, 2=Select, 3=Start, 4=Up, 5=Down, 6=Left, 7=Right.
 */

import type { StateReader, StateWriter, Serializable } from "../shared/serialize";

/** Button bit values — a runtime object (not a const enum) so the
 *  plugin API can hand the table to user scripts. */
export const Button = {
  A: 0x01,
  B: 0x02,
  Select: 0x04,
  Start: 0x08,
  Up: 0x10,
  Down: 0x20,
  Left: 0x40,
  Right: 0x80,
} as const;
export type Button = (typeof Button)[keyof typeof Button];

export class Controller implements Serializable {
  /** Live button state, set by the frontend (or TAS playback) per frame. */
  buttons = 0;

  private strobe = false;
  private shift = 0;

  setStrobe(on: boolean): void {
    if (this.strobe && !on) {
      // Falling edge: latch the snapshot games will serially read out.
      this.shift = this.buttons;
    }
    this.strobe = on;
  }

  /** One serial read. This *mutates* (shifts) — hence the DMC DMA double-
   *  read bug can make games miss inputs; we reproduce that at the Bus. */
  read(): number {
    if (this.strobe) return this.buttons & 1; // live A while strobed
    const bit = this.shift & 1;
    // Serial input tied high: ones march in behind the real bits.
    this.shift = (this.shift >> 1) | 0x80;
    return bit;
  }

  /** Side-effect-free view for debuggers/tracing. */
  peek(): number {
    return this.strobe ? this.buttons & 1 : this.shift & 1;
  }

  saveState(w: StateWriter): void {
    w.u8(this.buttons);
    w.bool(this.strobe);
    w.u8(this.shift);
  }

  loadState(r: StateReader): void {
    this.buttons = r.u8();
    this.strobe = r.bool();
    this.shift = r.u8();
  }
}
