/**
 * What stfs stores: the double in a register as a single, WITHOUT rounding.
 *
 * Registers always hold doubles. Instructions that calculate in single
 * precision round their results, so that these fit into a single exactly,
 * and stfs has nothing left to decide: it just picks the bits that a single
 * has. If a program stores a double that doesn't fit (compilers put an frsp
 * in between, which rounds), the bits that are too many are simply missing,
 * and an exponent that is too large comes out as nonsense.
 *
 *             sign   exponent      fraction
 *   double     1     11 bits       52 bits
 *   single     1      8 bits       23 bits
 *
 * Compiled code only calls this for the rare values where rounding, which is
 * what WebAssembly offers, would give something else (../jit/floats.ts).
 *
 * Checked against Dolphin with tests/gekko_golden.ts.
 */

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer); // [low, high]

/** The bits of the single, as a 32-bit integer. */
export function singleBits(v: number): number {
  if (v !== v) return 0x7fc00000; // the only NaN here, see gekko.ts
  f64[0] = v;
  const [low, high] = u32;
  const exponent = (high >>> 20) & 0x7ff; // off by 1023, a single's by 127
  const bits = (high << 3) | (low >>> 29); // the 32 bits that follow the first three
  if (exponent >= 874 && exponent <= 896) { // below 2^-126, and at least 2^-149
    // Too small for an ordinary single: these have no leading one that goes
    // without saying, so it has to be written, and moved to where it belongs.
    return (high & 0x80000000) | ((0x800000 | (bits & 0x7fffff)) >>> (897 - exponent));
  }
  // A double's exponent has three bits more. In numbers that fit, those are
  // copies of the (inverted) top bit, so leave them out: take the top two
  // bits, skip three, and take the next 30.
  return (high & 0xc0000000) | (bits & 0x3fffffff);
}
