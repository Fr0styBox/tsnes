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
import { multiplyCycles } from "../cpu/multiplier";
import { PROGRESS, spend, wait } from "./step";

/** What a division takes besides its digits, and what each digit takes: once to
 *  line up the divisor, once to see whether it can be subtracted.
 *  (Test ROM: mGBA's timing suite, "BIOS Division".)
 *  割り算にかかる時間。桁によらない分と、1 桁ごとの分。桁ごとの分は、割る
 *  数の位置を合わせるときと、引けるかどうかを調べるときの 2 回かかる。
 *  （テスト ROM: mGBA の timing の"BIOS Division"） */
const DIVISION = 8;
const ALIGN = 5;
const SUBTRACT = 8;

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
    spend(cpu, DIVISION);
    r[PROGRESS] = 1 + digitsTime(Math.abs(number), Math.abs(divisor));
  }
  if (!wait(cpu)) return false;

  // 0 / 0 is 1: zero "fits", once. (Test ROM: mGBA's "BIOS math tests".)
  // 0 / 0 は 1 になる。0 が 1 回「入る」ため。（テスト ROM: mGBA の"BIOS math
  // tests"）
  const quotient = divisor === 0 ? (number < 0 ? -1 : 1) : Math.trunc(number / divisor);
  r[0] = quotient;
  r[1] = divisor === 0 ? number : number % divisor;
  r[3] = Math.abs(quotient);
  return true;
}

/**
 * How long the digits of a division take. There are two loops. The first doubles
 * the divisor until it is larger than half of the number, 5 cycles each time.
 * The second goes back the same way, 8 cycles for each digit of the result. If
 * the divisor becomes exactly half of the number, the first one ends a round
 * earlier.
 *
 * 割り算の桁の部分にかかる時間。ループが 2 つある。1 つ目は、割る数が割られる
 * 数の半分を超えるまで 2 倍にしていき、1 回に 5 サイクルかかる。2 つ目は同じ
 * 道を戻り、結果の 1 桁ごとに 8 サイクルかかる。割る数がちょうど
 * 半分になったときは、1 つ目のループが 1 回早く終わる。
 */
