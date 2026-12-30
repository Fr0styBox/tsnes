/**
 * The ARM7TDMI's multiplier: how long it takes, and what it leaves in the
 * carry flag.
 *
 * The product itself needs no explanation, and arm.ts lets JavaScript compute
 * it. But the way the chip gets there can be observed from outside.
 *
 * == Eight bits per cycle, and stopping early ==
 *
 * Multiplying in binary works as at school: for each digit of the multiplier,
 * add the other number (the multiplicand), shifted. This chip takes 8 bits of
 * the multiplier per cycle, lowest first. As soon as all that is left is
 * zeros, it stops. If the multiplication is signed, it can also stop at all
 * ones, because then the rest is just the sign. So multiplying by a small
 * number is faster, and programmers put the smaller number second.
 *
 * == The carry flag ==
 *
 * ARM's manual says that MULS leaves "a meaningless value" in the carry flag.
 * It isn't random, though. It is a leftover of the circuit, and test ROMs
 * compare it with what a real console does. Two ideas explain it.
 *
 * Booth's recoding halves the work. Instead of 0 or 1 times the multiplicand
 * for each bit, take -2, -1, 0, 1 or 2 times for every two bits. (Think of
 * 7 as 8 - 1.) Which one is decided by three neighbouring bits. All of these
 * are easy: times 2 is a shift, and a negative number is all bits inverted,
 * plus 1.
 *
 * A carry-save adder makes adding many numbers fast. What makes addition slow
 * is that a carry may have to run through all the digits. So don't let it: add
 * three numbers, and keep the result as two, one with the sums of each column
 * and one with the carries. Only at the very end are those two added in the
 * ordinary way, by the ALU.
 *
 * Before that, the half with the carries passes through the barrel shifter,
 * and the last bit shifted out of it ends up in the carry flag, as always.
 * That is its bit 31, or, for a 64-bit product that took all four cycles,
 * bit 63.
 *
 * The explanation is due to zayd, who worked it out from ARM's patents and
 * tests on a console: https://bmchtech.github.io/post/multiply/
 *
 * ARM7TDMI の乗算器。かかる時間と、キャリーフラグに残すもの。
 *
 * 積そのものに説明はいらない。arm.ts では JavaScript に計算させている。しかし、
 * チップがどうやってそこにたどり着くかは、外からわかる。
 *
 * == 1 サイクルに 8 ビット、途中で終わることもある ==
 *
 * 2 進数のかけ算も、学校で習うのと同じ。乗数の 1 桁ごとに、もう一方の数
 * （被乗数）をずらして足す。このチップは 1 サイクルに乗数を 8 ビットずつ、
 * 下位から処理する。残りがすべて 0 になったら、そこで終わる。符号付きなら、
 * 残りがすべて 1 でも終わってよい。それは符号だけだからである。そのため、小さい
 * 数をかけるほうが速く、プログラマーは小さいほうを 2 番目に置く。
 *
 * == キャリーフラグ ==
 *
 * ARM のマニュアルには、MULS のあとのキャリーフラグは「意味のない値」だと
 * 書いてある。しかし、でたらめな値ではない。回路の途中経過が残ったもので、
 * テスト ROM はそれを実機の値と比べる。2 つの考え方で説明できる。
 *
 * 1 つ目はブースの方法で、手間が半分になる。1 ビットごとに被乗数の 0 倍か 1
 * 倍を足す代わりに、2 ビットごとに -2、-1、0、1、2 倍のどれかを足す。（7 を 8 -
 * 1 と考えるようなもの）どれを使うかは、隣り合う 3 ビットで決まる。どれも簡単に
 * 作れる。2 倍はシフトで、負の数は全ビットを反転して 1 を足したもの。
 *
 * 2 つ目は桁上げ保存加算器で、たくさんの数を速く足せる。足し算が遅いのは、
 * 桁上がりが全部の桁を伝わっていくことがあるため。それなら伝えなければよい。3
 * つの数を足した結果を、桁ごとの和と、桁上がりの 2 つの数のまま持っておく。
 * 最後にだけ、ALU で普通に足し合わせる。
 *
 * その前に、桁上がりのほうはバレルシフタを通り、最後に外へ出たビットが、
 * いつものようにキャリーフラグに入る。それはビット 31。4 サイクルすべてを使った
 * 64 ビットの積では、ビット 63 になる。
 *
 * この説明は zayd 氏によるもので、ARM の特許と実機でのテストから突き止められた:
 * https://bmchtech.github.io/post/multiply/
 */

