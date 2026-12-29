/**
 * The condition register, in a form that suits recompiled code.
 *
 * A PowerPC compare doesn't set processor flags, as on most machines. It
 * writes one of eight 4-bit fields (less, greater, equal, and "summary
 * overflow"), and a branch names the bit it wants. Nearly always one compare
 * is followed by one branch that asks for one of the four bits, so working
 * out all four each time would be wasted.
 *
 * Instead a field is a 64-bit number from which each bit CAN be worked out.
 * For a compare, that number is simply the difference of the operands, both
 * widened to 64 bits so that it can't overflow:
 *
 *   equal      the low 32 bits are zero
 *   greater    the number is positive
 *   less       bit 62 is set       (as it is in every small negative number)
 *   overflow   bits 61 and 62 differ         (they don't in any difference)
 *
 * For example, comparing 3 with 5 gives -2, 0xfffffffffffffffe: not zero, not
 * positive, and bits 61 and 62 are set. That is "less", and nothing else.
 *
 * These are chosen so that all 16 combinations can be written this way too:
 * instructions exist that set the bits to anything.
 *
 * The interpreter (gekko.ts) uses the functions below. Compiled code has its
 * own version of the same rules: bit(), setBit() and compare() in
 * ../jit/cpu-code.ts.
 */

// The bits of a field, in the order PowerPC has them: "less" comes first, and
// so is the highest. After comparing floats, the last one means "unordered":
// one of them was NaN.
export const LT = 8;
export const GT = 4;
export const EQ = 2;
export const SO = 1;

/**
 * Upper half of the number for a 4-bit field value: bit 63 (here 31) is set
 * unless it's "greater", bit 62 is "less", and bit 61 is the same, or not if
 * there is an overflow. The 0x100 is bit 40, which means nothing. It's there so
 * that the number isn't zero, and with that not positive, if a program wants a
 * field to be "greater" and "equal" at once.
 */
export const encodeHigh = (v: number): number =>
  (v & GT ? 0 : 0x80000000 | 0) | (v & LT ? 0x40000000 : 0) | (!(v & LT) !== !(v & SO) ? 0x20000000 : 0) | 0x100;
/** Lower half. */
export const encodeLow = (v: number): number => (v & EQ ? 0 : 1);

/** The 4-bit value, from both halves. */
export function decode(low: number, high: number): number {
  return ((high >>> 30) & 1 ? LT : 0) | ((high | 0) >= 0 && (high | low) !== 0 ? GT : 0) |
    (low === 0 ? EQ : 0) | (((high >>> 29) ^ (high >>> 30)) & 1 ? SO : 0);
}
