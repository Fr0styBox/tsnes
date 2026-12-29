/**
 * The GameCube's graphics commands, as far as they can be tested without a
 * graphics chip: taking vertices apart, texture formats, joining, and what a
 * picture consists of. Whether the pictures look right is for
 * scripts/compare-gx.ts to find out, with a real game and Dolphin.
 *
 * What the commands and registers mean, whose numbers are all over this file,
 * is in src/cores/gamecube/gx/: parser.ts for commands and CP (cp), picture.ts
 * for XF (xf) and BP (bp). Some that appear everywhere:
 *
 *   cp 50, 70   what a vertex consists of, and in which format
 *   bp 28       bit 6: the first stage reads a texture
 *   bp 41       how to blend. In here, just something that makes a difference
 *   bp 52       0x4000: the picture is complete. Otherwise, a copy to a texture
 *
 * ゲームキューブの描画コマンドのうち、グラフィックスチップがなくても試せる部分
 * のテスト。頂点の分解、テクスチャの形式、ドローコールの結合、1 画面分のデータ
 * の中身を調べる。絵が正しく見えるかどうかは、scripts/compare-gx.ts が実際の
 * ゲームと Dolphin を使って調べる。
 *
 * このファイルにはコマンドやレジスタの番号が数多く出てくる。その意味は
 * src/cores/gamecube/gx/にあり、コマンドと CP（cp）は parser.ts、XF（xf）と BP
 * （bp）は picture.ts を参照。よく出てくるものは次のとおり。
 *
 *   cp 50, 70   頂点が何でできていて、どの形式か
 *   bp 28       ビット 6: 最初のステージがテクスチャを読む
 *   bp 41       ブレンドの方法。ここでは、違いを作るために使うだけ
 *   bp 52       0x4000: 画面の完成。それ以外はテクスチャへのコピー
 */

import { describe, expect, it } from "vitest";
import { Disc } from "../src/cores/gamecube/disc";
import { GameCube } from "../src/cores/gamecube/gamecube";
import { LogWriter, playLog } from "../src/cores/gamecube/gx/log";
import { PictureMaker } from "../src/cores/gamecube/gx/picture";
import { C, COLOUR_WORDS, COPY, DRAW, type Picture, R, RECORD, SHOW } from "../src/cores/gamecube/gx/records";
import { Parser } from "../src/cores/gamecube/gx/parser";
import { combine, pixelShader, readsScreen, vertexShader } from "../src/cores/gamecube/gx/shader";
import { decodeTexture, levelsBytes, texelAt, textureBytes } from "../src/cores/gamecube/gx/texture";
import {
  ARRAYS, decodeExtrasSlowly, decodeSlowly, Decoders, DEFAULTS, EXTRA_WORDS, EXTRAS, SLOTS, VERTEX_WORDS, type VertexFormat, VERTICES,
} from "../src/cores/gamecube/gx/vertices";
import { GameCubeMemory, RAM, RAM_SIZE } from "../src/cores/gamecube/memory";

/** The same random whole numbers every time. / 毎回同じ並びになる整数の乱数。 */
function random(seed: number): (below: number) => number {
  let x = seed | 1;
  return (below) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % below;
  };
}

describe("vertices", () => {
  // Random formats, random vertices in random memory: both must write the same
  // words. One word more is compared, to see if anything is written behind them.
  // ランダムな形式と、ランダムなメモリに置いたランダムな頂点を使う。両者は同じ
  // ワードを書かなければならない。後ろに余計なものを書いていないかを見るため、1
  // ワード多く比較する。
  it("generated code does the same as decodeSlowly()", () => {
    const mem = new GameCubeMemory();
    const next = random(20261229);
    for (let i = RAM >> 2; i < (RAM + 0x100000) >> 2; i++) mem.u32[i] = next(2 ** 32);
    const find = (row: number): number => 1000 + row;
    const decoders = new Decoders(mem, find);
    const kinds = new Set<string>();
    for (let round = 0; round < 1500; round++) {
      const type = (): number => next(5); // 5 to 7 don't exist / 5〜7 は存在しない
      const format = {
        parts: next(2) | (next(4) === 0 ? next(256) << 1 : 0) | ((1 + next(3)) << 9) | (next(4) << 11) | (next(4) << 13) | (next(4) << 15),
        textures: next(0x10000),
        a: (next(2) | (type() << 1) | (next(32) << 4) | (next(2) << 9) | (type() << 10) | (next(6) << 14) | (next(6) << 18) |
          (next(2) << 21) | (type() << 22) | (next(32) << 25) | (next(2) << 31)) >>> 0,
        // Four more of 9 bits each, the last one's upper part in the next register.
        // さらに 9 ビットずつ 4 つ。最後の 1 つの上位部分は、次のレジスタに入る。
        b: (next(2) | (type() << 1) | (next(32) << 4) | (next(2) << 9) | (type() << 10) | (next(32) << 13) |
          (next(2) << 18) | (type() << 19) | (next(32) << 22) | (next(2) << 27) | (type() << 28) | (1 << 31)) >>> 0,
        c: (next(32) | (next(2) << 5) | (type() << 6) | (next(32) << 9) | (next(2) << 14) | (type() << 15) | (next(32) << 18) |
          (next(2) << 23) | (type() << 24) | (next(32) << 27)) >>> 0,
      };
      const parser = new Parser(mem, { pixel: () => {} });
      parser.cp[0x50] = format.parts;
      parser.cp[0x60] = format.textures;
      parser.cp[0x70] = format.a;
      parser.cp[0x80] = format.b;
      parser.cp[0x90] = format.c;
      const size = parser.vertexSize(0);
      // Half of the time, arrays are at multiples of 4, as in most games. If not,
      // the code has to be careful (see strictness() in vertices.ts).
      // 半分の回では、多くのゲームと同じように、配列を 4 の倍数の位置に置く。そう
      // でなければ careful なコードが必要になる（vertices.ts の strictness()を
      // 参照）。
      const careful = next(2) === 1;
      for (let i = 0; i < 12; i++) {
        mem.u32[(ARRAYS >> 2) + 2 * i] = careful ? next(0x4000) : next(0x1000) * 4;
        mem.u32[(ARRAYS >> 2) + 2 * i + 1] = careful ? next(64) : next(16) * 4;
      }
      for (let i = 0; i < 64; i++) mem.i32[(SLOTS >> 2) + i] = next(3) ? next(500) : -1;
      for (let i = 0; i < 8; i++) mem.i32[(DEFAULTS >> 2) + i] = next(500);
      const from = RAM + 0x80000 + next(4);
      const count = 1 + next(5);
      const words = count * VERTEX_WORDS;
      const [a, b] = [VERTICES, VERTICES + 0x10000];
      mem.u32.fill(0xdeadbeef, a >> 2, (a >> 2) + words + 1);
      mem.u32.fill(0xdeadbeef, b >> 2, (b >> 2) + words + 1);
      decodeSlowly(mem, format, from, a, count, size, 7, find);
      decoders.get(format, size).first(careful)(from, b, count, 7);
      const result = (at: number): number[] => Array.from(mem.u32.subarray(at >> 2, (at >> 2) + words + 1), (v, i) => {
        // Not every NaN is the same, and none of them matters.
        // NaN はビット列がいつも同じとは限らないが、どれであっても問題はない。
        const float = i % VERTEX_WORDS < 3 || i % VERTEX_WORDS > 7;
        return float && (v & 0x7f800000) === 0x7f800000 && v & 0x7fffff ? NaN : v;
      });
      expect(result(b), JSON.stringify(format)).toEqual(result(a));
      // The second table: all of it is floats, except words 12 to 15.
      // 2 つ目の表。ワード 12〜15 のほかは、すべて float。
      const more = count * EXTRA_WORDS;
      mem.u32.fill(0xdeadbeef, a >> 2, (a >> 2) + more + 1);
      mem.u32.fill(0xdeadbeef, b >> 2, (b >> 2) + more + 1);
      decodeExtrasSlowly(mem, format, from, a, count, size, find);
      decoders.get(format, size).extras(careful)(from, b, count, 0);
      const extras = (at: number): number[] => Array.from(mem.u32.subarray(at >> 2, (at >> 2) + more + 1), (v, i) =>
        (i % EXTRA_WORDS) >> 2 !== 3 && (v & 0x7f800000) === 0x7f800000 && v & 0x7fffff ? NaN : v);
      expect(extras(b), JSON.stringify(format)).toEqual(extras(a));
      kinds.add(`${format.parts >> 9 & 3}${format.a >> 1 & 7}`);
    }
    expect(kinds.size).toBe(15); // every way to give a position, in every format
                                 // 位置の指定方法とその形式の、すべての組み合わせ
  });
});

