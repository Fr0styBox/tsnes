/**
 * A minimal MD5. It is here only because the romChecksum field of the FM2 movie
 * format is an MD5 (FCEUX is older than the general switch to SHA). Don't use
 * it for anything that has to be secure: MD5 is cryptographically broken. For
 * identifying a game ROM in a movie header that doesn't matter.
 *
 * 最小限の MD5。FM2 ムービー形式の romChecksum が MD5 なので、そのためだけに
 * ある（FCEUX は、SHA が一般的になる前からある）。MD5 は暗号としてはすでに破ら
 * れているので、安全性が必要なことには使わないこと。ムービーのヘッダでゲームの
 * ROM を見分けるだけなら、問題はない。
 */

/** How far to rotate in each of the 64 steps.
 *  64 ステップのそれぞれで、何ビット回転させるか。 */
const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/**
 * Constants taken from the sine function, to show that nothing is hidden in
 * them. ("Nothing up my sleeve" numbers.)
 *
 * 正弦関数から取った定数。何も仕込まれていないことを示すために、こういう決め方
 * をしている（英語では"Nothing up my sleeve" numbers、「袖に何も隠していない
 * 数」と呼ぶ）。
 */
const K = new Uint32Array(64).map((_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32),
);

export function md5(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  // Pad to 56 mod 64 with 0x80 then zeros, then the 64-bit length.
  // 0x80 と 0 で、64 で割った余りが 56 になるまで埋め、その後に 64 ビットの長さ
  // を付ける。
  const padded = new Uint8Array((((data.length + 8) >> 6) + 1) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  new DataView(padded.buffer).setUint32(padded.length - 8, bitLen >>> 0, true);
  new DataView(padded.buffer).setUint32(
    padded.length - 4,
    Math.floor(bitLen / 2 ** 32),
    true,
  );

  // The running state, four 32-bit words. After the last block they are the
  // hash.
  // 計算途中の状態で、32 ビットの値が 4 つ。最後のブロックが終わると、これが
  // ハッシュになる。
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const view = new DataView(padded.buffer);
  const m = new Uint32Array(16);

  // Each block of 64 bytes stirs the state 64 times, using one of its 16
  // words per step.
  // 64 バイトのブロックごとに、状態を 64 回かき混ぜる。1 ステップで、ブロックの
  // 16 ワードのうち 1 つを使う。
  for (let chunk = 0; chunk < padded.length; chunk += 64) {
    for (let i = 0; i < 16; i++) m[i] = view.getUint32(chunk + i * 4, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      // f mixes three state words, differently in each group of 16 steps; g
      // is the message word to add.
      // f は、状態の 3 つのワードを混ぜたもの。混ぜ方は 16 ステップごとに
      // 変わる。g は、足すワードの番号。
      let f: number, g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }
      const tmp = d;
      d = c;
      c = b;
      // Add everything up and rotate left. ">>> 0" keeps the result an
      // unsigned 32-bit number, since JavaScript's bit operations work on
      // signed ones.
      // すべてを足して、左に回転させる。JavaScript のビット演算は符号付きの値を
      // 扱うので、">>> 0"で結果を符号なし 32 ビットにしている。
      const sum = (a + f + K[i] + m[g]) >>> 0;
      b = (b + ((sum << S[i]) | (sum >>> (32 - S[i])))) >>> 0;
      a = tmp;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, a0, true);
  ov.setUint32(4, b0, true);
  ov.setUint32(8, c0, true);
  ov.setUint32(12, d0, true);
  return out;
}
