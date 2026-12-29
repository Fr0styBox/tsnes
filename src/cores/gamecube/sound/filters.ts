/**
 * The filters with which AX changes a sound's pitch.
 *
 * To play a sound at another pitch, its samples are read faster or slower.
 * The new samples then fall BETWEEN old ones, and have to be worked out from
 * their neighbours. A straight line between two of them is the simple way,
 * and it sounds dull and a bit rough. The good way is a weighted sum of more
 * neighbours. The weights depend on how far between two samples the new one
 * is, so there is a table of them, for 128 positions, with 4 weights each:
 *
 *      old:   a       b       c       d
 *      new:               x                x = a*w0 + b*w1 + c*w2 + d*w3
 *                     |<->|  this distance picks the weights
 *
 * If a sound is played faster, its highest tones would end up beyond what 32
 * thousand samples per second can carry, and come back as wrong, lower ones.
 * So there are three tables, which let through tones up to 8, 12.8 and 16
 * kHz, and the game picks one for each voice.
 *
 * == Not the original ==
 *
 * The console has these tables in a ROM inside the DSP. That belongs to
 * Nintendo, so these are calculated. The textbook says what the weights have
 * to be: sin(x) / x, stretched to the highest tone wanted. It goes on for
 * ever, so it's faded out over the 4 weights there are (a "window").
 */

/** Positions between two samples, and weights for each. */
export const PHASES = 128;
export const TAPS = 4;

/** Highest tone of each table, as part of the highest one possible. */
const CUTOFFS = [8 / 16, 12.8 / 16, 16 / 16];

/** The three tables one after the other, in 32768ths. */
export function makeFilters(): Int16Array {
  const out = new Int16Array(CUTOFFS.length * PHASES * TAPS);
  const weights = new Float64Array(TAPS);
  CUTOFFS.forEach((cutoff, table) => {
    for (let phase = 0; phase < PHASES; phase++) {
      let sum = 0;
      for (let tap = 0; tap < TAPS; tap++) {
        // The new sample is between the second and the third.
        const x = tap - 1 - phase / PHASES;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x * cutoff) / (Math.PI * x * cutoff);
        // The window: 1 in the middle, and 0 two samples away from it.
        const window = Math.cos((Math.PI * x) / TAPS) ** 2;
        weights[tap] = sinc * window;
        sum += weights[tap];
      }
      // Together they must make 1, or the volume would tremble.
      for (let tap = 0; tap < TAPS; tap++) {
        out[TAPS * (PHASES * table + phase) + tap] = Math.min(Math.round((weights[tap] / sum) * 32768), 32767);
      }
    }
  });
  return out;
}
