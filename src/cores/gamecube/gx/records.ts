/**
 * What a picture consists of: picture.ts makes it, and web/gamecube/renderer.ts
 * draws it. In between, it may be sent to another thread. So it's nothing but numbers
 * in a few big arrays, and this file says which number means what.
 *
 * ピクチャの構成。picture.ts が作り、web/gamecube/renderer.ts が描く。その間に別の
 * スレッドへ送られることもあるので、中身はいくつかの大きな配列に入った数だけに
 * してある。どの数が何を表すかを、このファイルで決めている。
 */

import { EXTRA_WORDS, VERTEX_WORDS } from "./vertices";

/** Floats per entry in the table of matrices: 3 rows of 4 for positions, and
 *  the same for normals, where the fourth of each row isn't used.
 *  行列の表の 1 項目に入る float の数。位置用が 1 行 4 個で 3 行、法線用も
 *  同じ。法線用では、各行の 4 つ目は使わない。 */
export const MATRIX_FLOATS = 24;

/** Words per entry in the table of colours: four registers to start from, with
 *  4 words each, and then the four constants, with 8 bits for each part.
 *  色の表の 1 項目に入るワード数。計算を始めるときの 4 つのレジスタの値が 4
 *  ワードずつ、その後に 4 つの定数が続く。定数は成分ごとに 8 ビット。 */
export const COLOUR_WORDS = 20;

/** Blocks start at multiples of this, in bytes. No graphics chip asks for more
 *  in WebGL, and many ask for exactly this.
 *  ブロックは、このバイト数の倍数の位置から始まる。WebGL でこれより大きい単位を
 *  要求するグラフィックスチップはなく、ちょうどこの値を要求するものは多い。 */
export const BLOCK = 256;
/** Bytes of the block "Pixels", and with what indirect textures need.
 *  ブロック"Pixels"のバイト数と、インダイレクトテクスチャの分も入れたとき。 */
export const PIXELS_BYTES = 240;
export const PIXELS_BYTES_INDIRECT = 336;

/** What to do, in RECORD words each. The first word is one of these. A list of
 *  numbers and not of objects, since it can be handed to another thread
 *  without copying, and used again without making garbage.
 *  何をするか。1 つにつき RECORD ワードで、最初のワードが次のどれかになる。
 *  オブジェクトではなく数値のリストにしてあるのは、コピーせずに別のスレッドへ渡
 *  せて、ガベージを出さずに使い回せるため。 */
export const DRAW = 0;
export const COPY = 1;
export const SHOW = 2;
export const RECORD = 32;
/**
 * Words of a DRAW:
 *
 *   program                    its id, from `programs`
 *   first, count               which of the indices
 *   transform, lights, pixels  where its blocks begin, in bytes
 *   depth, blend               the registers 40 and 41, see BP_CHANGES in
 *                              picture.ts
 *   cull                       leave out triangles that show us their back (1),
 *                              their front (2), or both (3)
 *   x, y, width, height        nothing is drawn outside of this ("scissor")
 *   points                     1 if it's points, 0 for triangles; 2 for triangles that
 *                              stand for lines or points (see expand() there)
 *   alpha                      write this alpha to the screen, plus 1, instead of
 *                              the pixel's own; 0: no, its own
 *   texture                    8 words: which texture for each of the 8 maps, or
 *                              -1 for none
 *   sampler                    8 words: how to read it. The lowest 8 bits are
 *                              those of the register (see findTextures() there), then
 *                              the lowest and highest level to use, in 16ths
 *
 * DRAW の各ワード:
 *
 *   program                    プログラムの ID。`programs` にあるもの
 *   first, count               インデックスのどの範囲か
 *   transform, lights, pixels  それぞれのブロックの先頭（バイト単位）
 *   depth, blend               レジスタ 40 と 41（picture.ts の BP_CHANGES
 *                              を参照）
 *   cull                       描かない三角形。裏を向けたもの（1）、表を
 *                              向けたもの（2）、両方（3）
 *   x, y, width, height        この範囲の外には何も描かない（シザー）
 *   points                     点なら 1、三角形なら 0。線や点の代わりの三角形
 *                              なら 2（同じく expand()を参照）
 *   alpha                      ピクセル自身のものの代わりに画面に書くアルファ
 *                              に、1 を足した値。0: 自身のものを書く
 *   texture                    8 ワード。8 つのマップがそれぞれどの
 *                              テクスチャか。なければ -1
 *   sampler                    8 ワード。読み方。下位 8 ビットは
 *                              レジスタのビット（同じく findTextures()を参照）。
 *                              その上に、使うレベルの最小と最大が 16 分の 1
 *                              単位で続く
 */
