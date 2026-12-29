/**
 * Floating-point arithmetic as the VR4300 does it, to the last bit: all four
 * rounding modes, and a report of what went less than perfectly.
 *
 * == What JavaScript lacks ==
 *
 * Its numbers are IEEE doubles, like the FPU's, and the basic operations are
 * exact in the same sense: the true result, rounded to the nearest double.
 * But the FPU can also be told to round up, down or towards zero, and it notes
 * whether there was anything to round ("inexact"). JavaScript can't, and
 * neither can WebAssembly. Both can be had from the error.
 *
 * == Error-free transformations ==
 *
 * The error of a rounded sum is itself a double, and can be computed with
 * nothing but more rounded sums (Knuth). The same is true for products
 * (Dekker), after cutting each factor in two halves whose products fit. So
 *
 *     a + b  =  s + err       exactly
 *
 * If err is 0, the result is exact. If it is positive, s is below the true
 * value, so rounding up means taking the next number after s. The code only
 * ever needs err's sign.
 *
 * Quotients and square roots have no such err, but their remainders do:
 * a - q * b is positive if q is too small.
 *
 * == Singles ==
 *
 * have so few digits that a double holds the product of two of them exactly.
 * For sums, quotients and roots, one rounding to double and another to single
 * gives the right result. That isn't true for any two formats, but it is as
 * soon as one has more than twice the digits of the other (Figueroa, 1995).
 *
 * == What this FPU refuses to do ==
 *
 * Numbers near zero that no longer have all their digits ("denormals") would
 * need extra hardware. The VR4300 has none. It raises "unimplemented
 * operation" and leaves the work to the operating system; games had none for
 * that, so they set a flag, FS, that makes such results zero.
 */

/** What an operation reports. Three fields of the FPU's control register have
 *  these bits in this order (cop1.ts). */
export const INEXACT = 1;
export const UNDERFLOW = 2;
export const OVERFLOW = 4;
export const DIVISION = 8; // by zero
export const INVALID = 16; // like 0/0, or the root of -1
export const UNIMPLEMENTED = 32;

/** Rounding modes. */
export const enum Round { Nearest, Zero, Up, Down }

export const MIN_NORMAL_S = 2 ** -126;
export const MIN_NORMAL_D = 2 ** -1022;
const MAX_S = (2 - 2 ** -23) * 2 ** 127;
const MAX_D = Number.MAX_VALUE;

/** To take doubles apart: the upper word has the sign, 11 bits of exponent
 *  and the first 20 digits. */
const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);

/** 2^n, for any n that isn't a denormal. */
function power(n: number): number {
  u32[0] = 0;
  u32[1] = (n + 1023) << 20;
  return f64[0];
}

export class FloatMath {
  /** What the last operation had to report. */
  cause = 0;
  /** Set these two before each. `flush`: tiny results become zero. If not,
   *  they are refused. */
  mode = Round.Nearest;
  flush = false;

  // Operands must be neither denormal nor NaN. NaN as a result means "invalid".

  add(a: number, b: number, single: boolean): number {
    this.cause = 0;
    let sum = a + b;
    if (sum === 0) {
      // Zero has a sign. If it came from 1 - 1, that depends on the mode.
      return a === 0 && Object.is(a, b) ? a : this.mode === Round.Down ? -0 : 0;
    }
    let scale = 0;
    if (!Number.isFinite(sum)) {
      if (sum !== sum) return this.invalid(); // infinity - infinity
      if (!Number.isFinite(a) || !Number.isFinite(b)) return sum;
      scale = 2;
      a /= 4;
      b /= 4;
      sum = a + b;
    }
    const part = sum - a; // what became of b
    const error = a - (sum - part) + (b - part);
    return this.finish(sum, error, scale, single);
  }

  multiply(a: number, b: number, single: boolean): number {
    this.cause = 0;
    if (a === 0 || b === 0 || !Number.isFinite(a) || !Number.isFinite(b)) {
      const product = a * b;
      return product === product ? product : this.invalid(); // 0 * infinity
    }
    if (single) return this.finish(a * b, 0, 0, true);
    const scale = exponent(a) + exponent(b);
    a = digits(a);
    b = digits(b);
    const product = a * b;
    return this.finish(product, productError(a, b, product), scale, false);
  }

  divide(a: number, b: number, single: boolean): number {
    this.cause = 0;
    if (a === 0 || b === 0 || !Number.isFinite(a) || !Number.isFinite(b)) {
      const quotient = a / b;
      if (quotient !== quotient) return this.invalid(); // 0 / 0, infinity / infinity
      if (b === 0 && Number.isFinite(a)) this.cause = DIVISION;
      return quotient;
    }
    if (single) return this.finish(a / b, 0, 0, true);
    const scale = exponent(a) - exponent(b);
    a = digits(a);
    b = digits(b);
    const quotient = a / b;
    const back = quotient * b;
    const rest = a - back - productError(quotient, b, back);
    return this.finish(quotient, b > 0 ? rest : -rest, scale, false);
  }