describe("parts of vertices", () => {
  /** One vertex at the start of RAM, decoded into both tables.
   *  RAM の先頭に置いた 1 つの頂点を、2 つの表に分解する。 */
  const decode = (format: VertexFormat, ...bytes: number[]): GameCubeMemory => {
    const mem = new GameCubeMemory();
    mem.u8.set(bytes, RAM);
    const d = new Decoders(mem, () => 0).get(format, bytes.length);
    d.first(false)(RAM, VERTICES, 1, 0);
    d.extras(false)(RAM, EXTRAS, 1, 0);
    return mem;
  };
  const position = { parts: 1 << 9, textures: 0, a: 0, b: 0, c: 0 }; // two bytes / 2 バイト
  // Bit 31 of register 80 is something else, though the format of the fifth coordinate
  // is on both sides of it. It has a u8 with 4 bits behind the point.
  // レジスタ 80 のビット 31 は、5 つ目の座標の形式に挟まれているが、別の意味を持つ。
  // ここでの座標は u8 で、小数部は 4 ビット。
  it("the fifth coordinate has its format in two registers", () => {
    const mem = decode({ ...position, textures: 1 << 8, b: (1 << 31) >>> 0, c: 4 }, 1, 2, 24);
    expect(mem.f32[(EXTRAS >> 2) + 4]).toBe(1.5);
  });
  it("a second colour alone counts as the first", () => {
    const mem = decode({ ...position, parts: position.parts | (1 << 15), a: 5 << 18 }, 1, 2, 10, 20, 30, 40);
    expect([mem.u32[(VERTICES >> 2) + 5], mem.u32[(VERTICES >> 2) + 6]]).toEqual([0x281e140a, 0xffffffff]);
  });
});

describe("textures", () => {
  const bytes = (...b: number[]): Uint8Array => Uint8Array.from(b);
  it("have the right size in RAM", () => {
    expect(textureBytes(0, 8, 8)).toBe(32);
    expect(textureBytes(0, 9, 8)).toBe(64); // a second tile / 2 つ目のタイル
    expect(textureBytes(6, 4, 4)).toBe(64);
    expect(textureBytes(14, 256, 256)).toBe(32768);
    // 16 x 8, 8 x 4, 4 x 2, 2 x 1, 1 x 1: the last three fill a tile each.
    // 16 x 8、8 x 4、4 x 2、2 x 1、1 x 1。最後の 3 つは、それぞれタイル 1 つを
    // 占める。
    expect([1, 2, 3, 5].map((levels) => levelsBytes(1, 16, 8, levels))).toEqual([128, 160, 192, 256]);
  });
  it("a single texel is the same as in the whole texture", () => {
    const mem = new GameCubeMemory();
    const next = random(7);
    const [at, width, height] = [0x2000, 19, 13]; // not whole tiles / タイルの倍数ではない
    const palette = Uint16Array.from({ length: 0x4000 }, () => next(0x10000));
    for (const format of [0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 14]) {
      const bytes = Uint8Array.from({ length: textureBytes(format, width, height) }, () => next(256));
      mem.store(at, bytes);
      for (const paletteFormat of format >= 8 && format <= 10 ? [0, 1, 2] : [0]) {
        const whole = decodeTexture(format, width, height, bytes, palette, paletteFormat);
        const single = Uint32Array.from(whole, (_, i) => texelAt(mem, format, at, width, i % width, Math.floor(i / width), palette, 0, paletteFormat));
        expect(single, `format ${format}`).toEqual(whole);
      }
    }
  });
  it("of 16 bits: with alpha only if the first bit is 0", () => {
    const b = new Uint8Array(32);
    b.set([0xfc, 0x00, 0x7f, 0x00, 0x0f, 0x00]);
    expect([...decodeTexture(5, 4, 4, b, null, 0).subarray(0, 3)]).toEqual([0xff0000ff, 0xff0000ff, 0x000000ff]);
  });
  it("RGBA8: alpha and red first, green and blue 32 bytes later", () => {
    const b = new Uint8Array(64);
    b.set([0x11, 0x22], 0);
    b.set([0x33, 0x44], 32);
    expect(decodeTexture(6, 4, 4, b, null, 0)[0]).toBe(0x11443322);
  });
  it("with palettes", () => {
    const palette = new Uint16Array(256);
    palette[5] = 0x07e0; // green in 565 / 565 形式の緑
    const b = new Uint8Array(32);
    b[1] = 5;
    expect(decodeTexture(9, 8, 4, b, palette, 1)[1]).toBe(0xff00ff00);
  });
  it("compressed: four blocks to a tile, mixed 5 to 3", () => {
    const b = new Uint8Array(32);
    // White and black; in the second block, black comes first: then the
    // fourth colour is transparent.
    // 白と黒。2 つ目のブロックは黒が先で、その場合は 4 番目の色が透明になる。
    b.set(bytes(0xff, 0xff, 0, 0, 0b00011011, 0, 0, 0), 0);
    b.set(bytes(0, 0, 0xff, 0xff, 0b00011011, 0, 0, 0), 8);
    const out = decodeTexture(14, 8, 8, b, null, 0);
    expect([...out.subarray(0, 8)]).toEqual([0xffffffff, 0xff000000, 0xff9f9f9f, 0xff5f5f5f, 0xff000000, 0xffffffff, 0xff7f7f7f, 0x007f7f7f]);
  });
});

/** Writes commands into RAM and has them executed: call what is needed one after
 *  the other, and then run(). `pictures` has what came out.
 *  コマンドを RAM に書いて実行させる。必要なメソッドを順に呼び、最後に run()を
 *  呼ぶ。できた画面は `pictures` に入る。 */
