/**
 * What does the graphics chip make of one pixel? Step by step, in plain TypeScript.
 *
 * The pictures on our screen come from generated programs (shader.ts), which run on
 * today's graphics chips. This does the same work a second time, for a single pixel,
 * in the core itself. peek.ts needs that when the processor asks for one: the answer
 * has to be the same on every machine, and there is no time to wait for a graphics
 * card. It's also easier to read: here one can see what a setting does, without
 * having to imagine the program that is made from it.
 *
 * It reads what the programs read (records.ts): the settings of the program, the three
 * blocks, the tables of matrices and colours, and the vertices. So the comments on the
 * settings are there, and at vertexShader() and pixelShader().
 *
 * Two things are left out. A texture that is a copy of the screen exists only on the
 * graphics card, so it counts as transparent black. And which level of a texture is
 * used is calculated a little differently by each chip.
 *
 * グラフィックスチップは、1 つのピクセルをどう作るのか。それを普通の TypeScript
 * で、順を追って計算する。
 *
 * 実際に表示される絵は、生成したプログラム（shader.ts）が今のグラフィックスチップの
 * 上で描いている。ここでは同じ仕事を、1 ピクセルだけ、コアの中でもう一度行う。
 * プロセッサがピクセルの値を尋ねたときに、peek.ts が使う。答えはどのマシンでも同じ
 * でなければならず、グラフィックスカードを待つ時間もないからだ。それに、こちらの方が
 * 読みやすい。設定から作られるプログラムを想像しなくても、設定が何をするかがわかる。
 *
 * 読み込むものは、プログラムが読むものと同じ（records.ts）。プログラムの設定、3 つの
 * ブロック、行列と色の表、そして頂点。そのため設定の説明はそちらと、vertexShader()、
 * pixelShader()にある。
 *
 * 省いたものが 2 つある。画面をコピーして作ったテクスチャは、グラフィックスカードの
 * 上にしかないので、透明な黒として扱う。また、テクスチャのどのレベルを使うかは、
 * チップによって計算が少し違う。
 */

import type { GameCubeMemory } from "../memory";
import { COLOUR_WORDS, MATRIX_FLOATS, type ProgramKey, R } from "./records";
import { levelSize, texelAt, textureBytes } from "./texture";
import { EXTRA_WORDS, EXTRAS, VERTEX_WORDS, VERTICES } from "./vertices";

/** Where a texture is in RAM, see texture() in picture.ts. Null if it's a copy of the
 *  screen.
 *  テクスチャが RAM のどこにあるか。picture.ts の texture()を参照。画面のコピーなら
 *  null。 */
export interface Source {
  at: number;
  width: number;
  height: number;
  levels: number;
  format: number;
  /** The first colour of its palette in paletteMemory.
   *  パレットの最初の色が、paletteMemory のどこにあるか。 */
  palette: number;
  paletteFormat: number;
}

/** What there is of the current picture, see `Picture` in records.ts.
 *  今の画像のうち、ここまでにできている部分。records.ts の `Picture` を参照。 */
export interface Drawn {
  readonly mem: GameCubeMemory; // has the vertices / 頂点が入っている
  readonly indices: Uint32Array;
  readonly matrices: Float32Array;
  readonly colours: Int32Array;
  readonly blocks: Float32Array;
  readonly blockBits: Int32Array;
  readonly records: Int32Array;
  readonly recordCount: number;
  /** By program: its settings, and whether it leaves every pixel, with the depth of its
   *  triangle.
   *  プログラムごとの設定と、すべてのピクセルを三角形の深度のまま残すかどうか。 */
  readonly keys: readonly ProgramKey[];
  readonly solid: readonly boolean[];
  /** By the id of the texture. / テクスチャの ID ごと。 */
  readonly sources: ReadonlyMap<number, Source | null>;
  readonly paletteMemory: Uint16Array;
}

/** Numbers of a corner: where it is on the screen (x, y, depth and w; the first three
 *  still have to be divided by w), two colours of four parts, and eight texture
 *  coordinates with three numbers each.
 *  1 つの角の数値。画面上の位置（x、y、深度、w。最初の 3 つはまだ w で割っていない）、
 *  4 成分の色が 2 つ、3 つの数からなるテクスチャ座標が 8 つ。 */
export const LIT = 4;
export const AT = 12;
export const CORNER = 36;

/** Lights, and other numbers, by where they begin in the block "Lights": see
 *  lightBlock() in picture.ts.
 *  ブロック"Lights"の中の、光源などの位置。picture.ts の lightBlock()を参照。 */