  root(a: number, single: boolean): number {
    this.cause = 0;
    if (a < 0) return this.invalid();
    if (a === 0 || a === Infinity) return a; // the root of -0 is -0
    if (single) return this.finish(Math.sqrt(a), 0, 0, true);
    let scale = exponent(a);
    a = digits(a);
    if (scale & 1) {
      a *= 2;
      scale--;
    }
    const root = Math.sqrt(a);
    const back = root * root;
    return this.finish(root, a - back - productError(root, root, back), scale / 2, false);
  }

  /** A double to a single, or a 32-bit integer to either. */
  convert(a: number, single: boolean): number {
    this.cause = 0;
    return a === 0 || !Number.isFinite(a) ? a : this.finish(a, 0, 0, single);
  }

  /** A 64-bit integer to either. The chip can't do those with more than 55
   *  digits. */
  fromLong(low: number, high: number, single: boolean): number {
    this.cause = 0;
    if (high >> 23 !== high >> 31) {
      this.cause = UNIMPLEMENTED;
      return 0;
    }
    return this.add(high * 2 ** 32, low >>> 0, single) || 0; // never -0
  }

  /** To an integer. What doesn't fit is refused; for 64 bits that begins
   *  where a double has no digits left after the point, at 2^53. */
  toInteger(a: number, mode: Round, long: boolean): number {
    const n = roundToInteger(a, mode);
    const fits = long ? Math.abs(n) < 2 ** 53 : n >= -(2 ** 31) && n < 2 ** 31;
    this.cause = !fits ? UNIMPLEMENTED : n === a ? 0 : INEXACT; // NaN doesn't fit
    return n;
  }

  private invalid(): number {
    this.cause = INVALID;
    return NaN;
  }

  /**
   * The last step of everything: round `value` * 2^scale, which misses the
   * true result by something with the sign of `error`, and see if it fits.
   */
  private finish(value: number, error: number, scale: number, single: boolean): number {
    const { mode } = this;
    // Round 1.xxx, away from the limits of the exponent.
    scale += exponent(value);
    value = digits(value);
    let result = value;
    if (single) {
      result = Math.fround(value);
      error = value - result || error;
    }
    const down = error < 0 && (mode === Round.Down || (mode === Round.Zero && result > 0));
    const up = error > 0 && (mode === Round.Up || (mode === Round.Zero && result < 0));
    if (down || up) {
      let step = single ? 2 ** -23 : 2 ** -52;
      // Numbers just below 1 are twice as close to each other.
      if ((result === 1 && down) || (result === -1 && up)) step /= 2;
      result += up ? step : -step;
    }

    const size = Math.abs(result);
    if (size >= 2) {
      result /= 2;
      scale++;
    } else if (size < 1) {
      result *= 2;
      scale--;
    }
    const most = single ? 127 : 1023;
    if (scale > most) {
      this.cause = OVERFLOW | INEXACT;
      // Infinity, or the largest number if rounding goes the other way.
      const beyond = mode === Round.Nearest || mode === (result > 0 ? Round.Up : Round.Down);
      return (result > 0 ? 1 : -1) * (beyond ? Infinity : single ? MAX_S : MAX_D);
    }
    if (scale < 1 - most) {
      this.cause = this.flush ? UNDERFLOW | INEXACT : UNIMPLEMENTED;
      const beyond = mode === (result > 0 ? Round.Up : Round.Down);
      return (result > 0 ? 1 : -1) * (beyond ? (single ? MIN_NORMAL_S : MIN_NORMAL_D) : 0);
    }
    this.cause = error === 0 ? 0 : INEXACT;
    return result * power(scale);
  }
}

/** The n in 1.xxx * 2^n. */
function exponent(v: number): number {
  f64[0] = v;
  const field = (u32[1] >>> 20) & 0x7ff;
  if (field) return field - 1023;
  // The sum of two doubles can be so small that it is a denormal.
  f64[0] = v * 2 ** 64;
  return ((u32[1] >>> 20) & 0x7ff) - 1023 - 64;
}

/** And the 1.xxx, with its sign. */
function digits(v: number): number {
  f64[0] = v;
  if ((u32[1] & 0x7ff00000) === 0) f64[0] = v * 2 ** 64;
  u32[1] = (u32[1] & 0x800fffff) | 0x3ff00000;
  return f64[0];
}

/** What a * b misses because it was rounded. */
function productError(a: number, b: number, product: number): number {
  // Multiplying by 2^27 + 1 and taking that away again leaves the upper half
  // of the digits.
  let t = a * 134217729;
  const aHigh = t - (t - a);
  const aLow = a - aHigh;
  t = b * 134217729;
  const bHigh = t - (t - b);
  const bLow = b - bHigh;
  return aLow * bLow - (product - aHigh * bHigh - aLow * bHigh - aHigh * bLow);
}

function roundToInteger(a: number, mode: Round): number {
  switch (mode) {
    case Round.Zero: return Math.trunc(a);
    case Round.Up: return Math.ceil(a);
    case Round.Down: return Math.floor(a);
  }
  // Half way between two, the even one. (Math.round goes up.)
  const below = Math.floor(a);
  const rest = a - below;
  return rest < 0.5 || (rest === 0.5 && below % 2 === 0) ? below : below + 1;
}
