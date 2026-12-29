/**
 * The game's sound on its way out, in the game's worker; and, for the test
 * page, the clock that the game runs by. (In the app, the page decides when
 * each field starts, in the same way: emu-host.ts.)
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
 *
 * Where it goes: the core delivers a piece of sound every few milliseconds
 * (onSound); it's converted to the speaker's rate, and written into a ring of
 * memory that this thread shares with the audio thread (audio-ring.ts), which
 * takes it from there (public/audio-worklet.js). No message is sent for that,
 * and the page has nothing to do with it.
 */

import type { GameCube } from "../../cores/gamecube/gamecube";
import { RateConverter } from "../../cores/gamecube/sound/rate";
import { AudioRing } from "../audio-ring";

/** Milliseconds of sound that are waiting when a field starts. This has to be
 *  more than the 40 which the audio thread wants to have before it starts to
 *  play (audio-worklet.js). Otherwise, it and the game would wait for each
 *  other forever. */
const TARGET = 50;
/** So long without anything being played, although there is enough: the sound
 *  is off, as during a phone call. Then the computer's clock has to do. */
const SILENT = 300;
/** What is kept meanwhile, for when it's on again. */
const MOST = 2 * TARGET;

export class SoundOut {
  /** Null if this page may not share memory with the audio thread. Then the
   *  sound has to be sent there, and waits in `kept` until somebody does. */
  private readonly ring: AudioRing | null;
  private kept: Float32Array<ArrayBuffer>[] = [];
  /** Is it going to be heard? In fast-forward, only a part of it is. */
  on = true;
  /** From the game's rate (32 or 48 kHz) to the speaker's. */
  private readonly converter = new RateConverter();
  /** Pairs of samples (left and right) that went into the ring so far, those
   *  of them that were played at the last look, and when that last changed. */
  private pushed = 0;
  private played = 0;
  private playedAt = -Infinity;
  /** Nobody is playing it. */
  private off = false;
  /** For gaps(). */
  private gapsBefore = 0;

  constructor(gc: GameCube, buffer: SharedArrayBuffer | null, private readonly rate: number) {
    this.ring = buffer && new AudioRing(buffer);
    gc.dsp.onSound = (samples, count, from) => {
      if (!this.on) return;
      const n = this.converter.convert(samples, count, from, this.rate);
      if (!this.ring) {
        this.kept.push(this.converter.out.slice(0, 2 * n)); // a copy: `out` is used again
        return;
      }
      // Nothing left: the game was too late. If it still is, each piece would
      // be played as soon as it comes, with gaps in between, which crackles.
      // One longer gap is better, until there's enough again; flush() does
      // that (audio-worklet.js).
      if (this.pushed && !this.ring.waiting) this.ring.flush();
      this.ring.push(this.converter.out, n);
      this.pushed += n;
    };
  }

  /** What was kept since the last call: left and right in turn. */
  take(): Float32Array<ArrayBuffer> | null {
    const { kept } = this;
    if (!kept.length) return null;
    const all = new Float32Array(kept.reduce((n, part) => n + part.length, 0));
    let at = 0;
    for (const part of kept) {
      all.set(part, at);
      at += part.length;
    }
    this.kept = [];
    return all;
  }

  /** When the next field should start: when the sound that is waiting has
   *  gone down to TARGET. NaN if the sound is off. Can be in the past, if the
   *  game is late. In milliseconds, like `now`. */
  next(now: number): number {
    const { ring } = this;
    if (!ring) return NaN;
    const waiting = ring.waiting;
    const played = this.pushed - waiting;
    const ms = (1000 * waiting) / this.rate;
    if (played !== this.played) {
      this.played = played;
      this.playedAt = now;
      this.off = false;
    }
    // After a gap, and at the start, the audio thread waits until enough has
    // collected. That doesn't mean that the sound is off: it's our turn. If it
    // were taken for that, what there is would be thrown away below, so there
    // would never be enough again, and no sound for the rest of the game.
    if (ms < TARGET) this.playedAt = now;
    if (now - this.playedAt > SILENT) this.off = true;
    if (!this.off) return now + ms - TARGET;
    // The game goes on without being heard. Forget the older sound, or one
    // would hear it when the sound is on again, late.
    if (ms > MOST) {
      ring.flush();
      this.played = this.pushed;
    }
    return NaN;
  }

  /** Times the sound broke off, from the start. */
  get allGaps(): number {
    return this.ring?.gaps ?? 0;
  }
  /** The same since the last call. */
  gaps(): number {
    const all = this.allGaps;
    const n = all - this.gapsBefore;
    this.gapsBefore = all;
    return n;
  }
}