class Commands {
  readonly mem = new GameCubeMemory();
  readonly parser = new Parser(this.mem, { pixel: () => {} });
  readonly maker = new PictureMaker(this.mem, this.parser);
  readonly pictures: Picture[] = [];
  private bytes: number[] = [];
  constructor() {
    this.parser.drawing = this.maker;
    this.maker.onPicture = (p) => void this.pictures.push(p);
  }
  private word(v: number): void {
    this.bytes.push(v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255);
  }
  cp(reg: number, v: number): this {
    this.bytes.push(8, reg);
    this.word(v);
    return this;
  }
  bp(reg: number, v: number): this {
    this.bytes.push(0x61);
    this.word(((reg << 24) | v) >>> 0);
    return this;
  }
  xf(reg: number, ...values: number[]): this {
    this.bytes.push(0x10, 0, values.length - 1, reg >> 8, reg & 255);
    values.forEach((v) => this.word(v));
    return this;
  }
  /** Vertices with nothing but a position, three bytes.
   *  位置だけを持つ頂点。1 つ 3 バイト。 */
  draw(kind: number, count: number): this {
    this.bytes.push(0x80 | (kind << 3), 0, count);
    for (let i = 0; i < 3 * count; i++) this.bytes.push(i);
    return this;
  }
  /** One triangle: x, y, z of each corner, as bytes. / 三角形を 1 つ。各頂点の x、y、z をバイトで。 */
  triangle(...places: number[]): this {
    this.bytes.push(0x90, 0, 3, ...places);
    return this;
  }
  /** The same for a line. / 線も同じように。 */
  line(...places: number[]): this {
    this.bytes.push(0xa8, 0, 2, ...places);
    return this;
  }
  /** In pieces of 32 bytes, as they come from the processor.
   *  プロセッサから届くときと同じように、32 バイトずつ渡す。 */
  run(): this {
    while (this.bytes.length % 32) this.bytes.push(0);
    this.mem.store(0x1000, Uint8Array.from(this.bytes));
    for (let i = 0; i < this.bytes.length; i += 32) this.parser.feed(0x1000 + i, 32);
    this.bytes = [];
    return this;
  }
}
/** Vertices have nothing but a position, written directly: x, y, z as bytes.
 *  頂点には位置しかなく、x、y、z をそれぞれ 1 バイトで直接書く。 */
const setup = (): Commands => new Commands().cp(0x50, 1 << 9).cp(0x70, 1);
/** The records of a picture, see DRAW, COPY and SHOW in records.ts.
 *  1 画面分のレコード。records.ts の DRAW、COPY、SHOW を参照。 */
const recordsOf = (p: Picture): Int32Array[] =>
  Array.from({ length: p.recordCount }, (_, i) => new Int32Array(p.records, 4 * RECORD * i, RECORD));

