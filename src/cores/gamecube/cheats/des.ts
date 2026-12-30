/**
 * DES, the Data Encryption Standard of 1977 (FIPS 46-3), but only the way back:
 * from the secret text to the readable one. Action Replay codes use it
 * (action-replay.ts).
 *
 * It takes 64 bits and shuffles them. Then come 16 rounds. In each, the block is
 * two halves of 32 bits, L and R:
 *
 *     new L = R
 *     new R = L xor f(R, key of this round)
 *
 * This can be undone without undoing f: whoever has the new halves knows R, can
 * calculate f(R, key) again, and with xor gets L back. So decrypting is the same
 * as encrypting, with the 16 keys in the opposite order. That's a "Feistel
 * network", and f may be anything. Here it is: spread 32 bits to 48, xor with
 * the key, look up every 6 bits in a table (an "S-box") that has 4 bits for
 * them, and shuffle the resulting 32 bits.
 *
 * All tables are from the standard. It counts bits from 1, starting at the
 * highest one of the first byte. A table of positions says for each bit of the
 * result where it comes from. Bits are in arrays here, one element each. That is
 * slow, but it's easy to compare with the standard, and a code is only
 * decrypted once, when it's entered.
 *
 * DES。1977 年の暗号規格 Data Encryption Standard（FIPS 46-3）。ここにあるのは、
 * 暗号文から元の文に戻す側（復号）だけ。Action Replay のコードで使う
 * （action-replay.ts）。
 *
 * 64 ビットを受け取り、まず並べ替える。続いて 16 段の処理を行う。各段では、ブロック
 * を 32 ビットずつの半分、L と R に分ける。
 *
 *     新しい L = R
 *     新しい R = L xor f(R, この段の鍵)
 *
 * この処理は、f の逆を求めなくても元に戻せる。新しい 2 つの半分があれば R がわかり、
 * f(R, 鍵) をもう一度計算できるので、xor で L に戻る。そのため、復号は、16 個の鍵を逆
 * の順に使うだけで、暗号化と同じ処理になる。これを「Feistel 構造」と呼び、f は何でも
 * よい。DES の f は次のとおり。32 ビットを 48 ビットに広げ、鍵と xor し、6 ビットずつ
 * 表（「S ボックス」）を引いて 4 ビットに置き換え、できた 32 ビットを並べ替える。
 *
 * 表はすべて規格のもの。規格では、最初のバイトの最上位ビットを 1 番として数える。位置
 * の表は、結果の各ビットがどこから来るかを表す。ここではビットを配列に 1 要素ずつ入
 * れる。遅いが、規格と見比べやすい。コードを復号するのは、入力されたときの 1 回だけ。
 */

/** Which 56 bits of the key are used: the lowest bit of each byte isn't. The
 *  first 28 and the last 28 are kept apart.
 *  鍵のうち、使われる 56 ビット。各バイトの最下位ビットは使わない。前半の 28 ビットと
 *  後半の 28 ビットは、別々に扱う。 */
const KEY_BITS = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
/** Before each round, both parts of the key rotate to the left by this many.
 *  各段の前に、鍵の 2 つの部分を、それぞれこのビット数だけ左に回転する。 */
const ROTATIONS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
/** And these 48 of the 56 are the key of the round.
 *  56 ビットのうち、この 48 ビットがその段の鍵になる。 */
const ROUND_KEY_BITS = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
  41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
/** The shuffle at the end of f. / f の最後の並べ替え。 */
const SHUFFLE = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
/** The 8 S-boxes: 4 rows of 16 numbers from 0 to 15, written in hexadecimal. The
 *  first and the last of the 6 bits choose the row, the 4 in between the column.
 *  8 個の S ボックス。それぞれ 0〜15 の数が 16 個並んだ行が 4 つあり、16 進数で書いて
 *  ある。6 ビットのうち、最初と最後のビットで行を、間の 4 ビットで列を選ぶ。 */
