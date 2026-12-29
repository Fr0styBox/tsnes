/**
 * Which buses a voice goes to. AX has a routine for each combination, and a
 * voice's block has the number of the one to use: so no time is lost on
 * buses that a voice doesn't need.
 *
 * The number is made of bits, though not all combinations exist:
 *
 *   1  aux A as well        4  the surround channel as well
 *   2  aux B as well        8  volumes that change with every sample
 *   16 aux B is something else: see `matrix`
 */

/** One bus that gets the voice's samples. */
export interface Mix {
  /** As in ax.ts: main, aux A, aux B; of each left, right, surround. */
  bus: number;
  /** Where its volume is among the voice's, and the last value among those. */
  volume: number;
  last: number;
  /** 0 and 1: the samples for the left and for the right side, which can have
   *  different delays. 2: those without a delay. */
  from: 0 | 1 | 2;
  /** The volume changes with every sample. */
  ramp: boolean;
}

/** Left, right and surround: of main, aux A and aux B. */
const enum Bus { L, R, S, AL, AR, AS, BL, BR, BS }
/** Volumes and last values are both in orders of their own. */
const VOLUME = [0, 2, 14, 4, 6, 16, 8, 10, 12];
const LAST = [0, 3, 6, 1, 4, 7, 2, 5, 8];

const to = (bus: Bus, from: 0 | 1 | 2): Mix => ({ bus, from, volume: VOLUME[bus], last: LAST[bus], ramp: false });
const main = [to(Bus.L, 0), to(Bus.R, 1)];
const a = [to(Bus.AL, 0), to(Bus.AR, 1)];
const b = [to(Bus.BL, 0), to(Bus.BR, 1)];
/** For the speakers behind, always without a delay. */
const s = to(Bus.S, 2);
const as = to(Bus.AS, 2);
const bs = to(Bus.BS, 2);
/** Aux B as something else than an effect, for Dolby Pro Logic II. */
const matrix = [to(Bus.BL, 2), to(Bus.BR, 2)];

/** 0 to 7. */
const steady: Mix[][] = [
  main, [...main, ...a], [...main, ...b], [...main, ...a, ...b],
  [...main, s], [...main, ...a, s, as], [...main, ...b, bs, s], [...main, ...a, ...b, s, as, bs],
];
/** 16 and 17. */
const special: Mix[][] = [[...main, ...matrix], [...main, ...matrix, ...a, as]];
const ramped = (mixes: Mix[]): Mix[] => mixes.map((m) => ({ ...m, ramp: true }));

/** By number. Those that AX doesn't have do the same as 0. */
export const MIXES: readonly (readonly Mix[])[] = Array.from({ length: 32 }, (_, i) => {
  if (i < 8) return steady[i];
  // A mistake in AX: in this one, aux A's left side gets the right one's samples.
  if (i === 15) return ramped(steady[7].map((m) => (m.bus === Bus.AL ? { ...m, from: 1 } : m)));
  if (i < 16) return ramped(steady[i - 8]);
  if (i < 18) return special[i - 16];
  if (i === 24 || i === 25) return ramped(special[i - 24]);
  return main;
});
