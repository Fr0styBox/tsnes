/**
 * A ring buffer of sound between two threads: the emulator writes, the audio
 * thread (public/audio-worklet.js) reads.
 *
 * Sound is in stereo and comes in pairs, one sample for the left speaker and
 * one for the right. All positions and counts are in pairs, so left and right
 * can't get swapped, whatever is dropped.
 *
 * It lives in a SharedArrayBuffer, memory that several threads have at the
 * same time. The writer can be the page, or a worker that was handed the
 * same buffer; then sound gets from the emulator to the speaker without the
 * page having to do anything, however busy it is.
 *
 * Four 32-bit numbers, then the pairs:
 *
 *   0  where the reader is      only the reader changes it
 *   1  where the writer is      only the writer changes it
 *   2  gaps                     times the reader found nothing to play
 *   3  flushed                  set by flush(): this gap is intended, and the
 *                               reader lets some sound collect before going on
 *
 * One reader and one writer, each with a position of its own, is what makes
 * this safe without locks. An audio thread must never wait for a lock: it has
 * to deliver 128 pairs every 2.7 ms.
 */

const READ = 0;
const WRITE = 1;
const GAPS = 2;
const FLUSHED = 3;
const HEADER_BYTES = 16;

export class AudioRing {
  private readonly at: Int32Array;
  private readonly samples: Float32Array;
  /** Pairs there is room for. */
  private readonly size: number;

  constructor(readonly buffer: SharedArrayBuffer) {
    this.at = new Int32Array(buffer, 0, 4);
    this.samples = new Float32Array(buffer, HEADER_BYTES);
    this.size = this.samples.length / 2;
  }

  static withRoomFor(pairs: number): AudioRing {
    return new AudioRing(new SharedArrayBuffer(HEADER_BYTES + pairs * 8));
  }

  /** Queue the first n pairs. What doesn't fit is dropped. */
  push(from: Float32Array, n: number): void {
    const { at, samples, size } = this;
    let w = Atomics.load(at, WRITE);
    // One slot always stays free, so that equal positions mean "empty".
    const free = (Atomics.load(at, READ) - w - 1 + size) % size;
    const count = Math.min(n, free);
    for (let i = 0; i < count; i++) {
      samples[2 * w] = from[2 * i];
      samples[2 * w + 1] = from[2 * i + 1];
      w = (w + 1) % size;
    }
    // Publish the new position only after the samples are in place. Atomics
    // guarantees that the other thread sees them in that order; with plain
    // writes, compiler and processor would be free to swap the two.
    Atomics.store(at, WRITE, w);
  }

  /** Pairs waiting to be played. */
  get waiting(): number {
    const { at, size } = this;
    return (Atomics.load(at, WRITE) - Atomics.load(at, READ) + size) % size;
  }

  /** Times the sound broke off because nothing was waiting. */
  get gaps(): number {
    return Atomics.load(this.at, GAPS);
  }

  /** Throw away what is waiting. (Moves the reader's position, against the
   *  rule above. At worst a few old samples still get played.) */
  flush(): void {
    Atomics.store(this.at, FLUSHED, 1);
    Atomics.store(this.at, READ, Atomics.load(this.at, WRITE));
  }
}
