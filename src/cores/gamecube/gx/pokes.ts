/**
 * Pixels that the processor writes to the graphics chip's screen by itself.
 *
 * The unfinished picture is in the chip's own memory, and the processor can reach it:
 * at c8000000 is the first pixel, the next one 4 bytes later, and the next line 4096
 * bytes later. Reading there is explained in peek.ts. What is written is a colour, with
 * alpha, red, green and blue from the highest bits down. Nintendo's functions call this
 * "poke". It's slow, but fine for a few pixels. (Depths can be read, 4 MB further, but
 * writing them has no effect according to Dolphin's hardware tests.)
 *
 * We have no such memory: a picture is a list of things to draw, and somebody else draws
 * it, maybe later. So a pixel that is written has to become one of these things. Then
 * the shortest way is to do it with the console's own commands: here, we write a list of
 * them, just like a game does, that draws a small rectangle per pixel. Before that come
 * the registers it needs, and after it the values that they had before, so the game
 * doesn't notice.
 *
 * Doing this for each pixel would be much work, so they are collected first. That ends
 * when another command comes, when the processor reads a pixel, or when the settings
 * change. And pixels of the same colour next to each other become one rectangle.
 *
 * プロセッサが、自分でグラフィックスチップの画面に書き込むピクセル。
 *
 * 描きかけの画像はチップ自身のメモリにあり、プロセッサからもアクセスできる。
 * c8000000 が最初のピクセルで、次のピクセルは 4 バイト先、次の行は 4096 バイト先に
 * ある。読み出しについては peek.ts で説明している。書き込むのは色で、上位から順に
 * アルファ、赤、緑、青が並ぶ。任天堂の関数では、これを「poke」と呼ぶ。遅いが、
 * ピクセルが少しだけなら問題ない。（4 MB 先では深度を読めるが、Dolphin のハードウェア
 * テストによると、書き込んでも何も起きない。）
 *
 * このエミュレーターには、そのようなメモリがない。画像は描くもののリストであり、実際に
 * 描くのは別の部分で、それも後になることがある。そのため、書き込まれたピクセルも、
 * リストの項目の 1 つにする必要がある。それなら、本体自身のコマンドを使うのがいちばん
 * 早い。ゲームがするのと同じようにコマンドの列を作り、ピクセルごとに小さな長方形を描く。
 * その前に必要なレジスタを設定し、後で元の値に戻すので、ゲームからは何も変わらない。
 *
 * これをピクセルごとに行うと手間がかかるので、まずためておく。ためるのは、次のコマンド
 * が来るか、プロセッサがピクセルを読むか、設定が変わるまで。隣り合う同じ色のピクセル
 * は、1 つの長方形にまとめる。
 */

import type { Parser } from "./parser";

/** Rectangles to collect at most, and the bytes for one: four corners, each with a
 *  position (two numbers of 16 bits) and a colour.
 *  ためておく長方形の最大数と、1 つ分のバイト数。角が 4 つあり、それぞれに位置（16
 *  ビットの数 2 つ）と色がある。 */
const MOST = 4096;
const BYTES = 4 * 8;

/** The registers that have to be right for this, per unit, with their values.
 *  そのために設定するレジスタと、その値。ユニットごとに分けてある。 */
const CP: [number, number][] = [
  [0x50, (1 << 9) | (1 << 13)], // a vertex has a position and a colour / 頂点は位置と色を持つ
  [0x60, 0], //                    and no texture coordinates / テクスチャ座標はない
  [0x70, (2 << 1) | (5 << 14)], // two numbers of 16 bits; 8 bits for each part of the colour
  //                               16 ビットの数 2 つ。色は各 8 ビット
];
const float = new DataView(new ArrayBuffer(4));
const bits = (v: number): number => (float.setFloat32(0, v), float.getUint32(0));
/** Matrix 0 changes nothing, and the projection neither: positions are pixels. The
 *  viewport adds 342, as always (see BP_CHANGES in picture.ts).
 *  行列 0 も投影も、何も変えない。位置はそのままピクセルになる。ビューポートでは、いつも
 *  のように 342 を足す（picture.ts の BP_CHANGES を参照）。 */
const XF: [number, number[]][] = [
  [0x000, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0].map(bits)],
  [0x1009, [1]], //      one colour / 色は 1 つ
  [0x100e, [1, 1, 1, 1]], // which is that of the vertex, without light / 頂点の色を、光なしで使う
  [0x1018, [0]], //      matrix 0 / 行列 0
  [0x101a, [1, 1, 0, 342, 342, 0].map(bits)],
  [0x1020, [...[1, 0, 1, 0, 0, 0].map(bits), 1]],
  [0x103f, [0]], //      no texture coordinates / テクスチャ座標はない
];
/** Those of the pixels: one stage that passes the colour on, and nothing else that would
 *  change it. What depends on the settings is in `modes`.
 *  ピクセル用。色をそのまま渡すステージが 1 つだけで、ほかに色を変えるものはない。設定
 *  によって変わるものは `modes` にある。 */
