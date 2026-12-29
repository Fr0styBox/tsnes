/**
 * Programs for the DSP, as the main processor sees them: what they answer when
 * they are spoken to, and when.
 *
 * The two processors talk in MAILS, numbers of 32 bits. There's a mailbox for
 * each direction, and it holds a single one. ../hw/dsp.ts has the mailboxes,
 * and picks the program that a game has loaded: AxProgram below, or the one in
 * zelda.ts. All their mails to the main processor follow the same pattern,
 * which is that of the operating system on that side:
 *
 *   DCD1 0000   I'm running                 DCD1 0002   finished, or let me go
 *   DCD1 0001   I'm running again           DCD1 0004   see my next mail
 *                                           DCD1 0005   a piece of work is done
 *
 * These come with an interrupt. The main processor answers some of them with
 * CDD1 0001 (make room for another program) or CDD1 0003 (go on).
 */

import type { Ax } from "./ax";

export interface Program {
  /** It was loaded, and starts at its beginning. */
  start(): void;
  /** A mail from the main processor. */
  hear(mail: number): void;
  /** The main processor interrupts the DSP. */
  nudge(): void;
  /** The time asked for with Voice.later() has come. */
  due(): void;
}

/** What a program can do to be noticed. */
export interface Voice {
  /** Put a mail into the mailbox as soon as it's free, with an interrupt or
   *  without. */
  say(mail: number, interrupt?: boolean): void;
  /** Call due() in so many cycles of the main processor. */
  later(cycles: number): void;
}

/**
 * AX's conversation. Every 5 ms it gets a mail BABExxxx, and then the address of
 * a list of things to do. When it's finished, it says DCD10002.
 *
 * `ax` does what is in the lists. null: it's a program that nobody here knows.
 * Then this pretends to work, so that the game goes on, without sound.
 */
export class AxProgram implements Program {
  /** The next mail is the address of a list. */
  private listNext = false;
  /** Lists so far. */
  lists = 0;

  constructor(private readonly voice: Voice, private readonly ax: Ax | null) {}

  start(): void {
    this.voice.say(0xdcd10000, true);
  }
  hear(mail: number): void {
    if (this.listNext) {
      this.listNext = false;
      this.lists++;
      // All is done right now, though the game only hears of it later, when
      // the DSP would be finished. It doesn't look before that.
      this.voice.later(this.ax ? this.ax.run(mail) : 500_000);
    } else if (mail >>> 16 === 0xbabe) this.listNext = true;
  }
  nudge(): void {}
  due(): void {
    this.voice.say(0xdcd10002, true);
  }
}
