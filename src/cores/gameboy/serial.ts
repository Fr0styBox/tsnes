/**
 * The link port, with nothing plugged in.
 *
 *   SB $FF01  the byte to send, and afterwards the one received
 *   SC $FF02  bit 7: go; back to 0 when done
 *             bit 1: 32 times as fast (Game Boy Color only)
 *             bit 0: this console gives the beat, not the other one
 *
 * Two Game Boys exchange bytes, a bit at a time and in both directions at
 * once: SB is a shift register, and with every beat the highest bit goes out
 * of one console into the lowest place of the other. After eight beats the two
 * have swapped their bytes, and both get an interrupt.
 *
 * One of the two has to give the beat. A console that waits for it, with
 * nobody at the other end, waits forever. One that gives it itself gets
 * through without a partner. The open line reads as 1, so it receives $FF.
 * That is how games find out that nobody is there.
 *
 * Tests: mooneye acceptance/serial.
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { type Interrupts, Irq } from "./interrupts";

/** The beat comes from the timer's counter: 8,192 bits per second, or 32
 *  times that. It changes whenever one of these bits falls, so a whole beat
 *  is two of those. */
const SLOW = 1 << 7;
const FAST = 1 << 2;

export class Serial {
  private sb = 0;
  private sc = 0;
  private bitsLeft = 0;
  /** The clock line. A bit moves when it goes down. */
  private line = false;

  constructor(
    private readonly irq: Interrupts,
    private readonly color: boolean,
  ) {}

  /** `fell`: bits of the timer's counter that have just gone from 1 to 0. */
  clock(fell: number): void {
    if (!(fell & (this.sc & 2 ? FAST : SLOW))) return;
    this.line = !this.line;
    if (this.line || (this.sc & 0x81) !== 0x81) return;
    this.sb = ((this.sb << 1) | 1) & 0xff;
    if (--this.bitsLeft === 0) {
      this.sc &= 0x7f;
      this.irq.request(Irq.Serial);
    }
  }

  read(addr: number): number {
    if (addr === 0xff01) return this.sb;
    return this.sc | (this.color ? 0x7c : 0x7e);
  }

  write(addr: number, value: number): void {
    if (addr === 0xff01) {
      this.sb = value;
      return;
    }
    this.sc = value & (this.color ? 0x83 : 0x81);
    if (value & 0x80) {
      this.bitsLeft = 8;
      this.line = false;
    }
  }

  saveState(w: StateWriter): void {
    w.u8(this.sb);
    w.u8(this.sc);
    w.u8(this.bitsLeft);
    w.bool(this.line);
  }

  loadState(r: StateReader): void {
    this.sb = r.u8();
    this.sc = r.u8();
    this.bitsLeft = r.u8();
    this.line = r.bool();
  }
}
