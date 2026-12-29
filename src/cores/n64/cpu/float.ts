/**
 * Floating-point arithmetic as the VR4300 does it, to the last bit: all four
 * rounding modes, and a report of what went less than perfectly.
 *
 * == What JavaScript lacks ==
 *
 * Its numbers are IEEE doubles, like the FPU's, and the basic operations are
 * exact in the same sense: the true result, rounded to the nearest double. But
 * the FPU can also be told to round up, down or towards zero, and it notes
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
 * Quotients and square roots have no such err, but their remainders do: a - q *
 * b is positive if q is too small.
 *
 * == Singles ==
 *
 * Singles have so few digits that a double holds the product of two of them
 * exactly. For sums, quotients and roots, one rounding to double and another to
 * single gives the right result. That isn't true for any two formats, but it is
 * as soon as one has more than twice the digits of the other (Figueroa, 1995).
 *
 * == What this FPU refuses to do ==
 *
 * Numbers near zero that no longer have all their digits ("denormals") would
 * need extra hardware. The VR4300 has none. It raises "unimplemented operation"
 * and leaves the work to the operating system; games had none for that, so they
 * set a flag, FS, that makes such results zero.
 *
 * VR4300 と最後の 1 ビットまで同じ結果になる浮動小数点演算。4 つの丸めモード
 * すべてに対応し、結果が完全でなければ、その内容も報告する。
 *
 * == JavaScript に足りないもの ==
 *
 * JavaScript の数値は、FPU と同じ IEEE の倍精度（double）で、基本的な演算の正確
 * さも変わらない。真の結果を、最も近い倍精度の数に丸めたものになる。ただし FPU
 * では、上向き、下向き、0 向きの丸めも選べる。丸めが必要だったかどうか
 * （「inexact」、不正確）も記録される。これは JavaScript にも WebAssembly にも
 * できないが、誤差が分かれば、どちらも求められる。
 *
 * == 誤差のない変換（error-free transformation） ==
 *
 * 丸めた和の誤差は、それ自体が倍精度の数になる。しかも、丸めのある足し算と
 * 引き算を重ねるだけで計算できる（Knuth）。積でも同じことが言える（Dekker）。
 * その場合は、部分どうしの積が収まるように、先に各因数を 2 つに分けておく。
 * つまり
 *
 *     a + b  =  s + err       （厳密に等しい）
 *
 * err が 0 なら、結果は正確。正なら、s は真の値より小さいので、上向きに丸める
 * ときは s の次の数を取る。コードで必要になるのは、いつも err の符号だけ。
 *
 * 商と平方根には、このような err がない。代わりに余りを使う。q が小さすぎれば、
 * a - q * b は正になる。
 *
 * == 単精度 ==
 *
 * 単精度（single）は桁数が少ないので、2 つの数の積が倍精度に正確に収まる。和、
 * 商、平方根も、まず倍精度に丸め、それを単精度に丸めれば、正しい結果になる。
 * どの形式の組み合わせでも成り立つわけではないが、一方の桁数がもう一方の 2 倍
 * より多ければ成り立つ（Figueroa、1995）。
 *
 * == この FPU が計算しないもの ==
 *
 * 0 に近すぎて、桁の一部が失われた数（非正規化数、denormal）を扱うには、専用の
 * ハードウェアが要る。VR4300 にはそれがない。「unimplemented operation」（未
 * 実装の演算）の例外を起こし、後の計算は OS に任せる。ゲームにはそのための処理
 * がなかったので、FS というフラグを立てて、そのような結果を 0 にしている。
 */

/** What an operation reports. Three fields of the FPU's control register have
 *  these bits in this order (cop1.ts).
 *  演算が報告する内容。FPU の制御レジスタには、これらのビットをこの順に並べた
 *  フィールドが 3 つある（cop1.ts）。 */
export const INEXACT = 1;
export const UNDERFLOW = 2;
export const OVERFLOW = 4;
export const DIVISION = 8; // by zero / 0 での除算
export const INVALID = 16; // like 0/0, or the root of -1 / 0/0 や、-1 の平方根など
export const UNIMPLEMENTED = 32;

/** Rounding modes. / 丸めモード。 */
export const enum Round { Nearest, Zero, Up, Down }

export const MIN_NORMAL_S = 2 ** -126;
export const MIN_NORMAL_D = 2 ** -1022;
const MAX_S = (2 - 2 ** -23) * 2 ** 127;
const MAX_D = Number.MAX_VALUE;

/** To take doubles apart: the upper word has the sign, 11 bits of exponent
 *  and the first 20 digits.
 *  倍精度の数を分解するためのもの。上位ワードには、符号、11 ビットの指数、仮数
 *  の先頭 20 桁が入っている。 */
const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);

/** 2^n, for any n that isn't a denormal.
 *  2^n。n は、結果が非正規化数にならない範囲ならいくつでもよい。 */
function power(n: number): number {
  u32[0] = 0;
  u32[1] = (n + 1023) << 20;
  return f64[0];
}

export class FloatMath {
  /** What the last operation had to report. / 直前の演算が報告する内容。 */
  cause = 0;
  /** Set these two before each. `flush`: tiny results become zero. If not,
   *  they are refused.
   *  この 2 つは、演算のたびに先に設定する。`flush`: 小さすぎる結果を 0 に
   *  する。false なら計算を拒否する。 */
  mode = Round.Nearest;
  flush = false;