const [AMBIENT, MATERIAL, FIRST_LIGHT, LIGHT_WORDS] = [0, 8, 16, 20];
const [ANGLE, DISTANCE, POSITION, DIRECTION] = [4, 8, 12, 16];

const clamp = (v: number, low: number, high: number): number => (v < low ? low : v > high ? high : v);

/** 2 to the power of -x, for x from 0 to 8. Math.pow() may be off by a tiny bit, and
 *  differently in each browser. Adding and multiplying give the same everywhere. The
 *  numbers are those of the series for 2 to the power of -f.
 *  2 の -x 乗（x は 0〜8）。Math.pow()には、ブラウザごとに異なるわずかな誤差がありうる。
 *  足し算と掛け算なら、どこでも同じ結果になる。係数は、2 の -f 乗を級数に展開したもの。 */
function halved(x: number): number {
  const whole = Math.floor(x);
  const f = x - whole;
  const rest = 1 - f * (0.693147 - f * (0.240227 - f * (0.055504 - f * (0.009618 - f * 0.001333))));
  return rest / (1 << whole);
}

const floatBits = new Int32Array(1);
const floatValue = new Float32Array(floatBits.buffer);
/** The logarithm to base 2, nearly: the exponent of the float gives the whole part. For
 *  what is behind the point, a parabola through 0 and 1 is close enough.
 *  2 を底とする対数の近似値。整数部分は float の指数部からわかる。小数部分には、0 と 1 を
 *  通る放物線で十分に近い値が得られる。 */
function log2(x: number): number {
  floatValue[0] = x;
  const v = floatBits[0] / (1 << 23) - 127;
  const f = v - Math.floor(v);
  return v + 0.3466 * f * (1 - f);
}

export class Shading {
  // ---- vertices / 頂点 -------------------------------------------------------------

  private readonly p = new Float64Array(3); // the vertex after its matrix / 行列を掛けた後の頂点
  private readonly n = new Float64Array(3); // its normal / その法線
  private readonly to = new Float64Array(3); // from there to a light / そこから光源への向き
  private readonly input = new Float64Array(4);

  /** The place of vertex `v` on the screen, into the first four numbers of `out`.
   *  頂点 `v` の画面上の位置を、`out` の最初の 4 つに入れる。 */
  place(d: Drawn, at: number, v: number, out: Float64Array, to: number): void {
    const { f32, u32 } = d.mem;
    const from = (VERTICES >> 2) + v * VERTEX_WORDS;
    const t = d.records[at + R.transform] >> 2;
    this.project(d, t, u32[from + 7] & 0xffff, f32[from], f32[from + 1], f32[from + 2], out, to);
    if (d.records[at + R.points] !== 2) return;
    // A corner of a line or a point: see expand() in picture.ts, and corner() in
    // shader.ts.
    // 線や点の角。picture.ts の expand()と、shader.ts の corner()を参照。
    const extra = this.extra(d, t, v);
    const side = u32[extra + 19] >>> 16;
    const w = out[to + 3];
    const half = (d.blocks[t + 7] / 2) * w;
    if ((d.keys[d.records[at + R.program]].extra ?? 0) & 4) {
      out[to] += side & 1 ? half : -half;
      out[to + 1] += side & 2 ? half : -half;
      return;
    }
    const other = this.other;
    this.project(d, t, u32[extra + 19] & 0xffff, f32[extra + 16], f32[extra + 17], f32[extra + 18], other, 0);
    const x = Math.abs(out[to] * other[3] - other[0] * w);
    const y = Math.abs(out[to + 1] * other[3] - other[1] * w);
    out[to + (x > y ? 1 : 0)] += side ? half : -half;
  }
  private readonly other = new Float64Array(4);
  /** Where a vertex's part of the second table is. / 頂点の、2 つ目の表での位置。 */
  private extra(d: Drawn, t: number, v: number): number {
    return (EXTRAS >> 2) + (v - d.blocks[t + 15]) * EXTRA_WORDS;
  }
  private project(d: Drawn, t: number, matrix: number, x: number, y: number, z: number, out: Float64Array, to: number): void {
    const { matrices: m, blocks: b } = d;
    const { p } = this;
    const k = matrix * MATRIX_FLOATS;
    for (let i = 0; i < 3; i++) p[i] = m[k + 4 * i] * x + m[k + 4 * i + 1] * y + m[k + 4 * i + 2] * z + m[k + 4 * i + 3];
    const flat = (b[t + 6] & 1) !== 0; // without perspective / 遠近感なし
    const w = flat ? 1 : -p[2];
    const q = flat ? 1 : p[2];
    out[to] = (b[t] * p[0] + b[t + 1] * q) * b[t + 8] + w * b[t + 10];
    out[to + 1] = (b[t + 2] * p[1] + b[t + 3] * q) * b[t + 9] + w * b[t + 11];
    out[to + 2] = (b[t + 4] * p[2] + b[t + 5]) * b[t + 12] + w * b[t + 13];
    out[to + 3] = w;
  }

