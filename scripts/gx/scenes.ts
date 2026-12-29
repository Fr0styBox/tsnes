/**
 * Pictures for testing the graphics, made of small tiles: each tile tries out one
 * setting of the graphics chip, or one combination of them. scripts/test-gx.ts has
 * them drawn by us and by Dolphin, and says which tiles aren't the same.
 *
 * グラフィックスを調べるための絵。小さなタイルを並べたもので、タイルごとに、グラ
 * フィックスチップの設定 1 つ、または設定の組み合わせ 1 つを試す。
 * scripts/test-gx.ts が、これをこのエミュレーターと Dolphin の両方に描かせ、どの
 * タイルが違うかを調べる。
 */

import { LogWriter } from "../../src/cores/gamecube/gx/log";
import { Parser } from "../../src/cores/gamecube/gx/parser";
import { PictureMaker } from "../../src/cores/gamecube/gx/picture";
import { textureBytes } from "../../src/cores/gamecube/gx/texture";
import { GameCubeMemory } from "../../src/cores/gamecube/memory";

export const TILE_WIDTH = 64;
export const TILE_HEIGHT = 40;
export const ACROSS = 10;
export const DOWN = 12;
const WIDTH = TILE_WIDTH * ACROSS;
const HEIGHT = TILE_HEIGHT * DOWN;
export const NUMBER_FIELDS = 16;
export const NUMBER_HEIGHT = 4;

/** Where things are in RAM: commands on their way, the picture for the screen, and
 *  from FREE on textures and arrays.
 *  RAM のどこに何を置くか。送る途中のコマンド、画面に出す画像、そして FREE から
 *  先がテクスチャと配列。 */
const RING = 0x100000;
const RING_SIZE = 0x40000;
/** Where the player of the recording shall put the commands: not in the same place, as
 *  the recording also has all changes of RAM.
 *  記録を再生する側が、コマンドを置く場所。記録には RAM の変化もすべて入っている
 *  ので、同じ場所にはできない。 */
const PLAYED = 0x180000;
const SHOWN = 0x200000;
const COPIED = 0x300000;
const FREE = 0x480000;

const bitsOf = new DataView(new ArrayBuffer(4));
/** The bits of a float. / float のビット列。 */
export const float = (v: number): number => {
  bitsOf.setFloat32(0, v);
  return bitsOf.getUint32(0);
};

/** Random numbers that are the same every time (a "linear congruential generator"
 *  and some mixing).
 *  毎回同じ順で出てくる乱数（「線形合同法」に、ビットをかき混ぜる処理を加えたも
 *  の）。 */
export class Random {
  constructor(private seed: number) {}
  /** From 0 to n - 1. / 0 から n - 1 まで。 */
  below(n: number): number {
    this.seed = (Math.imul(this.seed, 0x915f77f5) + 0x6d2b79f5) | 0;
    let x = this.seed;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) % n;
  }
  bits(n: number): number {
    return this.below(2 ** n);
  }
  between(a: number, b: number): number {
    return a + ((b - a) * this.below(65536)) / 65535;
  }
  pick<T>(from: readonly T[]): T {
    return from[this.below(from.length)];
  }
}

export interface Texture {
  at: number;
  width: number;
  height: number;
  format: number;
  levels: number;
  /** For formats with a palette: where it is in the chip's memory, and its format.
   *  パレットを使う形式の場合に、チップのメモリでのパレットの位置と、その形式。 */
  palette: number;
  paletteFormat: number;
}

/** A corner: position, normal (and two tangents), colours, texture coordinates, and
 *  the numbers of its own matrices.
 *  頂点 1 つ: 位置、法線（と 2 つの接線）、色、テクスチャ座標、自分用の行列の番
 *  号。 */
export interface Corner {
  p: number[];
  n?: number[];
  c?: number[][];
  t?: number[][];
  /** Rows of matrix memory: the one for the position, and those for textures.
   *  行列メモリの行。位置用と、テクスチャ用。 */
  m?: number;
  mt?: number[];
}

/** Places for rectangle(): 64 x 32 pixels in the middle of the tile, and the left and
 *  the right half of that. With powers of two, the middle of a pixel never falls
 *  exactly between two texels, where the renderers may round differently.
 *  rectangle()で描く場所。タイルの中央の 64 x 32 ピクセルと、その左半分、右半
 *  分。2 の累乗にしてあるので、ピクセルの中心がちょうど 2 つのテクセルの境目に来
 *  ることはない。境目では、レンダラーによって丸め方が違うことがある。 */