const BP: [number, number][] = [
  [0x00, 1 << 4], //            one colour, one stage, both sides / 色 1 つ、ステージ 1 つ、両面を描く
  [0x20, (342 << 12) | 342], // the whole screen / 画面全体
  [0x21, ((342 + 639) << 12) | (342 + 527)],
  [0x59, (171 << 10) | 171],
  [0x28, 0], //                 the stage uses the first colour, no texture / ステージは 1 つ目の色を使い、テクスチャは使わない
  [0x40, 0], //                 no depth / 深度は使わない
  [0xc0, 0x08fffa], //          its result: the vertex's colour, and its alpha / 結果は頂点の色とアルファ
  [0xc1, 0x08ffd0],
  [0x10, 0], //                 no indirect textures, fog or depth from a texture
  [0xf1, 0], //                 インダイレクトテクスチャ、フォグ、テクスチャの深度は使わない
  [0xf5, 0],
  [0xf6, 4], //                 the order of the colour's parts: red, green, blue, alpha
  [0xf7, 14], //                色の並び順: 赤、緑、青、アルファ
];

export class Pokes {
  /** How many rectangles there are. / たまっている長方形の数。 */
  count = 0;
  private readonly rectangles = new DataView(new ArrayBuffer(MOST * BYTES));
  /** With the registers before and after them. / 前後のレジスタの設定も含めたコマンド。 */
  private readonly commands = new DataView(new ArrayBuffer(MOST * BYTES + 1024));
  /** The last one, which may still grow. / 最後の長方形。まだ大きくなるかもしれない。 */
  private x = 0;
  private y = 0;
  private width = 0;
  private height = 0;
  private colour = 0;
  /** Registers of the pixel engine: how to mix a colour with the one that is there, the
   *  alpha to write instead of its own, and which alphas are left out. They have the
   *  layout of the BP registers 41, 42 and, for one of its two comparisons, f3.
   *  ピクセルエンジンのレジスタ。画面にある色との混ぜ方、本来のアルファの代わりに書く値、
   *  どのアルファのピクセルを描かないか。ビットの並びは BP レジスタ 41、42 と同じで、最後
   *  のものは f3 の 2 つの比較のうちの 1 つと同じ。 */
  private blend = 0;
  private alpha = 0;
  private test = 0;

  constructor(private readonly parser: Parser) {}

  /** Forget those that wait: they belong to another time (a state was loaded).
   *  たまっているものを捨てる。ステートが読み込まれ、別の時点のものになったため。 */
  clear(): void {
    this.count = 0;
  }

  add(x: number, y: number, colour: number, blend: number, alpha: number, test: number): void {
    if (blend !== this.blend || alpha !== this.alpha || test !== this.test) this.flush();
    if (this.count && colour === this.colour) {
      // Next to the last one, or below it? / 最後の長方形の右隣か、すぐ下か。
      const right = this.height === 1 && y === this.y && x === this.x + this.width;
      const below = this.width === 1 && x === this.x && y === this.y + this.height;
      if (right) this.width++;
      else if (below) this.height++;
      if (right || below) return this.put();
    }
    if (this.count === MOST) this.flush();
    [this.x, this.y, this.width, this.height, this.colour] = [x, y, 1, 1, colour];
    [this.blend, this.alpha, this.test] = [blend, alpha, test];
    this.count++;
    this.put();
  }

  /** Write the last one, over what is there. / 最後の長方形を書く。前の内容は上書きする。 */
  private put(): void {
    const { rectangles: r, x, y } = this;
    for (let i = 0, at = (this.count - 1) * BYTES; i < 4; i++, at += 8) {
      r.setUint16(at, i === 1 || i === 2 ? x + this.width : x);
      r.setUint16(at + 2, i > 1 ? y + this.height : y);
      r.setUint32(at + 4, (this.colour << 8) | (this.colour >>> 24)); // alpha is last here / ここではアルファが最後
    }
  }

  /** Draw them. / ためたものを描く。 */
  flush(): void {
    if (!this.count) return;
    const { cp, xf, bp } = this.parser;
    // f3: compare the alpha as `test` says (7: the second comparison is always true).
    // f3: `test` のとおりにアルファを比べる（7: 2 つ目の比較はいつも真）。
    const alphaTest = (this.test & 0xff) | (((this.test >> 8) & 7) << 16) | (7 << 19);
    const pixels: [number, number][] = [...BP, [0x41, this.blend], [0x42, this.alpha], [0xf3, alphaTest]];
    const { commands: to } = this;
    let at = 0;
    const byte = (v: number): void => to.setUint8(at++, v);
    const word = (v: number): void => (to.setUint32(at, v), void (at += 4));
    const load = (c: [number, number][], x: [number, number[]][], b: [number, number][]): void => {
      for (const [reg, v] of c) byte(0x08), byte(reg), word(v);
      for (const [from, values] of x) byte(0x10), word(((values.length - 1) << 16) | from), values.forEach(word);
      for (const [reg, v] of b) byte(0x61), word((reg << 24) | v);
    };
    load(CP, XF, pixels);
    byte(0x80); // rectangles, format 0, and how many vertices / 長方形、フォーマット 0。続いて頂点の数
    to.setUint16(at, 4 * this.count);
    const size = this.count * BYTES;
    new Uint8Array(to.buffer).set(new Uint8Array(this.rectangles.buffer, 0, size), at + 2);
    at += 2 + size;
    // All of it as it was. / すべてを元に戻す。
    load(
      CP.map(([reg]) => [reg, cp[reg]]),
      XF.map(([from, values]) => [from, [...xf.subarray(from, from + values.length)]]),
      pixels.map(([reg]) => [reg, bp[reg] & 0xffffff]),
    );
    this.count = 0;
    this.parser.run(new Uint8Array(to.buffer, 0, at));
  }
}
