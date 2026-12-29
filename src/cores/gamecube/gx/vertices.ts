/**
 * Taking vertices apart: from the many formats that the GameCube has for them
 * to a single one (VERTEX_WORDS), which web/gamecube/renderer.ts gives to WebGL.
 * picture.ts calls this for each command that draws.
 *
 * A game chooses for each part of a vertex, position, normal, colours and
 * texture coordinates, how it's written: directly, or as a number of 8 or 16
 * bits that says where in an array in RAM it is; as floats, or as whole
 * numbers with so many bits behind the point. Both save memory. A corner of a
 * model belongs to several triangles, and with an index, its position is there
 * only once. The registers for all this are at vertexSize() in parser.ts.
 *
 * == Generated code ==
 *
 * There are too many combinations to write a loop for each, and one loop for
 * all would ask the same questions again for each of 70,000 vertices per
 * picture. So the loop is generated when a combination appears for the first
 * time, in WebAssembly, with all questions already answered: the N64's
 * drawing processor does the same with pixels (n64/rdp). decodeSlowly() is
 * the version in TypeScript that says what the result has to be. Tests let
 * both do the same. docs/WEBASSEMBLY.md explains how such code is written.
 *
 * 頂点を分解する。ゲームキューブにはたくさんの頂点フォーマットがあり、それを 1
 * つの形式（VERTEX_WORDS）にそろえる。その結果を web/gamecube/renderer.ts が
 * WebGL に渡す。picture.ts が、描画コマンドごとにここを呼び出す。
 *
 * 頂点の各部分（位置、法線、色、テクスチャ座標）をどう書くかは、ゲームが選ぶ。
 * 値を直接書くか、RAM にある配列の何番目かを 8 ビットか 16 ビットの数で示すか。
 * float にするか、小数部のビット数を決めた整数（固定小数点）にするか。
 * インデックスも整数も、メモリの節約になる。モデルの 1 つの角は複数の三角形に
 * 共有されるので、インデックスを使えば位置は 1 か所に置くだけで済む。これを
 * 決めるレジスタは、parser.ts の vertexSize()で説明している。
 *
 * == 生成されるコード ==
 *
 * 組み合わせが多すぎて、それぞれにループを書いておくことはできない。か
 * といって、1 つのループですべてに対応すると、1 画像に 70,000 個ある頂点の 1 つ
 * ごとに、同じ条件を何度も調べることになる。そこで、ある組み合わせが初めて現れ
 * たときに、条件をすべて調べ終えた形のループを WebAssembly で生成する。N64 の
 * 描画プロセッサも、ピクセルに対して同じことをしている（n64/rdp）。
 * decodeSlowly()は TypeScript で書いた版で、正しい結果を定義する。テストでは
 * 両方に同じ処理をさせて比べる。このようなコードの書き方は
 * docs/WEBASSEMBLY.ja.md で説明している。
 */

import { buildModule, I32, type ImportedFunc, Mem, Op, Simd } from "../../n64/jit/wasm";
import { Code } from "../jit/ops";
import { type GameCubeMemory, GRAPHICS, RAM, RAM_MASK } from "../memory";
import { COLOUR, NUMBER } from "./parser";

/**
 * A vertex has 12 words:
 *
 *   0..2   position, floats, before any matrix
 *   3, 4   normal, three numbers of 16 bits with 14 behind the point
 *   5, 6   two colours, red in the lowest byte; white if there is none
 *   7      number of its matrix (lower 16 bits) and of its colours (upper 16)
 *          in the picture's tables
 *   8..11  two pairs of texture coordinates
 *
 * Matrices and light aren't applied here. The graphics chip does that, in the
 * vertex program (shader.ts).
 *
 * 頂点 1 つは 12 ワード:
 *
 *   0..2   位置。float で、まだどの行列も掛けていない
 *   3, 4   法線。16 ビットの数が 3 つで、小数部は 14 ビット
 *   5, 6   2 つの色。最下位のバイトが赤。色がなければ白
 *   7      この画像の表での、行列の番号（下位 16 ビット）と色の番号
 *          （上位 16 ビット）
 *   8..11  テクスチャ座標 2 組
 *
 * 行列と光は、ここでは計算しない。グラフィックスチップの頂点プログラムが計算
 * する（shader.ts）。
 */
export const VERTEX_WORDS = 12;
const VERTEX_BYTES = 4 * VERTEX_WORDS;

/**
 * That is enough for nearly all vertices. What only a few have goes to a second
 * table, 24 words for each of those ("extras"):
 *
 *   0..11   six more pairs of texture coordinates
 *   12..15  for each texture coordinate the number of its matrix in the picture's
 *           table, 16 bits each
 *   16..21  the two tangents, floats: directions along the surface, as the normal
 *           is the one away from it. For bumps
 *   16..19  or, for lines and points, see expand() in picture.ts
 *
 * ほとんどの頂点は、これで足りる。一部の頂点だけが持つものは、2 つ目の表
 * （extras）に入れる。そうした頂点 1 つにつき 24 ワード:
 *
 *   0..11   テクスチャ座標の残り 6 組
 *   12..15  テクスチャ座標ごとに、その行列がこの画像の表の何番目か。16 ビット
 *           ずつ
 *   16..21  2 つの接線。float。法線が面から離れる方向なのに対して、接線は面に
 *           沿う方向を表す。バンプマッピングに使う
 *   16..19  線と点では別の使い方をする。picture.ts の expand()を参照
 */