export type Place = readonly [left: number, top: number, right: number, bottom: number];
export const MIDDLE: Place = [-1, 0.8, 1, -0.8];
export const LEFT: Place = [-1, 0.8, 0, -0.8];
export const RIGHT: Place = [0, 0.8, 1, -0.8];

/** Kinds of triangles, by the number in the command.
 *  三角形などの種類。コマンドの中の番号で表す。 */
export const QUADS = 0;
export const TRIANGLES = 2;
export const STRIP = 3;
export const FAN = 4;
export const LINES = 5;
export const LINE_STRIP = 6;
export const POINTS = 7;

/** Stage settings that are used often, see combine() in gx/shader.ts. The four
 *  inputs from a to d; 15 (for alpha 7) is zero, and bit 19 limits to 0 to 255.
 *  よく使うステージの設定。gx/shader.ts の combine()を参照。4 つの入力は a から
 *  d の順で、15（アルファでは 7）はゼロ、ビット 19 は結果を 0〜255 に収める。 */
export const colourOf = (a: number, b: number, c: number, d: number, more = 1 << 19): number => (a << 12) | (b << 8) | (c << 4) | d | more;
export const alphaOf = (a: number, b: number, c: number, d: number, more = 1 << 19): number => (a << 13) | (b << 10) | (c << 7) | (d << 4) | more;
export const TEXTURE_COLOUR = colourOf(15, 15, 15, 8);
export const TEXTURE_ALPHA = alphaOf(7, 7, 7, 4);
export const LIGHT_COLOUR = colourOf(15, 15, 15, 10);
export const LIGHT_ALPHA = alphaOf(7, 7, 7, 5);

/**
 * All registers of the chip for a tile. It begins with simple ones: no perspective,
 * x and y from -1 to 1 are the tile, z is the depth from 0 to 1; one stage that shows
 * the vertex's colour; no blending, and no comparing of depths. The numbers of the
 * registers are explained in gx/picture.ts and gx/parser.ts.
 *
 * 1 つのタイルのための、チップの全レジスタ。最初は単純な設定にしておく。遠近感は
 * なく、x と y の -1〜1 がタイル全体、z の 0〜1 が深度。ステージは 1 つで頂点の
 * 色を見せ、ブレンドも深度の比較もしない。レジスタの番号は gx/picture.ts と
 * gx/parser.ts で説明している。
 */
export class Settings {
  readonly bp = new Uint32Array(256);
  readonly cp = new Uint32Array(256);
  readonly xf = new Uint32Array(0x1058);
  /** The four colour registers and the four constants: red, green, blue, alpha.
   *  4 つの色レジスタと 4 つの定数。赤、緑、青、アルファの順。 */
  readonly registers = [0, 1, 2, 3].map(() => [0, 0, 0, 0]);
  readonly constants = [0, 1, 2, 3].map(() => [0, 0, 0, 0]);

