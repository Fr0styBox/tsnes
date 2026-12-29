/**
 * How the makers of cheat devices kept their codes secret.
 *
 * Codes were their business: books and websites sold lists of them. So that a
 * competitor couldn't just print the same lists, a code was scrambled before it was
 * published, and only the device knew how to undo that. It didn't last long, but
 * the lists you find today are still full of scrambled codes.
 *
 * == GameShark and Action Replay ==
 *
 * They use TEA, the "Tiny Encryption Algorithm", published in 1994. It fits into a
 * few lines and is a good example of how ciphers of its kind work:
 *
 *   - The code is split into two halves of 32 bits.
 *   - A number is computed from one half and the key, and added to the other half.
 *     That can be undone, since the first half is still there: compute the same
 *     number again, and subtract it.
 *   - Then the halves change roles, 32 times over. After a few rounds, every bit
 *     of the result depends on every bit of the input.
 *
 * The key has 128 bits. It is in the device, the same in every one of them, so
 * whoever took one apart could read it.
 *
 * == CodeBreaker ==
 *
 * It has a method of its own. The bits are shuffled, as with a deck of cards, and
 * then combined with a few numbers. Both come from a random number generator. In
 * truth, such a generator only calculates, so whoever starts with the same number
 * gets the same "random" numbers. The starting numbers are in a code that begins
 * with 9, and every list can have a different one.
 *
 * Documentation: "GBATEK" by nocash, chapter "GBA Cheat Devices".
 *
 * チート機器のメーカーが、コードを秘密にしていた方法。
 *
 * コードは商品だった。本やウェブサイトが、その一覧を売っていた。競争相手が同じ一覧を
 * そのまま載せられないように、コードは暗号化してから公開され、元に戻す方法は機器だけが
 * 知っていた。長くは続かなかったが、今見つかる一覧にも、暗号化されたコードがたくさん
 * 残っている。
 *
 * == GameShark と Action Replay ==
 *
 * 使っているのは TEA（Tiny Encryption Algorithm、小さな暗号アルゴリズム）。1994 年に
 * 発表された。数行で書けて、この種の暗号の仕組みがよくわかる。
 *
 *   - コードを 32 ビットずつ、2 つに分ける。
 *   - 片方と鍵から数を 1 つ計算し、もう片方に足す。元になった片方はそのまま残って
 *     いるので、これは元に戻せる。同じ数をもう一度計算して、引けばよい。
 *   - 次に役割を入れ替える。これを 32 回繰り返す。数回もすれば、結果のどのビットも、
 *     入力のすべてのビットに左右されるようになる。
 *
 * 鍵は 128 ビット。機器の中にあり、どの機器でも同じなので、分解した人は誰でも読めた。
 *
 * == CodeBreaker ==
 *
 * こちらは独自の方法を使う。トランプを切るようにビットを並べ替え、それからいくつかの
 * 数と組み合わせる。並べ方も数も、乱数生成器から来る。実際には計算しているだけなので、
 * 同じ数から始めれば、誰でも同じ「乱数」を得られる。最初の数は 9 で始まるコードに
 * 入っていて、一覧ごとに変えられる。
 *
 * 資料: nocash 氏の"GBATEK"の"GBA Cheat Devices"の章。
 */

/** A code of 16 digits, in two halves. / 16 桁のコードを 2 つに分けたもの。 */
export type Halves = readonly [number, number];

// ---- GameShark and Action Replay -----------------------------------------------------

/** The keys: versions 1 and 2 of the GameShark, and version 3 of the Action Replay.
 *  鍵。GameShark のバージョン 1 と 2 のものと、Action Replay のバージョン 3 の
 *  もの。 */
export const GAMESHARK_KEY = [0x09f4fbbd, 0x9681884a, 0x352027e9, 0xf3dee5a7] as const;
export const ACTION_REPLAY_KEY = [0x7aa9648f, 0x7fae6994, 0xc0efaad5, 0x42712c57] as const;

const ROUNDS = 32;
/** 2^32 divided by the golden ratio. It makes each round a little different, and
 *  such a well-known number shows that nobody has hidden anything in it.
 *  2^32 を黄金比で割った数。これで各回が少しずつ違うものになる。これほど有名な数なら、
 *  何も仕組まれていないことがわかる。 */
const DELTA = 0x9e3779b9;

function scramble(half: number, sum: number, key1: number, key2: number): number {
  return ((half << 4) + key1) ^ (half + sum) ^ ((half >>> 5) + key2);
}

export function encryptTea([left, right]: Halves, key: readonly number[]): Halves {
  for (let round = 1; round <= ROUNDS; round++) {
    const sum = Math.imul(round, DELTA);
    left = (left + scramble(right, sum, key[0], key[1])) | 0;
    right = (right + scramble(left, sum, key[2], key[3])) | 0;
  }
  return [left >>> 0, right >>> 0];
}

