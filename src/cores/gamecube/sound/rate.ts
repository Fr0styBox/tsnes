/**
 * From the console's samples to the speaker's: games play 32 or 48 thousand
 * per second, browsers mostly want 48 or 44.1 thousand.
 *
 * The new samples fall between old ones. As in filters.ts, each is a weighted
 * sum of its neighbours, but with 16 of them, which is good enough for the
 * highest tones not to be heard as something else.
 *
 * Both rates are whole numbers, so there are only so many places between two
 * old samples where a new one can be: from 32 to 48 kHz just three.
 *
 *      old   |     |     |     |     |        3 new ones for 2 old ones,
 *      new   |   |   |   |   |   |   |        then it repeats
 *
 * So all weights can be calculated beforehand, and nothing is rounded: after
 * hours, not a single sample is missing.
 *
 * This isn't part of the console. ../hw/dsp.ts passes on what the speakers would
 * get (`onSound`), and whoever plays it converts it with this.
 */

const TAPS = 16;
/** The highest tone that's kept, as part of what the lower rate can carry.
 *  Between that and 1, the filter gets from "all" to "nothing". */
const HIGHEST = 0.92;

/** Greatest common divisor: of 32000 and 48000 it's 16000. */
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

export class RateConverter {
  /** What came out, left and right in turn. */
  out = new Float32Array(4096);
  /** The last old samples, which the next ones still need. */
  private readonly past = new Float32Array(2 * TAPS);
  /** Those, and the new ones behind them. */
  private samples = new Float32Array(0);
  /** The rates that everything below is for, in samples per second. */
  private from = 0;
  private to = 0;
  /** Places between two old samples, and how many of them from one new sample
   *  to the next. */
  private places = 1;
  private step = 1;
  /** The place of the next new sample. */
  private at = 0;
  /** 16 for each place. */
  private weights = new Float32Array(0);

  /** Calculate the weights for a pair of rates. This is slow, but games change
   *  their rate rarely, if ever. */
  private setRates(from: number, to: number): void {
    [this.from, this.to] = [from, to];
    const common = gcd(from, to);
    this.places = to / common;
    this.step = from / common;
    this.at = 0;
    // To a lower rate, tones that it can't carry have to go.
    const cutoff = HIGHEST * Math.min(1, to / from);
    this.weights = new Float32Array(this.places * TAPS);
    for (let place = 0; place < this.places; place++) {
      let sum = 0;
      for (let tap = 0; tap < TAPS; tap++) {
        const x = tap - (TAPS / 2 - 1) - place / this.places;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x * cutoff) / (Math.PI * x * cutoff);
        // Blackman's window: fades the endless sin(x) / x out over 16 weights.
        const t = x / (TAPS / 2);
        const window = Math.abs(t) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * t) + 0.08 * Math.cos(2 * Math.PI * t);
        sum += this.weights[place * TAPS + tap] = sinc * window;
      }
      // Together they make 1, or the volume would tremble.
      for (let tap = 0; tap < TAPS; tap++) this.weights[place * TAPS + tap] /= sum * 32768; // to -1 ... 1
    }
  }

  /** Convert `count` pairs. Returns how many pairs are in `out`. */
  convert(input: Int16Array, count: number, from: number, to: number): number {
    if (from !== this.from || to !== this.to) this.setRates(from, to);
    const { past, places, step, weights } = this;
    // The past and the new ones in one piece.
    if (this.samples.length < 2 * (TAPS + count)) this.samples = new Float32Array(2 * (TAPS + count));
    const { samples } = this;
    samples.set(past);
    for (let i = 0; i < 2 * count; i++) samples[2 * TAPS + i] = input[i];

    // Room for all that can come out.
    const most = 2 * (Math.ceil((count * places) / step) + 1);
    if (this.out.length < most) this.out = new Float32Array(most);
    const { out } = this;
    let { at } = this; // place, counted from the start of `samples`
    let n = 0;
    for (; at < count * places; at += step) {
      const place = at % places;
      let i = 2 * ((at - place) / places);
      let w = place * TAPS;
      let [left, right] = [0, 0];
      for (let tap = 0; tap < TAPS; tap++, w++, i += 2) {
        left += samples[i] * weights[w];
        right += samples[i + 1] * weights[w];
      }
      out[n++] = left;
      out[n++] = right;
    }
    // The next call begins `count` samples further on.
    this.at = at - count * places;
    past.set(samples.subarray(2 * count, 2 * (count + TAPS)));
    return n / 2;
  }
}