describe("pictures", () => {
  it("strips, fans, quadrangles and triangles become triangles, in one draw", () => {
    const c = setup().draw(3, 5).draw(4, 4).draw(0, 4).draw(2, 3).bp(0x52, 0x4000).run();
    const [p] = c.pictures;
    const records = recordsOf(p);
    expect(records.map((r) => r[0])).toEqual([DRAW, SHOW]);
    expect(records[0][R.count]).toBe(3 * (3 + 2 + 2 + 1));
    expect([...new Uint32Array(p.indices, 0, p.indexCount)]).toEqual([
      0, 1, 2, 2, 1, 3, 2, 3, 4, // every second one turned around / 1 つおきに向きが逆
      5, 6, 7, 5, 7, 8,
      9, 10, 11, 9, 11, 12,
      13, 14, 15,
    ]);
  });
  it("only a change separates them, and points are apart", () => {
    const c = setup().draw(2, 3).bp(0x41, 8).draw(2, 3).bp(0x41, 8).draw(2, 3).draw(7, 2).bp(0x52, 0x4000).run();
    const draws = recordsOf(c.pictures[0]).filter((r) => r[0] === DRAW);
    expect(draws.map((r) => [r[R.count], r[R.points], r[R.blend]])).toEqual([[3, 0, 0], [6, 0, 8], [2, 1, 8]]);
  });
  it("matrices don't separate; each is in the table once per change", () => {
    const one = 0x3f800000;
    const c = setup().xf(0, one, 0, 0, 0).draw(2, 3).draw(2, 3).xf(0, one, one, 0, 0).draw(2, 3).bp(0x52, 0x4000).run();
    const [p] = c.pictures;
    expect(recordsOf(p).map((r) => r[0])).toEqual([DRAW, SHOW]);
    // Word 7 of each vertex: which matrix (and which colours).
    // 各頂点のワード 7: どの行列を使うか（どの色の組を使うかも入る）。
    const which = Array.from({ length: 9 }, (_, i) => new Uint32Array(p.vertices)[12 * i + 7]);
    expect(which).toEqual([0, 0, 0, 0, 0, 0, 1, 1, 1]);
    expect(new Float32Array(p.matrices)[24 + 1]).toBe(1);
  });
  it("nor do colours, and what is set and taken back changes nothing", () => {
    // e2 and e3: the register c0; with bit 23, the constant of that number.
    // e2 と e3 はレジスタ c0。ビット 23 が立っていれば、その番号の定数。
    const red = (v: number): [number, number] => [0xe2, v];
    const c = setup().bp(...red(10)).draw(2, 3).bp(...red(20)).bp(0xe3, 0x80_0007).draw(2, 3);
    c.xf(0, 0x3f800000).draw(2, 3); // a new matrix with the same colours / 行列は新しく、色は同じ
    c.bp(...red(30)).bp(...red(20)).bp(0x41, 8).bp(0x41, 0).bp(0x30, 5).bp(0x30, 0).draw(2, 3).bp(0x52, 0x4000).run();
    const [p] = c.pictures;
    expect(recordsOf(p).map((r) => [r[0], r[R.count]])).toEqual([[DRAW, 12], [SHOW, 0]].map(([op, n]) => [op, op === DRAW ? n : expect.anything()]));
    const which = Array.from({ length: 12 }, (_, i) => new Uint32Array(p.vertices)[12 * i + 7]);
    expect(which).toEqual([0, 0, 0, 0x10000, 0x10000, 0x10000, 0x10001, 0x10001, 0x10001, 0x10001, 0x10001, 0x10001]);
    expect(p.colourCount).toBe(2);
    const second = new Int32Array(p.colours, 4 * COLOUR_WORDS, COLOUR_WORDS);
    expect([second[4], second[17]]).toEqual([20, 7 << 16]); // red of c0, blue of constant 1
                                                            // c0 の赤、定数 1 の青
  });
  // f5: 2 is a texture with 24 bits of depth; + 8, it replaces the triangle's own,
  // + 4, it's added. 43 with bit 6: compared early.
  // f5: 2 は 24 ビットの深度を持つテクスチャ。+ 8 なら三角形自身の深度と置き
  // 換え、+ 4 なら足す。43 のビット 6: 深度を先に比較する。
  it("depth from a texture, unless it's compared before that", () => {
    const using = (type: number, screen: number): number | undefined =>
      setup().bp(0xf5, type).bp(0x43, screen).draw(2, 3).bp(0x52, 0x4000).run().pictures[0].programs[0].key.depth;
    expect([using(2, 0), using(10, 0), using(10, 64), using(6, 1)]).toEqual([undefined, 10, undefined, 6]);
    const { key } = setup().bp(0x28, 64).bp(0xf5, 10).draw(2, 3).bp(0x52, 0x4000).run().pictures[0].programs[0];
    expect(pixelShader(key)).toContain("gl_FragDepth = ");
    expect(pixelShader({ ...key, depth: undefined })).not.toContain("gl_FragDepth");
  });
  it("the screen has alpha only in one format; in the others, it counts as 1", () => {
    const using = (screen: number): number[] => {
      const c = setup().bp(0x43, screen).bp(0x41, 1 | (6 << 8) | (7 << 5)).draw(2, 3); // screen's alpha, 1 minus it
                                                                                       // 画面側のアルファ、1 からそれを引いた値
      const [draw, copy] = recordsOf(c.bp(0x52, 6 << 4).bp(0x52, 0x4000).run().pictures[0]);
      return [(draw[R.blend] >> 8) & 7, (draw[R.blend] >> 5) & 7, copy[C.format]];
    };
    expect(using(0)).toEqual([1, 0, 6]);
    expect(using(1)).toEqual([6, 7, 6 | 64]);
    expect(using(3)).toEqual([1, 0, 6 | 32]); // a copy of the depth / 深度のコピー
  });
  // Lines are rectangles here, of two triangles: see expand() in picture.ts. Two
  // lines from four vertices, and two from a strip of three.
  // 線は、三角形 2 つの長方形にする。picture.ts の expand()を参照。4 つの頂点から
  // 2 本、3 つの頂点のストリップから 2 本。
  it("lines have four corners, and know their other end", () => {
    const c = setup().bp(0, 1 << 14).draw(5, 4).draw(6, 3).bp(0x52, 0x4000).run();
    const [p] = c.pictures;
    const [draw] = recordsOf(p);
    expect([draw[R.count], draw[R.points], draw[R.cull]]).toEqual([4 * 6, 2, 0]);
    expect([p.vertexCount, p.extraCount, p.programs[0].key.extra]).toEqual([16, 16, 2]);
    expect([...new Uint32Array(p.indices, 0, 6)]).toEqual([0, 1, 2, 2, 1, 3]);
    const [vertices, extras] = [new Float32Array(p.vertices), new Float32Array(p.extras)];
    const place = (i: number): number[] => [...vertices.subarray(i * VERTEX_WORDS, i * VERTEX_WORDS + 3)];
    const other = (i: number): number[] => [...extras.subarray(i * EXTRA_WORDS + 16, i * EXTRA_WORDS + 19)];
    expect([0, 1, 2, 3].map(place)).toEqual([[0, 1, 2], [0, 1, 2], [3, 4, 5], [3, 4, 5]]);
    expect([0, 1, 2, 3].map(other)).toEqual([[3, 4, 5], [3, 4, 5], [0, 1, 2], [0, 1, 2]]);
    expect([0, 1, 2, 3].map((i) => new Uint32Array(p.extras)[i * EXTRA_WORDS + 19] >>> 16)).toEqual([0, 1, 0, 1]);
    // The second line of the strip begins where the first ends.
    // ストリップの 2 本目は、1 本目の終わりから始まる。
    expect([place(10), place(12), place(14)]).toEqual([[3, 4, 5], [3, 4, 5], [6, 7, 8]]);
  });
  // 22: bits 19-21, by how much a texture coordinate changes across a point, and bit 19 of
  // 30, for which. 00: one coordinate.
  // 22 のビット 19-21 は、点の端から端までのテクスチャ座標の変化。どの座標かは、30 の
  // ビット 19。00: 座標は 1 つ。
  it("points are rectangles only if a texture changes across them", () => {
    const using = (size: number, coordinate: number): number[] => {
      const [p] = setup().bp(0, 1).bp(0x22, size).bp(0x30, coordinate).draw(7, 2).bp(0x52, 0x4000).run().pictures;
      return [recordsOf(p)[0][R.points], recordsOf(p)[0][R.count], p.programs[0].key.extra ?? 0];
    };
    expect(using(5 << 19, 1 << 19)).toEqual([2, 12, 4 | 256]);
    expect(using(5 << 19, 0)).toEqual([1, 2, 0]);
    expect(using(0, 1 << 19)).toEqual([1, 2, 0]);
  });
  // 1040: how a texture coordinate is made, its input from bit 7 on. 5 is the first of the
  // vertex's own, 7 the third.
  // 1040: テクスチャ座標の作り方。入力はビット 7 以上。5 が頂点の 1 つ目の座標、7 が
  // 3 つ目。
  it("the second table is only there for those who need it", () => {
    const c = setup().bp(0, 1).xf(0x1040, 5 << 7).draw(2, 3).xf(0x1040, 7 << 7).draw(2, 3).draw(2, 3).xf(0x1040, 5 << 7).draw(2, 3);
    const [p] = c.xf(0x1040, 7 << 7).draw(2, 3).bp(0x52, 0x4000).run().pictures;
    const draws = recordsOf(p).filter((r) => r[0] === DRAW);
    expect([p.vertexCount, p.extraCount]).toEqual([15, 9]);
    // By how much the number of a vertex is higher in the first table: a word of the block
    // "Transform".
    // 1 つ目の表での頂点の番号が、2 つ目の表よりどれだけ大きいか。ブロック
    // "Transform"の 1 ワード。
    expect(draws.map((r) => [r[R.count], new Float32Array(p.blocks)[(r[R.transform] >> 2) + 15]])).toEqual([[3, 0], [6, 3], [3, 0], [3, 6]]);
    expect(vertexShader(p.programs[0].key)).not.toContain("extras");
    expect(vertexShader(p.programs[1].key)).toContain("intBitsToFloat(extra(0).xy)");
  });
  // 41: bit 1 a logic operation, bits 12-15 which. Bit 0 is blending, which counts more.
  // 41 のビット 1 が論理演算、ビット 12-15 がその種類。ビット 0 のブレンドが優先される。
  it("logic operations are part of the program", () => {
    const using = (blend: number): [number | undefined, number, boolean] => {
      const [p] = setup().bp(0x41, blend).draw(2, 3).bp(0x52, 0x4000).run().pictures;
      const { key } = p.programs[0];
      return [key.logic, recordsOf(p)[0][R.blend] & 24, readsScreen(key)];
    };
    expect(using(2 | 24 | (6 << 12))).toEqual([7, 24, true]);
    expect(using(2 | 24)).toEqual([1, 24, false]); // all bits 0 / すべてのビットを 0 にする
    expect(using(2 | 24 | (3 << 12))).toEqual([undefined, 24, false]); // the new colour as it is / 新しい色のまま
    expect(using(2 | 24 | (5 << 12))).toEqual([undefined, 0, false]); // the old one: nothing to write / 今の色のまま。何も書かない
    expect(using(3 | 24 | (6 << 12))).toEqual([undefined, 24, false]);
  });
  // 42 with bit 8: write the alpha in bits 0-7 instead of the calculated one. In
  // 41, bit 4 lets alpha be written at all.
  // 42 のビット 8: 計算したアルファの代わりに、ビット 0-7 の値を書く。41 の
  // ビット 4 は、アルファを書くかどうか。
  it("the screen can get an alpha that is always the same", () => {
    const using = (screen: number, blend: number): [number, number | undefined] => {
      const [p] = setup().bp(0x43, screen).bp(0x41, blend).bp(0x42, 0x107).draw(2, 3).bp(0x52, 0x4000).run().pictures;
      return [recordsOf(p)[0][R.alpha], p.programs[0].key.constantAlpha];
    };
    expect(using(1, 16)).toEqual([7 + 1, 1]);
    expect(using(1, 0)).toEqual([0, 1]);
    expect(using(0, 16)).toEqual([0, undefined]); // this screen has no alpha / この画面にはアルファがない
    const { key } = setup().bp(0x43, 1).bp(0x42, 0x107).draw(2, 3).bp(0x52, 0x4000).run().pictures[0].programs[0];
    expect(pixelShader(key)).toContain("uniform float constantAlpha");
    expect(pixelShader({ ...key, constantAlpha: undefined })).not.toContain("constantAlpha");
  });
  // 00: how many stages - 1 from bit 10 on, indirect textures from bit 16 on.
  // 10: what stage 0 does with them, here multiply them with the first matrix.
  // 27: which map the first one is, in bits 0-2.
  // 00: ビット 10 以上がステージの数 - 1、16 以上がインダイレクトテクスチャの
  // 数。10: ステージ 0 での使い方。ここでは最初の行列を掛ける。27: ビット 0-2
  // が、最初のテクスチャのマップ。
  it("indirect textures: which ones, and the matrix for them", () => {
    const c = setup().bp(0, 1 | (1 << 16)).bp(0x28, 64).bp(0x10, 1 << 9).bp(0x27, 2).bp(0x30, 63).bp(0x31, 31);
    // Three columns with two numbers of 11 bits, and 2 bits of the exponent each: 1 + 4 * 0 + 16 * 1 = 17,
    // which means that nothing is shifted: the 0 behind the first row below.
    // 3 列に、11 ビットの数が 2 つずつと、指数が 2 ビットずつ。1 + 4 * 0 + 16 *
    // 1 = 17 はシフトなしを表し、下の最初の行の後ろが 0 になる。
    c.bp(6, 512 | (1 << 22)).bp(7, (-3 & 0x7ff) << 11).bp(8, 5 | (1 << 22)).draw(2, 3);
    c.bp(6, 256 | (1 << 22)).draw(2, 3); // another matrix is another block, but the same program / 行列が違えばブロックも別になるが、プログラムは同じ
    c.bp(0x10, 0).draw(2, 3).bp(0x52, 0x4000).run();
    const [p] = c.pictures;
    const [first, second, third] = recordsOf(p);
    expect(p.programs.map(({ key }) => key.indirect)).toEqual([[1, 2, 0, 0, 1 << 9], undefined]);
    expect([first, second, third].map((r) => r[R.program])).toEqual([0, 0, 1]);
    const at = first[R.pixels] >> 2;
    expect([...new Int32Array(p.blocks).subarray(at + 60, at + 67)]).toEqual([512, 0, 5, 0, 0, -3, 0]);
    expect([...new Float32Array(p.blocks).subarray(at + 32, at + 34)]).toEqual([64, 32]); // the coordinate counts in these / 座標の単位になるサイズ
    expect(new Int32Array(p.blocks)[(second[R.pixels] >> 2) + 60]).toBe(256);
    const text = pixelShader(p.programs[0].key);
    expect(text).toMatch(/uniform sampler2D map2/);
    expect(text).toMatch(/indirect0 = ivec3\(texture\(map2/);
    expect(pixelShader(p.programs[1].key)).not.toContain("indirect0");
  });
  it("what is left in a buffer from an earlier picture doesn't separate draws", () => {
    const c = setup();
    const { onPicture } = c.maker;
    c.maker.onPicture = (p) => {
      onPicture(p);
      new Uint32Array(p.blocks).forEach((_, i, all) => (all[i] = i)); // as if there had been something else / 前に別の内容が入っていたことにする
      c.maker.spare.push(p);
    };
    // Projection, a light and fog change, and change back: the blocks are made
    // again, and turn out to be the same.
    // 射影、ライト、フォグを変えて元に戻す。ブロックは作り直され、結局同じもの
    // になる。
    const same = (): void => {
      c.draw(2, 3).xf(0x1020, 5).xf(0x603, 5).bp(0xf2, 5).xf(0x1020, 0).xf(0x603, 0).bp(0xf2, 0).draw(2, 3).bp(0x52, 0x4000).run();
      expect(recordsOf(c.pictures[c.pictures.length - 1]).length).toBe(2); // one draw, and to the screen / DRAW が 1 つと、画面への出力
    };
    for (let i = 0; i < 4; i++) same();
  });
  it("BP register fe lets the next write change only some bits", () => {
    const c = setup().bp(0x41, 0xff).bp(0xfe, 0x0f).bp(0x41, 0).run();
    expect(c.parser.bp[0x41]).toBe(0xf0);
    c.bp(0x41, 1).run();
    expect(c.parser.bp[0x41]).toBe(1);
  });
  it("a texture that was copied from the screen comes from there, until its RAM changes", () => {
    const c = setup();
    const at = 0x200000;
    c.bp(0x4a, 7 | (7 << 10)).bp(0x4b, at >> 5).bp(0x52, 0x0800); // 8 x 8, and clear / 8 x 8、そしてクリア
    c.bp(0x28, 64).bp(0x88, 7 | (7 << 10)).bp(0x94, at >> 5).draw(2, 3).bp(0x52, 0x4000).run();
    c.mem.writePhysical(at, 0x12345678);
    c.draw(2, 3).bp(0x52, 0x4000).run();
    const [first, second] = c.pictures.map(recordsOf);
    expect(first[0][0]).toBe(COPY);
    expect(first[0][C.clear]).toBe(1);
    expect(first[1][R.texture]).toBe(first[0][C.texture]);
    expect(c.pictures[0].textures).toEqual([]);
    expect(second[0][R.texture]).not.toBe(first[0][C.texture]);
    expect(c.pictures[1].textures.map((t) => t.bytes.length)).toEqual([32]);
    expect(c.pictures[1].gone).toEqual([first[0][C.texture]]);
  });
  it("smaller versions of a texture come with it, and how to choose one", () => {
    const [none, nearest, mixed] = [0, 1 << 5, 2 << 5];
    // Map 5 has the registers a1, a5, a9 and b5: how to read it, levels, size, place.
    // 32 x 16 in format I8: 512 bytes, then 128, 32, and 32 for each of the rest.
    // マップ 5 のレジスタは a1、a5、a9、b5 で、順に読み方、レベル、サイズ、
    // 場所。I8 形式の 32 x 16 なら 512 バイトで、その後に 128、32、残りは 1 つ
    // につき 32 バイト。
    const using = (mode: number, lowest: number, highest: number): [number, number, number, number] => {
      const c = setup().bp(0x28, 64 | 5).bp(0xa1, mode).bp(0xa5, lowest | (highest << 8));
      c.bp(0xa9, 31 | (15 << 10) | (1 << 20)).bp(0xb5, 0x200000 >> 5).draw(2, 3).bp(0x52, 0x4000).run();
      const [p] = c.pictures;
      const [draw] = recordsOf(p);
      const bias = new Int32Array(p.blocks, draw[R.pixels], 32)[3];
      return [p.textures[0].levels, p.textures[0].bytes.length, draw[R.sampler + 5], (bias << 16) >> 24];
    };
    const smooth = 0x90;
    const softer = -9 & 255;
    expect(using(smooth | none | (softer << 9), 8, 40)).toEqual([1, 512, smooth, 0]);
    expect(using(smooth | nearest | (softer << 9), 0, 16)).toEqual([2, 640, smooth | nearest | (16 << 16), -9]);
    expect(using(smooth | mixed, 8, 40)).toEqual([4, 704, smooth | mixed | (8 << 8) | (40 << 16), 0]);
    expect(using(smooth | mixed, 0, 160)).toEqual([6, 768, smooth | mixed | (160 << 16), 0]); // down to 1 x 1
                                                                                              // 1 x 1 まで
  });
  it("the same settings give the same program, and it is text", () => {
    const c = setup().bp(0xc0, 0x8ffff).draw(2, 3).bp(0xc0, 0x8fff8).draw(2, 3).bp(0xc0, 0x8ffff).draw(2, 3).bp(0x52, 0x4000).run();
    const [p] = c.pictures;
    expect(recordsOf(p).slice(0, 3).map((r) => r[R.program])).toEqual([0, 1, 0]);
    expect(p.programs.length).toBe(2);
    for (const { key } of p.programs) for (const text of [vertexShader(key), pixelShader(key)]) expect(text).not.toMatch(/undefined|NaN|null/);
  });
  it("addresses beyond the end of RAM don't do harm", () => {
    const c = setup();
    c.bp(0x28, 64).bp(0x88, 0x3ff | (0x3ff << 10) | (6 << 20)).bp(0x94, RAM_SIZE >> 5).draw(2, 3).bp(0x52, 0x4000).run();
    expect(c.pictures[0].textures[0].bytes.length).toBe(4 * 1024 * 1024);
  });
});

describe("a pixel, for the processor: its depth", () => {
  const float = (...values: number[]): number[] => [...new Uint32Array(Float32Array.from(values).buffer)];
  const FAR = 0xffffff;
  /** A screen of 640 x 480 where every pixel is let through, and depths are compared
   *  ("less or the same") and written.
   *  640 x 480 の画面。すべてのピクセルを通し、深度を比較して（以下なら）書き込
   *  む。 */
  const screen = (): Commands => {
    const c = setup().bp(0x59, 171 | (171 << 10)).bp(0x20, 342 | (342 << 12)).bp(0x21, (342 + 479) | ((342 + 639) << 12));
    return c.bp(0x40, 1 | (3 << 1) | 16).bp(0xf3, (7 << 16) | (7 << 19));
  };
  /** Without perspective: x and y are pixels, and z the upper 8 bits of the depth.
   *  遠近感なし。x と y はピクセル単位、z は深度の上位 8 ビット。 */
  const flat = (): Commands => {
    const c = screen().xf(0, ...float(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0));
    c.xf(0x1020, ...float(1, 0, 1, 0, 1, 0), 1); // projection
    return c.xf(0x101a, ...float(1, 1, 65536, 342, 342, 0)); // viewport: factors, then what to add / ビューポート。先に係数、次に足す値
  };
  const near = (a: number, b: number): void => expect(Math.abs(a - b)).toBeLessThan(2);

  it("is that of the nearest triangle, or what the screen was cleared to", () => {
    const c = flat().triangle(10, 10, 80, 100, 10, 80, 10, 100, 80).run();
    near(c.maker.depthAt(20, 20), 80 << 16);
    expect(c.maker.depthAt(90, 90)).toBe(FAR); // beside it / 三角形の外
    c.triangle(10, 10, 90, 100, 10, 90, 10, 100, 90).run(); // behind it / その後ろ
    near(c.maker.depthAt(20, 20), 80 << 16);
    // Sloping, and before a change of something else. Its depth is 20 more per 80 pixels.
    // 傾いた三角形。別の設定の変更も間に入れる。深度は 80 ピクセルごとに 20 増
    // える。
    c.bp(0x41, 8).triangle(20, 20, 40, 100, 20, 60, 20, 100, 40).run();
    near(c.maker.depthAt(40, 20), (40 + (20 + 7 / 12) / 4) * 65536);
    near(c.maker.depthAt(12, 12), 80 << 16);
    // To the screen, and clear: 51 has the new depth.
    // 画面に出して消去する。51 に新しい深度が入っている。
    c.bp(0x51, 0x123456).bp(0x52, 0x4800).run();
    expect(c.maker.depthAt(40, 20)).toBe(0x123456);
  });
  it("doesn't count what isn't drawn, or leaves no depth", () => {
    const corners = [10, 10, 80, 100, 10, 80, 10, 100, 80];
    const using = (reg: number, v: number): number => flat().bp(reg, v).triangle(...corners).run().maker.depthAt(20, 20);
    near(using(0x41, 0), 80 << 16);
    expect(using(0x40, 1 | (3 << 1))).toBe(FAR); // it isn't written / 書き込まれない
    expect(using(0x40, 1 | (4 << 1) | 16)).toBe(FAR); // only what is behind the rest / ほかより後ろにあるものだけ
    expect(using(0xf3, (4 << 16) | (7 << 19) | 128)).toBe(FAR); // has holes, where alpha is low / アルファの低いところが穴になる
    expect(using(0x20, (342 + 50) | (342 << 12))).toBe(FAR); // only below line 50 / 50 行目より下だけ
    // Register 00, bits 14-15: only fronts, or only backs. One of the two is left.
    // レジスタ 00 のビット 14-15: 表だけ、または裏だけ。どちらか一方が残る。
    const sides = [using(0, 1 << 14), using(0, 2 << 14)].sort((a, b) => a - b);
    near(sides[0], 80 << 16);
    expect(sides[1]).toBe(FAR);
  });
  it("of a floor that begins behind the viewer", () => {
    // The floor is one below the eye. A matrix moves z, so that the first two corners
    // are 10 behind us, and the third 240 in front.
    // 床は目の 1 つ下にある。行列で z を動かし、最初の 2 つの頂点が 10 だけ後ろ
    // に、3 つ目が 240 だけ前に来るようにする。
    const c = screen().xf(0, ...float(1, 0, 0, -128, 0, 0, 0, -1, 0, 0, -1, 10));
    c.xf(0x1020, ...float(1, 0, 1, 0, 0, -1), 0).xf(0x101a, ...float(320, -240, FAR, 342 + 320, 342 + 240, FAR));
    c.triangle(0, 0, 0, 255, 0, 0, 128, 0, 250).run();
    // What is d away appears 240 / d below the middle, and has the depth 1 - 1 / d.
    // 距離 d のものは、中央から 240 / d だけ下に見え、深度は 1 - 1 / d になる。
    for (const y of [250, 300, 400, 470]) near(c.maker.depthAt(320, y), (1 - (y + 7 / 12 - 240) / 240) * FAR);
    expect(c.maker.depthAt(320, 230)).toBe(FAR); // the sky / 空
  });
  it("counts the holes that a texture or a colour makes", () => {
    // f3: alpha has to be more than 128. The stage's result is register c0, which e2 sets
    // (alpha from bit 12 on).
    // f3: アルファが 128 より大きいこと。ステージの結果はレジスタ c0 で、e2 で設定する
    // （アルファはビット 12 以上）。
    const using = (alpha: number): number =>
      painting().bp(0xf3, (4 << 16) | (7 << 19) | 128).bp(0xe2, alpha << 12).triangle(10, 10, 80, 100, 10, 80, 10, 100, 80).run().maker.depthAt(20, 20);
    expect(using(100)).toBe(FAR);
    near(using(200), 80 << 16);
  });
  /** One stage, whose result is register c0. Its red and alpha are in e2, blue and green in
   *  e3.
   *  ステージは 1 つで、結果はレジスタ c0。赤とアルファは e2、青と緑は e3 にある。 */
  const painting = (): Commands => flat().bp(0xc0, 0xfff2 | (1 << 19)).bp(0xc1, 0xff90 | (1 << 19)).bp(0x41, 24);
  const paint = (c: Commands, r: number, g: number, b: number, a: number): Commands =>
    c.bp(0xe2, r | (a << 12)).bp(0xe3, b | (g << 12)).triangle(10, 10, 80, 100, 10, 80, 10, 100, 80);
  it("and its colour, in the bits that the screen has", () => {
    const using = (format: number): number => paint(painting().bp(0x43, format), 200, 80, 40, 100).run().maker.colourAt(20, 20);
    expect(using(0)).toBe(0xffc85028);
    expect(using(1)).toBe(0x65cb5128); // 6 bits each / 6 ビットずつ
    expect(using(2)).toBe(0xffce5129); // 5, 6, 5
    expect(paint(painting(), 200, 80, 40, 100).run().maker.colourAt(90, 90)).toBe(0xff000000); // beside it / 三角形の外
  });
  it("blended, combined bit by bit, and cleared", () => {
    const over = (blend: number): number => paint(paint(painting(), 200, 80, 40, 255).bp(0x41, blend), 100, 100, 100, 128).run().maker.colourAt(20, 20);
    expect(over(24)).toBe(0xff646464);
    // Factors: alpha for the new colour, 1 minus alpha for the old one.
    // 係数: 新しい色にはアルファ、今の色には 1 - アルファ。
    expect(over(25 | (4 << 8) | (5 << 5))).toBe(0xff955a46);
    expect(over(25 | (1 << 11))).toBe(0xff640000); // minus / 引き算
    expect(over(26 | (6 << 12))).toBe(0xffac344c); // xor
    // To the screen, and clear: 4f has alpha and red, 50 green and blue.
    // 画面に出して消去する。4f がアルファと赤、50 が緑と青。
    const c = paint(painting(), 200, 80, 40, 255).bp(0x4f, 0xff12).bp(0x50, 0x3456).bp(0x52, 0x4800).run();
    expect(c.maker.colourAt(20, 20)).toBe(0xff123456);
  });
  it("of a pixel on the edge between two triangles, mixed only once", () => {
    // Both sum up what is there: 100 + 50. The place in the pixel that counts is on the
    // line from 0, 0 to 64, 64.
    // どちらも、今ある色に足す: 100 + 50。判定に使うピクセル内の位置は、0, 0 から 64, 64 への線
    // の上にある。
    const c = paint(painting(), 100, 0, 0, 255).bp(0x41, 25 | (1 << 8) | (1 << 5)).bp(0xe2, 50);
    c.triangle(0, 0, 80, 64, 0, 80, 64, 64, 80).triangle(0, 0, 80, 64, 64, 80, 0, 64, 80).run();
    expect([[20, 20], [20, 30], [30, 20]].map(([x, y]) => (c.maker.colourAt(x, y) >> 16) & 255)).toEqual([150, 150, 150]);
  });
  it("lit, in whole numbers", () => {
    // No lamp, only surroundings (100a) and a material (100c). One stage passes it on. The
    // chip multiplies with 256ths, where 128 and more count one more.
    // 光源はなく、環境光（100a）とマテリアル（100c）だけ。それを 1 つのステージがそのまま
    // 渡す。チップは 256 分の 1 単位で掛け、128 以上には 1 を足す。
    const lit = (around: number, material: number): number => {
      const c = painting().bp(0, 1 << 4).bp(0xc0, 0x08fffa).bp(0xc1, 0x08ffd0).bp(0xf6, 4).bp(0xf7, 14);
      c.xf(0x1009, 1).xf(0x100a, (around << 24) | 255).xf(0x100c, (material << 24) | 255).xf(0x100e, 2).xf(0x1010, 2);
      return (c.triangle(10, 10, 80, 100, 10, 80, 10, 100, 80).run().maker.colourAt(20, 20) >> 16) & 255;
    };
    expect([[255, 200], [100, 200], [127, 255], [128, 255]].map(([a, m]) => lit(a, m))).toEqual([200, 78, 126, 128]);
  });
  it("a hair too near still counts, and all of it if the limit is off", () => {
    // 101f moves everything nearer; 1005 switches the limit off. The first two corners are at
    // depth 0, the third at `z`.
    // 101f で全体を手前にずらし、1005 で制限をなくす。最初の 2 つの頂点は深度 0、3 つ目
    // は `z` にある。
    const seen = (nearer: number, z: number, off: number): boolean => {
      const c = paint(painting().xf(0x101f, ...float(-nearer)).xf(0x1005, off), 0, 0, 0, 0); // behind it: black / 後ろは黒
      return ((c.bp(0xe2, 200).triangle(10, 10, 0, 100, 10, 0, 10, 100, z).run().maker.colourAt(12, 12) >> 16) & 255) === 200;
    };
    expect(seen(2, 0, 0)).toBe(true); //          2 of 16 million / 1600 万分の 2
    expect(seen(100, 0, 0)).toBe(false);
    expect(seen(20 << 16, 255, 0)).toBe(false); // this pixel is too near / このピクセルは手前すぎる
    expect(seen(20 << 16, 255, 1)).toBe(true); //  but not all of the triangle / 三角形全体ではない
    expect(seen(20 << 16, 0, 1)).toBe(false); //   all of it is too near / 全体が手前すぎる
  });
  it("lines count, too, with their width", () => {
    // 12 sixths of a pixel, from 10, 50 to 100, 50: rows 49 and 50.
    // 幅は 6 分の 12 ピクセル。10, 50 から 100, 50 まで引くと、49 行目と 50 行目になる。
    const c = painting().bp(0x22, 12).bp(0xe2, 200).line(10, 50, 80, 100, 50, 80).run();
    expect([48, 49, 50, 51].map((y) => (c.maker.colourAt(50, y) >> 16) & 255)).toEqual([0, 200, 200, 0]);
    expect((c.maker.colourAt(105, 50) >> 16) & 255).toBe(0);
  });
  it("is at address c8400000", () => {
    const head = new Uint8Array(0x1000);
    new DataView(head.buffer).setUint32(0x1c, 0xc2339f3d); // what makes it a disc / ディスクだと見分けるための値
    const gc = new GameCube(new Disc((at, n) => head.slice(at, at + n)));
    expect(gc.read(0xc8400000 | (5 << 12) | (3 << 2), 4)).toBe(FAR); // nobody draws / 描画する側がない
    const asked: number[][] = [];
    gc.parser.drawing = {
      cp() {}, xf() {}, bp() {}, primitive() {},
      depthAt: (x, y) => (asked.push([x, y]), 0x1234), colourAt: (x, y) => (asked.push([x, y, 1]), 0x12345678),
      field() {}, saveState() {}, loadState() {},
    };
    expect(gc.read(0xc8400000 | (479 << 12) | (639 << 2), 4)).toBe(0x1234);
    // Without bit 22, it's the colour, and register 8 of the pixel engine says what to do
    // with its alpha.
    // ビット 22 がなければ色になる。アルファをどうするかは、ピクセルエンジンの
    // レジスタ 8 で決まる。
    const colours = [4, 5, 6].map((how) => {
      gc.write(0xcc001008, 2, how);
      return gc.read(0xc8000000 | (2 << 12) | (1 << 2), 4);
    });
    expect(colours).toEqual([0x345678, 0xff345678, 0x12345678]);
    expect(asked).toEqual([[639, 479], [1, 2, 1], [1, 2, 1], [1, 2, 1]]);
  });
});

describe("recordings", () => {
  it("make the same pictures when they are played", () => {
    const [RING, ARRAY, LISTED] = [0x10000, 0x200000, 0x201000];
    /** Draws four pictures of a triangle that moves, from an array in RAM, with
     *  a display list. The commands don't fit in lines of 32 bytes.
     *  RAM にある配列とディスプレイリストを使い、動く三角形を 4 画面描く。
     *  コマンドの長さは 32 バイトの区切りに合っていない。 */
    const game = (mem: GameCubeMemory, parser: Parser, before: (n: number) => void): void => {
      const word = (v: number): number[] => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
      let rest: number[] = [];
      const send = (bytes: number[], all = false): void => {
        rest.push(...bytes);
        while (all && rest.length & 31) rest.push(0);
        const count = rest.length & ~31;
        mem.store(RING, Uint8Array.from(rest.slice(0, count)));
        if (count) parser.feed(RING, count);
        rest = rest.slice(count);
      };
      mem.store(LISTED, Uint8Array.from([0x90, 0, 3, 0, 1, 2, ...new Array<number>(26).fill(0)]));
      for (let n = 0; n < 4; n++) {
        before(n);
        send([0x08, 0x50, ...word(2 << 9), 0x08, 0x70, ...word(1 | (4 << 1)), 0x08, 0xa0, ...word(ARRAY), 0x08, 0xb0, ...word(12)]);
        send([0x61, ...word(0xe0000100 + n), 0x61, ...word(0xe0800200 + n), 0x61, ...word(0x4a000000 | (479 << 10) | 639)]);
        [0, 0, 0, 10 + n, 0, 0, 0, 10 + n, 0].forEach((v, i) => {
          mem.f32[(RAM + ARRAY + 4 * i) >> 2] = v;
        });
        send([0x40, ...word(LISTED), ...word(32), 0x61, ...word(0x52004000)], n % 2 === 1);
      }
      send([], true);
    };
    const pictures = (parser: Parser, mem: GameCubeMemory): string[] => {
      const maker = new PictureMaker(mem, parser);
      const all: string[] = [];
      parser.drawing = maker;
      maker.onPicture = (p) => {
        const words = (b: ArrayBuffer, n: number): string => new Int32Array(b, 0, n).join();
        all.push([p.vertexCount, words(p.vertices, p.vertexCount * VERTEX_WORDS), words(p.blocks, p.blockBytes >> 2), words(p.colours, p.colourCount * COLOUR_WORDS)].join(";"));
      };
      return all;
    };
    const machine = (): [GameCubeMemory, Parser] => {
      const mem = new GameCubeMemory();
      return [mem, new Parser(mem, { pixel: () => {} })];
    };
    const [a, b, c] = [machine(), machine(), machine()];
    const real = pictures(a[1], a[0]);
    game(a[0], a[1], () => {});
    expect(new Set(real).size).toBe(4); // they do differ / 実際に違っている

    // The same game three times: drawn directly, recorded, and played from that.
    // 同じゲームを 3 回使う。直接描画、記録、その記録の再生。
    const log = new LogWriter(b[0], b[1], 2);
    game(b[0], b[1], (n) => (log.begin = n >= 1));
    expect(log.done).toBe(true);
    const played = pictures(c[1], c[0]);
    playLog(log.file("TEST01", { start: RING, end: RING + 0x1000 }), c[0], c[1]);
    // The end of picture 0 only arrives with the next commands, when `begin`
    // is set already.
    // 画面 0 の終わりは、次のコマンドと一緒にようやく届く。そのとき `begin` は
    // もう設定されている。
    expect(played).toEqual(real.slice(1, 3));
  });
});

describe("colour stages", () => {
  /** What the chip calculates for one number, in small steps.
   *  チップが 1 つの数について計算する内容。細かい段階に分けてある。 */
  function stage(e: number, [a, b, c, d]: number[]): number {
    const [bias, minus, clamped, scale] = [(e >> 16) & 3, (e >> 18) & 1, (e >> 19) & 1, (e >> 20) & 3];
    [a, b, c] = [a & 255, b & 255, c & 255]; // only d has a sign / 符号を持つのは d だけ
    const part = c === 255 ? 256 : c + (c >= 128 ? 1 : 0);
    const factor = [1, 2, 4, 1][scale];
    let mixed = (a * (256 - part) + b * part) * factor;
    if (scale !== 3) mixed += minus ? 127 : 128;
    mixed = Math.floor(mixed / 256);
    let result = (d + [0, 128, -128][bias]) * factor + (minus ? -mixed : mixed);
    if (scale === 3) result = Math.floor(result / 2);
    return Math.min(Math.max(result, clamped ? 0 : -1024), clamped ? 255 : 1023);
  }

  it("add, subtract, multiply and round as the chip does", () => {
    // For alpha, the generated line is also valid JavaScript, which has the
    // same rules for what is calculated first. That for colours is the same.
    // アルファ用に生成される行は JavaScript としても正しく、計算の優先順位の
    // 規則も同じ。色用の行も同じ内容になっている。
    const mix8 = (a: number, b: number, c: number): number => {
      [a, b, c] = [a & 255, b & 255, c & 255];
      return (a << 8) + (b - a) * (c + (c >> 7));
    };
    const clamp = (x: number, low: number, high: number): number => Math.min(Math.max(x, low), high);
    const inputs = (1 << 13) | (2 << 10) | (3 << 7) | (0 << 4); // c0, c1, c2, prev
    const wrong: number[][] = [];
    const values = [0, 1, 90, 127, 128, 200, 255];
    for (let bias = 0; bias < 3; bias++) for (let rest = 0; rest < 16; rest++) {
      const e = inputs | (bias << 16) | (rest << 18);
      const line = new Function("mix8", "clamp", "c0", "c1", "c2", "prev", `return ${combine(e, true)}`);
      for (const a of values) for (const b of values) for (const c of values) for (const d of [-1024, -114, 0, 1, 135, 1023]) {
        const result = line(mix8, clamp, { a }, { a: b }, { a: c }, { a: d }) as number;
        if (result !== stage(e, [a, b, c, d])) wrong.push([e, a, b, c, d, result]);
      }
    }
    expect(wrong).toEqual([]);
  });
});
