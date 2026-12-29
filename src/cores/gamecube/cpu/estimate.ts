/**
 * fres and frsqrte: quick estimates of 1/x and 1/sqrt(x).
 *
 * The hardware looks up a starting value and a slope in a table with 32
 * entries, by the first bits of the operand, and goes along the slope for
 * the bits that follow. Programs improve the estimate with a step or two of
 * Newton's method. Its exact bits still matter: they decide how the final
 * result is rounded, and with that whether a recorded game replays.
 *
 * Newton's step for y = 1/x is y * (2 - x * y), and each one doubles the number
 * of digits that are right: from 12 bits, one leads to a single's 24.
 *
 * The tables are properties of the chip, found by trying operands on real
 * consoles. tests/gekko-golden.spec.ts compares results with Dolphin's.
 *
 * fres と frsqrte: 1/x と 1/sqrt(x)の近似値を速く求める命令。
 *
 * ハードウェアは、オペランドの先頭のビットで 32 項目の表を引いて、出発点の値と
 * 傾きを得る。そして、続くビットの分だけその傾きに沿って進む。プログラムは、
 * この近似値をニュートン法で 1〜2 回改良して使う。それでも、近似値はビット単位
 * で正確でなければならない。最終結果がどう丸められるか、ひいては記録したプレイ
 * が同じように再生されるかどうかが、これで変わるからだ。
 *
 * y = 1/x を求めるニュートン法の 1 回分は y * (2 - x * y)で、正しい桁数は 1 回
 * ごとに 2 倍になる。12 ビットから始めれば、1 回で単精度の 24 ビットに届く。
 *
 * 表の値はこのチップに固有のもので、実機でいろいろなオペランドを試して調べられ
 * た。tests/gekko-golden.spec.ts が、結果を Dolphin のものと比べている。
 */

/** Pairs of (start, slope). The start is what comes behind the "1." of the
 *  result, as 26 bits.
 *  （出発点, 傾き）の組。出発点は、結果の「1.」より後ろの部分を 26 ビットで表
 *  したもの。 */
const RSQRT = new Int32Array([
  0x3ffa000, 0x7a4, 0x3c29000, 0x700, 0x38aa000, 0x670, 0x3572000, 0x5f2, 0x3279000, 0x584, 0x2fb7000, 0x524,
  0x2d26000, 0x4cc, 0x2ac0000, 0x47e, 0x2881000, 0x43a, 0x2665000, 0x3fa, 0x2468000, 0x3c2, 0x2287000, 0x38e,
  0x20c1000, 0x35e, 0x1f12000, 0x332, 0x1d79000, 0x30a, 0x1bf4000, 0x2e6, 0x1a7e800, 0x568, 0x17cb800, 0x4f3,
  0x1552800, 0x48d, 0x130c000, 0x435, 0x10f2000, 0x3e7, 0x0eff000, 0x3a2, 0x0d2e000, 0x365, 0x0b7c000, 0x32e,
  0x09e5000, 0x2fc, 0x0867000, 0x2d0, 0x06ff000, 0x2a8, 0x05ab800, 0x283, 0x046a000, 0x261, 0x0339800, 0x243,
  0x0218800, 0x226, 0x0105800, 0x20b,
]);

/** The same for 1/x, as 23 bits, which is what a single has. The slopes are in
 *  halves of the last one.
 *  1/x の同じ表。出発点は、単精度の仮数と同じ 23 ビット。傾きの単位は、その
 *  最下位ビットの半分。 */
const RECIPROCAL = new Int32Array([
  0x7ff800, 0x3e1, 0x783800, 0x3a7, 0x70ea00, 0x371, 0x6a0800, 0x340, 0x638800, 0x313, 0x5d6200, 0x2ea,
  0x579000, 0x2c4, 0x520800, 0x2a0, 0x4cc800, 0x27f, 0x47ca00, 0x261, 0x430800, 0x245, 0x3e8000, 0x22a,
  0x3a2c00, 0x212, 0x360800, 0x1fb, 0x321400, 0x1e5, 0x2e4a00, 0x1d1, 0x2aa800, 0x1be, 0x272c00, 0x1ac,
  0x23d600, 0x19b, 0x209e00, 0x18b, 0x1d8800, 0x17c, 0x1a9000, 0x16e, 0x17ae00, 0x15b, 0x14f800, 0x15b,
  0x124400, 0x143, 0x0fbe00, 0x143, 0x0d3800, 0x12d, 0x0ade00, 0x12d, 0x088400, 0x11a, 0x065000, 0x11a,
  0x041c00, 0x108, 0x020c00, 0x106,
]);