  constructor(tile: number) {
    const { bp } = this;
    this.count({ colours: 1, stages: 1 });
    const [x, y] = [(tile % ACROSS) * TILE_WIDTH, Math.floor(tile / ACROSS) * TILE_HEIGHT];
    this.scissor(x, y, TILE_WIDTH, TILE_HEIGHT);
    bp[0x22] = 6 | (6 << 8); // lines and points of one pixel / 線も点も 1 ピクセル
    bp[0x59] = 171 | (171 << 10);
    bp[0x40] = 0;
    bp[0x41] = 8 | 16;
    bp[0x44] = 3; // both fields / 両方のフィールド
    this.stage(0, { colour: LIGHT_COLOUR, alpha: LIGHT_ALPHA });
    for (let i = 1; i < 16; i++) this.stage(i, { colour: colourOf(15, 15, 15, 0), alpha: alphaOf(7, 7, 7, 0) });
    [[0, 1, 2, 3], [0, 0, 0, 3], [1, 1, 1, 3], [2, 2, 2, 3]].forEach((order, i) => this.swap(i, order));
    bp[0xf3] = (7 << 16) | (7 << 19);
    // Sizes for texture coordinates; which part of the chip's memory caches each map.
    // テクスチャ座標の単位になるサイズと、各マップがチップのメモリのどこをキャッ
    // シュに使うか。
    for (let i = 0; i < 8; i++) {
      bp[0x30 + 2 * i] = bp[0x31 + 2 * i] = 63;
      const base = (i < 4 ? 0x88 : 0xa4) + i;
      bp[base + 4] = (0x400 * i) | (3 << 15) | (3 << 18);
      bp[base + 8] = (0x400 * i + 0x200) | (3 << 15) | (3 << 18);
    }
    this.floats(0x1020, 1, 0, 1, 0, 1, -1);
    this.xf[0x1026] = 1;
    this.viewport(x, y, TILE_WIDTH, TILE_HEIGHT);
    // Matrix 0 for everything that vertices bring; and one at row 60 that changes
    // nothing, which textures use. For the second step, one at row 61.
    // 頂点の値にはすべて行列 0 を使う。テクスチャ用には、何も変えない行列を 60
    // 行目に置く。2 段階目用は 61 行目。
    this.matrix(0, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    this.floats(0x400, 1, 0, 0, 0, 1, 0, 0, 0, 1);
    this.matrix(60, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    this.floats(0x500 + 4 * 61, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0);
    for (let i = 0; i < 8; i++) {
      this.xf[0x1050 + i] = 61;
      this.useMatrix(i, 60);
      this.xf[0x1040 + i] = (5 + i) << 7;
    }
    for (let i = 0; i < 4; i++) this.xf[0x100e + i] = 1; // the vertex's colour, without light
                                                         // 頂点の色をそのまま使う。光は計算しない
    this.xf[0x100c] = this.xf[0x100d] = 0xffffffff;
  }

  floats(at: number, ...values: number[]): void {
    values.forEach((v, i) => (this.xf[at + i] = float(v)));
  }
  /** 3 rows of 4. / 1 行 4 個で 3 行。 */
  matrix(row: number, values: number[]): void {
    this.floats(4 * row, ...values);
  }
  /** Coordinate `i` uses the matrix at this row. For -1, the position does.
   *  座標 `i` が、この行の行列を使うようにする。-1 なら位置が使う。 */
  useMatrix(i: number, row: number): void {
    const [at, shift] = i < 3 ? [0x1018, 6 * i + 6] : i < 4 ? [0x1018, 24] : [0x1019, 6 * (i - 4)];
    this.xf[at] = (this.xf[at] & ~(63 << shift)) | (row << shift);
    this.cp[0x30] = this.xf[0x1018]; // CP wants to know it as well / CP にも同じことを知らせる
    this.cp[0x40] = this.xf[0x1019];
  }
  scissor(x: number, y: number, width: number, height: number): void {
    this.bp[0x20] = (y + 342) | ((x + 342) << 12);
    this.bp[0x21] = (y + height + 341) | ((x + width + 341) << 12);
  }
  viewport(x: number, y: number, width: number, height: number, near = 0, far = 1): void {
    this.floats(0x101a, width / 2, -height / 2, (far - near) * 0xffffff, x + width / 2 + 342, y + height / 2 + 342, far * 0xffffff);
  }
  /** How many of what. Those that aren't named stay.
   *  それぞれをいくつ使うか。書かなかったものは変わらない。 */
  count(n: { textures?: number; colours?: number; stages?: number; cull?: number; indirect?: number }): void {
    const { bp, xf } = this;
    const put = (v: number | undefined, shift: number, bits: number): void => {
      if (v !== undefined) bp[0] = (bp[0] & ~(((1 << bits) - 1) << shift)) | (v << shift);
    };
    put(n.textures, 0, 4);
    put(n.colours, 4, 3);
    put(n.stages === undefined ? undefined : n.stages - 1, 10, 4);
    put(n.cull, 14, 2);
    put(n.indirect, 16, 3);
    xf[0x103f] = bp[0] & 15;
    xf[0x1009] = (bp[0] >> 4) & 7;
  }
  /** One stage; what isn't named stays. `light`: which of the vertex's colours.
   *  ステージ 1 つ。書かなかったものは変わらない。`light`: 頂点のどちらの色を使
   *  うか。 */
  stage(i: number, s: { colour?: number; alpha?: number; map?: number; coordinate?: number; light?: number; constant?: number; constantAlpha?: number }): void {
    const { bp } = this;
    if (s.colour !== undefined) bp[0xc0 + 2 * i] = s.colour;
    if (s.alpha !== undefined) bp[0xc1 + 2 * i] = s.alpha;
    const put = (reg: number, v: number | undefined, shift: number, bits: number): void => {
      if (v !== undefined) bp[reg] = (bp[reg] & ~(((1 << bits) - 1) << shift)) | (v << shift);
    };
    const [order, select] = [i & 1 ? 12 : 0, i & 1 ? 14 : 4];
    if (s.map !== undefined) {
      put(0x28 + (i >> 1), s.map, order, 3);
      put(0x28 + (i >> 1), s.coordinate ?? 0, order + 3, 3);
      put(0x28 + (i >> 1), 1, order + 6, 1);
    }
    put(0x28 + (i >> 1), s.light, order + 7, 3);
    put(0xf6 + (i >> 1), s.constant, select, 5);
    put(0xf6 + (i >> 1), s.constantAlpha, select + 5, 5);
  }
  /** Table `i` for the order of red, green, blue, alpha.
   *  赤、緑、青、アルファの並べ方の表 `i`。 */
  swap(i: number, order: number[]): void {
    const { bp } = this;
    bp[0xf6 + 2 * i] = (bp[0xf6 + 2 * i] & ~15) | order[0] | (order[1] << 2);
    bp[0xf7 + 2 * i] = (bp[0xf7 + 2 * i] & ~15) | order[2] | (order[3] << 2);
  }
  /** Map `i` shows this texture. `mode`: see findTextures() in gx/picture.ts. The
   *  coordinate of the same number counts in its size, so that 1 is all of it.
   *  マップ `i` にこのテクスチャを割り当てる。`mode`: gx/picture.ts の
   *  findTextures()を参照。同じ番号の座標は、このテクスチャのサイズを単位にする
   *  ので、1 がテクスチャ全体になる。 */
  map(i: number, t: Texture, mode = 0, lowest = 0, highest = 16 * (t.levels - 1), coordinate = i): void {
    const { bp } = this;
    const base = (i < 4 ? 0x80 : 0x9c) + i;
    bp[base] = mode;
    bp[base + 4] = lowest | (highest << 8);
    bp[base + 8] = (t.width - 1) | ((t.height - 1) << 10) | (t.format << 20);
    bp[base + 0x14] = t.at >> 5;
    bp[base + 0x18] = t.palette | (t.paletteFormat << 10);
    bp[0x30 + 2 * coordinate] = t.width - 1;
    bp[0x31 + 2 * coordinate] = t.height - 1;
  }
}

/** Writes commands as the chip reads them. / チップが読む形でコマンドを書く。 */
class Commands {
  bytes: number[] = [];
  word(v: number): void {
    this.bytes.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  }
  bp(reg: number, v: number): void {
    this.bytes.push(0x61);
    this.word(((reg << 24) | (v & 0xffffff)) >>> 0);
  }
  cp(reg: number, v: number): void {
    this.bytes.push(0x08, reg);
    this.word(v);
  }
  xf(at: number, values: number[]): void {
    this.bytes.push(0x10);
    this.word(((values.length - 1) << 16) | at);
    for (const v of values) this.word(v);
  }
}

/** One tile, while it's being made. / 作っている途中のタイル 1 つ。 */
export class Tile extends Settings {
  constructor(private readonly tile: number, private readonly scenes: Scenes) {
    super(tile);
    this.x = (tile % ACROSS) * TILE_WIDTH;
    this.y = Math.floor(tile / ACROSS) * TILE_HEIGHT;
    this.bp[0x43] = scenes.format;
  }
  /** Its upper left corner on the screen. / 画面上での左上の角。 */
  readonly x: number;
  readonly y: number;
  /** The same tile with the simple settings from the beginning.
   *  同じタイルを、最初の単純な設定に戻したもの。 */
  plain(): Tile {
    return new Tile(this.tile, this.scenes);
  }

  /** Draw with the settings as they are now. The first corner says which parts there
   *  are. All numbers are written as floats, and colours with 8 bits.
   *  今の設定で描く。どの部分があるかは、最初の頂点で決まる。数はすべて float
   *  で、色は 8 ビットずつで書く。 */
  draw(kind: number, corners: Corner[]): void {
    const [first] = corners;
    const { cp, xf } = this;
    const colours = first.c?.length ?? 0;
    const textures = first.t?.length ?? 0;
    cp[0x50] = (first.m === undefined ? 0 : 1) | (1 << 9) | (first.n ? 1 << 11 : 0) | (colours > 0 ? 1 << 13 : 0) | (colours > 1 ? 1 << 15 : 0);
    first.mt?.forEach((_, i) => (cp[0x50] |= 2 << i));
    cp[0x60] = 0;
    for (let i = 0; i < textures; i++) cp[0x60] |= 1 << (2 * i);
    // Position 3 floats, normals floats (with tangents if there are nine), colours of
    // 8888, coordinates 2 floats.
    // 位置は float が 3 つ、法線は float（9 個あれば接線も付く）、色は 8888、座
    // 標は float が 2 つ。
    const two = 1 | (4 << 1);
    cp[0x70] = 1 | (4 << 1) | (first.n?.length === 9 ? 1 << 9 : 0) | (4 << 10) | (1 << 13) | (5 << 14) | (1 << 17) | (5 << 18) | (two << 21) | (1 << 30);
    cp[0x80] = (two | (two << 9) | (two << 18) | (two << 27) | (1 << 31)) >>> 0;
    cp[0x90] = (two << 5) | (two << 14) | (two << 23);
    xf[0x1008] = colours | (first.n ? (first.n.length === 9 ? 2 : 1) << 2 : 0) | (textures << 4);
    const c = new Commands();
    c.bytes.push(0x80 | (kind << 3), corners.length >> 8, corners.length & 255);
    for (const v of corners) {
      if (v.m !== undefined) c.bytes.push(v.m);
      if (v.mt) c.bytes.push(...v.mt);
      for (const x of v.p) c.word(float(x));
      for (const x of v.n ?? []) c.word(float(x));
      for (const x of v.c ?? []) c.bytes.push(...x);
      for (const x of (v.t ?? []).flat()) c.word(float(x));
    }
    this.scenes.send(this, c.bytes);
  }
  /** Draw with vertices that are already bytes. The caller has set the registers.
   *  すでにバイト列になっている頂点で描く。レジスタは呼び出す側が設定しておく。 */
  drawBytes(kind: number, format: number, count: number, bytes: number[]): void {
    this.scenes.send(this, [0x80 | (kind << 3) | format, count >> 8, count & 255, ...bytes]);
  }
  /** A rectangle, by default MIDDLE. What `corner` returns
   *  is added to each: it gets u and v from 0 to 1, from the upper left.
   *  長方形。場所を指定しなければ MIDDLE。`corner` が返すものを、それぞれの角に
   *  加える。渡される u と v は、左上から数えて 0〜1。 */
  rectangle(corner: (u: number, v: number) => Partial<Corner>, [left, top, right, bottom]: Place = MIDDLE, z = 0.5): void {
    this.draw(QUADS, [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => ({ p: [left + u * (right - left), top + v * (bottom - top), z], ...corner(u, v) })));
  }
  /** Copy the tile from the screen to a texture, see copy() in gx/picture.ts, and
   *  clear it. `more`: other bits of register 52.
   *  タイルを画面からテクスチャにコピーし（gx/picture.ts の copy()を参照）、消去
   *  する。`more`: レジスタ 52 のほかのビット。 */
  copy(to: number, format: number, more = 0, coefficients = [0, 0, 21, 22, 21, 0, 0]): void {
    const { scenes: s } = this;
    this.flush();
    const half = (more >> 9) & 1;
    const [w, h] = [TILE_WIDTH >> half, TILE_HEIGHT >> half];
    // Bytes of a row of the texture's own tiles, in lines of 32.
    // テクスチャのタイル 1 行分のバイト数。32 バイトのラインを単位とする。
    const real = COPY_AS[format];
    for (const [reg, v] of [
      [0x49, this.x | (this.y << 10)], [0x4a, (TILE_WIDTH - 1) | ((TILE_HEIGHT - 1) << 10)],
      [0x4b, to >> 5], [0x4d, textureBytes(real, w, h) / Math.ceil(h / (real === 0 ? 8 : 4)) / 32],
      [0x4f, 0xff20], [0x50, 0x4060], [0x51, 0xffffff],
      [0x53, coefficients[0] | (coefficients[1] << 6) | (coefficients[2] << 12) | (coefficients[3] << 18)],
      [0x54, coefficients[4] | (coefficients[5] << 6) | (coefficients[6] << 12)],
      [0x52, ((format & 7) << 4) | (format & 8) | 0x800 | more], [0x66, 0x1000], [0x66, 0x1100],
    ]) s.write(reg, v);
  }
  /** Something else than drawing: the registers have to be sent anyway.
   *  描画以外のことをする前に使う。その場合も、レジスタは送っておかなければなら
   *  ない。 */
  flush(): void {
    this.scenes.send(this, []);
  }
}


/** Which format a texture has that was copied in format 0 to 12.
 *  形式 0〜12 でコピーしたテクスチャが、どの形式になるか。 */
export const COPY_AS = [0, 1, 2, 3, 4, 5, 6, 1, 1, 1, 1, 3, 3];

/** Registers that make something happen, or belong to that: they are written with
 *  write(). And the colour registers, which have two values each.
 *  書き込むと何かが起きるレジスタと、それに関わるもの。これらは write()で書く。
 *  それと、値を 2 つずつ持つ色レジスタ。 */
const OTHERS = new Set([
  0x45, 0x47, 0x48, 0x49, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f, 0x50, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x60, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0xe0, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xfe,
]);

/** How to compare a scene. / 場面をどう比べるか。 */
export interface Rules {
  /** Format of the chip's screen, 0 to 2: see blending() in gx/picture.ts.
   *  チップの画面の形式。0〜2。gx/picture.ts の blending()を参照。 */
  format?: number;
  /** Differences up to this, of 255, are fine. / 255 のうち、この値までの違いは問題としない。 */
  close?: number;
  /** It has slanted edges. Renderers round them differently, so a pixel may also be
   *  like one of its neighbours in the other picture.
   *  斜めの辺がある。辺の丸め方はレンダラーによって違うので、もう一方の絵の、隣
   *  のピクセルと同じでもよいことにする。 */
  edges?: boolean;
}
export interface Scene extends Rules {
  name: string;
  tiles: string[];
}

/** So many pixels of each tile are looked at one by one, and where they are.
 *  タイルごとに、この数のピクセルを 1 つずつ調べる。peekPlace()はその位置。 */
export const PEEKS = 12;
export function peekPlace(i: number): [x: number, y: number] {
  const [tile, k] = [Math.floor(i / PEEKS), i % PEEKS];
  return [(tile % ACROSS) * TILE_WIDTH + 7 + 16 * (k % 4), Math.floor(tile / ACROSS) * TILE_HEIGHT + 6 + 13 * Math.floor(k / 4)];
}

export class Scenes {
  readonly mem = new GameCubeMemory();
  private readonly parser = new Parser(this.mem, { pixel() {} });
  private readonly log: LogWriter;
  /** The registers as the chip has them, to send only what changes.
   *  チップが今持っているレジスタの値。変わったものだけを送るために使う。 */
  private readonly sent = { bp: new Int32Array(256).fill(-1), cp: new Float64Array(256).fill(-1), xf: new Float64Array(0x1058).fill(-1), registers: "", constants: "" };
  private readonly commands = new Commands();
  private free = FREE;
  private palettes = 0;
  readonly list: Scene[] = [];

  /** By scene: what the core itself says about some pixels, as the processor would see
   *  them (gx/peek.ts), PEEKS for each tile.
   *  場面ごとに、いくつかのピクセルについてコア自身が出した答え。プロセッサから
   *  見える値と同じもの（gx/peek.ts）。タイル 1 つにつき PEEKS 個。 */
  readonly peeks: Uint32Array[] = [];
  private readonly maker = new PictureMaker(this.mem, this.parser);

  constructor() {
    this.parser.drawing = this.maker;
    this.log = new LogWriter(this.mem, this.parser, Infinity);
    this.log.begin = true;
    this.toScreen(0x800); // recording begins behind the first picture / 記録は最初の画像の後から始まる
  }

  get format(): number {
    return this.list[this.list.length - 1]?.format ?? 0;
  }

  /** A new picture. / 新しい画像。 */
  scene(name: string, rules: Rules = {}): void {
    if (this.list.length) this.showChannels();
    this.list.push({ ...rules, name, tiles: [] });
    const { format } = this;
    // Clear it in that format. / その形式で消去する。
    for (const [reg, v] of [
      [0x43, format], [0x40, 0x17], [0x41, 0x18],
      [0x49, 0], [0x4a, (WIDTH - 1) | ((HEIGHT - 1) << 10)], [0x4b, COPIED >> 5], [0x4d, WIDTH >> 1],
      [0x4f, 0xff00], [0x50, 0], [0x51, 0xffffff], [0x52, (6 << 4) | 0x800],
    ]) this.write(reg, v);
    this.commands.bp(0x66, 0x1000); // forget cached textures / キャッシュしたテクスチャを忘れさせる
    this.commands.bp(0x66, 0x1100);
  }
  /** The next tile of it. A new picture begins by itself if there is no more room.
   *  次のタイル。場所がなくなると、自動的に新しい画像を始める。 */
  tile(name: string, draw: (t: Tile) => void): void {
    let scene = this.list[this.list.length - 1];
    if (scene.tiles.length === ACROSS * DOWN) {
      this.scene(scene.name, scene);
      scene = this.list[this.list.length - 1];
    }
    scene.tiles.push(name);
    draw(new Tile(scene.tiles.length - 1, this));
  }

  /** Send registers that have changed, and then `more`.
   *  変わったレジスタを送り、その後に `more` を送る。 */
  send(s: Settings, more: number[]): void {
    const { sent, commands: c } = this;
    for (let i = 0; i < 256; i++) {
      if (s.bp[i] === sent.bp[i] || OTHERS.has(i)) continue;
      c.bp(i, (sent.bp[i] = s.bp[i]));
    }
    const all = (values: number[][], kind: number): void => values.forEach(([r, g, b, a], i) => {
      c.bp(0xe0 + 2 * i, kind | (r & 0x7ff) | ((a & 0x7ff) << 12));
      c.bp(0xe1 + 2 * i, kind | (b & 0x7ff) | ((g & 0x7ff) << 12));
    });
    if (sent.registers !== `${s.registers}`) all(s.registers, 0);
    if (sent.constants !== `${s.constants}`) all(s.constants, 0x800000);
    sent.registers = `${s.registers}`;
    sent.constants = `${s.constants}`;
    for (let i = 0; i < 256; i++) if (s.cp[i] !== sent.cp[i] && (sent.cp[i] >= 0 || s.cp[i])) c.cp(i, (sent.cp[i] = s.cp[i]));
    for (let i = 0; i < s.xf.length; i++) {
      if (s.xf[i] === sent.xf[i] || (i >= 0x680 && i < 0x1005)) continue;
      const from = i;
      while (i < s.xf.length && i - from < 16 && s.xf[i] !== sent.xf[i] && !(i >= 0x680 && i < 0x1005)) sent.xf[i] = s.xf[i++];
      c.xf(from, [...s.xf.subarray(from, i)]);
      i--;
    }
    for (const b of more) c.bytes.push(b);
    if (c.bytes.length > 0x8000) this.flush();
  }
  /** Give the commands to whoever records them. / コマンドを、記録する側に渡す。 */
  private flush(): void {
    const { commands: c } = this;
    while (c.bytes.length & 31) c.bytes.push(0);
    for (let at = 0; at < c.bytes.length; at += RING_SIZE) {
      const some = Uint8Array.from(c.bytes.slice(at, at + RING_SIZE));
      this.mem.store(RING, some);
      this.parser.feed(RING, some.length);
    }
    c.bytes = [];
  }
  /** Any command: for copies of the screen, for example.
   *  任意のコマンド。たとえば画面のコピーに使う。 */
  write(reg: number, v: number): void {
    this.commands.bp(reg, v);
    this.sent.bp[reg] = -1;
  }
  /**
   * The scene is complete. On its way to the screen, a picture is turned into the
   * colours of television, with only half as many different colours in a row. To
   * compare without that loss, each scene becomes three pictures, that show its red,
   * its green and its blue in shades of grey. For that, it's copied to a texture.
   *
   * 場面が完成した。画像は、画面に出されるときにテレビの色に変換され、横方向の色
   * の細かさが半分になる。それによる劣化なしに比べるため、1 つの場面から、赤、
   * 緑、青をそれぞれ灰色の濃さで表した 3 枚の画像を作る。そのために、いったんテ
   * クスチャにコピーする。
   */
  private showChannels(): void {
    this.flush();
    this.peeks.push(Uint32Array.from({ length: PEEKS * this.list[this.list.length - 1].tiles.length }, (_, i) => this.maker.colourAt(...peekPlace(i))));
    const s = new Tile(0, this);
    s.bp[0x43] = 0;
    s.scissor(0, 0, WIDTH, HEIGHT);
    s.viewport(0, 0, WIDTH, HEIGHT);
    s.count({ textures: 1 });
    s.map(0, { at: COPIED, width: WIDTH, height: HEIGHT, format: 6, levels: 1, palette: 0, paletteFormat: 0 });
    for (const [reg, v] of [
      [0x43, this.format], [0x49, 0], [0x4a, (WIDTH - 1) | ((HEIGHT - 1) << 10)], [0x4b, COPIED >> 5], [0x4d, WIDTH >> 1],
      [0x53, (21 << 12) | (22 << 18)], [0x54, 21], [0x52, 6 << 4], [0x66, 0x1000], [0x66, 0x1100],
    ]) this.write(reg, v);
    for (let channel = 0; channel < 3; channel++) {
      s.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA | ((1 + channel) << 2), map: 0 });
      s.rectangle((u, v) => ({ t: [[u, v]] }), [-1, 1, 1, -1]);
      this.number(++this.shown);
      this.show();
    }
  }
  private shown = 0;
  /** Dolphin may save a picture once or twice. So each says which one it is: in the
   *  lowest rows, there are NUMBER_FIELDS fields. The first is white, the second
   *  black, and the others are the bits of its number, white for 1.
   *  Dolphin は、同じ画像を 1 回保存することも 2 回保存することもある。そこで、
   *  それぞれに番号を入れておく。いちばん下の数行に、NUMBER_FIELDS 個の欄があ
   *  る。1 つ目は白、2 つ目は黒、残りは番号の各ビットで、1 なら白。 */
  private number(n: number): void {
    const s = new Tile(0, this);
    s.bp[0x43] = 0;
    s.scissor(0, 0, WIDTH, HEIGHT);
    s.viewport(0, 0, WIDTH, HEIGHT);
    for (let i = 0; i < NUMBER_FIELDS; i++) {
      const v = i === 0 || (i > 1 && (n >> (i - 2)) & 1) ? 255 : 0;
      const left = -1 + (2 * i) / NUMBER_FIELDS;
      s.rectangle(() => ({ c: [[v, v, v, 255]] }), [left, -1 + (2 * NUMBER_HEIGHT) / HEIGHT, left + 2 / NUMBER_FIELDS, -1]);
    }
  }
  /** Copy the picture to RAM for the screen, and clear colour and depth. This is done
   *  twice, and only cleared the second time: when Dolphin plays a recording, its
   *  television may just miss one.
   *  画像を画面用に RAM へコピーし、色と深度を消去する。2 回行い、消去するのは 2
   *  回目だけ。Dolphin が記録を再生するとき、テレビ側が 1 枚を取りこぼすことがあ
   *  るため。 */
  private show(): void {
    this.toScreen(0);
    this.toScreen(0x800);
  }
  private toScreen(clear: number): void {
    for (const [reg, v] of [
      [0x43, 0], [0x40, 0x17], [0x41, 0x18], [0x42, 0],
      [0x49, 0], [0x4a, (WIDTH - 1) | ((HEIGHT - 1) << 10)], [0x4b, SHOWN >> 5], [0x4d, (2 * WIDTH) >> 5], [0x4e, 256],
      [0x53, (21 << 12) | (22 << 18)], [0x54, 21], [0x4f, 0xff00], [0x50, 0], [0x51, 0xffffff], [0x52, 0x4003 | clear],
    ]) this.write(reg, v);
    this.flush();
  }
  /** The recording. It has some empty pictures at the end, as Dolphin doesn't
   *  save the last ones.
   *  記録したもの。Dolphin は最後の数枚を保存しないので、終わりに空の画像を入れ
   *  てある。 */
  file(): Uint8Array<ArrayBuffer> {
    this.showChannels();
    this.log.pictures = 2 * (3 * this.list.length) + 4;
    while (!this.log.done) this.show();
    return this.log.file("TEST", { start: PLAYED, end: PLAYED + RING_SIZE });
  }

