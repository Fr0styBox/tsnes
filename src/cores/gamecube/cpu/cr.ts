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
 * These are chosen so that all 16 combinations can be written this way too:
 * instructions exist that set the bits to anything.
 */

export const LT = 8;
export const GT = 4;
export const EQ = 2;
export const SO = 1;

/** Upper half of the number for a 4-bit field value. */
export const encodeHigh = (v: number): number =>
  (v & GT ? 0 : 0x80000000 | 0) | (v & LT ? 0x40000000 : 0) | (!(v & LT) !== !(v & SO) ? 0x20000000 : 0) | 0x100;
/** Lower half. */
export const encodeLow = (v: number): number => (v & EQ ? 0 : 1);

export function decode(low: number, high: number): number {
  return ((high >>> 30) & 1 ? LT : 0) | ((high | 0) >= 0 && (high | low) !== 0 ? GT : 0) |
    (low === 0 ? EQ : 0) | (((high >>> 29) ^ (high >>> 30)) & 1 ? SO : 0);
}
