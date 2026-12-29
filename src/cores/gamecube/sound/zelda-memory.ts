/**
 * The DSP's own memory while the "Zelda" program (zelda.ts) runs: what is where
 * in its 4096 words of 16 bits, and the arithmetic on it.
 *
 * The DSP can't calculate with what is in RAM. Everything is copied here first,
 * by DMA. Our version keeps the same layout, because voices say with an ADDRESS
 * in here where their sound goes. It also makes mistakes the same way: a voice
 * that needs too many samples overwrites what comes after them.
 */

import { type GameCubeMemory, RAM, RAM_MASK } from "../memory";

// Tables, which each game brings along:
export const TAPS = 0x000; //    weights for changing the pitch: 64 times 4
export const WAVES = 0x100; //   waves for simple sounds, 64 samples each
export const NOISE = 0x180; //   two more, which this program makes itself
export const PAN = 0x200; //     128 volumes, from one side to the other
export const PREDICT = 0x300; // 16 pairs of coefficients to unpack samples

/** The voice that is being played: see V in zelda-voice.ts. */
export const BLOCK = 0x400;

/** Samples in a frame. */
export const FRAME = 80;

// Buffers for a frame. A voice's own samples:
export const VOICE = 0x520; //  at the final pitch
export const INPUT = 0x580; //  as they are stored
// Buses, to which voices are added:
export const CENTER = 0x9a0; // both sides
export const CHORUS = 0xa00; // both sides, with a pitch that goes up and down
export const REAR_2 = 0xc00; // a second pair for the rear
export const REAR_3 = 0xc50;
export const REAR_RIGHT = 0xca0;
export const LEFT = 0xd00;
export const RIGHT = 0xd60;
export const ECHOES = 0xdc0; // four of them, 96 words apart
export const REAR_LEFT = 0xf40;
export const OPPOSITE = 0xfa0; // right only, with its sign changed
/** For anything that is only needed for a moment. */
export const SCRATCH = 0xb00;

export const clamp16 = (v: number): number => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);

/**
 * A product of two fractions, as the DSP rounds it. Both have 15 bits behind the
 * point, so the result is a * b / 32768. What is exactly in the middle between
 * two numbers goes to the even one, so that sums don't drift upwards.
 *
 * `twice` is the product times two: the DSP does that by itself, and then only
 * looks at the upper 16 bits.
 */
export const round = (twice: number): number => (twice + (twice & 0x10000 ? 0x8000 : 0x7fff)) >> 16;

/** The same for sums of products that may not fit into 32 bits. The DSP's have
 *  40. What doesn't fit in the end is cut down to 16 bits. */
export function roundSum(twice: number): number {
  if (twice >= 0x7fff8000) return 32767;
  if (twice < -0x80000000) return -32768;
  return round(twice);
}

export class ZeldaMemory {
  readonly d = new Int16Array(0x1000);

  constructor(private readonly mem: GameCubeMemory) {}

  // ---- to and from RAM ---------------------------------------------------------------
  // DMA only knows addresses that are a multiple of 4. RAM has its words in our
  // order here, so the halves of each are swapped (../memory.ts).

  load(at: number, to: number, count: number): void {
    const { d } = this;
    const { u16 } = this.mem;
    const from = (RAM + (at & RAM_MASK & ~3)) >> 1;
    for (let i = 0; i < count; i++) d[to + i] = u16[(from + i) ^ 1];
  }
  save(at: number, from: number, count: number): void {
    const { d } = this;
    const { u16 } = this.mem;
    const to = (RAM + (at & RAM_MASK & ~3)) >> 1;
    for (let i = 0; i < count; i++) u16[(to + i) ^ 1] = d[from + i];
  }

  /** Numbers of 32 bits have two words, the upper one first. */
  wide(at: number): number {
    return ((this.d[at] << 16) | (this.d[at + 1] & 0xffff)) >>> 0;
  }
  setWide(at: number, v: number): void {
    this.d[at] = v >>> 16;
    this.d[at + 1] = v;
  }

  // ---- arithmetic on buffers -------------------------------------------------------

  /** Add a buffer to another one, with a volume. Nothing is limited: a sum that is
   *  too big goes around. */
  add(to: number, from: number, count: number, volume: number): void {
    const { d } = this;
    for (let i = 0; i < count; i++) d[to + i] += round(2 * volume * d[from + i]);
  }

  /** A buffer times a volume. */
  scale(to: number, from: number, count: number, volume: number): void {
    const { d } = this;
    for (let i = 0; i < count; i++) d[to + i] = round(2 * volume * d[from + i]);
  }

  /**
   * A filter: each sample becomes a weighted sum of itself and the ones after it.
   * With the right weights, that lets only low tones through, or only high ones.
   * (A "finite impulse response" filter.) The buffer has `taps` more samples at its
   * end. There can be 2, 4 or 8 weights.
   */
  filter(buffer: number, weights: number, taps: number): void {
    const { d } = this;
    for (let i = 0; i < FRAME; i++) {
      let sum = 0;
      for (let k = 0; k < taps; k++) sum = (sum + 2 * d[weights + k] * d[buffer + i + k]) | 0;
      d[buffer + i] = round(sum); // (what doesn't fit is cut off)
    }
  }
}
