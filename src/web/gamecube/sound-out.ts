/**
 * The game's sound on its way out, in the game's worker; and the clock that
 * the game runs by.
 *
 * The audio thread takes samples at a rate that nothing can change, and if
 * there are none, everybody hears it. So the game follows the sound: before
 * each field, it looks how much is still waiting to be played, and if that's
 * more than TARGET, it waits. The computer's own clock would run a tiny bit
 * faster or slower than the speaker's, and after some minutes there would be
 * too much sound or too little.
 *
 * TARGET is a compromise. It's how long a field may take without a gap in
 * the sound, but also how much later one hears what one sees.
 */

import type { GameCube } from "../../cores/gamecube/gamecube";
import { RateConverter } from "../../cores/gamecube/sound/rate";
import { AudioRing } from "../audio-ring";

/** Milliseconds of sound that are waiting when a field starts. */
const TARGET = 50;
/** So long without anything being played: the sound is off, as during a
 *  phone call. Then the computer's clock has to do. */
const SILENT = 300;

export class SoundOut {
  private readonly ring: AudioRing;
  private readonly converter = new RateConverter();
  private pushed = 0;
  private played = 0;
  private playedAt = -Infinity;
  private gapsBefore = 0;

  constructor(gc: GameCube, buffer: SharedArrayBuffer, private readonly rate: number) {
    this.ring = new AudioRing(buffer);
    gc.dsp.onSound = (samples, count, from) => {
      const n = this.converter.convert(samples, count, from, this.rate);
      // Nothing left: the game was too late. If it still is, each piece would
      // be played as soon as it comes, with gaps in between, which crackles.
      // One longer gap is better, until there's enough again; flush() does
      // that (audio-worklet.js).
      if (this.pushed && !this.ring.waiting) this.ring.flush();
      this.ring.push(this.converter.out, n);
      this.pushed += n;
    };
  }

  /** Milliseconds of sound that wait to be played. */
  get waiting(): number {
    return (1000 * this.ring.waiting) / this.rate;
  }

  /** When the next field should start, or NaN if the sound is off. Can be in
   *  the past, if the game is late. */
  next(now: number): number {
    const waiting = this.ring.waiting;
    const played = this.pushed - waiting;
    if (played !== this.played) {
      this.played = played;
      this.playedAt = now;
    }
    // (At the very start, nothing is played until some has collected.)
    if (this.pushed > this.rate && now - this.playedAt > SILENT) {
      this.ring.flush();
      this.played = this.pushed;
      return NaN;
    }
    return now + (1000 * waiting) / this.rate - TARGET;
  }

  /** Times the sound broke off, from the start. */
  get allGaps(): number {
    return this.ring.gaps;
  }
  /** The same since the last call. */
  gaps(): number {
    const all = this.ring.gaps;
    const n = all - this.gapsBefore;
    this.gapsBefore = all;
    return n;
  }
}
