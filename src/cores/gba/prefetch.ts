/**
 * The cartridge prefetch buffer.
 *
 * Cartridges are slow: 3 to 9 cycles for 16 bits, where internal memory takes
 * one. But a program that runs from there doesn't need the cartridge all the
 * time. While it multiplies, or loads something from internal memory, the
 * cartridge would be idle. If bit 14 of WAITCNT is set, the GBA uses that time
 * to read ahead: it assumes that the program will go on with the next
 * instructions, and collects up to eight units of 16 bits. When the CPU then
 * asks for one of them, it is there in one cycle.
 *
 * It helps a lot, and practically every game switches it on.
 *
 * == What happens to it ==
 *
 *  - The program jumps: what was collected is worthless. It starts again behind
 *    the new address. Only a unit that needs just one more cycle is still
 *    finished first.
 *  - The program, or a DMA, reads *data* from the cartridge: there is only one
 *    set of lines to it, so the reading ahead is broken off, and the buffer is
 *    lost.
 *  - The buffer is full: it pauses, and doesn't go on until the program has
 *    used up everything and asks for more. By then the cartridge has forgotten
 *    where it was, so the next access is a slow one.
 *  - It reaches the end of a block of 128 KB: the cartridge can't count beyond
 *    it (cart/cart.ts), and has to be told the address. So this takes as long as
 *    a first access. When the CPU gets there, it does the same, and doesn't look
 *    into the buffer.
 *
 * (Test ROMs: alyosha's prefetcher/.)
 *
 * Like the timers, this isn't simulated cycle by cycle. We know when the unit
 * that is being read will be complete (`arrives`), and catch up when somebody
 * asks.
 */

import type { StateReader, StateWriter } from "../shared/serialize";

const CAPACITY = 8;
/** At multiples of this, the cartridge has to be told the address again. */
const BLOCK = 0x20000;

export class Prefetch {
  /** Bit 14 of WAITCNT. */
  enabled = false;
  /** Is there anything in the buffer, or on its way? */
  private active = false;
  /** Address of the first unit in the buffer: what the CPU asks for next, if it
   *  doesn't jump. */
  private head = 0;
  /** Units in the buffer. */
  private count = 0;
  /** When the next one is complete. Infinity: it is pausing. */
  private arrives = 0;
  /** The CPU has fetched one instruction after the other since it jumped,
   *  without a pause. So there was no time to read ahead: in truth, it has done
   *  all the reading itself. That makes a difference for the next jump. */
  private inStep = false;
  /** What an access costs in this part of the cartridge: the first, and those
   *  in sequence. */
  private first = 0;
  private following = 0;

  /**
   * The CPU wants an instruction from the cartridge, at the time `now`: how many
   * cycles does it take? `units` is 1 for Thumb and 2 for ARM; `direct` is
   * what it would take without the buffer; `begins` says that the CPU doesn't
   * continue a sequence, for example because it jumps.
   */
  fetch(address: number, units: number, now: number, direct: number, first: number, following: number, begins: boolean): number {
    this.catchUp(now);
    // A jump to exactly the unit that we are beginning with in this cycle. The
    // CPU asks for it as after any jump, and waits for as long. If we were ahead,
    // we go on reading meanwhile. (Test ROMs: prefetcher_branch_thumb_2 to _4.)
    const together = begins && this.count === 0 && this.arrives === now + this.following;
    if (!this.active || address !== this.head || address % BLOCK === 0 || (together && this.inStep)) {
      // Not what we had expected: a jump. Start again behind it.
      const wait = this.stop(now);
      this.active = true;
      this.first = first;
      this.following = following;
      this.head = address + 2 * units;
      this.count = 0;
      this.arrives = now + wait + direct;
      this.inStep = true;
      this.readOn();
      return wait + direct;
    }

    this.head += 2 * units;
    if (this.count >= units) {
      this.inStep = false;
      this.count -= units;
      return 1;
    }

    // It isn't complete yet. Wait for what is missing.
    const missing = units - this.count;
    if (this.arrives === Infinity) {
      // We were pausing, and now the buffer is empty. The CPU has to begin.
      this.arrives = now + this.first;
      this.inStep = true;
    } else if (this.count > 0 || this.arrives !== now + this.following) {
      this.inStep = false;
    }
    this.count = 0;
    const complete = this.arrives + (missing - 1) * this.following;
    this.arrives = complete;
    this.readOn();
    return together ? direct : complete - now;
  }

  /**
   * Somebody needs the cartridge for something else. If the current unit would
   * be complete with the next cycle, that cycle is waited for.
   */
  stop(now: number): number {
    if (!this.active) return 0;
    this.catchUp(now);
    this.active = false;
    return this.arrives - now === 1 ? 1 : 0;
  }

  /** Collect what has arrived up to now. */
  private catchUp(now: number): void {
    while (this.active && this.arrives <= now) {
      this.count++;
      if (this.count === CAPACITY) this.arrives = Infinity;
      else this.readOn();
    }
  }

  /** A unit has just arrived: begin with the one behind it. */
  private readOn(): void {
    const next = this.head + 2 * this.count;
    this.arrives += next % BLOCK === 0 ? this.first : this.following;
  }

  saveState(w: StateWriter): void {
    w.bool(this.enabled);
    w.bool(this.active);
    w.u32(this.head);
    w.u8(this.count);
    w.f64(this.arrives);
    w.bool(this.inStep);
    w.u8(this.first);
    w.u8(this.following);
  }

  loadState(r: StateReader): void {
    this.enabled = r.bool();
    this.active = r.bool();
    this.head = r.u32();
    this.count = r.u8();
    this.arrives = r.f64();
    this.inStep = r.bool();
    this.first = r.u8();
    this.following = r.u8();
  }
}