export const EXTRA_WORDS = 24;
const EXTRA_BYTES = 4 * EXTRA_WORDS;

// Where things are in the part of memory that is ours (GRAPHICS in memory.ts).
// Generated code can only reach what is in that one block of memory.
// メモリのうち、エミュレーターが自分で使う部分（memory.ts の GRAPHICS）に何を
// 置くか。生成されたコードから読み書きできるのは、この 1 つのメモリブロックの中
// だけ。

/** For each row of matrix memory: where the matrix that starts there is in
 *  the picture's table, or -1 if it isn't yet. 64 words. The upper halves
 *  are numbers of colours: see `slots` in picture.ts.
 *  行列メモリの行ごとに、そこから始まる行列が、この画像の表のどこにあるか。まだ
 *  なければ -1。64 ワード。上位の半分は色の番号（picture.ts の `slots` を
 *  参照）。 */
export const SLOTS = GRAPHICS;
/** Arrays of vertex parts: address (from the start of RAM) and distance of
 *  the entries. Position, normal, two colours, eight texture coordinates.
 *  頂点の各部分の配列。アドレス（RAM の先頭から）と、要素の間隔。順に、位置、
 *  法線、2 つの色、8 つのテクスチャ座標。 */
export const ARRAYS = GRAPHICS + 0x100;
/** For each texture coordinate the number of its matrix, for vertices that don't
 *  bring one themselves.
 *  テクスチャ座標ごとの行列の番号。頂点が自分で指定しない場合に使う。 */
export const DEFAULTS = GRAPHICS + 0x180;
/** Commands from the ring buffer that still have to be executed, and the
 *  current display list, see feed() and list() in parser.ts. In the GameCube's
 *  byte order, unlike RAM.
 *  リングバッファから届いてまだ実行していないコマンドと、実行中の
 *  ディスプレイリスト。parser.ts の feed()と list()を参照。RAM と違い、
 *  ゲームキューブのバイト順で置く。 */
export const COMMANDS = GRAPHICS + 0x1000;
export const COMMANDS_SIZE = 0x80000;
export const LIST = COMMANDS + COMMANDS_SIZE;
/** The vertices of the picture, in our format.
 *  この画像の頂点を、ここの形式にしたもの。 */
export const VERTICES = LIST + COMMANDS_SIZE;
export const MOST_VERTICES = 200_000;
/** The second table. / 2 つ目の表。 */
export const EXTRAS = VERTICES + MOST_VERTICES * VERTEX_BYTES;
export const MOST_EXTRAS = 60_000;

/** What the format of a vertex depends on: CP registers 50, 60, 70 + n,
 *  80 + n and 90 + n.
 *  頂点のフォーマットを決めるもの: CP レジスタの 50、60、70 + n、80 + n、
 *  90 + n。 */
export interface VertexFormat {
  parts: number;
  textures: number;
  a: number;
  b: number;
  c: number;
}

/** One part of a vertex: how to read it. / 頂点の 1 つの部分を、どう読むか。 */
interface Part {
  /** 1: it's here; 2, 3: a number with 1 or 2 bytes is here.
   *  1: 値がここにある。2、3: 1 バイトまたは 2 バイトの番号がここにある。 */
  kind: number;
  /** Which array it's a number for, see ARRAYS. / どの配列の番号か。ARRAYS を参照。 */
  array: number;
  /** Kind of numbers (NUMBER in parser.ts; for colours COLOUR), and how many
   *  bits are behind the point.
   *  数値の型（parser.ts の NUMBER。色では COLOUR）と、小数部のビット数。 */
  type: number;
  shift: number;
  /** How many numbers. / 数値の個数。 */
  count: number;
  /** Where in the vertex, in bytes. / 頂点の中での位置（バイト単位）。 */
  at: number;
  /** If it's in an array: where in the entry it begins.
   *  配列にある場合に、要素の中のどこから始まるか。 */
  offset: number;
}

/** Where everything is in a vertex of this format, from its registers: the
 *  parts follow each other without gaps, in a fixed order. Those that aren't
 *  there have kind 0. This goes through the parts like Parser.vertexSize(), but
 *  also keeps where each one is.
 *  このフォーマットの頂点のどこに何があるかを、レジスタから求める。各部分は、決
 *  まった順番で隙間なく並ぶ。存在しない部分の kind は 0。Parser.vertexSize()と
 *  同じように各部分をたどるが、それぞれの位置も残す。 */
