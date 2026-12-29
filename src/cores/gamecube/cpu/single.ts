/**
 * What stfs stores: the double in a register as a single, without rounding.
 *
 * Registers always hold doubles. Instructions that calculate in single
 * precision round their results, so that these fit into a single exactly, and
 * stfs has nothing left to decide: it picks the bits that a single has. If a
 * program stores a double that doesn't fit (compilers put an frsp in between,
 * which rounds), the bits that are too many are missing, and an exponent that
 * is too large comes out as nonsense.
 *
 *             sign   exponent      fraction
 *   double     1     11 bits       52 bits
 *   single     1      8 bits       23 bits
 *
 * Compiled code only calls this for the rare values where rounding, which is
 * what WebAssembly offers, would give something else (../jit/floats.ts).
 *
 * Checked against Dolphin with tests/gekko_golden.ts.
 *
 * stfs がストアする値: レジスタの倍精度の数を、丸めずに単精度にしたもの。
 *
 * レジスタの中身は常に倍精度の数。単精度で計算する命令は、結果が単精度に
 * ちょうど収まるように丸めてある。そのため stfs が判断することは残っておらず、
 * 単精度にあるビットを抜き出すだけで済む。収まらない数をプログラムがストア
 * すると（コンパイラなら、間に丸め用の frsp を入れる）、余ったビットは失われ、
 * 大きすぎる指数は無意味な値になる。
 *
 *               符号    指数         仮数
 *   倍精度       1     11 ビット    52 ビット
 *   単精度       1      8 ビット    23 ビット
 *
 * コンパイル済みコードがこれを呼ぶのは、WebAssembly にある丸め付きの変換では
 * 結果が違ってしまう、まれな値のときだけ（../jit/floats.ts）。
 *
 * tests/gekko_golden.ts で Dolphin と照合してある。
 */

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer); // [low, high]

/** The bits of the single, as a 32-bit integer.
 *  単精度の数のビットを、32 ビットの整数として返す。 */
export function singleBits(v: number): number {
  if (v !== v) return 0x7fc00000; // the only NaN here, see gekko.ts
                                  // ここでは NaN はこれだけ。gekko.ts を参照
  f64[0] = v;
  const [low, high] = u32;
  const exponent = (high >>> 20) & 0x7ff; // off by 1023, a single's by 127 / 1023 を足した値。単精度では 127
  const bits = (high << 3) | (low >>> 29); // the 32 bits that follow the first three
                                           // 先頭の 3 ビットに続く 32 ビット
  if (exponent >= 874 && exponent <= 896) { // below 2^-126, and at least 2^-149 / 2^-126 未満で、2^-149 以上
    // Too small for an ordinary single: these have no leading one that goes
    // without saying, so it has to be written, and moved to where it belongs.
    // 通常の単精度には小さすぎる。このような数（非正規化数）では、先頭の 1 を
    // 省略できない。そこで 1 を書き加え、正しい位置までずらす。
    return (high & 0x80000000) | ((0x800000 | (bits & 0x7fffff)) >>> (897 - exponent));
  }
  // A double's exponent has three bits more. In numbers that fit, those are
  // copies of the (inverted) top bit, so leave them out: take the top two
  // bits, skip three, and take the next 30.
  // 倍精度の指数は 3 ビット多い。単精度に収まる数では、その 3 ビットは最上位
  // ビット（を反転したもの）のコピーなので、省いてよい。上位 2 ビットを取り、3
  // ビット飛ばして、次の 30 ビットを取る。
  return (high & 0xc0000000) | (bits & 0x3fffffff);
}
