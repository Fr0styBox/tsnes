/**
 * The RDP's lookup ROMs, computed once and placed in the machine's
 * memory, where both the reference renderer and compiled code read them.
 *
 * RDP の参照表 ROM。一度だけ計算してエミュレーターのメモリに置き、基準
 * レンダラーもコンパイル済みのコードもそこから読む。
 */

import { type N64Memory, RDP_TABLES } from "../memory";

/** 1/W for perspective correction: 64 pairs of i32 (base, slope).
 *  透視補正（perspective correction）用の 1/W。i32 の組（基準値、傾き）が 64
 *  個。 */
export const PERSPECTIVE = RDP_TABLES;
/** Two 4x4 ordered-dither matrices, magic square then Bayer; bytes.
 *  4x4 の組織的ディザ（ordered dither）の行列が 2 つ。魔方陣、ベイヤーの順で、1
 *  要素 1 バイト。 */
export const DITHER = RDP_TABLES + 0x200;
/** The blender's divider: 16 divisors x 2048 dividends; bytes.
 *  ブレンダの除算器: 除数 16 通り×被除数 2048 通り。1 要素 1 バイト。 */
export const DIVIDER = RDP_TABLES + 0x8000;

/**
 * W is normalized to 1.xxxxxx yyyyyyyy: the top six fraction bits pick a
 * segment, the low eight interpolate along it. The base is 2^20/(64+i)
 * rounded; the slope is what the chip's ROM holds (it isn't quite the
 * difference between neighbouring bases). One base is off by one.
 *
 * W は 1.xxxxxx yyyyyyyy の形に正規化される。小数部の上位 6 ビットで区間を
 * 選び、下位 8 ビットでその中を補間する。基準値は 2^20/(64+i)を丸めたもの。傾き
 * は、チップの ROM に入っている値（隣り合う基準値の差とは少し違う）。基準値の
 * うち 1 つは、1 だけずれている。
 */
const PERSPECTIVE_SLOPES = [
  252, 244, 238, 230, 223, 218, 210, 205, 200, 194, 189, 184, 179, 175, 170, 166,
  162, 157, 155, 150, 147, 143, 140, 137, 134, 131, 128, 125, 123, 120, 117, 115,
  113, 110, 108, 106, 104, 102, 100, 98, 96, 94, 92, 91, 89, 87, 86, 85,
  83, 81, 80, 79, 77, 76, 74, 74, 72, 71, 70, 69, 67, 67, 65, 65,
];

const MAGIC_SQUARE = [0, 6, 1, 7, 4, 2, 5, 3, 3, 5, 2, 4, 7, 1, 6, 0];
const BAYER = [0, 4, 1, 5, 4, 0, 5, 1, 3, 7, 2, 6, 7, 3, 6, 2];

/**
 * The blender divides by the sum of its two weights to average colors.
 * It does so with a non-restoring divider that keeps only three bits of
 * remainder: each step adds or subtracts the divisor depending on the
 * previous quotient bit. That is exact for sensible inputs; dividends
 * too large for the divisor give garbage, and games do hit those.
 *
 * ブレンダは、色を平均するために、2 つの重みの合計で割る。使われているのは非
 * 回復型（non-restoring）の除算器で、剰余を 3 ビットしか保持しない。各ステップ
 * では、直前の商のビットに応じて、除数を足すか引くかする。普通の入力なら結果は
 * 正確。被除数が除数に対して大きすぎると無意味な値になるが、実際にそうなる
 * ゲームもある。
 */
function divide(divisor: number, dividend: number): number {
  const inverse = ~divisor & 15;
  // The first subtraction is assumed not to fit, so step one adds back.
  // 最初の引き算は引けないものとみなすので、最初のステップでは足し戻す。
  let remainder = (inverse + (dividend >> 8) + 1) & 7;
  let quotient = 0;
  for (let bit = 7; bit >= 0; bit--) {
    const next = (remainder << 1) | ((dividend >> bit) & 1);
    const subtract = quotient & (2 << bit);
    const sum = subtract ? inverse + next + 1 : divisor + next;
    remainder = sum & 7;
    if (sum & 16) quotient |= 1 << bit;
  }
  return quotient;
}

export function writeTables(mem: N64Memory): void {
  for (let i = 0; i < 64; i++) {
    mem.i32[(PERSPECTIVE >> 2) + i * 2] = Math.round(0x100000 / (64 + i));
    mem.i32[(PERSPECTIVE >> 2) + i * 2 + 1] = -4 * PERSPECTIVE_SLOPES[i];
  }
  mem.i32[(PERSPECTIVE >> 2) + 12]--; // the ROM has 0x3a83 here / ROM のこの位置の値は 0x3a83
  mem.u8.set(MAGIC_SQUARE, DITHER);
  mem.u8.set(BAYER, DITHER + 16);
  for (let i = 0; i < 0x8000; i++) mem.u8[DIVIDER + i] = divide(i >> 11, i & 0x7ff);
}