function layout({ parts, textures, a, b, c }: VertexFormat): {
  position: Part; normal: Part; tangents: Part[]; colours: Part[]; coordinates: Part[];
} {
  let at = 0;
  for (let i = 0; i < 9; i++) at += (parts >> i) & 1; // numbers of matrices come first
                                                      // 最初に行列の番号が並ぶ
  const part = (array: number, kind: number, type: number, shift: number, count: number, bytes: number, indices = 1): Part => {
    const p = { array, kind, type, shift, count, at, offset: 0 };
    at += kind === 1 ? bytes : kind ? (kind - 1) * indices : 0;
    return p;
  };
  const numbers = (array: number, kind: number, type: number, shift: number, count: number): Part => part(array, kind, type, shift, count, count * NUMBER[type]);
  const position = numbers(0, (parts >> 9) & 3, (a >> 1) & 7, (a >> 4) & 31, a & 1 ? 3 : 2);
  const three = (a >> 9) & 1; // with two tangents / 接線が 2 つ付くか
  const type = (a >> 10) & 7;
  const own = three && a >>> 31; // each has an index of its own / それぞれが自分のインデックスを持つ
  const normal = part(1, (parts >> 11) & 3, type, 0, 3, (three ? 9 : 3) * NUMBER[type], own ? 3 : 1);
  // The three are always next to each other: in the vertex, or in the entry of the
  // array. With an index each, it's three entries, but of each only its own third.
  // 3 つは必ず隣り合っている。頂点の中に並ぶか、配列の 1 つの要素の中に並ぶ。
  // インデックスが別々なら要素も 3 つになるが、使うのはそれぞれの中で自分に当たる
  // 3 分の 1 だけ。
  const tangents = [1, 2].map((k): Part => {
    const beside = 3 * k * NUMBER[type];
    return {
      ...normal, kind: three ? normal.kind : 0, shift: type === 1 ? 6 : 14,
      at: normal.at + (normal.kind === 1 ? beside : own ? k * (normal.kind - 1) : 0), offset: normal.kind === 1 ? 0 : beside,
    };
  });
  const colours = [0, 1].map((i) => {
    const kind = (a >> (14 + 4 * i)) & 7;
    return part(2 + i, (parts >> (13 + 2 * i)) & 3, kind, 0, 1, COLOUR[kind]);
  });
  // If there is only the second one, it counts as the first.
  // 2 つ目しかなければ、それを 1 つ目として使う。
  if (!colours[0].kind) colours.reverse();
  // 9 bits each. The fifth is in two registers, and bit 31 between its parts means
  // something else.
  // 9 ビットずつ。5 つ目は 2 つのレジスタにまたがり、その間にあるビット 31 には別の
  // 意味がある。
  const coordinates = [a >>> 21, b, b >>> 9, b >>> 18, ((b >>> 27) & 15) | (c << 4), c >>> 5, c >>> 14, c >>> 23]
    .map((f, i) => numbers(4 + i, (textures >> (2 * i)) & 3, (f >> 1) & 7, (f >> 4) & 31, f & 1 ? 2 : 1));
  return { position, normal, tangents, colours, coordinates };
}
/** The parts whose values are in arrays. / 値が配列にある部分。 */
function inArrays(format: VertexFormat): Part[] {
  const { position, normal, colours, coordinates } = layout(format);
  return [position, normal, ...colours, ...coordinates].filter((p) => p.kind > 1);
}

/**
 * Processors read two or four bytes at once. The way RAM is kept here (memory.ts),
 * that only works at addresses that are multiples of two or four. Nearly all games
 * have their arrays like that, but the GameCube doesn't ask for it.
 *
 * This says what the faster way needs: two bits for each array, those bits of its
 * address and of the distance of its entries that have to be 0.
 *
 * プロセッサは、2 バイトや 4 バイトを一度に読める。しかしここでの RAM の持ち方
 * （memory.ts）では、アドレスが 2 や 4 の倍数のときにしか使えない。ほとんどの
 * ゲームの配列はそうなっているが、ゲームキューブの決まりではない。
 *
 * この関数は、速い読み方に必要な条件を返す。配列ごとに 2 ビットで、アドレスと
 * 要素の間隔のうち、0 でなければならないビットを示す。
 */
function strictness(format: VertexFormat): number {
  let bits = 0;
  for (const { array, type } of inArrays(format)) {
    if (array === 2 || array === 3) continue; // colours are read byte by byte anyway / 色はいつもバイト単位で読む
    bits |= (type >= 4 ? 3 : type >= 2 ? 1 : 0) << (2 * array);
  }
  return bits;
}

/** What the two functions below need to read parts of the vertex at `from`.
 *  下の 2 つの関数が、`from` にある頂点の各部分を読むために使う。 */
