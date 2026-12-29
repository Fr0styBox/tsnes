/**
 * Arithmetic that the CPU can't do itself.
 *
 * An ARM7 can multiply, but not divide. The BIOS does it the way it is taught in
 * school, only in binary: line up the divisor with the front of the number, and
 * then, digit by digit, see whether it fits.
 *
 * CPU が自分ではできない計算。
 *
 * ARM7 は、かけ算はできるが、割り算はできない。BIOS は、学校で習う筆算を 2
 * 進数でする。割る数を割られる数の先頭に合わせ、1 桁ずつ、引けるかどうかを
 * 見ていく。
 */

import type { Arm7tdmi } from "../cpu/arm7tdmi";
import { PROGRESS, spend } from "./step";

/** What a division takes besides its digits, and for each digit.
 *  割り算にかかる時間。桁によらない分と、1 桁あたりの分。 */
const DIVISION = 20;
const DIGIT = 13;

/**
 * SWI 06h: R0 / R1. The quotient goes to R0, the remainder to R1, and the
 * quotient without its sign to R3.
 *
 * It is rounded towards zero, and the remainder has the sign of the number:
 * -7 / 2 is -3, remainder -1.
 *
 * The result is there at once. The rest is only waiting, for as long as the
 * original has to calculate, with R11 counting the digits.
 *
 * SWI 06h: R0 / R1。商が R0、余りが R1、符号を取った商が R3 に入る。
 *
 * 商は 0 の方へ丸める。余りの符号は、割られる数と同じ。-7 / 2 なら、商は -3 で
 * 余りは -1。
 *
 * 結果はすぐに出る。残りの時間は、本物が計算にかけるのと同じだけ待つ。桁数は
 * R11 で数える。
 */
export function divide(cpu: Arm7tdmi): boolean {
  const { r } = cpu;
  const number = r[0];
  const divisor = r[1];

  // The original never comes back from a division by zero, except for a few
  // numbers. Neither do we.
  // 0 で割ると、本物はいくつかの数の場合を除いて戻ってこない。ここでも同じ。
  if (divisor === 0 && number !== 0 && number !== 1 && number !== -1) return false;

  if (r[PROGRESS] === 0) {
    r[PROGRESS] = 1 + digits(Math.abs(number), Math.abs(divisor));
    spend(cpu, DIVISION);
  }
  if (--r[PROGRESS] > 0) {
    spend(cpu, DIGIT - 1);
    return false;
  }

  const quotient = divisor === 0 ? Math.sign(number) : Math.trunc(number / divisor);
  r[0] = quotient;
  r[1] = divisor === 0 ? number : number % divisor;
  r[3] = Math.abs(quotient);
  return true;
}

/** How often the divisor can be doubled until it is larger than half of the
 *  number. This is how many digits the result has, minus one.
 *  割る数を何回 2 倍にすると、割られる数の半分を超えるか。結果の桁数から 1
 *  を引いた数になる。 */
function digits(number: number, divisor: number): number {
  let count = 0;
  if (divisor === 0) return count;
  while (divisor <= Math.floor(number / 2)) {
    divisor *= 2;
    count++;
  }
  return count;
}

/** SWI 07h: the same with R0 and R1 exchanged. ARM's own library has them in
 *  this order.
 *  SWI 07h: R0 と R1 を入れ替えただけで、同じもの。ARM のライブラリがこの
 *  順番を使っている。 */
export function divideArm(cpu: Arm7tdmi): boolean {
  const { r } = cpu;
  if (r[PROGRESS] === 0) {
    const number = r[1];
    r[1] = r[0];
    r[0] = number;
    spend(cpu, 3);
  }
  return divide(cpu);
}