  /** Everything else of a vertex: its light, and its texture coordinates. The steps are
   *  those of vertexShader().
   *  頂点の残りの部分、つまり光とテクスチャ座標。手順は vertexShader()と同じ。 */
  vertex(d: Drawn, at: number, v: number, out: Float64Array, to: number): void {
    this.place(d, at, v, out, to);
    const { f32, u32, u16, u8 } = d.mem;
    const { blocks: b, matrices: m, records: r } = d;
    const { n, input } = this;
    const key = d.keys[r[at + R.program]];
    const from = (VERTICES >> 2) + v * VERTEX_WORDS;
    const t = r[at + R.transform] >> 2;
    const matrix = (u32[from + 7] & 0xffff) * MATRIX_FLOATS;
    this.project(d, t, u32[from + 7] & 0xffff, f32[from], f32[from + 1], f32[from + 2], this.other, 0); // sets p / p が決まる
    const raw = (i: number): number => ((u16[2 * from + 6 + i] << 16) >> 16) / 16384;
    this.turn(m, matrix, raw(0), raw(1), raw(2), n);
    const length = Math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]);
    if (length) for (let i = 0; i < 3; i++) n[i] /= length;

    for (let i = 0; i < 2; i++) {
      for (let k = 0; k < 4; k++) {
        out[to + LIT + 4 * i + k] = i < key.channels
          ? this.light(b, r[at + R.lights] >> 2, key.control[k < 3 ? i : 2 + i], i, k, u8[4 * from + 20 + 4 * i + k] / 255) : 1;
      }
    }

    const extra = key.extra ?? 0;
    const more = this.extra(d, t, v);
    key.coordinates.forEach((how, i) => {
      const o = to + AT + 3 * i;
      const type = (how >> 4) & 7;
      if (type === 1) { // bumps / バンプ
        const source = (how >> 12) & 7;
        for (let k = 0; k < 3; k++) out[o + k] = source < i ? out[to + AT + 3 * source + k] : k < 2 ? f32[from + 8 + k] : 1;
        this.towards(b, (r[at + R.lights] >> 2) + FIRST_LIGHT + LIGHT_WORDS * ((how >> 15) & 7));
        for (let k = 0; k < 2; k++) {
          const e = more + 16 + 3 * k;
          this.turn(m, matrix, f32[e], f32[e + 1], f32[e + 2], input);
          out[o + k] += this.to[0] * input[0] + this.to[1] * input[1] + this.to[2] * input[2];
        }
      } else if (type >= 2) { // a colour / 色
        const lit = to + LIT + (type === 3 ? 4 : 0);
        out[o] = out[lit];
        out[o + 1] = out[lit + 1];
        out[o + 2] = 1;
      } else {
        const row = (how >> 7) & 31;
        input[2] = input[3] = 1;
        if (row < 2 || row === 3 || row === 4) {
          for (let k = 0; k < 3; k++) input[k] = row === 0 ? f32[from + k] : row === 1 ? raw(k) : f32[more + 16 + 3 * (row - 3) + k];
          if (row < 2 && !(how & 4)) input[2] = 1;
        } else {
          const e = row > 6 ? more + 2 * (row - 7) : from + (row === 6 ? 10 : 8);
          input[0] = f32[e];
          input[1] = f32[e + 1];
        }
        // First step: one matrix for all, or the vertex's own from the big table.
        // 1 段階目。行列は全体で 1 つか、頂点ごとに大きな表から選ぶ。
        const own = extra & 1 ? ((u32[more + 12 + (i >> 1)] >> (16 * (i & 1))) & 0xffff) * MATRIX_FLOATS : -1;
        this.apply(own < 0 ? b : m, own < 0 ? t + 16 + 24 * i : own, input, out, o);
        if (!(how & 2)) out[o + 2] = 1;
        if (key.second[i] >= 0) {
          let size = key.second[i] ? Math.sqrt(out[o] * out[o] + out[o + 1] * out[o + 1] + out[o + 2] * out[o + 2]) : 1;
          if (!size) size = 1;
          for (let k = 0; k < 3; k++) input[k] = out[o + k] / size;
          input[3] = 1;
          this.apply(b, t + 16 + 24 * i + 12, input, out, o);
        }
      }
      if ((extra >> (8 + i)) & 1) { // across a line or a point / 線や点の端から端までの変化
        const side = u32[more + 19] >>> 16;
        out[o] += (side & 1) * b[t + 14];
        if (extra & 4) out[o + 1] += (side >> 1) * b[t + 14];
      }
    });
  }
  /** Three rows of four numbers, times a vertex. / 1 行 4 個、3 行の行列を頂点に掛ける。 */
  private apply(m: Float32Array, k: number, v: Float64Array, out: Float64Array, o: number): void {
    const [x, y, z, one] = [v[0], v[1], v[2], v[3]];
    for (let i = 0; i < 3; i++) out[o + i] = m[k + 4 * i] * x + m[k + 4 * i + 1] * y + m[k + 4 * i + 2] * z + m[k + 4 * i + 3] * one;
  }
  /** The same for a direction, with the matrix for normals.
   *  向きについての同じ計算。法線用の行列を使う。 */
  private turn(m: Float32Array, k: number, x: number, y: number, z: number, out: Float64Array): void {
    for (let i = 0; i < 3; i++) out[i] = m[k + 12 + 4 * i] * x + m[k + 13 + 4 * i] * y + m[k + 14 + 4 * i] * z;
  }
  /** Set `to` to the direction of the light at `l`, with a length of 1. Returns how far
   *  away the light is.
   *  `to` を、`l` にある光源への長さ 1 の向きにする。光源までの距離を返す。 */
  private towards(b: Float32Array, l: number): number {
    const { p, to } = this;
    for (let i = 0; i < 3; i++) to[i] = b[l + POSITION + i] - p[i];
    const far = Math.sqrt(to[0] * to[0] + to[1] * to[1] + to[2] * to[2]);
    for (let i = 0; i < 3; i++) to[i] /= far;
    return far;
  }

  /** One part of a colour, with light: see channel() in shader.ts.
   *  光を計算した、色の 1 成分。shader.ts の channel()を参照。 */
  private light(b: Float32Array, block: number, control: number, i: number, part: number, own: number): number {
    const material = control & 1 ? own : b[block + MATERIAL + 4 * i + part];
    if (!(control & 2)) return material;
    const { n, to } = this;
    const [diffuse, attenuation] = [(control >> 7) & 3, (control >> 9) & 3];
    const dot = (l: number, v: Float64Array): number => b[l] * v[0] + b[l + 1] * v[1] + b[l + 2] * v[2];
    const curve = (l: number, x: number): number => b[l] + b[l + 1] * x + b[l + 2] * x * x;
    let sum = control & 64 ? own : b[block + AMBIENT + 4 * i + part];
    const mask = ((control >> 2) & 15) | ((control >> 7) & 0xf0);
    for (let k = 0; k < 8; k++) {
      if (!((mask >> k) & 1)) continue;
      const l = block + FIRST_LIGHT + LIGHT_WORDS * k;
      const far = this.towards(b, l);
      const facing = n[0] * to[0] + n[1] * to[1] + n[2] * to[2];
      let weight = 1;
      if (attenuation === 3) {
        weight = Math.max(curve(l + ANGLE, Math.max(dot(l + DIRECTION, to), 0)), 0) / curve(l + DISTANCE, far);
      } else if (attenuation === 1) {
        const angle = facing >= 0 ? Math.max(dot(l + DIRECTION, n), 0) : 0;
        const [x, y, z] = [b[l + DISTANCE], b[l + DISTANCE + 1], b[l + DISTANCE + 2]];
        const size = diffuse ? Math.sqrt(x * x + y * y + z * z) : 1;
        weight = Math.max(curve(l + ANGLE, angle), 0) / (curve(l + DISTANCE, angle) / size);
      }
      if (diffuse) weight *= diffuse === 2 ? Math.max(facing, 0) : facing;
      sum += weight * b[l + part];
    }
    const light = Math.floor(clamp(sum, 0, 1) * 255 + 0.5);
    return Math.floor((Math.floor(material * 255 + 0.5) * (light + (light >> 7))) / 256) / 255;
  }

  // ---- textures / テクスチャ -------------------------------------------------------

  private readonly texel = new Int32Array(4);
  private readonly mixed = new Float64Array(4);

  /** Read map `map` at a place where 1 is the whole texture, into `texel`. `level` is how
   *  many times smaller it's seen, as a logarithm.
   *  マップ `map` を読んで `texel` に入れる。位置は、テクスチャ全体を 1 とする。`level`
   *  は、どれだけ小さく見えているかの対数。 */
  private sample(d: Drawn, at: number, map: number, x: number, y: number, level: number): void {
    const { texel, mixed } = this;
    const source = d.sources.get(d.records[at + R.texture + map]);
    if (!source) {
      texel.fill(0);
      return;
    }
    const mode = d.records[at + R.sampler + map];
    const bias = (d.blockBits[(d.records[at + R.pixels] >> 2) + 2 + (map >> 2)] << (24 - 8 * (map & 3))) >> 24;
    const lod = clamp(level + bias / 32, ((mode >> 8) & 255) / 16, ((mode >> 16) & 255) / 16);
    const smooth = (mode & (lod > 0 ? 128 : 16)) !== 0;
    const levels = (mode >> 5) & 3;
    mixed.fill(0);
    const most = source.levels - 1;
    if (levels < 2) this.addLevel(d, source, mode, levels ? Math.min(Math.floor(lod + 0.5), most) : 0, x, y, smooth, 1);
    else {
      const first = Math.min(Math.floor(lod), most);
      const rest = lod - Math.floor(lod);
      this.addLevel(d, source, mode, first, x, y, smooth, 1 - rest);
      if (rest) this.addLevel(d, source, mode, Math.min(first + 1, most), x, y, smooth, rest);
    }
    for (let i = 0; i < 4; i++) texel[i] = Math.floor(mixed[i] + 0.5);
  }
  private addLevel(d: Drawn, s: Source, mode: number, level: number, x: number, y: number, smooth: boolean, weight: number): void {
    const { mixed } = this;
    let at = s.at;
    for (let i = 0; i < level; i++) at += textureBytes(s.format, levelSize(s.width, i), levelSize(s.height, i));
    const [w, h] = [levelSize(s.width, level), levelSize(s.height, level)];
    const add = (i: number, k: number, part: number): void => {
      if (!part) return;
      const v = texelAt(d.mem, s.format, at, w, wrapped(i, w, mode & 3), wrapped(k, h, (mode >> 2) & 3), d.paletteMemory, s.palette, s.paletteFormat);
      for (let c = 0; c < 4; c++) mixed[c] += ((v >>> (8 * c)) & 255) * part;
    };
    if (!smooth) return add(Math.floor(x * w), Math.floor(y * h), weight);
    // Smooth: the four texels around it, each more the closer it is.
    // 滑らかにする場合は、周りの 4 つのテクセルを、近いものほど重く混ぜる。
    const [left, top] = [x * w - 0.5, y * h - 0.5];
    const [i, k] = [Math.floor(left), Math.floor(top)];
    const [u, v] = [left - i, top - k];
    add(i, k, weight * (1 - u) * (1 - v));
    add(i + 1, k, weight * u * (1 - v));
    add(i, k + 1, weight * (1 - u) * v);
    add(i + 1, k + 1, weight * u * v);
  }

  // ---- the pixel / ピクセル --------------------------------------------------------

  /** Red, green, blue, alpha, and the depth of the pixel, after pixel().
   *  pixel()の後の、ピクセルの赤、緑、青、アルファと深度。 */
  readonly result = new Int32Array(5);
  /** At the pixel, and then at its neighbours on the right and below: that is needed to
   *  know how small a texture is seen.
   *  ピクセルでの値と、その右と下の隣での値。テクスチャがどれだけ小さく見えているかを
   *  知るために必要になる。 */
  readonly here = new Float64Array(3 * CORNER);
  private readonly registers = new Int32Array(16); // prev, c0, c1, c2
  private readonly place2 = new Int32Array(16);
  private readonly indirect = new Int32Array(12);
  private readonly inputs = new Int32Array(16); // a, b, c, d
  private readonly ras = new Int32Array(4);
  private readonly tex = new Int32Array(4);

  /** The program: stages, alpha test, depth, fog. `which` are the numbers of a vertex's
   *  matrix and colours, `x` where the middle of the pixel is, `z` its depth (24 bits),
   *  `old` what is on the screen. False if the pixel isn't drawn. The steps are those of pixelShader().
   *  プログラムの仕事。ステージ、アルファテスト、深度、フォグ。`which` は頂点の行列と色
   *  の番号、`x` はピクセルの中央の位置、`z` は深度（24 ビット）、`old` は画面にある色。
   *  ピクセルを描かない場合は false を返す。手順は pixelShader()と同じ。 */
  pixel(d: Drawn, at: number, which: number, x: number, z: number, old: Int32Array): boolean {
    const { here, registers, result, texel, tex, ras, inputs } = this;
    const { records: r, colours, blocks: f, blockBits: bits } = d;
    const key = d.keys[r[at + R.program]];
    const { stages, swaps } = key;
    const block = r[at + R.pixels] >> 2;
    const table = (which >>> 16) * COLOUR_WORDS;
    for (let i = 0; i < 16; i++) registers[i] = colours[table + i];
    /** Where a coordinate is, 1 being the size it counts in; for this pixel (0) or one of
     *  its neighbours. / 座標の値。単位になるサイズを 1 とする。このピクセル（0）か、隣
     *  のもの。 */
    const coordinate = (i: number, part: number, neighbour = 0): number => {
      if (i >= key.coordinates.length) return 0;
      const o = neighbour * CORNER + AT + 3 * i;
      return here[o + part] / here[o + 2];
    };
    /** How much smaller a texture is seen, as a logarithm: how many texels there are from
     *  this pixel to the next, in the direction in which there are more.
     *  テクスチャがどれだけ小さく見えているかの対数。隣のピクセルまでに何テクセルある
     *  かを、多い方の向きで調べる。 */
    const levelOf = (map: number, i: number): number => {
      if ((r[at + R.sampler + map] & 0x60) === 0 && !((r[at + R.sampler + map] ^ (r[at + R.sampler + map] >> 3)) & 16)) return 0;
      let most = 0;
      for (let k = 1; k < 3; k++) {
        const u = (coordinate(i, 0, k) - coordinate(i, 0)) * f[block + 32 + 2 * i];
        const v = (coordinate(i, 1, k) - coordinate(i, 1)) * f[block + 33 + 2 * i];
        most = Math.max(most, u * u + v * v);
      }
      return most > 0 ? log2(most) / 2 : -10;
    };
    const { indirect, place2 } = this;
    const [ox, oy] = [0, 1];
    let [bump, movedX, movedY] = [0, 0, 0];
    if (key.indirect) {
      const [count, order, first, second] = key.indirect;
      key.coordinates.forEach((_, i) => {
        for (const part of [ox, oy]) place2[2 * i + part] = Math.floor(coordinate(i, part) * f[block + 32 + 2 * i + part] * 128);
      });
      for (let i = 0; i < count; i++) {
        const [map, from] = [(order >> (6 * i)) & 7, (order >> (6 * i + 3)) & 7];
        const smaller = (i < 2 ? first : second) >> (8 * (i & 1));
        const known = from < key.coordinates.length;
        const [u, v] = known ? [place2[2 * from] >> (smaller & 15), place2[2 * from + 1] >> ((smaller >> 4) & 15)] : [0, 0];
        this.sample(d, at, map, (u / 128) * f[block + 4 + 2 * map], (v / 128) * f[block + 5 + 2 * map], levelOf(map, from) - (smaller & 15));
        [indirect[3 * i], indirect[3 * i + 1], indirect[3 * i + 2]] = [texel[3], texel[2], texel[1]];
      }
    }
    let depth = z;
    tex.fill(255);
    const seen = [0, 0, 0, 0]; // the last texture, for its depth / 深度に使う、最後のテクスチャ
    for (let i = 0; i < stages.length; i += 4) {
      const [c, a, order, constants] = [stages[i], stages[i + 1], stages[i + 2], stages[i + 3]];
      const [map, from, lit] = [order & 7, (order >> 3) & 7, (order >> 7) & 7];
      const command = key.indirect?.[4 + i / 4] ?? 0;
      if (key.indirect) {
        const own = from < key.coordinates.length ? [place2[2 * from], place2[2 * from + 1]] : [0, 0];
        if (!command) [movedX, movedY] = own;
        else {
          const move = [0, 0];
          const which = command & 3;
          if (which < key.indirect[0]) {
            const [format, signed, light, matrix, how] = [(command >> 2) & 3, (command >> 4) & 7, (command >> 7) & 3, (command >> 9) & 3, (command >> 11) & 3];
            if (light) {
              const v = indirect[3 * which + light - 1];
              bump = [v & 0xf8, (v << 5) & 0xe0, (v << 4) & 0xf0, (v << 3) & 0xf8][format];
            }
            if (matrix) {
              const v = [0, 1, 2].map((k) => (indirect[3 * which + k] >> [0, 3, 4, 5][format]) + (signed & (1 << k) ? (format ? 1 : -128) : 0));
              const row = block + 60 + 8 * (matrix - 1);
              for (const part of [ox, oy]) {
                move[part] = how ? Math.imul(own[part], v[how === 1 ? 0 : 1]) >> 8
                  : (v[0] * bits[row + 4 * part] + v[1] * bits[row + 4 * part + 1] + v[2] * bits[row + 4 * part + 2]) >> 3;
                move[part] = bits[row + 3] >= 0 ? move[part] >> bits[row + 3] : move[part] << -bits[row + 3];
              }
            }
          }
          for (const part of [ox, oy]) {
            const wrap = (command >> (13 + 3 * part)) & 7;
            if (wrap) own[part] = wrap < 6 ? own[part] & ((512 >> wrap) * 128 - 1) : 0;
          }
          const add = (command >> 20) & 1;
          [movedX, movedY] = [own[0] + move[0] + (add ? movedX : 0), own[1] + move[1] + (add ? movedY : 0)];
        }
      }
      const swap = (which: number, from: Int32Array, to: Int32Array): void => {
        const [rg, ba] = [swaps[2 * which], swaps[2 * which + 1]];
        const [r, g, b, a] = [from[rg & 3], from[rg >> 2], from[ba & 3], from[ba >> 2]];
        [to[0], to[1], to[2], to[3]] = [r, g, b, a];
      };
      if (order & 64) {
        const [u, v] = command ? [movedX / 128, movedY / 128]
          : [0, 1].map((part) => coordinate(from, part) * f[block + 32 + 2 * from + part]);
        this.sample(d, at, map, u * f[block + 4 + 2 * map], v * f[block + 5 + 2 * map], levelOf(map, from));
        swap((a >> 2) & 3, texel, tex);
        for (let k = 0; k < 4; k++) seen[k] = tex[k];
      } else tex.fill(255);
      for (let k = 0; k < 4; k++) {
        texel[k] = lit < 2 ? Math.floor(here[LIT + 4 * lit + k] * 255 + 0.5) : lit === 5 ? bump : lit === 6 ? bump | (bump >> 5) : 0;
      }
      swap(a & 3, texel, ras);

      // The four inputs, each with red, green, blue and alpha.
      // 4 つの入力。それぞれに赤、緑、青、アルファがある。
      for (let n = 0; n < 4; n++) {
        const [colour, alpha] = [(c >> (12 - 4 * n)) & 15, (a >> (13 - 3 * n)) & 7];
        for (let k = 0; k < 3; k++) {
          inputs[4 * n + k] = colour < 8 ? registers[4 * (colour >> 1) + (colour & 1 ? 3 : k)] : colour < 10 ? tex[colour & 1 ? 3 : k]
            : colour < 12 ? ras[colour & 1 ? 3 : k] : colour === 12 ? 255 : colour === 13 ? 128
              : colour === 14 ? constant(colours, table, constants & 31, k) : 0;
        }
        inputs[4 * n + 3] = alpha < 4 ? registers[4 * alpha + 3] : alpha === 4 ? tex[3] : alpha === 5 ? ras[3]
          : alpha === 6 ? constant(colours, table, constants >> 5, 3) : 0;
      }
      const [colourTo, alphaTo] = [4 * ((c >> 22) & 3), 4 * ((a >> 22) & 3) + 3];
      const out = [0, 1, 2].map((k) => combined(c, inputs, k));
      const alpha = combined(a, inputs, 3);
      for (let k = 0; k < 3; k++) registers[colourTo + k] = out[k];
      registers[alphaTo] = alpha;
    }
    const [c, a] = stages.slice(-4);
    for (let k = 0; k < 3; k++) result[k] = registers[4 * ((c >> 22) & 3) + k] & 255;
    result[3] = registers[4 * ((a >> 22) & 3) + 3] & 255;

    // Bit 0 of a comparison: less, bit 1: the same, bit 2: more.
    // 比較のビット 0: 小さい、ビット 1: 等しい、ビット 2: 大きい。
    const test = (how: number, than: number): boolean => (how & (result[3] < than ? 1 : result[3] === than ? 2 : 4)) !== 0;
    const [one, two] = [test(key.alphaTest & 7, bits[block]), test((key.alphaTest >> 3) & 7, bits[block + 1])];
    if (![one && two, one || two, one !== two, one === two][key.alphaTest >> 6]) return false;

    if (key.depth) {
      const v = [seen[3], (seen[3] << 8) | seen[0], (seen[0] << 16) | (seen[1] << 8) | seen[2]][key.depth & 3] ?? 0;
      depth = (v + bits[block + 28] + (key.depth >> 2 === 1 ? z : 0)) & 0xffffff;
    }
    result[4] = depth;
    if (key.fog) {
      const far = this.fog(f, block, key.fog, x, depth / 0xffffff);
      for (let k = 0; k < 3; k++) result[k] = Math.floor(result[k] * (1 - far) + 255 * f[block + 20 + k] * far + 0.5);
    }
    if (key.logic) for (let k = 0; k < 4; k++) result[k] = logic(key.logic - 1, result[k], old[k]) & 255;
    return true;
  }

  /** How much fog there is, 0 to 1. / 霧の濃さ。0〜1。 */
  private fog(f: Float32Array, block: number, how: number, x: number, z: number): number {
    let far = how & 1 ? f[block + 24] * z : f[block + 24] / (f[block + 25] - z * f[block + 27]);
    if (how & 16) {
      const column = Math.min(Math.abs(x - f[block + 48]) / 32, 10);
      const before = Math.min(Math.floor(column), 9);
      const factor = (i: number): number => (i ? f[block + 48 + i] : 1);
      far *= factor(before) + (factor(before + 1) - factor(before)) * (column - before);
    }
    far = clamp(far - f[block + 26], 0, 1);
    switch ((how >> 1) & 7) {
      case 4: return 1 - halved(8 * far);
      case 5: return 1 - halved(8 * far * far);
      case 6: return halved(8 * (1 - far));
      case 7: return halved(8 * (1 - far) * (1 - far));
    }
    return far;
  }
}