function reader(mem: GameCubeMemory): Record<"byte" | "number", (from: number, p: Part, n: number) => number> {
  const { u8, u32 } = mem;
  const view = new DataView(mem.memory.buffer);
  /** Byte number `n` of a part, wherever it is.
   *  ある部分の `n` 番目のバイト。置かれている場所は問わない。 */
  const byte = (from: number, p: Part, n: number): number => {
    const at = from + p.at;
    if (p.kind === 1) return u8[at + n];
    const index = p.kind === 2 ? u8[at] : view.getUint16(at);
    // In RAM, a byte is at its address ^ 3 (see memory.ts).
    // RAM の中では、バイトは「アドレス ^ 3」の位置にある（memory.ts を参照）。
    const [base, step] = [u32[(ARRAYS >> 2) + 2 * p.array], u32[(ARRAYS >> 2) + 2 * p.array + 1]];
    return u8[(RAM + ((base + index * step) & RAM_MASK) + p.offset + n) ^ 3];
  };
  /** Number `n` of a part, before the point is moved. 0 if it isn't there.
   *  ある部分の `n` 番目の数。小数点の位置を合わせる前の値で、存在しなければ 0。 */
  const number = (from: number, p: Part, n: number): number => {
    if (!p.kind || n >= p.count) return 0;
    const bytes = NUMBER[p.type];
    let v = 0;
    for (let k = 0; k < bytes; k++) v = (v << 8) | byte(from, p, n * bytes + k);
    switch (p.type) {
      case 0: case 2: return v;
      case 1: return (v << 24) >> 24;
      case 3: return (v << 16) >> 16;
    }
    return new Float32Array(new Int32Array([v]).buffer)[0];
  };
  return { byte, number };
}
/** What a number has to be multiplied by for its point.
 *  小数点の位置を合わせるために、数に掛ける値。 */
const pointOf = (p: Part): number => (p.type < 4 ? 2 ** -p.shift : 1);

/** `count` vertices of `size` bytes at `from`, both in the memory's own
 *  addresses. `matrix`: number of the matrix for those that don't say;
 *  `find`: get the number of the matrix at a row of matrix memory.
 *  `from` にある `size` バイトの頂点を `count` 個処理する。`from` と `to` は、
 *  どちらも WebAssembly のメモリでのアドレス。`matrix`: 自分で行列を指定しない
 *  頂点が使う行列の番号。`find`: 行列メモリのある行から始まる行列の番号を返す
 *  関数。 */
export function decodeSlowly(
  mem: GameCubeMemory, format: VertexFormat, from: number, to: number, count: number, size: number, matrix: number,
  find: (row: number) => number,
): void {
  const { position, normal, colours, coordinates } = layout(format);
  const { u8, u32, f32 } = mem;
  const { byte, number } = reader(mem);
  const out16 = new Int16Array(mem.memory.buffer);
  for (let i = 0; i < count; i++, from += size, to += VERTEX_BYTES) {
    const w = to >> 2;
    for (let k = 0; k < 3; k++) f32[w + k] = number(from, position, k) * pointOf(position);
    // Normals have no setting for the point: s8 has 6 bits behind it, s16 14. All
    // become the latter. The fourth is always 0; it fills up the word.
    // 法線には小数部のビット数の設定がない。s8 では 6 ビット、s16 では 14
    // ビットと決まっていて、すべて 14 ビットの方にそろえる。4 つ目は常に 0 で、
    // ワードを埋めるためにある。
    for (let k = 0; k < 4; k++) {
      const v = number(from, normal, k);
      out16[2 * w + 6 + k] = normal.type === 1 ? v * 256 : normal.type === 3 ? v : normal.type >= 4 ? whole(Math.fround(v * 16383)) : 0;
    }
    colours.forEach((p, k) => {
      let v = 0;
      if (p.kind) for (let n = 0; n < COLOUR[p.type]; n++) v = (v << 8) | byte(from, p, n);
      u32[w + 5 + k] = p.kind ? colour(p.type, v) : 0xffffffff;
    });
    const row = format.parts & 1 ? u8[from] & 63 : -1;
    u32[w + 7] = row < 0 ? matrix : mem.i32[(SLOTS >> 2) + row] < 0 ? find(row) : mem.i32[(SLOTS >> 2) + row];
    for (let k = 0; k < 2; k++) for (let n = 0; n < 2; n++) f32[w + 8 + 2 * k + n] = number(from, coordinates[k], n) * pointOf(coordinates[k]);
  }
}

/** The same for the second table (EXTRA_WORDS). / 2 つ目の表（EXTRA_WORDS）について、同じことをする。 */
export function decodeExtrasSlowly(
  mem: GameCubeMemory, format: VertexFormat, from: number, to: number, count: number, size: number, find: (row: number) => number,
): void {
  const { coordinates, tangents } = layout(format);
  const { u8, u16, f32, i32 } = mem;
  const { number } = reader(mem);
  for (let i = 0; i < count; i++, from += size, to += EXTRA_BYTES) {
    const w = to >> 2;
    for (let k = 2; k < 8; k++) for (let n = 0; n < 2; n++) f32[w + 2 * k - 4 + n] = number(from, coordinates[k], n) * pointOf(coordinates[k]);
    // Numbers of matrices are at the beginning of the vertex: first the one for the
    // position, then those for texture coordinates; each only if its bit is set.
    // 行列の番号は頂点の先頭にある。最初が位置用、続いてテクスチャ座標用。それぞれ
    // ビットが立っているときだけ存在する。
    let at = from + (format.parts & 1);
    for (let k = 0; k < 8; k++) {
      let matrix = i32[(DEFAULTS >> 2) + k];
      if ((format.parts >> (k + 1)) & 1) {
        const row = u8[at++] & 63;
        matrix = i32[(SLOTS >> 2) + row] < 0 ? find(row) : i32[(SLOTS >> 2) + row];
      }
      u16[2 * w + 24 + k] = matrix; // only the lower half, not the colours / 下位の半分だけ。色の番号は入れない
    }
    for (let k = 0; k < 2; k++) for (let n = 0; n < 3; n++) f32[w + 16 + 3 * k + n] = number(from, tangents[k], n) * pointOf(tangents[k]);
    f32[w + 22] = f32[w + 23] = 0;
  }
}