// A double is a sign bit, 11 bits of exponent (plus 1023), and the 52 bits
// behind the "1.". This is for looking at them.
// 倍精度の数は、符号 1 ビット、指数 11 ビット（1023 を足した値）、そして「1.」
// より後ろの 52 ビットからなる。これはその中身を見るためのもの。
const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer); // [low, high]

/** 1/sqrt(x), to about 12 bits. / 1/sqrt(x)。精度は約 12 ビット。 */
export function frsqrte(x: number): number {
  if (Number.isNaN(x)) return NaN;
  if (x === 0) return 1 / x;
  if (x < 0) return NaN;
  if (x === Infinity) return 0;
  let extra = 0;
  if (x < 2.2250738585072014e-308) { // denormal: give it a proper exponent / 非正規化数: 通常の指数を持たせる
    x *= 2 ** 108;
    extra = 54; // and this is its root, to be undone at the end / その平方根の分。最後に打ち消す
  }
  f64[0] = x;
  const exponent = u32[1] >>> 20;
  const mantissa = u32[1] & 0xfffff;
  // The root halves the exponent, so it matters whether that is even. Taking x
  // as 1 to 4 times a power of four, the first 16 entries are for 1 to 2
  // (stored exponent odd, as they are off by 1023), the others for 2 to 4.
  // 平方根をとると指数が半分になるので、指数が偶数かどうかで計算が変わる。x を
  // 「1〜4 の数×4 のべき乗」と見ると、最初の 16 項目は 1〜2 の場合（指数は 1023
  // を足して格納されるので、格納された値は奇数）、残りは 2〜4 の場合になる。
  const index = (exponent & 1 ? 0 : 16) + (mantissa >>> 16);
  const along = (mantissa & 0xffff) >>> 5; // next 11 bits / 次の 11 ビット
  const bits = RSQRT[2 * index] - RSQRT[2 * index + 1] * along;
  // For 1 to 4, the result is between 1/2 and 1. Those have an exponent of -1,
  // stored as 1022, and from it goes half of what x has. That makes 3068 - x's,
  // divided by two. Then the 26 bits: 20 in the upper word, 6 in the lower.
  // 1〜4 に対する結果は 1/2〜1 になる。その範囲の数の指数は -1 で、格納される値
  // は 1022。そこから x の指数の半分を引く。つまり、3068 から x の格納値を引い
  // て 2 で割ればよい。そのあとに 26 ビットの仮数を、上位ワードに 20 ビット、
  // 下位ワードに 6 ビット入れる。
  u32[1] = ((((3068 - exponent) >> 1) << 20) | (bits >>> 6)) >>> 0;
  u32[0] = (bits << 26) >>> 0;
  return f64[0] * 2 ** extra;
}

/** 1/x, to about 12 bits; always a single precision number.
 *  1/x。精度は約 12 ビットで、結果は必ず単精度の数になる。 */
export function fres(x: number): number {
  if (Number.isNaN(x)) return NaN;
  if (x === 0) return 1 / x;
  const magnitude = Math.abs(x);
  // The result would be too small for an ordinary single: make it zero.
  // 結果が小さすぎて、通常の単精度では表せない。0 にする。
  if (magnitude >= 2 ** 126) return x < 0 ? -0 : 0;
  // Too large for a single: the largest there is, rather than infinity.
  // 単精度には大きすぎる。無限大ではなく、表せる最大の数にする。
  if (magnitude < 2 ** -128) return x < 0 ? -3.4028234663852886e38 : 3.4028234663852886e38;
  f64[0] = x;
  const exponent = (u32[1] >>> 20) & 0x7ff;
  const mantissa = u32[1] & 0xfffff;
  const index = mantissa >>> 15;
  const along = (mantissa & 0x7fff) >>> 5; // next 10 bits / 次の 10 ビット
  const bits = RECIPROCAL[2 * index] - ((RECIPROCAL[2 * index + 1] * along + 1) >> 1);
  // x = m * 2^e with m from 1 to 2, so 1/x = (2/m) * 2^(-e - 1), and the table is
  // for 2/m, which is from 1 to 2 as well. With e = exponent - 1023:
  // x = m * 2^e（m は 1〜2）とすると、1/x = (2/m) * 2^(-e - 1)になる。2/m も
  // 1〜2 の数で、表はこの 2/m の値を持っている。e = exponent - 1023 なので、次
  // の式になる。
  const value = (1 + bits / 2 ** 23) * 2 ** (1022 - exponent);
  return Math.fround(x < 0 ? -value : value);
}