/** Cycles that the multiplier works, 1 to 4.
 *  乗算器が動くサイクル数、1〜4。 */
export function multiplyCycles(multiplier: number, signed: boolean): number {
  // All ones count like all zeros
  // すべて 1 は、すべて 0 と同じ扱い
  if (signed) multiplier ^= multiplier >> 31;
  if (multiplier >>> 8 === 0) return 1;
  if (multiplier >>> 16 === 0) return 2;
  if (multiplier >>> 24 === 0) return 3;
  return 4;
}

/**
 * The carry flag after a 32-bit multiplication, or after a 64-bit one that
 * stopped early.
 *
 * Bit 31 only depends on the bits below it, so 32 bits of everything will do.
 *
 * 32 ビットの乗算のあと、または途中で終わった 64 ビットの乗算のあとの
 * キャリーフラグ。
 *
 * ビット 31 はそれより下のビットだけで決まるので、どれも 32 ビットで足りる。
 */
export function multiplyCarry(multiplicand: number, multiplier: number, accumulate: number, cycles: number): number {
  if (cycles === 4) {
    // In the last round, only one bit still reaches this far: the "plus 1" of
    // a negative digit. The digit is negative if the top bits are 10.
    // 最後の回でここまで届くのは 1 ビットだけで、負の桁の「1 を足す」分。上位の
    // ビットが 10 なら、桁は負になる。
    return multiplier >>> 30 === 2 ? 1 : 0;
  }
  // The two halves start out with what is to be added to the product, and with
  // the lowest bit of the multiplier, which has no neighbour on its right and
  // is dealt with here: it counts as -1. (The "plus 1" for that is added at
  // the very end, too late to matter.)
  // 2 つの数の初めの値は、積に足す数と、乗数の最下位ビット。このビットには
  // 右隣がないので、ここで処理する。-1 として数える。（その「1 を足す」分は
  // 最後に足されるので、ここには影響しない）
  let sums = accumulate;
  let carries = multiplier & 1 ? ~multiplicand : 0;
  for (let shift = 1; shift < 8 * cycles; shift += 2) {
    const digit = (multiplier >>> (shift - 1)) & 7;
    const negative = digit >= 4 && digit < 7;
    let addend = 0; // for 000 and 111 / 000 と 111 の場合
    if (digit === 1 || digit === 2 || digit === 5 || digit === 6) addend = multiplicand;
    else if (digit === 3 || digit === 4) addend = multiplicand << 1;
    if (negative) addend = ~addend;
    addend <<= shift;

    // One carry-save addition. Each column counts its ones: an odd number
    // leaves a 1 in the sum, two or more a carry for the column on the left.
    // The columns that this digit doesn't reach are finished and stay.
    // 桁上げ保存加算を 1 回。桁ごとに 1 の数を数える。奇数なら和に 1 が残り、2
    // つ以上なら左の桁への桁上がりになる。この桁が届かないところは
    // 終わっていて、そのまま残る。
    const done = (1 << shift) - 1;
    const majority = (sums & carries) | (carries & addend) | (addend & sums);
    sums = (sums & done) | ((sums ^ carries ^ addend) & ~done);
    // The place where the carries' lowest bit would be is empty after they
    // moved left, so that is where the hardware puts the "plus 1".
    // 桁上がりは左へ動いたので、最下位ビットの場所が空く。ハードウェアは、
    // そこに「1 を足す」分を入れる。
    carries = (carries & done) | ((majority & ~done) << 1) | ((negative ? 1 : 0) << shift);
  }
  return carries >>> 31;
}