/** As WebAssembly does it: what is too large becomes the largest there is.
 *  WebAssembly と同じ変換: 大きすぎる値は、表せる最大の値になる。 */
const whole = (v: number): number => (v >= 2 ** 31 ? 0x7fffffff : v < -(2 ** 31) ? -(2 ** 31) : Math.trunc(v) || 0);

/** From one of the formats for colours to 8 bits each, red lowest.
 *  色の各形式から、8 ビットずつの形にする。赤が最下位。 */
function colour(type: number, v: number): number {
  const four = (shift: number): number => ((v >> shift) & 15) * 17;
  const five = (shift: number): number => { const x = (v >> shift) & 31; return (x << 3) | (x >> 2); };
  const six = (shift: number): number => { const x = (v >> shift) & 63; return (x << 2) | (x >> 4); };
  const pack = (r: number, g: number, b: number, a: number): number => (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
  switch (type) {
    case 0: return pack(five(11), six(5), five(0), 255);
    case 1: return pack((v >> 16) & 255, (v >> 8) & 255, v & 255, 255);
    case 2: return pack(v >>> 24, (v >> 16) & 255, (v >> 8) & 255, 255);
    case 3: return pack(four(12), four(8), four(4), four(0));
    case 4: return pack(six(18), six(12), six(6), six(0));
    default: return pack(v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255);
  }
}

/** (from, to, count, matrix), like the parameters of decodeSlowly().
 *  (from, to, count, matrix)。decodeSlowly()の引数と同じ。 */
export type Decoder = (from: number, to: number, count: number, matrix: number) => void;

// Numbers of these parameters, which are the first local variables.
// これらの引数の番号。引数は最初のローカル変数になる。
const FROM = 0;
const TO = 1;
const COUNT = 2;
const MATRIX = 3;

/** What both loops below begin with: a new function, and pieces of code that read
 *  parts of a vertex. `careful`: arrays may be at any address, see strictness().
 *  下の 2 つのループに共通の部分。新しい関数と、頂点の各部分を読むためのコードの
 *  断片。`careful`: 配列はどのアドレスにあってもよい（strictness()を参照）。 */
function writer(format: VertexFormat, careful: boolean) {
  const f = new Code([I32, I32, I32, I32], []);
  const x = f.local(I32); // for something in between / 途中の値を置く
  const p = f.local(I32); // where in RAM the current part is / 現在の部分が RAM のどこにあるか

  // Addresses of arrays stay the same for the whole loop: get them once.
  // 配列のアドレスはループの間ずっと変わらないので、最初に一度だけ読む。
  const arrays = new Map<number, { base: number; step: number }>();
  for (const { array: i } of inArrays(format)) {
    const array = { base: f.local(I32), step: f.local(I32) };
    f.i32(0).mem(Mem.i32_load, ARRAYS + 8 * i).set(array.base);
    f.i32(0).mem(Mem.i32_load, ARRAYS + 8 * i + 4).set(array.step);
    arrays.set(i, array);
  }

  /** 16 bits at FROM + at. There, the high byte is first: exchange them. (The
   *  0 beside the instruction says that the address may be an odd one.)
   *  FROM + at にある 16 ビットの値。そこでは上位のバイトが先に来るので、
   *  入れ替える。（命令の隣の 0 は、アドレスが奇数でもよいことを示す。） */
  const half = (at: number): void => {
    f.get(FROM).mem([Mem.i32_load16_u[0], 0], at).tee(x).i32(8).op(Op.i32_shl).i32(0xff00).op(Op.i32_and);
    f.get(x).i32(8).op(Op.i32_shr_u).op(Op.i32_or);
  };
  /** All four bytes the other way around: turn by 8 for two of them, and by
   *  24 for the others.
   *  4 バイトの並びをすべて逆にする。2 つのバイトは 8 ビットの回転で、残りの 2
   *  つは 24 ビットの回転で正しい位置に来る。 */
  const word = (at: number): void => {
    f.get(FROM).mem([Mem.i32_load[0], 0], at).tee(x).i32(8).op(Op.i32_rotl).i32(0x00ff00ff).op(Op.i32_and);
    f.get(x).i32(24).op(Op.i32_rotl).i32(0xff00ff00).op(Op.i32_and).op(Op.i32_or);
  };
  /** Set `p` to where the part is in RAM.
   *  この部分が RAM のどこにあるかを `p` に入れる。 */
  const find = (part: Part): void => {
    const { base, step } = arrays.get(part.array)!;
    if (part.kind === 2) f.get(FROM).mem(Mem.i32_load8_u, part.at);
    else half(part.at);
    f.get(step).op(Op.i32_mul).get(base).op(Op.i32_add).i32(RAM_MASK).op(Op.i32_and);
    if (part.offset) f.i32(part.offset).op(Op.i32_add);
    f.set(p);
  };
  /** Push number `n` of a part: bits of a float, or a whole number. RAM is in
   *  the order of this computer, word by word, see memory.ts: a byte is at
   *  its address ^ 3, a half at ^ 2.
   *  ある部分の `n` 番目の数をスタックに積む。float のビット列、または整数。RAM
   *  はこのコンピュータのバイト順で、ワード単位に保存されている（memory.ts を
   *  参照）。そのため、バイトは「アドレス ^ 3」、ハーフワードは「アドレス ^ 2」
   *  の位置にある。 */
  const push = (part: Part, n: number): void => {
    const bytes = NUMBER[part.type];
    const at = part.at + n * bytes;
    const ram = (flip: number): void => {
      f.get(p);
      if (n) f.i32(n * bytes).op(Op.i32_add);
      if (flip) f.i32(flip).op(Op.i32_xor);
    };
    const direct = part.kind === 1;
    if (careful && !direct && bytes > 1) {
      // Byte by byte, the first one becomes the highest.
      // 1 バイトずつ。最初のバイトが最上位になる。
      for (let k = 0; k < bytes; k++) {
        f.get(p).i32(n * bytes + k).op(Op.i32_add).i32(3).op(Op.i32_xor);
        f.mem(k === 0 && part.type === 3 ? Mem.i32_load8_s : Mem.i32_load8_u, RAM);
        if (k < bytes - 1) f.i32(8 * (bytes - 1 - k)).op(Op.i32_shl);
        if (k) f.op(Op.i32_or);
      }
    } else if (part.type >= 4) {
      if (direct) word(at);
      else {
        ram(0);
        f.mem(Mem.i32_load, RAM);
      }
    } else if (part.type >= 2) {
      if (direct) {
        half(at);
        if (part.type === 3) f.i32(16).op(Op.i32_shl).i32(16).op(Op.i32_shr_s);
      } else {
        ram(2);
        f.mem(part.type === 3 ? Mem.i32_load16_s : Mem.i32_load16_u, RAM);
      }
    } else {
      const load = part.type === 1 ? Mem.i32_load8_s : Mem.i32_load8_u;
      if (direct) f.get(FROM).mem(load, at);
      else {
        ram(3);
        f.mem(load, RAM);
      }
    }
  };
  /** Numbers to floats at TO + to, and zeros up to `want`.
   *  数を float にして TO + to から書き込み、`want` 個になるまで 0 で埋める。 */
  const numbers = (part: Part, want: number, to: number): void => {
    if (part.kind > 1) find(part);
    for (let n = 0; n < want; n++) {
      f.get(TO);
      if (!part.kind || n >= part.count) f.i32(0).mem(Mem.i32_store, to + 4 * n);
      else {
        push(part, n);
        if (part.type >= 4) f.mem(Mem.i32_store, to + 4 * n);
        else {
          f.op(Op.f32_convert_i32_s);
          if (part.shift) f.float(2 ** -part.shift).op(Op.f32_mul);
          f.mem(Mem.f32_store, to + 4 * n);
        }
      }
    }
  };
  /** Push the number of the matrix that the byte at FROM + at stands for. Its place
   *  in the table is looked up; if there is none yet, which is rare, TypeScript puts
   *  it there.
   *  FROM + at のバイトが示す行列の番号をスタックに積む。表のどこにあるかを調べ
   *  る。まだ表にないことはまれで、そのときは TypeScript の側で追加する。 */
  const matrix = (at: number): void => {
    f.get(FROM).mem(Mem.i32_load8_u, at).i32(63).op(Op.i32_and).tee(p).i32(2).op(Op.i32_shl).mem(Mem.i32_load, SLOTS).tee(x);
    f.i32(0).op(Op.i32_lt_s).if_(I32);
    f.get(p).call(0).else_().get(x).end();
  };
  return { f, x, p, find, push, numbers, matrix };
}

/**
 * The loop for one format. It has the same steps as decodeSlowly(), in the same
 * order, but every `if` about the format is one in TypeScript, here: it decides
 * which instructions are written, and isn't in the result.
 *
 * WebAssembly is a stack machine: `f.get(a).get(b).op(Op.i32_add)` puts a and b
 * on the stack, and the addition replaces them by the sum. A store takes the
 * address first and then the value, which is why so many lines begin with
 * f.get(TO), long before the value is there.
 *
 * 1 つのフォーマットのためのループ。手順も順番も decodeSlowly()と同じだが、
 * フォーマットを調べる `if` はすべて、ここにある TypeScript の `if` になって
 * いる。どの命令を書き出すかを決めるだけで、生成されたコードには残らない。
 *
 * WebAssembly はスタックマシンである。`f.get(a).get(b).op(Op.i32_add)` は、a と
 * b をスタックに積み、加算命令がその 2 つを和に置き換える。ストア命令は、先に
 * アドレス、次に値を受け取る。多くの行が f.get(TO)で始まるのはそのためで、値が
 * できるのはずっと後になる。
 */
function compile(format: VertexFormat, size: number, careful: boolean): Code {
  const { position, normal, colours, coordinates } = layout(format);
  const { f, x, p, find, push, numbers, matrix } = writer(format, careful);

  const loop = f.loop();
  numbers(position, 3, 0);

  if (normal.kind > 1) find(normal);
  for (let n = 0; n < 3; n++) {
    f.get(TO);
    if (!normal.kind || (normal.type !== 1 && normal.type < 3)) f.i32(0);
    else {
      push(normal, n);
      if (normal.type === 1) f.i32(8).op(Op.i32_shl);
      else if (normal.type >= 4) f.op(Op.f32_reinterpret_i32).float(16383).op(Op.f32_mul).truncToI32(false);
    }
    // The last one with zeros after it: a store of 32 bits.
    // 最後の 1 つは、後ろに 0 を付けて 32 ビットのストアで書く。
    if (n < 2) f.mem(Mem.i32_store16, 12 + 2 * n);
    else f.i32(0xffff).op(Op.i32_and).mem(Mem.i32_store, 16);
  }

  colours.forEach((part, k) => {
    if (part.kind > 1) find(part);
    f.get(TO);
    if (part.kind) {
      const bytes = COLOUR[part.type];
      const byte = (n: number): void => {
        if (part.kind === 1) f.get(FROM).mem(Mem.i32_load8_u, part.at + n);
        else {
          f.get(p);
          if (n) f.i32(n).op(Op.i32_add);
          f.i32(3).op(Op.i32_xor).mem(Mem.i32_load8_u, RAM);
        }
      };
      if (part.type === 5 || part.type === 1 || part.type === 2 || part.type > 5) { // already bytes, in the right order
                                                                                    // バイト単位で順番も正しい
        for (let n = 0; n < 3; n++) {
          byte(n);
          if (n) f.i32(8 * n).op(Op.i32_shl).op(Op.i32_or);
        }
        if (part.type >= 5) {
          byte(3);
          f.i32(24).op(Op.i32_shl);
        } else f.i32(0xff000000);
        f.op(Op.i32_or);
      } else {
        // Colours of 4 to 6 bits per part: all bytes into x, then one part after
        // the other out of it.
        // 1 成分が 4〜6 ビットの色。すべてのバイトを x に入れ、そこから成分を
        // 順番に取り出す。
        byte(0);
        for (let n = 1; n < bytes; n++) {
          f.i32(8).op(Op.i32_shl);
          byte(n);
          f.op(Op.i32_or);
        }
        f.set(x);
        // [where it is, how many bits] for red, green, blue, alpha
        // 赤、緑、青、アルファの順に [位置, ビット数]
        const fields = part.type === 0 ? [[11, 5], [5, 6], [0, 5]] : part.type === 3 ? [[12, 4], [8, 4], [4, 4], [0, 4]] : [[18, 6], [12, 6], [6, 6], [0, 6]];
        fields.forEach(([shift, bits], n) => {
          // To 8 bits: the bits, and behind them the first of them again.
          // 8 ビットに広げる。元のビットを並べ、その後ろに先頭のビットを
          // もう一度付ける。
          const field = (move: number): void => {
            f.get(x);
            if (shift) f.i32(shift).op(Op.i32_shr_u);
            f.i32((1 << bits) - 1).op(Op.i32_and).i32(Math.abs(move)).op(move > 0 ? Op.i32_shl : Op.i32_shr_u);
          };
          field(8 - bits);
          if (bits === 4) f.get(x).i32(shift).op(Op.i32_shr_u).i32(15).op(Op.i32_and);
          else field(bits === 5 ? -2 : -4);
          f.op(Op.i32_or);
          if (n) f.i32(8 * n).op(Op.i32_shl).op(Op.i32_or);
        });
        if (fields.length === 3) f.i32(0xff000000).op(Op.i32_or);
      }
    } else f.i32(-1); // white / 白
    f.mem(Mem.i32_store, 20 + 4 * k);
  });

  f.get(TO);
  if (format.parts & 1) matrix(0);
  else f.get(MATRIX);
  f.mem(Mem.i32_store, 28);

  for (let k = 0; k < 2; k++) numbers(coordinates[k], 2, 32 + 8 * k);

  next(f, loop, size, VERTEX_BYTES);
  return f;
}

/** The loop for the second table, with the steps of decodeExtrasSlowly().
 *  2 つ目の表のためのループ。手順は decodeExtrasSlowly()と同じ。 */
function compileExtras(format: VertexFormat, size: number, careful: boolean): Code {
  const { tangents, coordinates } = layout(format);
  const { f, numbers, matrix } = writer(format, careful);
  const loop = f.loop();
  for (let k = 2; k < 8; k++) numbers(coordinates[k], 2, 8 * k - 16);
  let at = format.parts & 1;
  for (let k = 0; k < 8; k++) {
    f.get(TO);
    if ((format.parts >> (k + 1)) & 1) matrix(at++);
    else f.i32(0).mem(Mem.i32_load, DEFAULTS + 4 * k);
    f.mem(Mem.i32_store16, 48 + 2 * k);
  }
  tangents.forEach((part, k) => numbers(part, 3, 64 + 12 * k));
  for (const to of [88, 92]) f.get(TO).i32(0).mem(Mem.i32_store, to);
  next(f, loop, size, EXTRA_BYTES);
  return f;
}

/** On to the next vertex, and back to the top if there is one.
 *  次の頂点へ進み、残っていれば先頭に戻る。 */
function next(f: Code, loop: ReturnType<Code["loop"]>, size: number, bytes: number): void {
  f.get(FROM).i32(size).op(Op.i32_add).set(FROM);
  f.get(TO).i32(bytes).op(Op.i32_add).set(TO);
  f.get(COUNT).i32(1).op(Op.i32_sub).tee(COUNT).brIf(loop).end();
}

/** Commands from RAM into the order in which the GameCube sees them: (from,
 *  to, bytes). In RAM, the four bytes of each word are the other way around.
 *  This is a vector instruction's work: it loads 16 bytes at a time, and
 *  "shuffle" puts them into the order of its list. `bytes` is a multiple of 32.
 *  コマンドを RAM から、ゲームキューブから見た順番に直してコピーする: (from,
 *  to, bytes)。RAM では、各ワードの 4 バイトが逆の順に並んでいる。これは
 *  ベクトル命令に向いた仕事で、一度に 16 バイトを読み、"shuffle"が指定した
 *  リストの順に並べ替える。`bytes` は 32 の倍数。 */
function copier(): Code {
  const f = new Code([I32, I32, I32], []);
  const loop = f.loop();
  f.get(1).get(0).vmem(Simd.v128_load, 2, RAM).get(0).vmem(Simd.v128_load, 2, RAM);
  f.shuffle([3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12]).vmem(Simd.v128_store, 2, 0);
  f.get(0).i32(16).op(Op.i32_add).set(0).get(1).i32(16).op(Op.i32_add).set(1);
  f.get(2).i32(16).op(Op.i32_sub).tee(2).i32(0).op(Op.i32_gt_s).brIf(loop).end();
  return f;
}

/** copier() as something that can be called. / copier()を、呼び出せる関数にする。 */
export function makeCopier(mem: GameCubeMemory): (from: number, to: number, bytes: number) => void {
  const bytes = buildModule([], { copy: copier() }, mem);
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { memory: mem.memory } }).exports.copy as never;
}