function digitsTime(number: number, divisor: number): number {
  const half = Math.floor(number / 2);
  let rounds = 1;
  if (divisor > 0) for (; divisor < half; divisor *= 2) rounds++;
  const digits = divisor > 0 && divisor === half ? rounds + 1 : rounds;
  return ALIGN * rounds + SUBTRACT * digits;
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

// ---- square root / 平方根 ----------------------------------------------------------

/** Once, for each doubling of the first guess, and for each round besides its
 *  division. (Test ROM: mGBA's timing suite, "BIOS Sqrt", 2 and 3.)
 *  時間。全体で 1 回の分、最初の見当を 2 倍にするごとの分、割り算以外で 1
 *  周ごとにかかる分。（テスト ROM: mGBA の timing の"BIOS Sqrt"と、その 2、
 *  3） */
const SQUARE_ROOT = 12;
const DOUBLING = 6;
const ROUND = 6;

/**
 * SWI 08h: the square root of R0, without what is behind the point.
 *
 * This is Newton's method. Say 8 is a guess for the root of 40. 40 / 8 is 5, so
 * the root must be between 5 and 8. The middle, 6, is a better guess. Once it
 * doesn't get any smaller, that is the result. The first guess is a power of two
 * that can't be too small.
 *
 * The result has only one right value, however it is found. We go the original's
 * way for the time: how many rounds it takes, and how many digits each division
 * has.
 *
 * SWI 08h: R0 の平方根。小数点以下は切り捨てる。
 *
 * ニュートン法を使う。40 の平方根を 8 と見当をつけたとする。40 / 8 は 5
 * なので、平方根は 5 と 8 の間にある。真ん中の 6 のほうが、よい見当になる。
 * これを繰り返し、それ以上小さくならなくなったら、それが答え。最初の見当には、
 * 小さすぎることのない 2 のべき乗を使う。
 *
 * どう求めても、正しい答えは 1 つしかない。本物と同じ手順にしているのは、
 * 時間のため。何周するか、それぞれの割り算が何桁になるかで、時間が決まる。
 */
export function squareRoot(cpu: Arm7tdmi): boolean {
  const { r } = cpu;
  if (r[PROGRESS] > 0) return wait(cpu);
  const number = r[0] >>> 0;
  let cycles = SQUARE_ROOT;

  let guess = 1;
  for (let rest = number; guess < rest; rest = Math.floor(rest / 2)) {
    guess *= 2;
    cycles += DOUBLING;
  }
  for (;;) {
    cycles += ROUND + digitsTime(number, guess);
    // For the root of 0, the guess goes down to 0 as well, and 0 / 0 is 1.
    // 0 の平方根では見当も 0 まで下がり、0 / 0 は 1 になる。
    const quotient = guess === 0 ? 1 : Math.floor(number / guess);
    const better = Math.floor((guess + quotient) / 2);
    if (better >= guess) break;
    guess = better;
  }
  r[0] = guess;
  return wait(cpu, cycles);
}

// ---- angles / 角度 -----------------------------------------------------------------

/** Besides the time for multiplying. The first is measured (test ROM: mGBA's
 *  timing suite, "BIOS ArcTan"), the second is an estimate.
 *  乗算以外の時間。1 つ目は測定値（テスト ROM: mGBA の timing の"BIOS
 *  ArcTan"）、2 つ目は推定。 */
const ARC_TANGENT = 35;
const ARC_TANGENT_2 = 30;

/**
 * SWI 09h: the angle whose tangent is R0. The tangent has 14 bits behind the
 * point, so 4000h is 1. Angles are measured in parts of a circle: 10000h is
 * all the way around, and 2000h is 45 degrees.
 *
 * There is a series for it: x - x^3/3 + x^5/5 - x^7/7... The numbers in `SERIES`
 * have been adjusted so that eight parts are enough. A2F9h / 10000h is 2 / pi,
 * for the unit.
 *
 * It only works from -45 to 45 degrees. Beyond that, the result is wrong, and
 * the original's is wrong in the same way.
 *
 * SWI 09h: 正接（タンジェント）が R0 になる角度。正接の小数部は 14 ビットで、
 * 4000h が 1。角度は円周を分割した単位で表し、10000h で 1 周、2000h で 45
 * 度になる。
 *
 * これには級数がある。x - x^3/3 + x^5/5 - x^7/7... `SERIES` の数は、8 項で
 * 足りるように調整したもの。A2F9h / 10000h は 2 / pi で、単位を合わせるために
 * 掛かっている。
 *
 * 使えるのは -45 度から 45 度まで。それを超えると結果は間違ったものになるが、
 * 本物も同じように間違える。
 */
export function arcTangent(cpu: Arm7tdmi): boolean {
  const { r } = cpu;
  if (r[PROGRESS] > 0) return wait(cpu);
  const cycles = ARC_TANGENT + angleTime(r[0]);
  r[0] = angle(cpu, r[0]);
  return wait(cpu, cycles);
}

/** The factors of x^15, x^13 and so on, down to x.
 *  x^15、x^13 と続き、x までの係数。 */
const SERIES = [0xa9, 0x390, 0x91c, 0xfb6, 0x16aa, 0x2081, 0x3651, 0xa2f9];

/** It leaves -x^2 in R1 and the sum in R3. / R1 には -x^2、R3 には和が残る。 */
function angle({ r }: Arm7tdmi, tangent: number): number {
  const square = -(Math.imul(tangent, tangent) >> 14);
  let sum = 0;
  for (const factor of SERIES) sum = (Math.imul(sum, square) >> 14) + factor;
  r[1] = square;
  r[3] = sum;
  return Math.imul(tangent, sum) >> 16;
}

/** The time for the multiplications in `angle`. It depends on how many bytes one
 *  of the two numbers has (../cpu/multiplier.ts).
 *  `angle` の中の乗算にかかる時間。2 つの数の片方が何バイトあるかで決まる
 *  （../cpu/multiplier.ts）。 */
function angleTime(tangent: number): number {
  const square = -(Math.imul(tangent, tangent) >> 14);
  let cycles = 2 * multiplyCycles(tangent, true);
  let sum = SERIES[0];
  for (let i = 1; i < SERIES.length; i++) {
    cycles += multiplyCycles(sum, true);
    sum = (Math.imul(sum, square) >> 14) + SERIES[i];
  }
  return cycles;
}

/**
 * SWI 0Ah: the direction of the point (R0, R1) as seen from (0, 0), from 0 to
 * FFFFh. This is how an enemy knows where to look.
 *
 * The tangent is y / x. Where that would be more than 1, beyond 45 degrees, x and
 * y change places, and the angle is measured from the vertical axis.
 *
 * SWI 0Ah: (0, 0) から見た点 (R0, R1) の方向。0 から FFFFh まで。敵が、どちらを
 * 向けばよいかを知るのに使う。
 *
 * 正接は y / x。これが 1 を超えるところ、つまり 45 度より急なところでは、x と y
 * を入れ替え、縦の軸から角度を測る。
 */
export function arcTangent2(cpu: Arm7tdmi): boolean {
  const { r } = cpu;
  if (r[PROGRESS] > 0) return wait(cpu);
  const x = r[0];
  const y = r[1];
  let cycles = ARC_TANGENT_2;
  if (y === 0) r[0] = x < 0 ? 0x8000 : 0;
  else if (x === 0) r[0] = y < 0 ? 0xc000 : 0x4000;
  else {
    const steep = Math.abs(y) > Math.abs(x);
    const number = (steep ? x : y) << 14;
    const divisor = steep ? y : x;
    const tangent = Math.trunc(number / divisor);
    cycles += DIVISION + digitsTime(Math.abs(number), Math.abs(divisor)) + ARC_TANGENT + angleTime(tangent);
    if (steep) r[0] = (y < 0 ? 0xc000 : 0x4000) - angle(cpu, tangent);
    else r[0] = (x < 0 ? 0x8000 : 0) + angle(cpu, tangent);
    r[0] &= 0xffff;
  }
  // The original comes back with the address it returned to in R3. Ours is the
  // same (program.ts).
  // 本物では、戻り先だったアドレスが R3 に残る。自作の BIOS でも同じ
  // アドレスになる（program.ts）。
  r[3] = r[14];
  return wait(cpu, cycles);
}