/** The texel at `i` of `size`, which may be outside: stay at the edge, repeat (1), or
 *  mirror (2).
 *  `size` 個のうち `i` 番目のテクセル。範囲の外なら、端にとどまるか、繰り返す（1）か、
 *  鏡のように折り返す（2）。 */
function wrapped(i: number, size: number, mode: number): number {
  if (mode === 1) return ((i % size) + size) % size;
  if (mode === 2) {
    const k = ((i % (2 * size)) + 2 * size) % (2 * size);
    return k < size ? k : 2 * size - 1 - k;
  }
  return clamp(i, 0, size - 1);
}

/** One part of a stage's constant: see constant() in shader.ts.
 *  ステージの定数の 1 成分。shader.ts の constant()を参照。 */
function constant(colours: Int32Array, table: number, select: number, part: number): number {
  if (select < 8) return Math.round((255 * (8 - select)) / 8);
  if (select < 12 || (select < 16 && part === 3)) return 0;
  return (colours[table + 16 + (select & 3)] >> (8 * (select < 16 ? part : (select - 16) >> 2))) & 255;
}

/** One part of what a stage calculates: see combine() in shader.ts, also for the bits.
 *  ステージの計算の 1 成分。ビットの説明も含めて、shader.ts の combine()を参照。 */