/** The same steps backwards. / 同じことを逆の順に。 */
export function decryptTea([left, right]: Halves, key: readonly number[]): Halves {
  for (let round = ROUNDS; round >= 1; round--) {
    const sum = Math.imul(round, DELTA);
    right = (right - scramble(left, sum, key[2], key[3])) | 0;
    left = (left - scramble(right, sum, key[0], key[1])) | 0;
  }
  return [left >>> 0, right >>> 0];
}

// ---- CodeBreaker ---------------------------------------------------------------------

/** A code of 12 digits: 48 bits, as six bytes in the order in which they are
 *  written.
 *  12 桁のコード。48 ビットを、書かれている順に 6 バイトで表す。 */
const BITS = 48;

/** The device's random numbers: three steps of a simple generator for each, since
 *  its lower bits aren't very random.
 *  この機器の乱数。単純な生成器を 3 回動かして 1 つ作る。下位ビットがあまりでたらめに
 *  ならないため。 */
class RandomNumbers {
  constructor(private state: number) {}

  private step(): number {
    return (this.state = (Math.imul(this.state, 0x41c64e6d) + 0x3039) | 0);
  }

  next(): number {
    const high = (this.step() << 14) & 0xc0000000;
    const middle = (this.step() >>> 1) & 0x3fff8000;
    const low = (this.step() >>> 16) & 0x7fff;
    return (high | middle | low) >>> 0;
  }

  /** Go on from a number that it has made itself, some times over.
   *  自分が作った数から始め直す。これを何回か繰り返す。 */
  restart(times: number): this {
    for (let i = 0; i < times; i++) this.state = this.next();
    return this;
  }
}

export class CodeBreakerCipher {
  /** Which bit changes places with which. / どのビットをどのビットと入れ替えるか。 */
  private readonly swaps = Array.from({ length: BITS }, (_, i) => i);
  private readonly seed: readonly [number, number];
  /** Two keys, each for address and value: before the mixing, and after it.
   *  2 組の鍵。混ぜる前のものと、混ぜた後のもの。それぞれアドレス用と値用。 */
  private readonly before: Halves;
  private readonly after: Halves;

  /** From the code that begins with 9. / 9 で始まるコードから作る。 */
  constructor(address: number, value: number) {
    const shuffle = new RandomNumbers(0x1111 ^ (value & 0xff));
    for (let i = 0; i < 80; i++) {
      const a = shuffle.next() % BITS;
      const b = shuffle.next() % BITS;
      [this.swaps[a], this.swaps[b]] = [this.swaps[b], this.swaps[a]];
    }
    this.seed = [address & 0xff, (address >>> 8) & 0xff];
    const second = new RandomNumbers(0x4efad1c3).restart((address >>> 24) - 0x90);
    this.after = [second.next(), second.next() & 0xffff];
    const third = new RandomNumbers(0xf254 ^ (value >>> 8)).restart(value >>> 8);
    // GBATEK computes the second of these, but doesn't say what it is for. That it is
    // used as here follows from published lists, whose first codes are known.
    // GBATEK はこの 2 つ目を計算しているが、何に使うかは書いていない。ここでの使い方は、
    // 最初のコードの中身がわかっている、公開された一覧から割り出した。
    this.before = [third.next(), third.next() & 0xffff];
  }

  /** `address` has 8 digits, `value` 4. / `address` は 8 桁、`value` は 4 桁。 */
  decrypt(address: number, value: number): Halves {
    // The bytes in the order in which they are written, the highest first.
    // 書かれている順のバイト列。最上位が先頭。
    const code = new Uint8Array(6);
    const view = new DataView(code.buffer);
    view.setUint32(0, address);
    view.setUint16(4, value);
    for (let i = BITS - 1; i >= 0; i--) swapBits(code, i, this.swaps[i]);

    view.setUint32(0, view.getUint32(0) ^ this.before[0]);
    view.setUint16(4, view.getUint16(4) ^ this.before[1]);
    const [a, b, c, d, e, f] = code;
    const [low, high] = this.seed;
    // Each byte is combined with its neighbours, and with the keys.
    // 各バイトを、隣のバイトや鍵と組み合わせる。
    const mixed = ((a << 24) | (a << 16) | (d << 8) | e) ^ Math.imul((b << 8) | c, 0x10001);
    return [
      (mixed ^ this.after[0] ^ Math.imul(low, 0x01010101) ^ (high << 24)) >>> 0,
      ((e | ((d ^ f) << 8)) ^ this.after[1] ^ Math.imul(low, 0x0101)) & 0xffff,
    ];
  }
}

/** Bits 0-7 are in the first byte that is written, and so on.
 *  ビット 0〜7 は、最初に書かれるバイトの中。以下同様。 */
function swapBits(code: Uint8Array, i: number, j: number): void {
  const different = ((code[i >> 3] >>> (i & 7)) ^ (code[j >> 3] >>> (j & 7))) & 1;
  code[i >> 3] ^= different << (i & 7);
  code[j >> 3] ^= different << (j & 7);
}