  // ---- things in RAM / RAM に置くもの

  /** Room for something. Returns its address. / 何かを置く場所を確保し、そのアドレスを返す。 */
  store(bytes: Uint8Array): number {
    const at = this.free;
    this.free += Math.ceil(bytes.length / 32) * 32;
    this.mem.store(at, bytes);
    return at;
  }
  reserve(bytes: number): number {
    return this.store(new Uint8Array(bytes));
  }
  /** A texture from its bytes, all levels one after the other.
   *  バイト列から作るテクスチャ。全レベルを続けて並べる。 */
  texture(format: number, width: number, height: number, bytes: Uint8Array, levels = 1, palette = 0, paletteFormat = 0): Texture {
    return { at: this.store(bytes), width, height, format, levels, palette, paletteFormat };
  }
  /** Load colours of 16 bits into the chip's memory. Returns the number of the place.
   *  16 ビットの色を、チップのメモリに読み込む。場所の番号を返す。 */
  palette(colours: number[]): number {
    const bytes = new Uint8Array(Math.ceil(colours.length / 16) * 32);
    colours.forEach((v, i) => bytes.set([v >> 8, v & 255], 2 * i));
    const at = this.store(bytes);
    const place = 0x200 + this.palettes; // in units of 256 colours, in the upper half / 256 色単位で、上位の半分に置く
    this.palettes += Math.max(Math.ceil(colours.length / 256), 1);
    this.commands.bp(0x64, at >> 5);
    this.commands.bp(0x65, place | ((bytes.length >> 5) << 10));
    return place;
  }
  /** An RGBA8 texture from a function: colour of each texel, 0 to 255.
   *  関数から作る RGBA8 のテクスチャ。関数は各テクセルの色を 0〜255 で返す。 */
  painted(width: number, height: number, colour: (x: number, y: number, level: number) => number[], levels = 1): Texture {
    const parts: Uint8Array[] = [];
    for (let level = 0; level < levels; level++) {
      const [w, h] = [Math.max(width >> level, 1), Math.max(height >> level, 1)];
      const bytes = new Uint8Array(textureBytes(6, w, h));
      const across = Math.ceil(w / 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const [r, g, b, a] = colour(x, y, level).map((v) => Math.max(0, Math.min(255, Math.round(v))));
          const at = 64 * ((y >> 2) * across + (x >> 2)) + 2 * (4 * (y & 3) + (x & 3));
          bytes.set([a, r], at);
          bytes.set([g, b], at + 32);
        }
      }
      parts.push(bytes);
    }
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      all.set(p, at);
      at += p.length;
    }
    return this.texture(6, width, height, all, levels);
  }
}
