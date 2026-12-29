/**
 * The interrupt controller.
 *
 * An interrupt pulls the CPU out of whatever it is doing and into a handler,
 * because something can't wait: the picture is finished, a timer ran over, a
 * DMA is done. The CPU has a single wire for this. The controller collects the
 * wishes of 14 sources and decides whether the wire is active, with three
 * registers:
 *
 *   IF   which sources have asked. A program confirms having seen one by
 *        writing a 1 to its bit, which *clears* it. That sounds backwards, but
 *        this way a handler can clear "its" bit with a single write, without
 *        disturbing one that arrives in the same moment.
 *   IE   which sources the program is interested in
 *   IME  bit 0 switches all of them on or off
 *
 * The CPU can also refuse, with a flag in its status register, and it does so
 * by itself while a handler runs.
 *
 * == Halt ==
 *
 * A program with nothing left to do until the next picture halts the CPU,
 * which saves batteries. (HALTCNT, usually by way of the BIOS.) It wakes up as
 * soon as a source from IE has asked. IME and the CPU's flag don't matter for
 * that: a program can sleep until something happens without having a handler.
 *
 * == The delay ==
 *
 * The CPU doesn't notice at once. The request passes through a few flip-flops
 * on its way, each of which hands it on once per cycle. We keep what is in them
 * as the bits of one number, `history`. And they stand still while the CPU
 * does, because it is halted, or waits for a DMA to give back the bus. That has
 * a visible effect: an interrupt that arrives in that time is served one or two
 * instructions after it, not immediately. (Test ROMs: alyosha's irq/halt_pc and
 * Interactions/.)
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import type { Timeline } from "./events";

/** Bit numbers in IE and IF. */
export const enum Irq {
  VBlank = 0,
  HBlank = 1,
  /** The line chosen in DISPSTAT has been reached. */
  Line = 2,
  /** The first of four: timer n is 3 + n. */
  Timer = 3,
  Serial = 7,
  /** The first of four: DMA channel n is 8 + n. */
  Dma = 8,
  Keypad = 12,
  /** A chip in the cartridge. The clock in some games can use it. */
  Cartridge = 13,
}

/** How many cycles after a request the CPU's wire becomes active. */
const DELAY = 3;

/** The CPU still finishes an access before it stops. */
const FALL_ASLEEP = 1;
/** It goes on this many cycles after the request, but sleeps for at least so
 *  many. (Test ROMs: hw-test's haltcnt, alyosha's irq/halt_pc.) */
const WAKE_UP = 4;
const SHORTEST_SLEEP = 2;

export class Interrupts {
  /** IE. */
  private enabled = 0;
  /** IF. */
  private requested = 0;
  /** What was asked for last, and when. */
  private latest = 0;
  private latestAt = -1;
  /** IME. */
  private master = 0;

  /** The CPU is asleep. */
  halted = false;
  private haltedAt = 0;
  /** When a source asked that the program is interested in, if none had before. */
  private pendingSince = 0;

  /** Is there anything on its way to the CPU, or there already? While this is
   *  false, which is most of the time, nothing else has to be looked at. */
  active = false;
  /** What the wire was in the last 32 cycles, the latest in bit 0. */
  private history = 0;
  /** Up to when `history` goes. */
  private recorded = 0;
  /** The CPU stands still. */
  private frozen = false;
  /** Since when the wire has been active, if that happened during a DMA. */
  private risen = Infinity;

  constructor(private readonly time: Timeline) {}

  /** Somebody wants the CPU's attention. */
  request(source: number): void {
    this.record();
    const before = this.pending;
    const { now } = this.time;
    if (now !== this.latestAt) this.latest = 0;
    this.latest |= (1 << source) & ~this.requested;
    this.latestAt = now;
    this.requested |= 1 << source;
    this.update(before);
  }

  // ---- halt ------------------------------------------------------------------------

  halt(): void {
    this.halted = true;
    this.haltedAt = this.time.now + FALL_ASLEEP;
    this.freeze();
  }

  /** There is a reason to wake up. When does the CPU go on? */
  get wakeUpTime(): number {
    return Math.max(this.pendingSince + WAKE_UP, this.haltedAt + SHORTEST_SLEEP);
  }

  wakeUp(): void {
    this.halted = false;
    this.thaw();
    this.time.latest = 1; // sleeping isn't an access
  }

  // ---- the wire --------------------------------------------------------------------