  // Operands must be neither denormal nor NaN. NaN as a result means "invalid".
  // オペランドは、非正規化数でも NaN でもいけない。結果が NaN なら「invalid」
  // （無効な演算）を意味する。

  add(a: number, b: number, single: boolean): number {
    this.cause = 0;
    let sum = a + b;
    if (sum === 0) {
      // Zero has a sign. If it came from 1 - 1, that depends on the mode.
      // 0 にも符号がある。1 - 1 のように計算で 0 になったときは、丸めモードで
      // 決まる。
      return a === 0 && Object.is(a, b) ? a : this.mode === Round.Down ? -0 : 0;
    }
    let scale = 0;
    if (!Number.isFinite(sum)) {
      if (sum !== sum) return this.invalid(); // infinity - infinity / 無限大 - 無限大
      if (!Number.isFinite(a) || !Number.isFinite(b)) return sum;
      scale = 2;
      a /= 4;
      b /= 4;
      sum = a + b;
    }
    const part = sum - a; // what became of b / 実際に加わった b の分
    const error = a - (sum - part) + (b - part);
    return this.finish(sum, error, scale, single);
  }

  multiply(a: number, b: number, single: boolean): number {
    this.cause = 0;
    if (a === 0 || b === 0 || !Number.isFinite(a) || !Number.isFinite(b)) {
      const product = a * b;
      return product === product ? product : this.invalid(); // 0 * infinity / 0 * 無限大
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
                                                        // 0 どうし、無限大どうしの除算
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
    if (a === 0 || a === Infinity) return a; // the root of -0 is -0 / -0 の平方根は-0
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

  /** A double to a single, or a 32-bit integer to either.
   *  倍精度を単精度に、または 32 ビット整数をどちらかに変換する。 */
  convert(a: number, single: boolean): number {
    this.cause = 0;
    return a === 0 || !Number.isFinite(a) ? a : this.finish(a, 0, 0, single);
  }

  /** A 64-bit integer to either. The chip can't do those with more than 55
   *  digits.
   *  64 ビット整数を、どちらかに変換する。このチップは、55 桁を超える整数を変換
   *  できない。 */
  fromLong(low: number, high: number, single: boolean): number {
    this.cause = 0;
    if (high >> 23 !== high >> 31) {
      this.cause = UNIMPLEMENTED;
      return 0;
    }
    return this.add(high * 2 ** 32, low >>> 0, single) || 0; // never -0 / -0 にはならない
  }

  /** To an integer. What doesn't fit is refused; for 64 bits that begins
   *  where a double has no digits left after the point, at 2^53.
   *  整数への変換。収まらない値は拒否する。64 ビットの場合、その境目は 2^53
   *  で、倍精度の数に小数部の桁がなくなるところ。 */
  toInteger(a: number, mode: Round, long: boolean): number {
    const n = roundToInteger(a, mode);
    const fits = long ? Math.abs(n) < 2 ** 53 : n >= -(2 ** 31) && n < 2 ** 31;
    this.cause = !fits ? UNIMPLEMENTED : n === a ? 0 : INEXACT; // NaN doesn't fit
                                                                // NaN も収まらない扱いになる
    return n;
  }

  private invalid(): number {
    this.cause = INVALID;
    return NaN;
  }

  /**
   * The last step of everything: round `value` * 2^scale, which misses the
   * true result by something with the sign of `error`, and see if it fits.
   *
   * すべての演算の最後の段階。`value` * 2^scale を丸め、範囲に収まるかを
   * 調べる。この値と真の結果との差は、`error` と同じ符号を持つ。
   */
  private finish(value: number, error: number, scale: number, single: boolean): number {
    const { mode } = this;
    // Round 1.xxx, away from the limits of the exponent.
    // 指数の限界から離れた、1.xxx の形で丸める。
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
      // 1 のすぐ下では、隣の数との間隔が半分になる。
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
      // 無限大になる。丸めが逆向きなら、表せる最大の数。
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

/** The n in 1.xxx * 2^n. / 1.xxx * 2^n の n。 */
function exponent(v: number): number {
  f64[0] = v;
  const field = (u32[1] >>> 20) & 0x7ff;
  if (field) return field - 1023;
  // The sum of two doubles can be so small that it is a denormal.
  // 2 つの倍精度の数の和は、非正規化数になるほど小さいことがある。
  f64[0] = v * 2 ** 64;
  return ((u32[1] >>> 20) & 0x7ff) - 1023 - 64;
}

/** And the 1.xxx, with its sign. / 同じく 1.xxx の部分。符号もつく。 */
function digits(v: number): number {
  f64[0] = v;
  if ((u32[1] & 0x7ff00000) === 0) f64[0] = v * 2 ** 64;
  u32[1] = (u32[1] & 0x800fffff) | 0x3ff00000;
  return f64[0];
}

/** What a * b misses because it was rounded. / a * b を丸めたことで失われた分。 */
function productError(a: number, b: number, product: number): number {
  // Multiplying by 2^27 + 1 and taking that away again leaves the upper half
  // of the digits.
  // 2^27 + 1 を掛け、増えた分を引くと、桁の上半分だけが残る。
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
  // 2 つの整数のちょうど中間なら、偶数のほうを取る。（Math.round は大きいほうを
  // 取る。）
  const below = Math.floor(a);
  const rest = a - below;
  return rest < 0.5 || (rest === 0.5 && below % 2 === 0) ? below : below + 1;
}