export const R = {
  program: 1, first: 2, count: 3, transform: 4, lights: 5, pixels: 6,
  depth: 7, blend: 8, cull: 9, x: 10, y: 11, width: 12, height: 13, points: 14, alpha: 15, texture: 16, sampler: 24,
} as const;
/** Words of a COPY from the screen to a texture, and of SHOW, the end. For
 *  `format`, see copy() in picture.ts. `half`: make it half as wide and high.
 *  `clear`: clear this part of the screen afterwards, to `colour` and
 *  `depthValue`; and `depth` and `blend` are registers 40 and 41 again, because
 *  their bits "write depth" and "write colour" count for clearing, too. `gamma`
 *  and `sum` make it brighter or darker, see copy() as well; without change, they
 *  are 0 and 64. Of `sum`, `above` and `below` are for the rows above and below, and
 *  `limits` says not to go past the first row (1) or the last (2) for that. `texture`: which
 *  one is made; for SHOW -1, or a picture to show instead of the screen, see field().
 *  COPY（画面からテクスチャへのコピー）と、SHOW（画像の終わり）の各ワード。
 *  `format` については picture.ts の copy()を参照。`half`: 縦横を半分にする。`clear`: コピー
 *  の後、画面のその部分を `colour` と `depthValue` で消去する。`depth` と
 *  `blend` はここでもレジスタ 40 と 41。「深度を書く」「色を書く」のビットが
 *  消去にも効くため、必要になる。`gamma` と `sum` は絵を明るくしたり暗くしたり
 *  する。これも copy()を参照。変えない場合の値は 0 と 64。`sum` のうち、`above` と
 *  `below` は上下の行の分。`limits` は、そのとき最初の行（1）や最後の行（2）の外を読まない
 *  という指定。`texture`: できるテクスチャ。SHOW では -1 か、画面の代わりに表示する画像
 *  （field()を参照）。 */
export const C = {
  texture: 1, x: 2, y: 3, width: 4, height: 5, format: 6, half: 7, clear: 8, colour: 9, depthValue: 10, depth: 11, blend: 12, gamma: 13, sum: 14,
  above: 15, below: 16, limits: 17,
} as const;

/** The settings that a shader program is made of (shader.ts, which explains
 *  their bits). Two draws with the same key can use the same program.
 *  シェーダーのプログラムを決める設定（ビットの意味は shader.ts で説明して
 *  いる）。このキーが同じ DRAW どうしは、同じプログラムを使える。 */
export interface ProgramKey {
  /** How many colours to calculate with light, 0 to 2, and how: colour 0,
   *  colour 1, alpha 0, alpha 1 (XF registers 100e to 1011).
   *  光を計算する色の数（0〜2）と、その計算方法。順に、色 0、色 1、アルファ 0、
   *  アルファ 1（XF レジスタ 100e〜1011）。 */
  channels: number;
  control: number[];
  /** Per texture coordinate: how it's made (1040 to 1047). And the second step:
   *  1 or 0, whether to normalize before it, or -1 if there is none.
   *  テクスチャ座標ごとの作り方（1040〜1047）。その次が 2 段階目で、1 なら
   *  前もって正規化し、0 ならしない。-1 なら 2 段階目はない。 */
  coordinates: number[];
  second: number[];
  /** Four words per stage: what it does with colour, with alpha (BP registers c0
   *  to df), its inputs (28 to 2f), and its constants (f6 to fd).
   *  ステージごとに 4 ワード。色の計算、アルファの計算（BP レジスタ c0〜df）、
   *  入力（28〜2f）、定数（f6〜fd）。 */
  stages: number[];
  /** Four orders of red, green, blue, alpha (also f6 to fd).
   *  赤、緑、青、アルファの並べ方が 4 つ（これも f6〜fd）。 */
  swaps: number[];
  /** Which pixels to leave out, by alpha: two comparisons, and how to combine
   *  them (f3).
   *  どのピクセルを描かないかをアルファで決める。2 つの比較と、その組み合わせ方
   *  （f3）。 */
  alphaTest: number;
  /** Bit 0: no perspective; bits 1-3 the kind of fog (f1); bit 4: with a table of
   *  factors (e8). 0: none.
   *  ビット 0: 遠近感なし。ビット 1-3: フォグの種類（f1）。ビット 4: 倍率の表を使う
   *  （e8）。0: フォグなし。 */
  fog: number;
  /** Depth from a texture: bits 0-1 are its size (8, 16 or 24 bits), bits 2-3
   *  say whether it's added to the triangle's depth (1) or replaces it (2).
   *  Missing if there is none, so stored lists of programs that don't have this
   *  field are still valid (remember.ts).
   *  テクスチャから取る深度。ビット 0-1 はその大きさ（8、16、24 ビット）、
   *  ビット 2-3 は、三角形の深度に足す（1）か、置き換える（2）か。使わないとき
   *  は省略する。このため、この項目のない保存済みのプログラムのリストも、
   *  そのまま使える（remember.ts）。 */
  depth?: number;
  /** 1 if the screen can get another alpha than the one that is used for blending
   *  (register 42). Missing if not.
   *  ブレンドに使うのとは別のアルファを画面に書けるなら 1（レジスタ 42）。そうで
   *  なければ省略する。 */
  constantAlpha?: number;
  /** Indirect textures, which move the coordinates of others: how many of them,
   *  which maps and coordinates they use (register 27), by how much their
   *  coordinates are made smaller (25 and 26), and then for each stage what it does
   *  with them (10 to 1f). Missing if no stage does anything.
   *  ほかのテクスチャの座標をずらす、インダイレクトテクスチャ。その数、使うマップ
   *  と座標（レジスタ 27）、座標をどれだけ小さくするか（25 と 26）、その後に
   *  ステージごとの使い方（10〜1f）が続く。どのステージも使わなければ省略する。 */
  indirect?: number[];
  /** The logic operation (bits 12-15 of register 41), plus 1. Missing if there is none.
   *  論理演算（レジスタ 41 のビット 12-15）に 1 を足した値。なければ省略する。 */
  logic?: number;
  /** What only few draws have. Bit 0: each vertex has its own matrices for texture
   *  coordinates. Bit 1: lines, bit 2: points, both as rectangles. Bits 8-15: which
   *  texture coordinates change across those. Missing if it's 0.
   *  一部の DRAW だけが持つもの。ビット 0: テクスチャ座標用の行列を、頂点ごとに
   *  持つ。ビット 1: 線、ビット 2: 点。どちらも長方形にしたもの。ビット 8-15: その
   *  線や点の中で変化するテクスチャ座標。0 なら省略する。 */
  extra?: number;
}
/** Does the texture coordinate that is made like this (register 1040 to 1047) need the
 *  second table of vertices (EXTRA_WORDS in vertices.ts)? If it's for bumps, or if its
 *  input is a tangent (3, 4) or one of the coordinates that only the table has (from 7).
 *  この方法（レジスタ 1040〜1047）で作るテクスチャ座標に、頂点の 2 つ目の表
 *  （vertices.ts の EXTRA_WORDS）が必要か。バンプ用の場合と、入力が接線（3 と 4）
 *  か、その表にしかない座標（7 以上）の場合に必要になる。 */
