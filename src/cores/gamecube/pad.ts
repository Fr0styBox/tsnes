/**
 * What a GameCube controller says, in two numbers.
 *
 * Twelve buttons, two sticks and two shoulder buttons that know how far they
 * are pressed: 8 bytes, 8 times as much as a NES controller has to say. A
 * JavaScript number holds 53 bits, so it takes two. They have the same layout
 * as the console's own registers (hw/si.ts), with one difference: there, a
 * stick goes from 0 to 255 with 128 in the middle, and here from -128 to 127
 * with 0 in the middle. So 0 and 0 is a controller that nobody touches, as
 * with all other consoles.
 *
 *            31      24 23      16 15       8 7        0
 *   first    buttons  . buttons  . stick x  . stick y       (up is positive)
 *   second   C stick x. C stick y. L        . R
 *
 * ゲームキューブのコントローラーの状態を、2 つの数値で表す。
 *
 * ボタンが 12 個、スティックが 2 本、どこまで押し込んだかが分かる L と R の
 * ボタンが 2 個。全部で 8 バイトあり、NES（ファミコン）のコントローラーの 8 倍
 * になる。JavaScript の数値に入るのは 53 ビットまでなので、2 つ使う。並びは本体
 * のレジスタ（hw/si.ts）と同じだが、1 つだけ違いがある。スティックの値は、本体
 * では 0〜255 で中央が 128、ここでは -128〜127 で中央が 0。そのため、ほかの
 * ゲーム機と同じように、誰も触っていないコントローラーは 0 と 0 になる。
 *
 *          31         24  23         16  15          8  7           0
 *   1 つ目 ボタン       . ボタン       . スティック x . スティック y
 *   2 つ目 Cスティック x. Cスティック y. L            . R
 *
 * スティックの y は、上が正。
 */

/** Buttons, as they are in the first number. / ボタン。1 つ目の数値の中でのビット。 */
export const GcButton = {
  Left: 0x0001_0000,
  Right: 0x0002_0000,
  Down: 0x0004_0000,
  Up: 0x0008_0000,
  Z: 0x0010_0000,
  /** L and R at the very end of their way, where they click.
   *  L と R を、カチッと鳴るいちばん奥まで押し込んだとき。 */
  R: 0x0020_0000,
  L: 0x0040_0000,
  A: 0x0100_0000,
  B: 0x0200_0000,
  X: 0x0400_0000,
  Y: 0x0800_0000,
  Start: 0x1000_0000,
} as const;

/** Nothing is plugged in here. Instead of the first number; it's the bit that
 *  says so in the console's register, too.
 *  ここには何もつながっていない。1 つ目の数値の代わりに使う。本体のレジスタ
 *  でも、このビットが同じことを表す。 */
export const UNPLUGGED = 0x8000_0000;

const BUTTONS = 0x1fff_0000;

/** The first number, from GcButton's bits and the stick, -128 to 127.
 *  1 つ目の数値。GcButton のビットと、-128〜127 のスティックの値から作る。 */
export const packPad = (buttons: number, x: number, y: number): number =>
  ((buttons & BUTTONS) | ((x & 0xff) << 8) | (y & 0xff)) >>> 0;
/** The second number. The shoulder buttons go from 0 to 255.
 *  2 つ目の数値。L と R の押し込み量は 0〜255。 */
export const packMore = (cx: number, cy: number, left: number, right: number): number =>
  (((cx & 0xff) << 24) | ((cy & 0xff) << 16) | ((left & 0xff) << 8) | (right & 0xff)) >>> 0;

// Back again: shifting a byte to the top, and down with >>, keeps its sign.
// 元の値に戻す。バイトをいちばん上までシフトしてから >> で下ろすと、符号が保た
// れる。

export const stickX = (pad: number): number => (pad << 16) >> 24;
export const stickY = (pad: number): number => (pad << 24) >> 24;
export const cStickX = (more: number): number => more >> 24;
export const cStickY = (more: number): number => (more << 8) >> 24;