function combined(e: number, inputs: Int32Array, part: number): number {
  const [bias, minus, scale] = [(e >> 16) & 3, (e >> 18) & 1, (e >> 20) & 3];
  const [a, b, c, d] = [inputs[part], inputs[4 + part], inputs[8 + part], inputs[12 + part]];
  let v: number;
  if (bias === 3) {
    // The first three ways compare colours as one number, also for alpha.
    // 最初の 3 つの方法では、アルファの場合も、色を 1 つの数として比べる。
    const number = (i: number): number => scale === 3 ? inputs[i + part] & 255
      : (inputs[i] & 255) | (scale > 0 ? (inputs[i + 1] & 255) << 8 : 0) | (scale > 1 ? (inputs[i + 2] & 255) << 16 : 0);
    const yes = minus ? number(0) === number(4) : number(0) > number(4);
    v = d + (yes ? c & 255 : 0);
  } else {
    const shift = scale === 3 ? 0 : scale;
    const start = (d + (bias === 1 ? 128 : bias === 2 ? -128 : 0)) << shift;
    const weight = (c & 255) + ((c & 255) >> 7);
    const mix = (((a & 255) << 8) + ((b & 255) - (a & 255)) * weight) << shift;
    const part = (mix + (scale === 3 ? 0 : minus ? 127 : 128)) >> 8;
    v = minus ? start - part : start + part;
    if (scale === 3) v >>= 1;
  }
  return (e >> 19) & 1 ? clamp(v, 0, 255) : clamp(v, -1024, 1023);
}

/** The logic operations, by number: see LOGIC in shader.ts. The four bits of the number
 *  are the answers: bit 3 if a bit is 0 in both, 2 if only the screen has it, 1 if only
 *  the new colour has it, 0 if both do.
 *  論理演算。shader.ts の LOGIC を参照。番号の 4 つのビットが、そのまま答えになって
 *  いる。両方とも 0 ならビット 3、画面の色だけが 1 ならビット 2、新しい色だけが 1 なら
 *  ビット 1、両方とも 1 ならビット 0。 */
function logic(operation: number, s: number, d: number): number {
  return (operation & 1 ? s & d : 0) | (operation & 2 ? s & ~d : 0) | (operation & 4 ? ~s & d : 0) | (operation & 8 ? ~s & ~d : 0);
}
