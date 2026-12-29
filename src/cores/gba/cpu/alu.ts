/**
 * The arithmetic parts of the ARM7TDMI: the barrel shifter and the adder.
 *
 * == The barrel shifter ==
 *
 * What sets ARM apart from most processors of its time: the second operand of
 * nearly every instruction passes through a shifter on its way to the ALU, at
 * no extra cost. `ADD r0, r1, r2, LSL #2` computes r1 + r2 * 4 in one cycle,
 * which is how compilers index arrays and multiply by small constants.
 *
 *   LSL  logical shift left      zeros come in from the right
 *   LSR  logical shift right     zeros come in from the left
 *   ASR  arithmetic shift right  copies of the sign bit come in from the left
 *   ROR  rotate right            what falls out on the right comes in left
 *
 * The last bit that fell out goes into the carry flag, if the instruction
 * sets flags and isn't an addition or subtraction, which make their own.
 *
 * The amount is either in the instruction (5 bits: 0-31) or in the lowest
 * byte of a register (0-255). The two treat 0 differently. A register that
 * holds 0 means "leave it alone". In the instruction, LSL #0 means that too,
 * but for the other three it would be a waste, so the encoding is used for
 * something else: LSR #0 and ASR #0 mean 32, and ROR #0 is RRX, a rotation by
 * one through the carry flag.
 *
 * A function here can only return one number. So the result is returned, and
 * the carry is left in `carryOut`.
 */

export const enum Shift {
  LSL,
  LSR,
  ASR,
  ROR,
}

/** Carry (0 or 1) of the latest shift or addition. */
export let carryOut = 0;
/** Overflow (0 or 1) of the latest addition. */
export let overflowOut = 0;

/** Shift by an amount from the instruction (0-31). */
export function shiftByImmediate(type: Shift, value: number, amount: number, carryIn: number): number {
  switch (type) {
    case Shift.LSL:
      if (amount === 0) {
        carryOut = carryIn;
        return value;
      }
      carryOut = (value >>> (32 - amount)) & 1;
      return value << amount;
    case Shift.LSR:
      if (amount === 0) {
        // LSR #32
        carryOut = value >>> 31;
        return 0;
      }
      carryOut = (value >>> (amount - 1)) & 1;
      return value >>> amount;
    case Shift.ASR:
      if (amount === 0) {
        // ASR #32: nothing but copies of the sign.
        carryOut = value >>> 31;
        return value >> 31;
      }
      carryOut = (value >>> (amount - 1)) & 1;
      return value >> amount;
    default:
      if (amount === 0) {
        // RRX: 33 bits in a circle, the carry flag being one of them.
        carryOut = value & 1;
        return (value >>> 1) | (carryIn << 31);
      }
      carryOut = (value >>> (amount - 1)) & 1;
      return (value >>> amount) | (value << (32 - amount));
  }
}

/** Shift by the lowest byte of a register (0-255). */
export function shiftByRegister(type: Shift, value: number, amount: number, carryIn: number): number {
  if (amount === 0) {
    carryOut = carryIn;
    return value;
  }
  // JavaScript only looks at the lowest 5 bits of a shift amount, so 32 and
  // more need cases of their own. The ARM has no such limit.
  switch (type) {
    case Shift.LSL:
      if (amount < 32) return shiftByImmediate(type, value, amount, carryIn);
      carryOut = amount === 32 ? value & 1 : 0;
      return 0;
    case Shift.LSR:
      if (amount < 32) return shiftByImmediate(type, value, amount, carryIn);
      carryOut = amount === 32 ? value >>> 31 : 0;
      return 0;
    case Shift.ASR:
      if (amount < 32) return shiftByImmediate(type, value, amount, carryIn);
      carryOut = value >>> 31;
      return value >> 31;
    default:
      amount &= 31;
      if (amount === 0) {
        // A full turn, or several: the value is back where it was, but its top
        // bit was the last to move.
        carryOut = value >>> 31;
        return value;
      }
      return shiftByImmediate(type, value, amount, carryIn);
  }
}

/**
 * a + b + carryIn, and the flags of that.
 *
 * This one adder does all of ADD, ADC, SUB, SBC, RSB, RSC, CMP and CMN. To
 * subtract b, it adds NOT b plus one, which is the same thing in two's
 * complement. That explains a peculiarity of ARM: after a subtraction, the
 * carry flag is 1 if there was NO borrow, because it is simply the carry of
 * that addition. (On x86 it is the other way round.)
 */
export function addWithCarry(a: number, b: number, carryIn: number): number {
  const result = (a + b + carryIn) | 0;
  // As unsigned numbers, did the sum pass 2^32? JavaScript's numbers have 53
  // exact bits, so it can simply be computed.
  carryOut = (a >>> 0) + (b >>> 0) + carryIn > 0xffffffff ? 1 : 0;
  // As signed numbers, overflow means: both operands have the same sign, and
  // the result has the other one.
  overflowOut = ((a ^ result) & (b ^ result)) >>> 31;
  return result;
}