  /** Is a source asking that the program is interested in? */
  get pending(): boolean {
    return (this.enabled & this.requested) !== 0;
  }

  /**
   * What the CPU finds when it looks at its wire, before an instruction.
   *
   * The last flip-flop belongs to the CPU, and gets its clock from it. But the
   * way in which memory makes the CPU wait is to hold up exactly this clock. So
   * if the last access took several cycles, what counts is how things were when
   * it began, and an interrupt that came later has to wait for another
   * instruction. (Test ROMs: alyosha's irq/IRQ_sub_2_slow, ppu/start_up_vbl_irq
   * and Interactions/Internal_Cycle_DMA_IRQ*.)
   */
  arrived(): boolean {
    this.record();
    const arrived = ((this.history >>> (DELAY - 2 + this.time.latest)) & 1) !== 0;
    // Nothing coming in and nothing under way?
    if (this.history === 0 && !this.wire) this.active = false;
    return arrived;
  }

  /** The CPU stands still from here on, and the flip-flops with it. */
  freeze(): void {
    this.record();
    this.frozen = true;
    this.risen = this.wire ? -Infinity : Infinity;
  }

  thaw(): void {
    this.frozen = false;
    this.recorded = this.time.now;
  }

  /**
   * The exception: if the CPU was busy with itself when the DMA began, say
   * with a multiplication, it doesn't need the bus and carries on until it
   * does. The DMA has been dealt with in one go by then, so these cycles are
   * made up for afterwards, one by one. `when` is the time of such a cycle.
   * (Waking up from a halt has a cycle like that, too.)
   */
  passMeanwhile(when: number): void {
    this.history = (this.history << 1) | (when >= this.risen ? 1 : 0);
  }

  private get wire(): boolean {
    return this.master !== 0 && (this.enabled & this.requested) !== 0;
  }

  /** Bring `history` up to date. The wire hasn't changed since the last time,
   *  or this would have been called. */
  private record(): void {
    if (this.frozen) return;
    const cycles = this.time.now - this.recorded;
    if (cycles <= 0) return;
    const wire = this.wire ? -1 : 0;
    this.history = cycles >= 32 ? wire : (this.history << cycles) | (wire >>> (32 - cycles));
    this.recorded = this.time.now;
  }

  /** IE, IF or IME has changed. `before`: what `pending` was. */
  private update(before: boolean): void {
    if (this.pending && !before) this.pendingSince = this.time.now;
    if (!this.wire) return;
    this.active = true;
    if (this.frozen && this.risen === Infinity) this.risen = this.time.now;
  }

  // ---- registers -------------------------------------------------------------------

  read(address: number): number {
    switch (address) {
      case 0x200: return this.enabled;
      // A program that reads IF in the very cycle of a request doesn't see it
      // yet. (Test ROM: alyosha's irq/IF.)
      case 0x202: return this.time.now === this.latestAt ? this.requested & ~this.latest : this.requested;
      case 0x208: return this.master;
      default: return 0;
    }
  }

  /** `mask` has the bits that are written: the lower or upper 8, or all. */
  write(address: number, value: number, mask: number): void {
    this.record();
    const before = this.pending;
    switch (address) {
      case 0x200: this.enabled = ((this.enabled & ~mask) | (value & mask)) & 0x3fff; break;
      case 0x202: this.requested &= ~(value & mask); break;
      case 0x208: if (mask & 1) this.master = value & 1; break;
    }
    this.update(before);
  }

  // ---- savestates ------------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.u16(this.enabled);
    w.u16(this.requested);
    w.u16(this.latest);
    w.f64(this.latestAt);
    w.u8(this.master);
    w.bool(this.halted);
    w.f64(this.haltedAt);
    w.f64(this.pendingSince);
    w.bool(this.active);
    w.i32(this.history);
    w.f64(this.recorded);
    w.f64(this.risen);
    w.bool(this.frozen);
  }

  loadState(r: StateReader): void {
    this.enabled = r.u16();
    this.requested = r.u16();
    this.latest = r.u16();
    this.latestAt = r.f64();
    this.master = r.u8();
    this.halted = r.bool();
    this.haltedAt = r.f64();
    this.pendingSince = r.f64();
    this.active = r.bool();
    this.history = r.i32();
    this.recorded = r.f64();
    this.risen = r.f64();
    this.frozen = r.bool();
  }
}
