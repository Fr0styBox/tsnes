/**
 * What the pieces of hardware need from each other, and the clock that all
 * of them go by.
 *
 * == Registers ==
 *
 * Programs talk to hardware by reading and writing special addresses from
 * 0xCC000000 on, one block of them per device:
 *
 *   0000 CP  graphics: command processor     5000 DSP sound processor, ARAM
 *   1000 PE  graphics: pixel engine          6000 DI  disc drive
 *   2000 VI  video output                    6400 SI  controllers
 *   3000 PI  processor interface             6800 EXI memory cards, clock
 *   4000 MI  memory protection               6C00 AI  sound output
 *                                            8000 the graphics pipe
 *
 * Some have 16-bit registers and some 32-bit ones, but programs access them
 * in either size, so machine-wide code (../gamecube.ts) takes care of that.
 *
 * == Interrupts ==
 *
 * A device that wants something raises its interrupt line, and PI (pi.ts)
 * passes that on to the processor. Nearly all devices do it in the same way.
 * For each reason to interrupt, a register has two bits: "allowed", which the
 * program sets, and "has happened", which the device sets. The line is up as
 * long as both are 1 for any of its reasons. The program takes "has happened"
 * back by writing a ONE to it. So it can take back one of them without
 * touching the others, by writing zeros there.
 *
 * == Time ==
 *
 * Devices don't run all the time. When one begins something, it calculates
 * when that will be done, and has the scheduler call it then.
 */

import type { GameCubeMemory } from "../memory";

/** What has registers. `reg` is the address within the device's block. */
export interface Device {
  /** Bytes per register. */
  readonly width: 2 | 4;
  read(reg: number): number;
  write(reg: number, v: number): void;
}

/** Things that can ask for an interrupt: their bits in PI's registers. */
export const enum Irq { Reset = 1, Disc = 2, Serial = 3, Exi = 4, Audio = 5, Dsp = 6, Memory = 7, Video = 8, Token = 9, Finish = 10, Command = 11 }

/** Things that happen at a certain time. (Count isn't one: it's how many there
 *  are.) */
export const enum Event { Video, Decrementer, Disc, Serial, Exi, AudioDma, AudioCount, Aram, Dsp, Finish, Token, Count }

/** What devices know of the machine they are in (../gamecube.ts). */
export interface Machine {
  readonly mem: GameCubeMemory;
  readonly events: Scheduler;
  /** Cycles since power on. */
  readonly now: number;
  /** Raise or lower an interrupt line. */
  irq(line: Irq, on: boolean): void;
}

/** The processor's clock. All times are in its cycles. */
export const CLOCK = 486_000_000;

/**
 * What happens next, and when. There are few kinds of events and each can
 * be waiting only once, so a table is enough: for each kind the time when it's
 * due, or Infinity.
 */
export class Scheduler {
  private readonly times = new Float64Array(Event.Count).fill(Infinity);
  private readonly actions: (() => void)[] = [];
  /** The earliest time in the table. */
  next = Infinity;
  /** Told when something has been scheduled that is earlier than the rest. */
  onEarlier: () => void = () => {};

  /** What to do each time when this event is due. */
  handle(event: Event, action: () => void): void {
    this.actions[event] = action;
  }
  /** It's due at this time, instead of any time that was set before. */
  at(event: Event, time: number): void {
    this.times[event] = time;
    const before = this.next;
    this.findNext();
    if (this.next < before) this.onEarlier();
  }
  cancel(event: Event): void {
    this.times[event] = Infinity;
    this.findNext();
  }
  waiting(event: Event): boolean {
    return this.times[event] !== Infinity;
  }
  private findNext(): void {
    let next = Infinity;
    for (let i = 0; i < Event.Count; i++) if (this.times[i] < next) next = this.times[i];
    this.next = next;
  }
  /** Do everything that is due, in order. An action may well set the time for
   *  the next event, of its own kind or another. */
  run(now: number): void {
    while (this.next <= now) {
      let first = 0;
      for (let i = 1; i < Event.Count; i++) if (this.times[i] < this.times[first]) first = i;
      this.times[first] = Infinity;
      this.findNext();
      this.actions[first]();
    }
  }
}