/** The generated code for one format: for the vertices, and for the second table. Both
 *  need to be `careful` if one of the bits in `strict` is set, see strictness().
 *  1 つのフォーマットのために生成したコード。頂点用と、2 つ目の表用。`strict` の
 *  ビットのどれかが立っているときは、どちらも `careful` にする（strictness()を
 *  参照）。 */
export interface FormatDecoders {
  strict: number;
  first(careful: boolean): Decoder;
  extras(careful: boolean): Decoder;
}

/** A generated decoder for each format. `find` is called for a matrix that isn't
 *  in the picture's table yet. It's the only thing that the generated code can't
 *  do itself.
 *  フォーマットごとに生成したデコーダ。`find` は、行列がまだこの画像の表にない
 *  ときに呼ばれる。生成されたコードが自分でできないのは、これだけ。 */
export class Decoders {
  private readonly known = new Map<string, FormatDecoders>();
  private static readonly IMPORTS: readonly ImportedFunc[] = [{ name: "find", params: [I32], results: [I32] }];

  constructor(private readonly mem: GameCubeMemory, private readonly find: (row: number) => number) {}

  /** `size`: bytes per vertex in this format, see Parser.vertexSize().
   *  `size`: このフォーマットの頂点 1 つのバイト数。Parser.vertexSize()を参照。 */
  get(format: VertexFormat, size: number): FormatDecoders {
    const { parts, textures, a, b, c } = format;
    const name = `${parts},${textures},${a},${b},${c}`;
    let decoders = this.known.get(name);
    if (!decoders) {
      // Only what is asked for is made, and most formats need one of the four.
      // 作るのは、実際に必要になったものだけ。ほとんどのフォーマットでは、4 つの
      // うち 1 つしか要らない。
      const made: (Decoder | undefined)[] = [];
      const one = (i: number): Decoder => (made[i] ??= this.make((i & 2 ? compileExtras : compile)(format, size, (i & 1) !== 0)));
      decoders = { strict: strictness(format), first: (careful) => one(careful ? 1 : 0), extras: (careful) => one(careful ? 3 : 2) };
      this.known.set(name, decoders);
    }
    return decoders;
  }
  private make(code: Code): Decoder {
    const bytes = buildModule(Decoders.IMPORTS, { decode: code }, this.mem);
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { memory: this.mem.memory, find: this.find } });
    return exports.decode as Decoder;
  }
}