export function readsExtras(how: number): boolean {
  const [type, input] = [(how >> 4) & 7, (how >> 7) & 31];
  return type === 1 || (type === 0 && (input === 3 || input === 4 || input > 6));
}

/** A texture as it is in RAM, with its palette, if it has one. The side that
 *  draws decodes it (texture.ts), so that the game's thread doesn't have to.
 *  RAM にあるままのテクスチャと、あればそのパレット。デコード（texture.ts）は
 *  描画する側がするので、ゲームのスレッドの負担にならない。 */
export interface TextureData {
  id: number;
  width: number;
  height: number;
  /** How many sizes of it there are, one after the other.
   *  続けて並んでいる、サイズ違いの枚数。 */
  levels: number;
  format: number;
  bytes: Uint8Array<ArrayBuffer>;
  palette: Uint16Array<ArrayBuffer> | null;
  paletteFormat: number;
}

/** The arrays may be larger than what is in them, so each has a count.
 *  配列は中身より大きいことがあるので、それぞれに個数が付いている。 */
export interface Picture {
  vertices: ArrayBuffer;
  vertexCount: number;
  /** The second table, for vertices that need it: see EXTRA_WORDS in vertices.ts.
   *  2 つ目の表。必要な頂点の分だけ入る。vertices.ts の EXTRA_WORDS を参照。 */
  extras: ArrayBuffer;
  extraCount: number;
  indices: ArrayBuffer;
  indexCount: number;
  matrices: ArrayBuffer;
  matrixCount: number;
  colours: ArrayBuffer;
  colourCount: number;
  blocks: ArrayBuffer;
  blockBytes: number;
  records: ArrayBuffer;
  recordCount: number;
  /** What is new, and what isn't needed any more after this picture. Everything
   *  that was new once is known from then on, by its id.
   *  新しく加わったものと、この画像の後はもう要らないもの。一度渡したものは、
   *  それ以降 ID だけで通じる。 */
  programs: { id: number; key: ProgramKey }[];
  textures: TextureData[];
  gone: number[];
}

/** The big arrays, for using them again. / 使い回すための、大きな配列。 */
export type Buffers = Pick<Picture, "vertices" | "extras" | "indices" | "matrices" | "colours" | "blocks" | "records">;
export const buffersOf = (p: Buffers): ArrayBuffer[] => [p.vertices, p.extras, p.indices, p.matrices, p.colours, p.blocks, p.records];

/** The same picture in arrays that are just big enough: a third of the memory,
 *  but they have to be copied.
 *  同じピクチャを、ちょうど収まる大きさの配列に入れたもの。メモリは 3 分の 1 で
 *  済むが、コピーが必要になる。 */
export const trimmed = (p: Picture): Picture => ({
  ...p,
  vertices: p.vertices.slice(0, 4 * VERTEX_WORDS * p.vertexCount),
  extras: p.extras.slice(0, 4 * EXTRA_WORDS * p.extraCount),
  indices: p.indices.slice(0, 4 * p.indexCount),
  matrices: p.matrices.slice(0, 4 * MATRIX_FLOATS * p.matrixCount),
  colours: p.colours.slice(0, 4 * COLOUR_WORDS * p.colourCount),
  blocks: p.blocks.slice(0, p.blockBytes),
  records: p.records.slice(0, 4 * RECORD * p.recordCount),
});
