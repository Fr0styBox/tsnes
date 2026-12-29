/**
 * Time, and what happens when.
 *
 * Everything in the GBA is driven by one clock of 16.78 MHz (2^24 Hz
 * exactly), and all the chips do something in every one of its cycles. Asking
 * each of them 16 million times a second whether it has anything to do would
 * be far too slow. But most of what they do can be foreseen: a timer that
 * counts to 65,536 and is at 65,000 overflows 536 cycles from now, unless the
 * program changes it, and then we are there to notice.
 *
 * So each piece of hardware has an alarm clock here, for the next moment at
 * which it does something others can see. Whoever uses up time, which is
 * nearly always the bus, calls `advance`, and that normally costs one
 * addition and one comparison.
 *
 * What nobody can see until they look isn't an event. Timers don't count one
 * by one, but work out their value when it is read (timers.ts).
 */

import type { StateReader, StateWriter } from "../shared/serialize";

/** All alarm clocks. If several ring in the same cycle, the first in this
 *  list is served first. */
export const enum Event {
  /** A line of the picture begins, or its visible part ends. (ppu/ppu.ts) */
  Line,
  /** The interrupts that belong to this, a little later. */
  VBlankInterrupt,
  HBlankInterrupt,
  LineInterrupt,
  /** (timers.ts) These come before the writes: a timer that overflows in the
   *  very cycle in which a new start value arrives still uses the old one.
   *  (Test ROM: hw-test's timer/reload.) */
  TimerOverflow0,
  TimerOverflow1,
  TimerOverflow2,
  TimerOverflow3,
  /** What was written to timer 0, or 1, 2, 3, takes effect. */
  TimerWrite0,
  TimerWrite1,
  TimerWrite2,
  TimerWrite3,
  /** A DMA channel is ready to take over the bus. (dma.ts) */
  DmaStart0,
  DmaStart1,
  DmaStart2,
  DmaStart3,
  Count,
}

export class Timeline {
  /** Cycles since power-on. */
  now = 0;
  /** How long the latest access took. (irq.ts) */
  latest = 1;
  /** When the next event is due, or earlier. */
  private next = Infinity;
  /** For each event, when it is due. Infinity: not at all. */
  private readonly due = new Float64Array(Event.Count).fill(Infinity);
  private readonly handlers: (() => void)[] = new Array(Event.Count).fill(() => {});

  /** Say what is to be done at an event. Once, while the console is built. */
  on(event: Event, handler: () => void): void {
    this.handlers[event] = handler;
  }

  /** Set the alarm. If it was set already, the new time counts. */
  schedule(event: Event, time: number): void {
    this.due[event] = time;
    if (time < this.next) this.next = time;
  }

  cancel(event: Event): void {
    // `next` may now be too early. That does no harm: `ring` will find
    // nothing to do, and work it out again.
    this.due[event] = Infinity;
  }

  /** Let some cycles go by. */
  advance(cycles: number): void {
    this.latest = cycles;
    this.now += cycles;
    if (this.now >= this.next) this.ring();
  }

  /** Go straight to the next event. For a CPU that has been put to sleep. */
  skip(): void {
    this.next = this.due[this.first()]; // it might have been too early
    if (this.next > this.now) this.now = this.next;
    this.ring();
  }

  /**
   * Everything that is due, in order. While an event is handled, `now` is the
   * moment at which it happens, even if the access that got us here takes
   * longer. Handlers may set alarms, but must not use up time.
   */
  private ring(): void {
    const { due } = this;
    const target = this.now;
    for (;;) {
      const first = this.first();
      this.next = due[first];
      if (this.next > target) break;
      this.now = due[first];
      due[first] = Infinity;
      this.handlers[first]();
    }
    this.now = target;
  }

  /** Which event is due first? */
  private first(): Event {
    const { due } = this;
    let first = 0;
    for (let i = 1; i < Event.Count; i++) if (due[i] < due[first]) first = i;
    return first;
  }

  saveState(w: StateWriter): void {
    w.f64(this.now);
    w.u32(this.latest);
    for (let i = 0; i < Event.Count; i++) w.f64(this.due[i]);
  }

  loadState(r: StateReader): void {
    this.now = r.f64();
    this.latest = r.u32();
    for (let i = 0; i < Event.Count; i++) this.due[i] = r.f64();
    this.next = this.now; // look for the next one at once
  }
}
