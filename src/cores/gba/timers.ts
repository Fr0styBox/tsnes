/**
 * Four timers.
 *
 * Each is a 16-bit counter that counts up, and starts over from a value of the
 * program's choice when it gets past 65,535. That is the whole trick: to have
 * something happen every 1000 cycles, start at 65,536 - 1000. The overflow can
 * request an interrupt, and those of timers 0 and 1 also set the pace for
 * sampled sound: each one plays the next sample.
 *
 * What makes a counter count is either the system clock, possibly divided by
 * 64, 256 or 1024, or the overflow of the timer before it. Two timers chained
 * like that are one of 32 bits.
 *
 *   TMxCNT_L  written: the value to start over from ("reload")
 *             read:    where the counter is
 *   TMxCNT_H  bits 0-1 divider, bit 2 count the previous timer's overflows,
 *             bit 6 interrupt, bit 7 on
 *
 * == Counting without counting ==
 *
 * The value of a running timer follows from the time, so nothing has to be done
 * while it runs. We remember what it was at some moment (`counter`, `since`)
 * and add the ticks since then. Only the overflow is an event.
 *
 * There is one divider for all timers, and it runs from power-on. It ticks
 * whenever the time is a multiple of 64 (or 256, 1024), so the first tick after
 * switching on a timer can come much sooner than 64 cycles later.
 * (Test ROM: alyosha's timer/timer.)
 *
 * == Late to react ==
 *
 * A write reaches the timer's own registers one cycle later. If it switches the
 * timer on, one more cycle goes by until the counter has its start value, and
 * during that cycle the timer already runs, with whatever it had before. If
 * that was 65,535, it overflows, and requests an interrupt out of nowhere.
 * Switching off is late as well: it still counts one more time.
 * (Test ROMs: hw-test's timer/start-stop and timer/tick-before-reload.)
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { Event, type Timeline } from "./events";
import { type Interrupts, Irq } from "./irq";

/** The dividers as powers of two: 1, 64, 256, 1024. */
const SHIFTS = [0, 6, 8, 10];

const DIVIDER = 0x03;
const COUNT_UP = 0x04;
const INTERRUPT = 0x40;
const ON = 0x80;
/** The bits of TMxCNT_H that exist. */
const CONTROL_BITS = 0xc7;

class Timer {
  /** TMxCNT_L and _H as the program wrote them. */
  reloadWritten = 0;
  controlWritten = 0;

  // The same, as far as they have reached the timer.
  reload = 0;
  control = 0;

  /** What the counter was at the time `since`. */
  counter = 0;
  since = 0;
  /** It was just switched on, and gets its start value next cycle. */
  starting = false;

  /** Does it count the system clock at the moment? */
  get ticking(): boolean {
    return (this.control & ON) !== 0 && (this.control & COUNT_UP) === 0;
  }

  get divider(): number {
    return 2 ** SHIFTS[this.control & DIVIDER];
  }

  /** The counter at a certain time, if it doesn't overflow before. */
  at(now: number): number {
    if (!this.ticking) return this.counter;
    const { divider } = this;
    return this.counter + Math.floor(now / divider) - Math.floor(this.since / divider);
  }
}

export class Timers {
  private readonly timers = [new Timer(), new Timer(), new Timer(), new Timer()];
  /** For the sound: timer 0 or 1 has overflowed. */
  onOverflow: (timer: number) => void = () => {};

  constructor(private readonly time: Timeline, private readonly irq: Interrupts) {
    for (let i = 0; i < 4; i++) {
      time.on(Event.TimerWrite0 + i, () => this.apply(i));
      time.on(Event.TimerOverflow0 + i, () => this.overflow(i));
    }
  }

  // ---- registers -------------------------------------------------------------------

  read(address: number): number {
    const timer = this.timers[(address >>> 2) & 3];
    return address & 2 ? timer.controlWritten : timer.at(this.time.now) & 0xffff;
  }

  write(address: number, value: number, mask: number): void {
    const i = (address >>> 2) & 3;
    const timer = this.timers[i];
    if (address & 2) {
      timer.controlWritten = ((timer.controlWritten & ~mask) | (value & mask)) & CONTROL_BITS;
      if (i === 0) timer.controlWritten &= ~COUNT_UP; // there is none before it
    } else {
      timer.reloadWritten = (timer.reloadWritten & ~mask) | (value & mask);
    }
    this.time.schedule(Event.TimerWrite0 + i, this.time.now + 1);
  }

  // ---- what happens ----------------------------------------------------------------

  /** A cycle after a write. And if that switched the timer on, once more in
   *  the cycle after this one. */
  private apply(i: number): void {
    const timer = this.timers[i];
    const { now } = this.time;
    timer.counter = timer.at(now);
    timer.since = now;

    if (timer.starting) {
      timer.starting = false;
      // It has been running for a cycle. This may have been one too many.
      if (timer.counter > 0xffff) this.overflowed(i);
      timer.counter = timer.reload;
    }

    const wasOn = timer.control & ON;
    timer.reload = timer.reloadWritten;
    timer.control = timer.controlWritten;
    if (timer.control & ON && !wasOn) {
      timer.starting = true;
      this.time.cancel(Event.TimerOverflow0 + i);
      this.time.schedule(Event.TimerWrite0 + i, now + 1);
    } else {
      this.expectOverflow(i);
    }
  }

  /** Work out when the timer will overflow, if everything stays as it is. */
  private expectOverflow(i: number): void {
    const timer = this.timers[i];
    if (!timer.ticking) {
      this.time.cancel(Event.TimerOverflow0 + i);
      return;
    }
    const { divider } = timer;
    const tick = Math.floor(timer.since / divider) + 0x10000 - timer.counter;
    this.time.schedule(Event.TimerOverflow0 + i, tick * divider);
  }

  private overflow(i: number): void {
    const timer = this.timers[i];
    timer.counter = timer.reload;
    timer.since = this.time.now;
    this.expectOverflow(i);
    this.overflowed(i);
  }

  /** What others notice of an overflow. */
  private overflowed(i: number): void {
    if (this.timers[i].control & INTERRUPT) this.irq.request(Irq.Timer + i);
    if (i < 2) this.onOverflow(i);
    if (i === 3) return;
    const next = this.timers[i + 1];
    if ((next.control & (ON | COUNT_UP)) !== (ON | COUNT_UP)) return;
    next.counter++;
    if (next.counter > 0xffff) {
      next.counter = next.reload;
      this.overflowed(i + 1);
    }
  }

  // ---- savestates ------------------------------------------------------------------

  saveState(w: StateWriter): void {
    for (const timer of this.timers) {
      w.u16(timer.reloadWritten);
      w.u16(timer.controlWritten);
      w.u16(timer.reload);
      w.u16(timer.control);
      w.i32(timer.counter);
      w.f64(timer.since);
      w.bool(timer.starting);
    }
  }

  loadState(r: StateReader): void {
    for (const timer of this.timers) {
      timer.reloadWritten = r.u16();
      timer.controlWritten = r.u16();
      timer.reload = r.u16();
      timer.control = r.u16();
      timer.counter = r.i32();
      timer.since = r.f64();
      timer.starting = r.bool();
    }
  }
}
