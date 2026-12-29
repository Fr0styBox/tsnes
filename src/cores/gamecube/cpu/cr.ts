/**
 * The condition register, in a form that suits recompiled code.
 *
 * Unlike on most machines, a PowerPC compare doesn't set processor flags. It
 * writes one of eight 4-bit fields (less, greater, equal, and "summary
 * overflow"), and a branch names the bit it wants. Nearly always one compare is
 * followed by one branch that asks for one of the four bits, so working out all
 * four each time would be wasted.
 *
 * Instead a field is a 64-bit number from which each bit can be worked out. For
 * a compare, that number is the difference of the operands, both widened to 64
 * bits so that it can't overflow:
 *
 *   equal      the low 32 bits are zero
 *   greater    the number is positive
 *   less       bit 62 is set       (as it is in every small negative number)
 *   overflow   bits 61 and 62 differ         (they don't in any difference)
 *
 * For example, comparing 3 with 5 gives -2, 0xfffffffffffffffe: not zero, not
 * positive, and bits 61 and 62 are set. That is "less", and nothing else.
 *
 * These are chosen so that all 16 combinations can be written this way too:
 * instructions exist that set the bits to anything.
 *
 * The interpreter (gekko.ts) uses the functions below. Compiled code has its
 * own version of the same rules: bit(), setBit() and compare() in
 * ../jit/cpu-code.ts.
 *
 * コンディションレジスタ（condition register）を、再コンパイルしたコードで扱い
 * やすい形で持つ。
 *
 * 多くの CPU と違い、PowerPC の比較命令はプロセッサのフラグを変えない。8 個ある
 * 4 ビットのフィールドの 1 つに結果（小さい、大きい、等しい、
 * 「サマリーオーバーフロー」）を書き込み、分岐命令がその中の見たいビットを指定
 * する。ほとんどの場合、1 回の比較に続くのは、4 ビットのうち 1 つだけを調べる 1
 * 回の分岐なので、毎回 4 ビットすべてを求めるのは無駄になる。
 *
 * そこで、フィールドを 64 ビットの数として持ち、各ビットは必要になったときに
 * そこから求める。比較の場合、この数はオペランドの差になる。差がオーバーフロー
 * しないように、どちらも 64 ビットに広げてから引く。
 *
 *   equal      下位 32 ビットが 0
 *   greater    数が正
 *   less       ビット 62 が 1          （絶対値の小さい負の数なら必ず 1）
 *   overflow   ビット 61 と 62 が違う  （差の場合は必ず同じになる）
 *
 * 例えば 3 と 5 を比べると -2、つまり 0xfffffffffffffffe になる。0 ではなく、正
 * でもなく、ビット 61 と 62 は 1 なので、「小さい」だけが成り立つ。
 *
 * この規則は、16 通りの組み合わせがすべて同じ形で表せるように選んである。
 * フィールドのビットを任意の値にする命令もあるからだ。
 *
 * インタプリタ（gekko.ts）は下の関数を使う。コンパイル済みコードには、同じ規則
 * を別に実装したものがある。../jit/cpu-code.ts の bit()、setBit()、compare()が
 * それにあたる。
 */

// The bits of a field, in the order PowerPC has them: "less" comes first, and
// so is the highest. After comparing floats, the last one means "unordered":
// one of them was NaN.
// フィールドのビット。PowerPC での順番どおりで、最初の「小さい」が最上位に
// なる。浮動小数点数の比較では、最後のビットは「順序なし」（unordered）、つまり
// どちらかが NaN だったことを表す。
export const LT = 8;
export const GT = 4;
export const EQ = 2;
export const SO = 1;

/**
 * Upper half of the number for a 4-bit field value: bit 63 (here 31) is set
 * unless it's "greater", bit 62 is "less", and bit 61 is the same as bit 62, or
 * the opposite if there is an overflow. The 0x100 is bit 40, which means
 * nothing by itself. Without it, a field that is "greater" and "equal" at once
 * would become the number zero, and zero isn't positive.
 *
 * 4 ビットのフィールドの値に対応する数の、上位 32 ビット。ビット 63（ここでは
 * 31）は「大きい」でなければ 1、ビット 62 は「小さい」なら 1。ビット 61 は
 * ビット 62 と同じで、オーバーフローのときだけ逆になる。0x100 はビット 40 で、
 * それ自体に意味はない。これがないと、「大きい」と「等しい」が同時に立った
 * フィールドは 0 という数になり、正ではなくなってしまう。
 */
export const encodeHigh = (v: number): number =>
  (v & GT ? 0 : 0x80000000 | 0) | (v & LT ? 0x40000000 : 0) | (!(v & LT) !== !(v & SO) ? 0x20000000 : 0) | 0x100;
/** Lower half. / 下位 32 ビット。 */
export const encodeLow = (v: number): number => (v & EQ ? 0 : 1);

/** The 4-bit value, from both halves. / 上位と下位から、4 ビットの値を求める。 */
export function decode(low: number, high: number): number {
  return ((high >>> 30) & 1 ? LT : 0) | ((high | 0) >= 0 && (high | low) !== 0 ? GT : 0) |
    (low === 0 ? EQ : 0) | (((high >>> 29) ^ (high >>> 30)) & 1 ? SO : 0);
}