const BOXES = [
  "E4D12FB83A6C5907 0F74E2D1A6CB9538 41E8D62BFC973A50 FC8249175B3EA06D",
  "F18E6B34972DC05A 3D47F28EC01A69B5 0E7BA4D158C6932F D8A13F42B67C05E9",
  "A09E63F51DC7B428 D709346A285ECBF1 D6498F30B12C5AE7 1AD069874FE3B52C",
  "7DE3069A1285BC4F D8B56F03472C1AE9 A690CB7DF13E5284 3F06A1D8945BC72E",
  "2C417AB6853FD0E9 EB2C47D150FA3986 421BAD78F9C5630E B8C71E2D6F09A453",
  "C1AF92680D34E75B AF427C9561DE0B38 9EF528C3704A1DB6 432C95FABE17608D",
  "4B2EF08D3C975A61 D0B7491AE35C2F86 14BDC37EAF680592 6BD814A7950FE23C",
  "D2846FB1A93E50C7 1FD8A374C56B0E92 7B419CE206ADF358 21E74A8DFC90356B",
].map((box) => [...box.replace(/ /g, "")].map((digit) => parseInt(digit, 16)));

/** The shuffle at the very beginning, bit i of the result (from 0): the bits
 *  of a byte end up in 8 different bytes. The one at the end is its inverse.
 *  最初の並べ替えで、結果の i 番目のビット（0 から数える）が来る位置。1 バイトの 8 ビッ
 *  トが、8 つの別々のバイトに分かれる。最後の並べ替えはこの逆。 */
const COLUMNS = [57, 59, 61, 63, 56, 58, 60, 62];
const first = (i: number): number => COLUMNS[i >> 3] - 8 * (i & 7);

const toBits = (bytes: ArrayLike<number>): number[] =>
  Array.from({ length: 8 * bytes.length }, (_, i) => (bytes[i >> 3] >> (7 - (i & 7))) & 1);
const rotate = (bits: number[], by: number): number[] => [...bits.slice(by), ...bits.slice(0, by)];

/** The keys of the 16 rounds, in the order for encrypting.
 *  16 段の鍵。暗号化のときの順に並ぶ。 */
function roundKeys(key: ArrayLike<number>): number[][] {
  const bits = toBits(key);
  const used = KEY_BITS.map((at) => bits[at - 1]);
  let [left, right] = [used.slice(0, 28), used.slice(28)];
  return ROTATIONS.map((by) => {
    left = rotate(left, by);
    right = rotate(right, by);
    const both = [...left, ...right];
    return ROUND_KEY_BITS.map((at) => both[at - 1]);
  });
}

function f(half: number[], key: number[]): number[] {
  const out: number[] = [];
  for (let box = 0; box < 8; box++) {
    // Each box gets 4 bits and their two neighbours. That is how 32 become 48.
    // 各ボックスには、4 ビットと、その両隣のビットが入る。こうして 32 ビットが 48 ビッ
    // トになる。
    const [a, b, c, d, e, g] = [0, 1, 2, 3, 4, 5].map((i) => half[(4 * box + i + 31) % 32] ^ key[6 * box + i]);
    const found = BOXES[box][16 * (2 * a + g) + 8 * b + 4 * c + 2 * d + e];
    out.push(found >> 3, (found >> 2) & 1, (found >> 1) & 1, found & 1);
  }
  return SHUFFLE.map((at) => out[at - 1]);
}

/** Decrypt 8 bytes with a key of 8 bytes.
 *  8 バイトを、8 バイトの鍵で復号する。 */
export function decryptBlock(block: ArrayLike<number>, key: ArrayLike<number>): Uint8Array {
  const bits = toBits(block);
  const start = bits.map((_, i) => bits[first(i)]);
  let [left, right] = [start.slice(0, 32), start.slice(32)];
  for (const roundKey of roundKeys(key).reverse()) {
    const mixed = f(right, roundKey);
    [left, right] = [right, left.map((bit, i) => bit ^ mixed[i])];
  }
  // The halves don't change places after the last round. The loop did it, so back.
  // 最後の段の後だけは、左右を入れ替えない。ループでは入れ替えたので、元に戻す。
  const end = [...right, ...left];
  const out = new Uint8Array(8);
  end.forEach((bit, i) => (out[first(i) >> 3] |= bit << (7 - (first(i) & 7))));
  return out;
}