const MASK_33 = (1n << 33n) - 1n;
const MASK_34 = (1n << 34n) - 1n;

/**
 * The carry flag after a 64-bit multiplication that took all four cycles: bit
 * 63 of the carries.
 *
 * The circuit is only 33 bits wide. After each digit it moves everything two
 * places to the right, and new bits come in on the left. Which ones, so that
 * negative numbers come out right, is a trick from the patents: instead of
 * copying the sign over and over, it adds the opposite of each sign and a
 * constant. The upper half of the number to be added also comes in there, two
 * bits at a time. All of that shows in bit 63, so here is the real thing.
 *
 * (BigInt is slow, but no game multiplies like this and also wants flags.)
 *
 * 4 サイクルすべてを使った 64 ビットの乗算のあとのキャリーフラグ。桁上がりの
 * ビット 63。
 *
 * 回路は 33 ビット分しかない。桁を 1 つ処理するたびに全体を右へ 2 つ動かし、
 * 左から新しいビットを入れる。負の数でも正しくなるように、そこに何を
 * 入れるかは、特許にある工夫で決まる。符号を何度もコピーする代わりに、各符号の
 * 反対と、ある定数を足す。足される数の上位半分も、2 ビットずつそこから入る。
 * ビット 63 にはこのすべてが表れるので、ここではそのまま再現する。
 *
 * （BigInt は遅いが、こんなかけ算をしてフラグまで使うゲームはない）
 */
export function multiplyLongCarry(
  multiplicand: number,
  multiplier: number,
  accumulateLow: number,
  accumulateHigh: number,
  signed: boolean,
): number {
  const extend = (x: number): bigint => BigInt.asUintN(34, BigInt(signed ? x | 0 : x >>> 0));
  const m = extend(multiplicand);
  const bits = extend(multiplier);
  const accumulate = (BigInt(accumulateHigh >>> 0) << 32n) | BigInt(accumulateLow >>> 0);

  let sums = accumulate & MASK_33;
  let carries = bits & 1n ? ~m & MASK_34 : 0n;
  // For the first digit, line up with column 1: column 0 is finished.
  // 最初の桁では、桁 1 に合わせる。桁 0 はもう終わっている。
  sums = (accumulate >> 1n) & MASK_33;
  carries = (carries >> 1n) & MASK_33;
  let waiting = accumulate >> 34n;

  for (let shift = 1n; shift < 32n; shift += 2n) {
    const digit = Number((bits >> (shift - 1n)) & 7n);
    const negative = digit >= 4 && digit < 7;
    let addend = 0n;
    if (digit === 1 || digit === 2 || digit === 5 || digit === 6) addend = m;
    else if (digit === 3 || digit === 4) addend = m << 1n;
    if (negative) addend = ~addend;
    addend &= MASK_34;

    const x = addend & MASK_33;
    const majority = (sums & carries) | (carries & x) | (x & sums);
    const nextSums = (sums ^ carries ^ x) >> 2n;
    const nextCarries = ((majority << 1n) | (negative ? 1n : 0n)) >> 2n;
    const opposite = (bit: bigint): bigint => bit ^ 1n;
    const signs = (waiting & 1n) + opposite(carries >> 32n) + opposite(addend >> 33n);
    sums = (nextSums | (signs << 31n)) & MASK_33;
    carries = (nextCarries | (opposite((waiting >> 1n) & 1n) << 32n)) & MASK_33;
    waiting >>= 2n;
  }
  // The lowest bit is column 33 now. / 最下位ビットは、もう桁 33 になっている。
  return Number((carries >> 30n) & 1n);
}
