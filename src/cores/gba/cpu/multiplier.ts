/**
 * The ARM7TDMI's multiplier: how long it takes, and what it leaves in the
 * carry flag.
 *
 * The product itself needs no explanation, and arm.ts lets JavaScript compute
 * it. But the way the chip gets there can be observed from outside.
 *
 * == Eight bits per cycle, and stopping early ==
 *
 * Multiplying in binary works as at school: for each digit of the multiplier,
 * add the other number (the multiplicand), shifted. This chip takes 8 bits of
 * the multiplier per cycle, lowest first. As soon as all that is left is
 * zeros, it stops. If the multiplication is signed, it can also stop at all
 * ones, because then the rest is just the sign. So multiplying by a small
 * number is faster, and programmers put the smaller number second.
 *
 * == The carry flag ==
 *
 * ARM's manual says that MULS leaves "a meaningless value" in the carry flag.
 * It isn't random, though. It is a leftover of the circuit, and test ROMs
 * compare it with what a real console does. Two ideas explain it.
 *
 * Booth's recoding halves the work. Instead of 0 or 1 times the multiplicand
 * for each bit, take -2, -1, 0, 1 or 2 times for every two bits. (Think of
 * 7 as 8 - 1.) Which one is decided by three neighbouring bits. All of these
 * are easy: times 2 is a shift, and a negative number is all bits inverted,
 * plus 1.
 *
 * A carry-save adder makes adding many numbers fast. What makes addition slow
 * is that a carry may have to run through all the digits. So don't let it: add
 * three numbers, and keep the result as two, one with the sums of each column
 * and one with the carries. Only at the very end are those two added in the
 * ordinary way, by the ALU.
 *
 * Before that, the half with the carries passes through the barrel shifter,
 * and the last bit shifted out of it ends up in the carry flag, as always.
 * That is its bit 31, or, for a 64-bit product that took all four cycles,
 * bit 63.
 *
 * The explanation is due to zayd, who worked it out from ARM's patents and
 * tests on a console: https://bmchtech.github.io/post/multiply/
 */

/** Cycles that the multiplier works, 1 to 4. */
export function multiplyCycles(multiplier: number, signed: boolean): number {
  if (signed) multiplier ^= multiplier >> 31; // all ones count like all zeros
  if (multiplier >>> 8 === 0) return 1;
  if (multiplier >>> 16 === 0) return 2;
  if (multiplier >>> 24 === 0) return 3;
  return 4;
}

/**
 * The carry flag after a 32-bit multiplication, or after a 64-bit one that
 * stopped early.
 *
 * Bit 31 only depends on the bits below it, so 32 bits of everything will do.
 */
export function multiplyCarry(multiplicand: number, multiplier: number, accumulate: number, cycles: number): number {
  if (cycles === 4) {
    // In the last round, only one bit still reaches this far: the "plus 1" of
    // a negative digit. The digit is negative if the top bits are 10.
    return multiplier >>> 30 === 2 ? 1 : 0;
  }
  // The two halves start out with what is to be added to the product, and with
  // the lowest bit of the multiplier, which has no neighbour on its right and
  // is dealt with here: it counts as -1. (The "plus 1" for that is added at
  // the very end, too late to matter.)
  let sums = accumulate;
  let carries = multiplier & 1 ? ~multiplicand : 0;
  for (let shift = 1; shift < 8 * cycles; shift += 2) {
    const digit = (multiplier >>> (shift - 1)) & 7;
    const negative = digit >= 4 && digit < 7;
    let addend = 0; // for 000 and 111
    if (digit === 1 || digit === 2 || digit === 5 || digit === 6) addend = multiplicand;
    else if (digit === 3 || digit === 4) addend = multiplicand << 1;
    if (negative) addend = ~addend;
    addend <<= shift;

    // One carry-save addition. Each column counts its ones: an odd number
    // leaves a 1 in the sum, two or more a carry for the column on the left.
    // The columns that this digit doesn't reach are finished and stay.
    const done = (1 << shift) - 1;
    const majority = (sums & carries) | (carries & addend) | (addend & sums);
    sums = (sums & done) | ((sums ^ carries ^ addend) & ~done);
    // The place where the carries' lowest bit would be is empty after they
    // moved left, so that is where the hardware puts the "plus 1".
    carries = (carries & done) | ((majority & ~done) << 1) | ((negative ? 1 : 0) << shift);
  }
  return carries >>> 31;
}

const MASK_33 = (1n << 33n) - 1n;
const MASK_34 = (1n << 34n) - 1n;

/**
 * The carry flag after a 64-bit multiplication that took all four cycles: bit
 * 63 of the carries.
 *
 * The circuit is only 33 bits wide. After each digit it moves everything two
 * places to the right, and new bits come in on the left. Which ones, so that
 * negative numbers come out right, is a trick from the patents: instead of
 * copying the sign over and over, it adds the opposite of each sign and a
 * constant. The upper half of the number to be added also comes in there, two
 * bits at a time. All of that shows in bit 63, so here is the real thing.
 *
 * (BigInt is slow, but no game multiplies like this and also wants flags.)
 */
export function multiplyLongCarry(
  multiplicand: number,
  multiplier: number,
  accumulateLow: number,
  accumulateHigh: number,
  signed: boolean,
): number {
  const extend = (x: number): bigint => BigInt.asUintN(34, BigInt(signed ? x | 0 : x >>> 0));
  const m = extend(multiplicand);
  const bits = extend(multiplier);
  const accumulate = (BigInt(accumulateHigh >>> 0) << 32n) | BigInt(accumulateLow >>> 0);

  let sums = accumulate & MASK_33;
  let carries = bits & 1n ? ~m & MASK_34 : 0n;
  // For the first digit, line up with column 1: column 0 is finished.
  sums = (accumulate >> 1n) & MASK_33;
  carries = (carries >> 1n) & MASK_33;
  let waiting = accumulate >> 34n;

  for (let shift = 1n; shift < 32n; shift += 2n) {
    const digit = Number((bits >> (shift - 1n)) & 7n);
    const negative = digit >= 4 && digit < 7;
    let addend = 0n;
    if (digit === 1 || digit === 2 || digit === 5 || digit === 6) addend = m;
    else if (digit === 3 || digit === 4) addend = m << 1n;
    if (negative) addend = ~addend;
    addend &= MASK_34;

    const x = addend & MASK_33;
    const majority = (sums & carries) | (carries & x) | (x & sums);
    const nextSums = (sums ^ carries ^ x) >> 2n;
    const nextCarries = ((majority << 1n) | (negative ? 1n : 0n)) >> 2n;
    const opposite = (bit: bigint): bigint => bit ^ 1n;
    const signs = (waiting & 1n) + opposite(carries >> 32n) + opposite(addend >> 33n);
    sums = (nextSums | (signs << 31n)) & MASK_33;
    carries = (nextCarries | (opposite((waiting >> 1n) & 1n) << 32n)) & MASK_33;
    waiting >>= 2n;
  }
  // The lowest bit is column 33 now.
  return Number((carries >> 30n) & 1n);
}
