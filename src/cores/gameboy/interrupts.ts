/**
 * Interrupts: how the rest of the chip gets the CPU's attention.
 *
 * Five things can interrupt a program. Each has a bit, in this order, which
 * is also their priority (VBlank wins):
 *
 *   bit 0  VBlank  the picture is finished; video memory is free
 *   bit 1  STAT    something the program chose, such as "line 72 begins"
 *   bit 2  Timer   TIMA has overflowed
 *   bit 3  Serial  a byte has gone through the link cable
 *   bit 4  Joypad  a button went down
 *
 * There are two registers with these bits:
 *
 *   IF ($FF0F)  requested: hardware sets a bit when it happens
 *   IE ($FFFF)  enabled: which of them the program wants to hear about
 *
 * When a bit is set in both, and the CPU's own switch (IME, see cpu.ts) is on,
 * the CPU calls a fixed address, $40 + 8 * bit, and clears the bit in IF.
 *
 * Compared with the NES this is a luxury. There, the CPU has one shared line
 * and the program has to ask around who pulled it.
 */

import type { StateReader, StateWriter } from "../shared/serialize";

export const Irq = {
  VBlank: 0x01,
  Stat: 0x02,
  Timer: 0x04,
  Serial: 0x08,
  Joypad: 0x10,
} as const;

export class Interrupts {
  /** IF, the lower five bits. The upper three don't exist and read as 1. */
  requested = 0;
  /** IE. All eight bits can be written and read back, though only five do
   *  anything. */
  enabled = 0;

  request(bit: number): void {
    this.requested |= bit;
  }

  /** The ones the CPU should react to. */
  pending(): number {
    return this.requested & this.enabled & 0x1f;
  }

  saveState(w: StateWriter): void {
    w.u8(this.requested);
    w.u8(this.enabled);
  }

  loadState(r: StateReader): void {
    this.requested = r.u8();
    this.enabled = r.u8();
  }
}
