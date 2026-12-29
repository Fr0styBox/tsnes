/**
 * From commands to a PICTURE: everything that is needed to draw one, in a few
 * big arrays, without any connection to the machine. It can be sent to
 * another worker, which only has to walk through it (web/gamecube/
 * renderer.ts).
 *
 * parser.ts calls cp(), xf() and bp() here when a register changes, and
 * primitive() for vertices. Nothing much happens with the registers until
 * vertices come: only then it's clear which settings matter. update() then
 * turns them into a DRAW, one record in a list. The other kinds of records are
 * a COPY of the screen to a texture, and SHOW, the end of the picture.
 *
 * == Joining ==
 *
 * Games draw in many small pieces, each a strip of a few triangles. Telling
 * today's graphics chips about each costs more than drawing it. So as long as
 * nothing that matters has changed, new triangles are added to the ones
 * before. What matters is in a few groups, each with a flag in `changed`:
 * PROGRAM, TRANSFORM and so on. Only what is flagged is looked at again.
 *
 * What changes most are matrices: a figure is made of bones, and each bone
 * has its own. They shouldn't separate what could be joined, so all matrices
 * of a picture go into one long table, and each vertex says which one it
 * uses.
 *
 * The same goes for the constants of the colour stages. Sparks and smoke are
 * squares of two triangles, and each has its own colour. In Melee, when Master
 * Hand explodes, this and leaving out what only seemed to change make 580
 * draws of 1319.
 *
 * == Blocks ==
 *
 * The numbers that a shader program needs besides vertices and textures
 * (WebGL calls that "uniform blocks"): three kinds, as they change at
 * different times. A new one is added only when something in it has changed.
 * How they look to a program is in shader.ts. Its rules for where things are
 * ("std140") say that nearly everything begins at a multiple of four words.
 *
 *   transform   projection, viewport, matrices for texture coordinates
 *   lights      8 lights and the colours of the material
 *   pixels      sizes of textures, fog, what alpha is compared with
 *
 * コマンドから「ピクチャ」（Picture）を作る。画像 1 枚を描くのに必要なもの
 * すべてを、いくつかの大きな配列に入れたもので、マシンの状態とは切り離されて
 * いる。そのまま別のワーカーに送ることができ、受け取った側は順番にたどるだけで
 * 描ける（web/gamecube/renderer.ts）。
 *
 * parser.ts は、レジスタが変わるとここの cp()、xf()、bp()を、頂点が届くと
 * primitive()を呼び出す。レジスタが変わっただけでは、ほとんど何もしない。どの
 * 設定が必要かは、頂点が届いて初めてわかるからだ。そのとき update()が、設定を
 * DRAW という 1 つのレコードにまとめ、リストに加える。レコードにはほかに、画面
 * をテクスチャにコピーする COPY と、画像の終わりを表す SHOW がある。
 *
 * == まとめて描く ==
 *
 * ゲームは、数個の三角形からなるストリップのような、小さな単位でたくさん描画
 * する。今のグラフィックスチップでは、1 つ 1 つを指示する方が、描くことそのもの
 * より時間がかかる。そこで、描画に関わる設定が変わらない限り、新しい三角形は前
 * のものに足していく。関わる設定は PROGRAM、TRANSFORM などのグループに分かれ、
 * それぞれのフラグが `changed` にある。調べ直すのは、フラグの立ったグループ
 * だけ。
 *
 * いちばんよく変わるのは行列。キャラクターには骨組みがあり、骨ごとに行列が
 * ある。そのせいで、まとめられるはずのものが分かれてしまっては困る。そこで、1
 * 画像分の行列をすべて 1 つの長い表に入れ、どれを使うかを頂点ごとに持たせる。
 *
 * 色を作るステージの定数も同じようにする。火花や煙は三角形 2 つの四角形で、1 つ
 * ずつ色が違う。大乱闘スマッシュブラザーズ DX でマスターハンドが爆発する場面
 * では、この方法と、変わったように見えて実際は同じ設定を除くことで、1319 個の
 * DRAW が 580 個に減る。
 *
 * == ブロック ==
 *
 * シェーダーが、頂点とテクスチャのほかに必要とする数値の集まり（WebGL では
 * 「ユニフォームブロック」と呼ぶ）。変わるタイミングが違うので、3 種類に分けて
 * ある。新しいブロックを加えるのは、中身のどれかが変わったときだけ。シェーダー
 * から見た形は shader.ts にある。配置の規則（"std140"）により、ほとんどのものは
 * 4 ワードの倍数の位置から始まる。
 *
 *   transform  投影、ビューポート、テクスチャ座標用の行列
 *   lights     8 つの光源と、マテリアルの色
 *   pixels     テクスチャのサイズ、フォグ（霧）、アルファと比べる値
 */

import { type GameCubeMemory, RAM_MASK } from "../memory";
import type { Drawing, Parser } from "./parser";
import { levelsBytes, paletteSize, textureBytes } from "./texture";
import { ARRAYS, Decoders, MOST_VERTICES, SLOTS, VERTEX_WORDS, VERTICES } from "./vertices";

// ---- what a picture consists of / ピクチャの構成 -------------------------------------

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
 *   depth, blend               the registers 40 and 41, see below
 *   cull                       leave out triangles that show us their back (1),
 *                              their front (2), or both (3)
 *   x, y, width, height        nothing is drawn outside of this ("scissor")
 *   points                     1 if it's points, 0 for triangles
 *   texture                    8 words: which texture for each of the 8 maps, or
 *                              -1 for none
 *   sampler                    8 words: how to read it. The lowest 8 bits are
 *                              those of the register (see findTextures), then
 *                              the lowest and highest level to use, in 16ths
 *
 * DRAW の各ワード:
 *
 *   program                    プログラムの ID。`programs` にあるもの
 *   first, count               インデックスのどの範囲か
 *   transform, lights, pixels  それぞれのブロックの先頭（バイト単位）
 *   depth, blend               レジスタ 40 と 41（後述）
 *   cull                       描かない三角形。裏を向けたもの（1）、表を
 *                              向けたもの（2）、両方（3）
 *   x, y, width, height        この範囲の外には何も描かない（シザー）
 *   points                     点なら 1、三角形なら 0
 *   texture                    8 ワード。8 つのマップがそれぞれどの
 *                              テクスチャか。なければ -1
 *   sampler                    8 ワード。読み方。下位 8 ビットは
 *                              レジスタのビット（findTextures を参照）。
 *                              その上に、使うレベルの最小と最大が 16 分の 1
 *                              単位で続く
 */
export const R = {
  program: 1, first: 2, count: 3, transform: 4, lights: 5, pixels: 6,
  depth: 7, blend: 8, cull: 9, x: 10, y: 11, width: 12, height: 13, points: 14, texture: 16, sampler: 24,
} as const;
/** Words of a COPY from the screen to a texture, and of SHOW, the end. For
 *  `format`, see copy(). `half`: make it half as wide and high. `clear`: clear
 *  this part of the screen afterwards, to `colour` and `depthValue`; and
 *  `depth` and `blend` are registers 40 and 41 again, because their bits "write
 *  depth" and "write colour" count for clearing, too.
 *  COPY（画面からテクスチャへのコピー）と、SHOW（画像の終わり）の各ワード。
 *  `format` については copy()を参照。`half`: 縦横を半分にする。`clear`: コピー
 *  の後、画面のその部分を `colour` と `depthValue` で消去する。`depth` と
 *  `blend` はここでもレジスタ 40 と 41。「深度を書く」「色を書く」のビットが
 *  消去にも効くため、必要になる。 */
export const C = {
  texture: 1, x: 2, y: 3, width: 4, height: 5, format: 6, half: 7, clear: 8, colour: 9, depthValue: 10, depth: 11, blend: 12,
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
  /** Bit 0: no perspective; then the kind of fog (f1). 0: none.
   *  ビット 0: 遠近感なし。その上がフォグの種類（f1）。0: フォグなし。 */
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
export type Buffers = Pick<Picture, "vertices" | "indices" | "matrices" | "colours" | "blocks" | "records">;
export const buffersOf = (p: Buffers): ArrayBuffer[] => [p.vertices, p.indices, p.matrices, p.colours, p.blocks, p.records];

/** The same picture in arrays that are just big enough: a third of the memory,
 *  but they have to be copied.
 *  同じピクチャを、ちょうど収まる大きさの配列に入れたもの。メモリは 3 分の 1 で
 *  済むが、コピーが必要になる。 */
export const trimmed = (p: Picture): Picture => ({
  ...p,
  vertices: p.vertices.slice(0, 4 * VERTEX_WORDS * p.vertexCount),
  indices: p.indices.slice(0, 4 * p.indexCount),
  matrices: p.matrices.slice(0, 4 * MATRIX_FLOATS * p.matrixCount),
  colours: p.colours.slice(0, 4 * COLOUR_WORDS * p.colourCount),
  blocks: p.blocks.slice(0, p.blockBytes),
  records: p.records.slice(0, 4 * RECORD * p.recordCount),
});

// ---- making one / ピクチャを作る -----------------------------------------------------

/** Groups of settings that have changed. STATE is what the graphics chip still
 *  has as switches today: depth, blending, the part of the screen.
 *  変わった設定のグループ。STATE は、今のグラフィックスチップにもスイッチとして
 *  残っているもの: 深度、ブレンド、画面のどの部分に描くか。 */
const PROGRAM = 1;
const TRANSFORM = 2;
const LIGHTS = 4;
const PIXELS = 8;
const TEXTURES = 16;
const STATE = 32;
const ALL = 63;

/**
 * What a write to each BP register changes. The registers, with the names that
 * documents about the GameCube use for them:
 *
 *   00       GEN_MODE     bits 0-3 how many texture coordinates, 4-6 colours,
 *                         10-13 stages - 1, 14-15 culling, 16-18 indirect stages
 *   20, 21   SU_SCIS      corners of the part of the screen to draw to
 *   22       SU_LPSIZE    width of lines and points, in 6ths of a pixel
 *   28-2f    RAS1_TREF    two stages each: which texture (bits 0-2), with which
 *                         coordinate (3-5), whether at all (6), which light (7-9)
 *   30-3f    SU_SSIZE,    width and height - 1 that texture coordinates count in
 *            SU_TSIZE
 *   40       PE_ZMODE     bit 0 compare depths, 1-3 how, 4 write them
 *   41       PE_CMODE0    bit 0 blend, 1 logic operation, 3 write colour, 4 write
 *                         alpha, 5-7 and 8-10 factors, 11 subtract, 12-15 which
 *                         logic operation
 *   42       PE_CMODE1    constant alpha
 *   43       PE_CONTROL   bits 0-2 format of the screen, 6 compare depths early
 *   49-52                 copies of the screen, see copy()
 *   59                    where the corner of the screen is
 *   64, 65                load a palette, see loadPalette()
 *   80-bb    TX_...       textures, see findTextures()
 *   c0-df    TEV_..._ENV  for each stage one for colour and one for alpha
 *   e0-e7    TEV_REGISTER their constants, see constant()
 *   ee-f2    TEV_FOG_...  fog
 *   f3       TEV_ALPHAFUNC  bits 0-7 and 8-15 what alpha is compared with, 16-18
 *                         and 19-21 how, 22-23 and, or, different, the same
 *   f4, f5   TEV_Z_ENV    depth from a texture
 *   f6-fd    TEV_KSEL     which constants stages use, and orders of colours
 *
 * 各 BP レジスタへの書き込みが何を変えるか。ゲームキューブの資料で使われている
 * 名前と一緒に示す。
 *
 *   00      GEN_MODE       ビット 0-3 テクスチャ座標の数、4-6 色の数、
 *                          10-13 ステージ数 - 1、14-15 カリング、
 *                          16-18 間接ステージの数
 *   20, 21  SU_SCIS        画面のうち、描く部分の角
 *   22      SU_LPSIZE      線の幅と点の大きさ。6 分の 1 ピクセル単位
 *   28-2f   RAS1_TREF      2 ステージずつ。どのテクスチャか（ビット 0-2）、
 *                          どの座標か（3-5）、そもそも読むか（6）、
 *                          どの光か（7-9）
 *   30-3f   SU_SSIZE,      テクスチャ座標の基準になる幅 - 1 と高さ - 1
 *           SU_TSIZE
 *   40      PE_ZMODE       ビット 0 深度を比べる、1-3 比べ方、4 深度を書く
 *   41      PE_CMODE0      ビット 0 ブレンド、1 論理演算、3 色を書く、
 *                          4 アルファを書く、5-7 と 8-10 係数、11 引き算、
 *                          12-15 どの論理演算か
 *   42      PE_CMODE1      固定のアルファ
 *   43      PE_CONTROL     ビット 0-2 画面の形式、6 深度を先に比べる
 *   49-52                  画面のコピー。copy() を参照
 *   59                     画面の角の位置
 *   64, 65                 パレットの読み込み。loadPalette() を参照
 *   80-bb   TX_...         テクスチャ。findTextures() を参照
 *   c0-df   TEV_..._ENV    ステージごとに、色用とアルファ用が 1 つずつ
 *   e0-e7   TEV_REGISTER   ステージの定数。constant() を参照
 *   ee-f2   TEV_FOG_...    フォグ
 *   f3      TEV_ALPHAFUNC  ビット 0-7 と 8-15 アルファと比べる値、
 *                          16-18 と 19-21 比べ方、22-23 AND、OR、
 *                          結果が違う、結果が同じ
 *   f4, f5  TEV_Z_ENV      テクスチャから取る深度
 *   f6-fd   TEV_KSEL       ステージが使う定数と、色の成分の並べ方
 */
const BP_CHANGES = new Uint8Array(256);
const mark = (from: number, to: number, groups: number): void => void BP_CHANGES.fill(groups, from, to + 1);
mark(0x00, 0x00, PROGRAM | STATE | TRANSFORM); // how many of everything, culling / 各要素の数、カリング
mark(0x20, 0x21, STATE); //                       the part of the screen to draw to / 画面のうち、描く部分
mark(0x22, 0x22, TRANSFORM); //                   size of points / 点の大きさ
mark(0x28, 0x2f, PROGRAM | TEXTURES | PIXELS); // inputs of the stages / ステージの入力
mark(0x30, 0x3f, PIXELS); //                      sizes of textures / テクスチャのサイズ
mark(0x40, 0x42, STATE); //                       depth, blending / 深度、ブレンド
mark(0x43, 0x43, STATE | PROGRAM); //             what the screen consists of / 画面の形式
mark(0x59, 0x59, STATE | TRANSFORM); //           where its corner is / 画面の角の位置
mark(0x65, 0x65, TEXTURES); //                    a palette was loaded / パレットが読み込まれた
mark(0x80, 0xbb, TEXTURES | PIXELS); //           which textures, and how to read them / テクスチャと読み方
mark(0xc0, 0xdf, PROGRAM); //                     what the stages do / ステージの計算
mark(0xee, 0xf2, PROGRAM | PIXELS); //            fog / フォグ
mark(0xf3, 0xf3, PROGRAM | PIXELS); //            transparent or not / 透明かどうか
mark(0xf4, 0xf4, PIXELS); //                      depth from a texture: what to add / テクスチャの深度に足す値
mark(0xf5, 0xf5, PROGRAM); //                     and whether to / その深度を使うかどうか
mark(0xf6, 0xfd, PROGRAM); //                     constants of the stages / ステージの定数

/** Of the register that says how to read a texture: use more than one level.
 *  テクスチャの読み方を決めるレジスタのビット: 2 つ以上のレベルを使う。 */
const LEVELS = 0x60;

/** A texture that was already handed on, and how to notice that it changed.
 *  すでに渡したテクスチャと、変わったことに気づくための情報。 */
interface Known {
  id: number;
  hash: number;
  /** The picture in which it was last looked at. / 最後に調べたのがどの画像のときか。 */
  picture: number;
}
/** One that the graphics chip made from its screen.
 *  グラフィックスチップが自分の画面から作ったテクスチャ。 */
interface Copied extends Known {
  width: number;
  height: number;
  bytes: number;
}

export class PictureMaker implements Drawing {
  /** Takes a picture when it is complete. / 完成したピクチャを受け取る。 */
  onPicture: (p: Picture) => void = () => {};
  /** Things that a game asked for and that aren't drawn, or not right.
   *  ゲームが要求したが、描かれないもの、または正しく描かれないもの。 */
  readonly missing = new Set<string>();

  /** The registers and matrices of XF as floats.
   *  XF のレジスタと行列を float として見たもの。 */
  private readonly xff: Float32Array;
  private readonly decoders: Decoders;
  private changed = ALL;
  /** Number of this picture. / この画像の番号。 */
  private n = 0;

  private vertices!: Float32Array;
  private vertexCount = 0;
  private indices!: Uint32Array;
  private indexCount = 0;
  private matrices!: Float32Array;
  private matrixCount = 0;
  private colours!: Int32Array;
  private colourCount = 0;
  /** The same memory twice, as blocks have floats and whole numbers.
   *  ブロックには float と整数の両方が入るので、同じメモリを 2 通りに見る。 */
  private blocks!: Float32Array;
  private blockBits!: Int32Array;
  private blockBytes = 0;
  private records!: Int32Array;
  private recordCount = 0;
  private programs: Picture["programs"] = [];
  private textures: TextureData[] = [];
  private gone: number[] = [];
  /** Where the current DRAW is in `records`, or -1.
   *  今の DRAW が `records` のどこにあるか。なければ -1。 */
  private current = -1;

  /** Arrays of earlier pictures that came back after drawing. They are used
   *  again: making new ones of several MB for each picture would be slow.
   *  前の画像の配列で、描画が終わって戻ってきたもの。これを使い回す。数 MB の
   *  配列を画像ごとに新しく作ると遅くなるため。 */
  readonly spare: Buffers[] = [];

  constructor(private readonly mem: GameCubeMemory, private readonly parser: Parser) {
    this.xff = new Float32Array(parser.xf.buffer);
    this.slots = mem.i32.subarray(SLOTS >> 2, (SLOTS >> 2) + 64);
    this.decoders = new Decoders(mem, (row) => this.addMatrix(row));
    for (let i = 0; i < 6; i++) this.array(i);
    this.begin();
  }

  /** Start a new picture. Sizes are for a busy one, and grow if needed.
   *  新しい画像を始める。サイズは描くものが多い画像に合わせてあり、足りなければ
   *  大きくする。 */
  private begin(): void {
    const b = this.spare.pop() ?? {
      vertices: new ArrayBuffer(100_000 * 4 * VERTEX_WORDS), indices: new ArrayBuffer(1 << 20),
      matrices: new ArrayBuffer(3000 * 4 * MATRIX_FLOATS), colours: new ArrayBuffer(1000 * 4 * COLOUR_WORDS), blocks: new ArrayBuffer(1 << 20), records: new ArrayBuffer(2000 * 4 * RECORD),
    };
    this.vertices = new Float32Array(b.vertices);
    this.indices = new Uint32Array(b.indices);
    this.matrices = new Float32Array(b.matrices);
    this.colours = new Int32Array(b.colours);
    this.setBlocks(b.blocks);
    this.records = new Int32Array(b.records);
    this.vertexCount = this.indexCount = this.matrixCount = this.colourCount = this.blockBytes = this.recordCount = 0;
    [this.programs, this.textures, this.gone] = [[], [], []];
    this.slots.fill(-1);
    this.changed = ALL;
    this.recoloured = true;
    this.current = -1;
    this.latest.fill(-1);
    this.n++;
  }
  private setBlocks(b: ArrayBuffer): void {
    this.blocks = new Float32Array(b);
    this.blockBits = new Int32Array(b);
  }

  // ---- what changes / 何が変わるか ---------------------------------------------------

  /** Registers a0 to a5: address of an array for a part of the vertices (position,
   *  normal, two colours, two texture coordinates), b0 to b5: bytes from one
   *  entry to the next. All others are read when they are needed.
   *  レジスタ a0〜a5: 頂点の各部分（位置、法線、2 つの色、2 つのテクスチャ
   *  座標）の配列のアドレス。b0〜b5: 要素の間隔（バイト数）。ほかのレジスタは、
   *  必要になったときに読む。 */
  cp(reg: number): void {
    if (reg >= 0xa0 && reg < 0xc0 && (reg & 15) < 6) this.array(reg & 15);
  }
  /** Tell the generated code where an array of vertex parts is.
   *  頂点の各部分の配列がどこにあるかを、生成されたコードに伝える。 */
  private array(i: number): void {
    const { cp } = this.parser;
    this.mem.u32[(ARRAYS >> 2) + 2 * i] = cp[0xa0 + i] & RAM_MASK;
    this.mem.u32[(ARRAYS >> 2) + 2 * i + 1] = cp[0xb0 + i] & 0xff;
  }

  /**
   * XF: memory and registers of the unit that transforms vertices.
   *
   *   000-0ff     matrices for positions and texture coordinates, 64 rows of 4
   *   400-45f     for normals, 32 rows of 3
   *   500-5ff     for the second step of texture coordinates, 64 rows of 4
   *   600-67f     8 lights with 16 words each, see lightBlock()
   *   1009        how many colours to calculate
   *   100a-100d   colours of the surroundings (2) and of the material (2)
   *   100e-1011   how to calculate them: 2 for colour, 2 for alpha
   *   1012        whether texture coordinates have a second step
   *   1018, 1019  numbers of matrices, 6 bits each: the one for positions, then
   *               those of the 8 texture coordinates
   *   101a-101f   viewport: from the projection to pixels
   *   1020-1026   projection
   *   103f        how many texture coordinates
   *   1040-1047   how each is made; 1050-1057, the same for the second step
   *
   * Games write here all the time, mostly matrices. A new one doesn't have to
   * begin a new draw. It's enough to forget where the old one is in the
   * picture's table, in `slots`, and the next vertex that wants it adds it.
   *
   * XF: 頂点を変換するユニットの、メモリとレジスタ。
   *
   *   000-0ff     位置とテクスチャ座標用の行列。1 行 4 個で 64 行
   *   400-45f     法線用。1 行 3 個で 32 行
   *   500-5ff     テクスチャ座標の 2 段階目用。1 行 4 個で 64 行
   *   600-67f     8 つの光源、16 ワードずつ。lightBlock() を参照
   *   1009        計算する色の数
   *   100a-100d   環境光の色（2 つ）とマテリアルの色（2 つ）
   *   100e-1011   その計算方法。色用が 2 つ、アルファ用が 2 つ
   *   1012        テクスチャ座標に 2 段階目があるか
   *   1018, 1019  行列の番号、6 ビットずつ。最初が位置用、続いて
   *               8 つのテクスチャ座標用
   *   101a-101f   ビューポート。投影の結果をピクセルにする
   *   1020-1026   投影
   *   103f        テクスチャ座標の数
   *   1040-1047   それぞれの作り方。1050-1057 は 2 段階目の作り方
   *
   * ゲームは絶えずここに書き込む。ほとんどは行列だが、行列が新しくなっても、
   * DRAW を新しく始める必要はない。画像の表で前の行列がどこにあったかを `slots`
   * から消すだけでよく、次にその行列を使う頂点が来たときに表へ追加される。
   */
  xf(from: number, count: number): void {
    const end = from + count;
    if (from < 0x100) {
      // Matrices for positions and textures. One is 3 rows of 4, and may
      // start at any row, so one that begins 2 rows before is changed as well.
      // Those for textures are in a block instead of the table (`rows`).
      // 位置用とテクスチャ用の行列。1 つの行列は 1 行 4 個で 3 行あり、どの行
      // からでも始められる。そのため、2 行前から始まる行列も変わったことに
      // なる。テクスチャ用の行列は、表ではなくブロックに入る（`rows`）。
      for (let row = Math.max((from >> 2) - 2, 0); row < Math.min((end + 3) >> 2, 64); row++) this.slots[row] = -1;
      for (let row = from >> 2; row < Math.min((end + 3) >> 2, 64); row++) if (this.rows[row]) this.changed |= TRANSFORM;
    } else if (from < 0x500) {
      // Normals. Their 32 rows belong to rows 0 to 31, and to 32 to 63 again.
      // 法線用。この 32 行は、行 0〜31 と行 32〜63 の両方に対応する。
      const row = Math.floor((from - 0x400) / 3);
      for (let i = Math.max(row - 2, 0); i < Math.min((end - 0x400 + 2) / 3, 32); i++) this.slots[i] = this.slots[i + 32] = -1;
    } else if (from < 0x600) this.changed |= TRANSFORM;
    else if (from < 0x1000) this.changed |= LIGHTS;
    else {
      for (let r = from; r < end; r++) {
        if (r >= 0x100a && r <= 0x100d) this.changed |= LIGHTS;
        else if (r === 0x1009 || (r >= 0x100e && r <= 0x1011)) this.changed |= PROGRAM;
        else if (r === 0x1018) this.changed |= this.rowsMoved(0) ? TRANSFORM : 0;
        else if (r === 0x1019) this.changed |= this.rowsMoved(1) ? TRANSFORM : 0;
        else if (r === 0x1012 || (r >= 0x103f && r < 0x1058)) this.changed |= PROGRAM | TRANSFORM;
        else if (r >= 0x101a && r <= 0x1026) this.changed |= TRANSFORM;
      }
    }
  }
  /** Registers that say which matrices textures use, when last looked at.
   *  テクスチャがどの行列を使うかを示すレジスタの、前回調べたときの値。 */
  private readonly rowsSeen = new Uint32Array(2);
  /** Would textures use other matrices now? Games also write these registers to
   *  choose the matrix for positions, which changes nothing here.
   *  テクスチャが使う行列は変わったか。ゲームは位置用の行列を選ぶためにもこの
   *  レジスタに書き込むが、それならここでは何も変わらない。 */
  private rowsMoved(i: number): boolean { // the lowest 6 bits of the first are for positions
                                          // 1 つ目の下位 6 ビットは位置用
    return ((this.rowsSeen[i] ^ this.parser.xf[0x1018 + i]) & (i ? 0xffffff : 0x3fffffc0)) !== 0;
  }

  /** BP: everything after XF. Some registers do something at once.
   *  BP: XF より後のすべて。書き込むとすぐに何かをするレジスタもある。 */
  bp(reg: number, before: number): void {
    const v = this.parser.bp[reg];
    if (reg === 0x52) this.copy(v);
    else if (reg === 0x65) this.loadPalette(v);
    else if (reg >= 0xe0 && reg < 0xe8) this.constant(reg - 0xe0, v);
    else if (v !== before) this.changed |= BP_CHANGES[reg];
  }

  /**
   * Constants of the colour stages. The same registers set two kinds: 11
   * bits with sign to start from, and 8 bits that never change. Each kind has
   * four colours, and a colour has two registers: e0 has red in bits 0-10 and
   * alpha in bits 12-22, e1 blue and green in the same places. Bit 23 says which
   * kind is meant. Here, there are four words per colour.
   *
   * 色を作るステージの定数。同じレジスタで 2 種類を設定する。計算を始めるときの
   * 値になる符号付き 11 ビットのものと、計算中に変わらない 8 ビットのもの。
   * どちらの種類にも色が 4 つあり、1 つの色にレジスタが 2 つある。e0 は、ビット
   * 0-10 が赤、ビット 12-22 がアルファ。e1 は、同じ位置に青と緑が入る。どちらの
   * 種類かはビット 23 で示す。ここでは、1 つの色を 4 ワードで持つ。
   */
  private readonly start = new Int32Array(16);
  private readonly constants = new Int32Array(16);
  private constant(reg: number, v: number): void {
    const at = (reg >> 1) * 4;
    const [low, high] = [v & 0x7ff, (v >> 12) & 0x7ff];
    const [i, j] = reg & 1 ? [2, 1] : [0, 3]; // blue and green, or red and alpha / 青と緑、または赤とアルファ
    const to = v & 0x800000 ? this.constants : this.start;
    const [a, b] = v & 0x800000 ? [low & 255, high & 255] : [(low << 21) >> 21, (high << 21) >> 21];
    if (to[at + i] === a && to[at + j] === b) return;
    to[at + i] = a;
    to[at + j] = b;
    this.recoloured = true;
  }
  /** They aren't in the table yet. / まだ表に入れていない。 */
  private recoloured = true;

  /** Put them there, and let all vertices from now on use them: the upper 16
   *  bits of what `slots` say.
   *  定数を表に入れ、これから先の頂点がすべてそれを使うようにする。使う色の番号
   *  は、`slots` の値の上位 16 ビット。 */
  private addColours(): void {
    this.recoloured = false;
    let at = this.colourCount * COLOUR_WORDS;
    if (at + COLOUR_WORDS > this.colours.length) {
      const bigger = new Int32Array(this.colours.length * 2);
      bigger.set(this.colours);
      this.colours = bigger;
    }
    const { colours, start, constants: c, slots } = this;
    colours.set(start, at);
    // Those with 8 bits: a whole colour in one word.
    // 8 ビットの種類は、1 つの色を 1 ワードにまとめる。
    for (let i = 0; i < 4; i++) colours[at + 16 + i] = c[4 * i] | (c[4 * i + 1] << 8) | (c[4 * i + 2] << 16) | (c[4 * i + 3] << 24);
    // Many games set a colour and take it back.
    // 色を設定した後、元に戻すゲームが多い。
    let same = at > 0;
    for (let i = 0; i < COLOUR_WORDS && same; i++) same = colours[at + i] === colours[at - COLOUR_WORDS + i];
    if (same) return;
    if (this.colourCount > 0x7fff) {
      this.missing.add("too many colours");
      return;
    }
    const n = this.colourCount++;
    for (let i = 0; i < slots.length; i++) if (slots[i] >= 0) slots[i] = (slots[i] & 0xffff) | (n << 16);
  }

  // ---- a new DRAW / 新しい DRAW ------------------------------------------------------

  /** Room for a record. Returns its first word.
   *  レコード 1 つ分の場所を取り、最初のワードの位置を返す。 */
  private newRecord(op: number): number {
    if ((this.recordCount + 1) * RECORD > this.records.length) {
      const bigger = new Int32Array(2 * this.records.length);
      bigger.set(this.records);
      this.records = bigger;
    }
    const at = this.recordCount++ * RECORD;
    this.records[at] = op;
    return at;
  }

  /**
   * Something has changed, and vertices are coming: begin a new DRAW. It starts
   * as a copy of the last one, and then gets what is flagged in `changed`. If it
   * turns out to be the same as the last one after all, that one goes on.
   *
   * 設定が変わり、これから頂点が来るので、新しい DRAW を始める。最初は直前の
   * DRAW のコピーで、そこに `changed` でフラグの立ったものを反映する。結局直前
   * の DRAW と同じだったときは、直前のものを続けて使う。
   */
  private update(): void {
    const { changed } = this;
    const { bp } = this.parser;
    const last = this.current;
    const at = this.newRecord(DRAW);
    const r = this.records; // may be a new array / 新しい配列になっているかもしれない
    if (last >= 0) r.copyWithin(at + 1, last + 1, last + RECORD);
    else r.set(this.kept, at + 1);
    r[at + R.first] = this.indexCount;
    r[at + R.count] = 0;
    if (changed & PROGRAM) r[at + R.program] = this.program();
    if (changed & TRANSFORM) r[at + R.transform] = this.unlessSame(0, this.transformBlock());
    if (changed & LIGHTS) r[at + R.lights] = this.unlessSame(1, this.lightBlock());
    if (changed & (TEXTURES | PROGRAM)) this.findTextures(r, at);
    if (changed & (PIXELS | TEXTURES)) r[at + R.pixels] = this.unlessSame(2, this.pixelBlock());
    if (changed & STATE) {
      r[at + R.depth] = bp[0x40];
      r[at + R.blend] = this.blending();
      if (bp[0x42] & 0x100) this.missing.add("constant alpha");
      // 3 is the operation that only copies, as if there were none.
      // 3 はコピーするだけの演算で、論理演算をしないのと同じ。
      if (bp[0x41] & 2 && ((bp[0x41] >> 12) & 15) !== 3) this.missing.add("logic operations");
      r[at + R.cull] = (bp[0] >> 14) & 3;
      r[at + R.points] = this.points ? 1 : 0;
      // Coordinates on the screen have 342 added, so that they are never
      // negative. Register 59 says how much, in halves: 10 bits for each
      // direction. Registers 20 and 21 have the first and the last pixel, each
      // with the vertical one in the lower bits.
      // 画面上の座標は、負にならないように 342 が足してある。いくつ足すかは、
      // レジスタ 59 に半分の値で入っている。各方向 10 ビット。レジスタ 20 と 21
      // には最初と最後のピクセルがあり、どちらも下位のビットが縦の座標になる。
      const [left, top] = [2 * (bp[0x59] & 0x3ff), 2 * ((bp[0x59] >> 10) & 0x3ff)];
      const [x, y] = [((bp[0x20] >> 12) & 0x7ff) - left, (bp[0x20] & 0x7ff) - top];
      r[at + R.x] = x;
      r[at + R.y] = y;
      r[at + R.width] = ((bp[0x21] >> 12) & 0x7ff) - left - x + 1;
      r[at + R.height] = (bp[0x21] & 0x7ff) - top - y + 1;
    }
    this.changed = 0;
    this.current = at;
    if (last < 0) return;
    // Perhaps in the end, nothing is different.
    // 調べ終わってみると、何も違わないこともある。
    for (let i = 1; i < RECORD; i++) if (i !== R.first && i !== R.count && r[at + i] !== r[last + i]) return;
    this.recordCount--;
    this.current = last;
  }

  /** The last block of each kind: where it begins.
   *  種類ごとの、最後のブロックの先頭。 */
  private readonly latest = new Int32Array(3); // -1: none in this picture / -1: この画像にはまだない
  /** Keep a new block only if it isn't the same as the last of its kind.
   *  同じ種類の最後のブロックと違うときだけ、新しいブロックを残す。 */
  private unlessSame(kind: number, block: number): number {
    const { blockBits: b, latest } = this;
    const before = latest[kind];
    latest[kind] = block;
    if (before < 0) return block;
    const words = (this.blockBytes - block) >> 2;
    for (let i = 0; i < words; i++) if (b[(block >> 2) + i] !== b[(before >> 2) + i]) return block;
    this.blockBytes = block;
    return (latest[kind] = before);
  }
  /**
   * How to blend, from register 41. Bits 8-10 say what the new colour is
   * multiplied by, and bits 5-7 the same for the old one; then both are added:
   *
   *   0   0      2   the other colour     4   new alpha        6   old alpha
   *   1   1      3   1 minus that         5   1 minus that     7   1 minus that
   *
   * The usual transparency is 4 for the new colour and 5 for the old one. 6 and 7
   * are about the alpha that the screen has there. But it has alpha only in one
   * of its formats (register 43, bits 0-2):
   *
   *   0   red, green, blue with 8 bits each        1   6 bits each, and alpha
   *   2   5, 6 and 5 bits, for smooth edges        3   nothing but depth
   *
   * All others behave as if it were 1 everywhere. We always have alpha, with
   * whatever was written there, and so have to avoid it.
   *
   * ブレンドの方法。レジスタ 41 から決まる。ビット 8-10 は新しい色に何を掛ける
   * か、ビット 5-7 はすでにある色に何を掛けるかを示し、その 2 つを足す:
   *
   *   0  0  2  もう一方の色        4  新しいアルファ      6  すでにあるアルファ
   *   1  1  3  1 から上の値を引く  5  1 から上の値を引く  7  1 から上の値を引く
   *
   * 普通の半透明は、新しい色が 4、すでにある色が 5。6 と 7 は、画面のその場所に
   * あるアルファを使う。ただし、画面がアルファを持つのは、次の形式（レジスタ 43
   * のビット 0-2）のうち 1 つだけ:
   *
   *   0  赤、緑、青が 8 ビットずつ
   *   1  赤、緑、青、アルファが 6 ビットずつ
   *   2  5、6、5 ビット。輪郭をなめらかにする用
   *   3  深度だけ
   *
   * ほかの形式では、アルファがどこでも 1 であるかのように動作する。この
   * エミュレーターの画面には常にアルファがあり、書き込まれた値がそのまま残る
   * ので、それを使わないようにする必要がある。
   */
  private blending(): number {
    const { bp } = this.parser;
    let blend = bp[0x41];
    if ((bp[0x43] & 7) === 1) return blend;
    for (const shift of [5, 8]) {
      const factor = (blend >> shift) & 7;
      if (factor >= 6) blend = (blend & ~(7 << shift)) | ((7 - factor) << shift); // 1 or 0 / 1 か 0
    }
    return blend;
  }

  /** Words of the last DRAW before something else came in between.
   *  間に別のものが入る前の、最後の DRAW の内容。 */
  private readonly kept = new Int32Array(RECORD - 1);
  /** A record of another kind follows. Triangles after it can't be added to the
   *  ones before it.
   *  次に別の種類のレコードが来る。その後の三角形を、前の三角形に足すことはでき
   *  ない。 */
  private interrupt(): void {
    if (this.current >= 0) this.kept.set(this.records.subarray(this.current + 1, this.current + RECORD));
    this.current = -1;
    this.changed |= STATE; // so that there is a new one / 新しい DRAW が作られるように
  }

  /** Programs by a check number of their settings, and the settings, to be
   *  sure.
   *  設定のチェック用の数から引けるプログラム。確認のため、設定そのものも持つ。 */
  private readonly known = new Map<number, { id: number; settings: Int32Array }[]>();
  private programCount = 0;
  private readonly settings = new Int32Array(128);

  /**
   * The id of the program for the current settings. All that matters for it is
   * collected in `settings`, as numbers, in the order of ProgramKey. Bits that
   * mean nothing at the moment are left out or made 0, or the same program would
   * be made twice. This happens hundreds of times per picture, so looking it up
   * must be quick: with a check number (a "hash") of all the settings.
   *
   * 今の設定に合うプログラムの ID を返す。プログラムを決めるものをすべて、
   * ProgramKey の順番で、数値として `settings` に集める。その時点で意味のない
   * ビットは、省くか 0 にする。そうしないと、同じプログラムを 2 回作ることに
   * なる。1 画像に何百回も呼ばれるので、すばやく探せなければならない。そのため
   * に、設定全体から計算したチェック用の数（ハッシュ）を使う。
   */
  private program(): number {
    const { bp, xf } = this.parser;
    const s = this.settings;
    const stages = ((bp[0] >> 10) & 15) + 1;
    const channels = Math.min(xf[0x1009], 2);
    const coordinates = Math.min(bp[0] & 15, 8);
    let n = 0;
    s[n++] = channels | (coordinates << 4) | (stages << 8);
    for (let i = 0; i < 4; i++) s[n++] = (i & 1) < channels ? xf[0x100e + i] & 0x7fff : 0;
    for (let i = 0; i < coordinates; i++) s[n++] = xf[0x1040 + i] & 0x3ffff;
    for (let i = 0; i < coordinates; i++) s[n++] = xf[0x1012] & 1 ? (xf[0x1050 + i] >> 8) & 1 : -1;
    // Registers 28 and f6 have two stages each, the second one higher up.
    // レジスタ 28 や f6 には 2 ステージ分が入っていて、2 つ目は上位のビットに
    // ある。
    for (let i = 0; i < stages; i++) {
      s[n++] = bp[0xc0 + 2 * i];
      s[n++] = bp[0xc1 + 2 * i];
      s[n++] = (bp[0x28 + (i >> 1)] >> (i & 1 ? 12 : 0)) & 0x3ff;
      s[n++] = (bp[0xf6 + (i >> 1)] >> (i & 1 ? 14 : 4)) & 0x3ff;
    }
    for (let i = 0; i < 8; i++) s[n++] = bp[0xf6 + i] & 15;
    s[n++] = bp[0xf3] >> 16;
    const fog = (bp[0xf1] >> 20) & 15;
    s[n++] = fog >> 1 ? fog : 0;
    // Bit 6 of register 43: compare depths before there is a texture. Then its
    // depth comes too late, and changes nothing (except the fog, which isn't
    // implemented).
    // レジスタ 43 のビット 6: テクスチャを読む前に深度を比べる。その場合、
    // テクスチャの深度は間に合わず、何も変えない（フォグには影響するが、実装し
    // ていない）。
    const depth = bp[0xf5] & 15;
    s[n++] = depth >> 2 && !(bp[0x43] & 64) ? depth : 0;

    // 0x01000193 is a prime number from FNV, a common hash. It spreads each bit
    // over many others.
    // 0x01000193 は、よく使われるハッシュ FNV の素数。1 つのビットの影響を、
    // ほかの多くのビットに広げる。
    let hash = n;
    for (let i = 0; i < n; i++) hash = Math.imul(hash ^ s[i], 0x01000193) ^ (hash >>> 15);
    let same = this.known.get(hash);
    if (!same) this.known.set(hash, (same = []));
    next: for (const { id, settings } of same) {
      for (let i = 0; i < n; i++) if (settings[i] !== s[i]) continue next;
      return id;
    }

    // A new one. In a form that is easier to read:
    // 新しいプログラム。読みやすい形にして渡す。
    const settings = s.slice(0, n);
    const id = this.programCount++;
    same.push({ id, settings });
    let at = 1;
    const take = (count: number): number[] => Array.from(settings.subarray(at, (at += count)));
    const key: ProgramKey = {
      channels, control: take(4), coordinates: take(coordinates), second: take(coordinates), stages: take(4 * stages),
      swaps: take(8), alphaTest: settings[at], fog: settings[at + 1],
    };
    if (settings[at + 2]) key.depth = settings[at + 2];
    this.programs.push({ id, key });
    if ((bp[0] >> 16) & 7) this.missing.add("indirect textures");
    return id;
  }

  // ---- blocks / ブロック -------------------------------------------------------------

  /** Room for a block. Returns its first byte.
   *  ブロック 1 つ分の場所を取り、先頭のバイト位置を返す。 */
  private newBlock(bytes: number): number {
    const at = this.blockBytes;
    this.blockBytes = at + Math.ceil(bytes / BLOCK) * BLOCK;
    if (this.blockBytes > this.blocks.byteLength) {
      const bigger = new Float32Array(this.blocks.length * 2);
      bigger.set(this.blocks);
      this.setBlocks(bigger.buffer);
    }
    return at;
  }

  /** Rows of matrix memory that hold matrices for texture coordinates: if they
   *  change, a new block is needed.
   *  行列メモリのうち、テクスチャ座標用の行列がある行。ここが変わると、新しい
   *  ブロックが必要になる。 */
  private readonly rows = new Uint8Array(64);
  /** If a vertex brings the number of its first texture matrix, this is it.
   *  頂点が 1 つ目のテクスチャ行列の番号を持ってくる場合の、その番号。 */
  private ownRow = -1;

  /**
   * Block "Transform" in shader.ts. 16 words, then for each texture coordinate a
   * matrix of 3 rows for the first step and one for the second.
   *
   * The projection isn't a matrix here, but only the six numbers of it that are
   * ever anything else than 0 or 1. The viewport has, for each direction, a size
   * and where the middle is: a projected point is multiplied by one, and the
   * other is added. For the depth, both are in units of the farthest depth that
   * 24 bits can express.
   *
   * shader.ts のブロック"Transform"。16 ワードの後、テクスチャ座標ごとに、1
   * 段階目用の 3 行の行列と、2 段階目用の 3 行の行列が続く。
   *
   * ここでは投影を行列の形にせず、0 や 1 以外になりうる 6 つの数だけを持つ。
   * ビューポートには、方向ごとに大きさと中心の位置がある。投影した点に前者を
   * 掛け、後者を足す。深度では、どちらも、24 ビットで表せる最も遠い深度を単位に
   * する。
   */
  private transformBlock(): number {
    const { xf, bp } = this.parser;
    const { xff } = this;
    const count = Math.max(bp[0] & 15, 1);
    const byte = this.newBlock(64 + 96 * count);
    const f = this.blocks;
    let at = byte >> 2;
    f.set(xff.subarray(0x1020, 0x1026), at);
    f[at + 6] = xf[0x1026] & 1; //                 1: without perspective / 1: 遠近感なし
    f[at + 7] = ((bp[0x22] >> 8) & 255) / 6; // size of points / 点の大きさ
    f[at + 8] = xff[0x101a];
    f[at + 9] = xff[0x101b];
    f[at + 10] = xff[0x101d] - 2 * (bp[0x59] & 0x3ff);
    f[at + 11] = xff[0x101e] - 2 * ((bp[0x59] >> 10) & 0x3ff);
    f[at + 12] = xff[0x101c] / 0xffffff;
    f[at + 13] = xff[0x101f] / 0xffffff;
    at += 16;
    this.rows.fill(0);
    this.rowsSeen[0] = xf[0x1018];
    this.rowsSeen[1] = xf[0x1019];
    for (let i = 0; i < (bp[0] & 15); i++, at += 24) {
      // Four numbers of matrices in the first register, after that for positions,
      // and four in the second. A "number" is the row where the matrix begins.
      // 行列の番号は、1 つ目のレジスタの、位置用の番号の後に 4 つ、2 つ目の
      // レジスタに 4 つある。「番号」は、行列が始まる行のこと。
      let row = i < 4 ? (xf[0x1018] >> (6 * i + 6)) & 63 : (xf[0x1019] >> (6 * (i - 4))) & 63;
      if (i === 0 && this.ownRow >= 0) row = this.ownRow;
      for (let k = row; k < Math.min(row + 3, 64); k++) this.rows[k] = 1;
      f.set(xff.subarray(4 * row, Math.min(4 * row + 12, 256)), at);
      const second = xf[0x1050 + i] & 63;
      f.set(xff.subarray(0x500 + 4 * second, Math.min(0x500 + 4 * second + 12, 0x600)), at + 12);
    }
    return byte;
  }

  /** Block "Lights". In XF, a light has 16 words: 3 unused, its colour, and four
   *  groups of 3. The numbers for the angle and the distance are those of a
   *  curve: a + b * x + c * x * x (see channel() in shader.ts).
   *  ブロック"Lights"。XF の光源は 16 ワードで、使われない 3 ワード、色、3 つ組
   *  の数値が 4 つ、の順に並ぶ。角度と距離の数値は、曲線 a + b * x + c * x * x
   *  の係数（shader.ts の channel()を参照）。 */
  private lightBlock(): number {
    const { xf } = this.parser;
    const byte = this.newBlock(704);
    let at = byte >> 2;
    const colour = (v: number): void => {
      for (let i = 0; i < 4; i++) this.blocks[at++] = ((v >>> (24 - 8 * i)) & 255) / 255;
    };
    for (let i = 0; i < 4; i++) colour(xf[0x100a + i]); // two of the surroundings, two of the material
                                                        // 環境光が 2 つ、マテリアルが 2 つ
    for (let light = 0x600; light < 0x680; light += 16) {
      colour(xf[light + 3]);
      for (let i = 4; i < 16; i += 3) { // by angle, by distance, position, direction / 角度、距離、位置、方向
        this.blocks.set(this.xff.subarray(light + i, light + i + 3), at);
        at += 4; // the fourth isn't used / 4 つ目は使わない
      }
    }
    return byte;
  }

  /**
   * Block "Pixels": 32 words.
   *
   *   0, 1    what alpha is compared with
   *   2, 3    what to add to the level of each texture, 8 bits each
   *   4-19    per texture: what to multiply its coordinates with
   *   20-22   colour of the fog
   *   24-27   and its numbers, see the end of pixelShader()
   *   28      what to add to the depth from a texture
   *
   * ブロック"Pixels": 32 ワード。
   *
   *   0, 1   アルファと比べる値
   *   2, 3   各テクスチャのレベルに足す値。8 ビットずつ
   *   4-19   テクスチャごとに、座標に掛ける値
   *   20-22  フォグの色
   *   24-27  フォグの数値。pixelShader() の最後を参照
   *   28     テクスチャから取る深度に足す値
   */
  private pixelBlock(): number {
    const { bp } = this.parser;
    const byte = this.newBlock(128);
    const at = byte >> 2;
    const [f, bits] = [this.blocks, this.blockBits];
    bits.fill(0, at, at + BLOCK / 4);
    bits[at] = bp[0xf3] & 255;
    bits[at + 1] = (bp[0xf3] >> 8) & 255;
    // Texture coordinates count in texels of a size of their own, which is
    // usually, but not always, that of the texture. For WebGL, 1 is the whole
    // texture, so what remains is one size divided by the other.
    // テクスチャ座標は、それ専用のサイズのテクセルを単位にしている。普通は
    // テクスチャのサイズと同じだが、そうでないこともある。WebGL では 1 が
    // テクスチャ全体なので、一方のサイズをもう一方で割った値を掛ければよい。
    const stages = ((bp[0] >> 10) & 15) + 1;
    for (let i = 0; i < stages; i++) {
      const order = bp[0x28 + (i >> 1)] >> (i & 1 ? 12 : 0);
      if (!(order & 64)) continue;
      const map = order & 7;
      const base = (map < 4 ? 0x80 : 0x9c) + map;
      const size = bp[base + 8];
      const coordinate = 0x30 + 2 * ((order >> 3) & 7);
      f[at + 4 + 2 * map] = ((bp[coordinate] & 0xffff) + 1) / ((size & 0x3ff) + 1);
      f[at + 5 + 2 * map] = ((bp[coordinate + 1] & 0xffff) + 1) / (((size >> 10) & 0x3ff) + 1);
      // Which level to use, plus this many, in 32nds and signed: to have it
      // sharper or softer. 8 bits for each map.
      // 使うレベルに足す値。32 分の 1 単位の符号付き。絵をくっきりさせたり、
      // ぼかしたりする。マップごとに 8 ビット。
      if (bp[base] & LEVELS) bits[at + 2 + (map >> 2)] |= ((bp[base] >> 9) & 255) << (8 * (map & 3));
    }
    const fog = bp[0xf2];
    f[at + 20] = ((fog >> 16) & 255) / 255;
    f[at + 21] = ((fog >> 8) & 255) / 255;
    f[at + 22] = (fog & 255) / 255;
    // Floats of 20 bits: sign, 8 for the exponent, 11.
    // 20 ビットの float: 符号、指数 8 ビット、仮数 11 ビット。
    f[at + 24] = shortFloat(bp[0xee]);
    f[at + 25] = bp[0xef] / 0xffffff;
    f[at + 26] = shortFloat(bp[0xf1]);
    f[at + 27] = 2 ** -(bp[0xf0] & 31);
    bits[at + 28] = bp[0xf4]; // 24 bits / 24 ビット
    return byte;
  }

  // ---- textures / テクスチャ ---------------------------------------------------------

  /** Palettes are loaded into the graphics chip's own memory first. It has 1 MB
   *  for textures (TMEM), and palettes are in the upper half. The rest is a cache
   *  for textures, which we don't need.
   *  パレットは、まずグラフィックスチップ自身のメモリに読み込まれる。テクスチャ
   *  用に 1 MB（TMEM）あり、パレットはその上位半分に入る。残りはテクスチャの
   *  キャッシュで、ここでは必要ない。 */
  private readonly paletteMemory = new Uint16Array(0x40000);
  /** Check numbers of what was loaded, by place.
   *  読み込んだ内容のチェック用の数。場所ごとに持つ。 */
  private readonly paletteHashes = new Int32Array(0x400);
  /** Textures from RAM, by address, format, size and palette.
   *  RAM にあるテクスチャ。アドレス、形式、サイズ、パレットで引く。 */
  private readonly found = new Map<string, Known>();
  /** By address: pictures that the graphics chip put there itself.
   *  アドレスで引く。グラフィックスチップが自分でそこに置いた画像。 */
  private readonly copies = new Map<number, Copied>();
  private nextId = 0;

  /** Register 65: load one. Bits 0-9 say where to, in units of 256 colours, bits
   *  10-20 how much, in units of 16. Where from is in register 64.
   *  レジスタ 65: パレットを読み込む。ビット 0-9 は読み込み先で、256 色単位。
   *  ビット 10-20 は量で、16 色単位。読み込み元はレジスタ 64 にある。 */
  private loadPalette(v: number): void {
    const to = v & 0x3ff;
    const from = this.parser.bp[0x64] << 5;
    const count = ((v >> 10) & 0x7ff) * 16;
    let hash = 0;
    for (let i = 0; i < count; i += 2) {
      const word = this.mem.readPhysical(from + 2 * i);
      this.paletteMemory[(to << 8) + i] = word >>> 16;
      this.paletteMemory[(to << 8) + i + 1] = word;
      hash = Math.imul(hash ^ word, 0x01000193) ^ (word >>> 15);
    }
    if (hash === this.paletteHashes[to]) return;
    this.paletteHashes[to] = hash;
    this.changed |= TEXTURES;
  }

  /** Has it changed? Looks at 64 words, evenly spread: reading every texture
   *  in full for every picture would take too long.
   *  変わったかどうか。均等に散らした 64 ワードを調べる。画像のたびに、すべての
   *  テクスチャを全部読んでいては時間がかかりすぎる。 */
  private hash(at: number, bytes: number): number {
    const step = Math.max(bytes >> 8, 1) * 4;
    let hash = bytes;
    for (let i = 0; i < bytes; i += step) hash = Math.imul(hash ^ this.mem.readPhysical(at + i), 0x01000193) ^ (hash >>> 15);
    return hash;
  }

  /**
   * The first register of each map says how to read its texture:
   *
   *   bits 0-1, 2-3   beyond the edges: stay at the edge, repeat, or mirror
   *   bit 4           smooth if it's enlarged
   *   bits 5-6        levels: use only the first, the nearest, or mix two
   *   bit 7           smooth if it's made smaller
   *   bits 9-16       added to the level (see pixelBlock)
   *
   * The second one has the lowest and the highest level, 8 bits each. There are
   * seven registers for each map, with those of maps 0 to 3 next to each other:
   *
   *   maps 0-3   4-7
   *   80         a0    TX_SETMODE0    how to read it, as above
   *   84         a4    TX_SETMODE1    levels
   *   88         a8    TX_SETIMAGE0   width and height - 1, 10 bits each, format
   *   94         b4    TX_SETIMAGE3   address in RAM, divided by 32
   *   98         b8    TX_SETTLUT     palette: where it is (10 bits), its format
   *
   * The others (8c, 90) say where in the chip's memory it's cached.
   *
   * 各マップの最初のレジスタは、テクスチャの読み方を決める:
   *
   *   ビット 0-1, 2-3  端の外側: 端の色を続ける、繰り返す、反転して繰り返す
   *   ビット 4         拡大するときに滑らかにする
   *   ビット 5-6       レベル: 最初の 1 つだけ、最も近いもの、2 つを混ぜる
   *   ビット 7         縮小するときに滑らかにする
   *   ビット 9-16      レベルに足す値（pixelBlock を参照）
   *
   * 2 つ目のレジスタには、レベルの最小と最大が 8 ビットずつ入っている。レジスタ
   * は各マップに 7 つあり、マップ 0〜3 のものは隣り合って並ぶ:
   *
   *   マップ 0-3  4-7
   *   80          a0  TX_SETMODE0   読み方。上の表のとおり
   *   84          a4  TX_SETMODE1   レベル
   *   88          a8  TX_SETIMAGE0  幅 - 1 と高さ - 1（10 ビットずつ）、形式
   *   94          b4  TX_SETIMAGE3  RAM のアドレスを 32 で割ったもの
   *   98          b8  TX_SETTLUT    パレット: 場所（10 ビット）とその形式
   *
   * 残りの 2 つ（8c、90）は、チップのメモリのどこにキャッシュするかを決める。
   */
  private findTextures(r: Int32Array, at: number): void {
    const { bp } = this.parser;
    r.fill(-1, at + R.texture, at + R.texture + 8);
    r.fill(0, at + R.sampler, at + R.sampler + 8);
    const stages = ((bp[0] >> 10) & 15) + 1;
    for (let i = 0; i < stages; i++) {
      const order = bp[0x28 + (i >> 1)] >> (i & 1 ? 12 : 0);
      if (!(order & 64)) continue;
      const map = order & 7;
      if (r[at + R.texture + map] >= 0) continue;
      const base = (map < 4 ? 0x80 : 0x9c) + map;
      const highest = bp[base] & LEVELS ? (bp[base + 4] >> 8) & 255 : 0;
      r[at + R.texture + map] = this.texture(bp[base + 8], bp[base + 0x14], bp[base + 0x18], highest);
      r[at + R.sampler + map] = (bp[base] & 0xff) | (highest && (bp[base + 4] & 0xffff) << 8);
    }
  }

  /**
   * The id of a texture, from its registers. Three cases: it's a copy of the
   * screen; it's known and hasn't changed; or it has to be sent. The first two
   * need a check of what is in RAM, but only once per picture.
   *
   * レジスタから、テクスチャの ID を求める。画面のコピーであるか、すでに知って
   * いて変わっていないか、送る必要があるかの 3 通り。初めの 2 つでは RAM の内容
   * を確かめる必要があるが、1 画像に 1 回だけで済む。
   */
  private texture(size: number, where: number, palette: number, highest: number): number {
    const at = (where << 5) & RAM_MASK;
    const [width, height, format] = [(size & 0x3ff) + 1, ((size >> 10) & 0x3ff) + 1, (size >> 20) & 15];
    const copy = this.copies.get(at);
    if (copy) {
      if (copy.picture === this.n) return copy.id;
      copy.picture = this.n;
      if (this.hash(at, copy.bytes) === copy.hash) return copy.id;
      this.copies.delete(at); // the processor has written something else there
                              // プロセッサが、そこに別のものを書いた
      this.gone.push(copy.id);
    }
    const colours = paletteSize(format);
    const start = palette & 0x3ff;
    // `highest` is in 16ths. Below 1 x 1, there is nothing.
    // `highest` は 16 分の 1 単位。1 x 1 より小さいものはない。
    const levels = 1 + Math.min(Math.ceil(highest / 16), 31 - Math.clz32(Math.max(width, height)));
    const name = colours ? `${size},${where},${levels},${palette},${this.paletteHashes[start]}` : `${size},${where},${levels}`;
    const known = this.found.get(name);
    if (known?.picture === this.n) return known.id;
    const bytes = levelsBytes(format, width, height, levels);
    const hash = this.hash(at, bytes);
    if (known) {
      known.picture = this.n;
      if (known.hash === hash) return known.id;
      this.gone.push(known.id);
    }
    const id = this.nextId++;
    this.found.set(name, { id, hash, picture: this.n });
    this.textures.push({
      id, width, height, levels, format, bytes: this.mem.load(at, bytes) as Uint8Array<ArrayBuffer>,
      palette: colours ? this.paletteMemory.slice(start << 8, (start << 8) + colours) : null, paletteFormat: (palette >> 10) & 3,
    });
    return id;
  }

  /** Forget what hasn't been used for ten seconds.
   *  10 秒間使われなかったものを忘れる。 */
  private sweep(): void {
    for (const [name, t] of this.found) {
      if (this.n - t.picture < 600) continue;
      this.found.delete(name);
      this.gone.push(t.id);
    }
  }

  // ---- copies / コピー ---------------------------------------------------------------

  /**
   * The graphics chip draws into memory of its own (EFB). From there, it copies
   * to RAM: to the picture that the video hardware shows (XFB), or to a
   * texture, for shadows and reflections. Then it may clear what it copied.
   *
   * It can also copy the depth. Both together are a picture of a figure that
   * can be put into a scene later, as often as needed, and stands in it
   * properly: in front of some things and behind others (see `depth` in
   * shader.ts). In Melee's Classic mode, that's how five Marios are shown
   * before the fight against "Team Mario".
   *
   * We don't write textures to RAM, but remember that the graphics chip has
   * them. A game that reads them with the processor doesn't find them there.
   *
   * The registers: 49 the upper left corner, 4a width and height - 1, both with
   * 10 bits for each; 4b where to, divided by 32; 4f and 50 the colour to clear
   * with, 51 the depth. Writing to 52 starts it, and has, in `v`:
   *
   *   bits 3-6   format of the texture, with its highest bit in bit 3
   *   bit 9      half as wide and high
   *   bit 11     clear afterwards
   *   bit 14     it goes to the screen, and isn't a texture
   *   bit 15     brightness instead of colours
   *
   * Formats 0 to 6 are those of texture.ts, with the first four taking red as
   * brightness if bit 15 isn't set. 7 is alpha alone, 8, 9 and 10 red, green or
   * blue alone, 11 red and green, 12 green and blue. The game then uses such a
   * texture with a normal format of the same size, I8 or IA8.
   *
   * グラフィックスチップは、自分の内蔵フレームバッファ（EFB）に描く。そこから
   * RAM にコピーする。コピー先は、映像回路が表示する画像（外部
   * フレームバッファ、XFB）か、影や反射に使うテクスチャ。その後、コピーした部分
   * を消去することもある。
   *
   * 深度もコピーできる。色と深度がそろえば、それはキャラクターを写した 1 枚の絵
   * になり、後から何度でも場面に置ける。前にある物には隠れ、後ろにある物は隠す
   * ので、その場に立っているように正しく見える（shader.ts の `depth` を参照）。
   * スマブラ DX のシンプルモードでは、マリオのチームとの対戦前に、この方法で 5
   * 人のマリオを表示する。
   *
   * このエミュレーターは、テクスチャを RAM に書き込まず、グラフィックスチップが
   * 持っていることだけを覚えておく。そのため、ゲームがプロセッサで読もうとして
   * も、そこにはない。
   *
   * レジスタ: 49 は左上の角、4a は幅 - 1 と高さ - 1 で、どちらも 10 ビット
   * ずつ。4b はコピー先を 32 で割ったもの。4f と 50 は消去に使う色、51 は深度。
   * 52 に書き込むとコピーが始まる。その値 `v` の内容:
   *
   *   ビット 3-6  テクスチャの形式。最上位のビットがビット 3 にある
   *   ビット 9    縦横を半分にする
   *   ビット 11   終わったら消去する
   *   ビット 14   テクスチャではなく、表示用の画像にする
   *   ビット 15   色の代わりに明るさを使う
   *
   * 形式 0〜6 は texture.ts のもの。最初の 4 つは、ビット 15 が 0 なら、赤を明
   * るさとして使う。7 はアルファだけ、8、9、10 は赤、緑、青のどれか 1 つだけ、
   * 11 は赤と緑、12 は緑と青。ゲームはこうしたテクスチャを、同じサイズの普通の
   * 形式である I8 や IA8 として使う。
   */
  private copy(v: number): void {
    const { bp } = this.parser;
    const show = (v & 0x4000) !== 0;
    this.interrupt();
    const [width, height] = [(bp[0x4a] & 0x3ff) + 1, ((bp[0x4a] >> 10) & 0x3ff) + 1];
    let id = -1;
    // Formats are like those of textures, but with more ways to choose which
    // colour goes in. Bit 15: brightness instead of red. To that, we add 32
    // if it's about depth, and 64 if the screen has alpha (see blending()).
    // 形式はテクスチャのものと似ているが、どの色を入れるかの選び方が多い。
    // ビット 15: 赤の代わりに明るさ。ここではさらに、深度なら 32 を、画面に
    // アルファがあれば 64 を足す（blending()を参照）。
    const screen = bp[0x43] & 7;
    const format = ((v >> 4) & 7) | (v & 8) | ((v >> 11) & 16) | (screen === 3 ? 32 : 0) | (screen === 1 ? 64 : 0);
    if (!show) {
      const at = (bp[0x4b] << 5) & RAM_MASK;
      const half = (v >> 9) & 1;
      const [w, h] = [width >> half, height >> half];
      const plain = format & 15;
      // What it takes in RAM, to notice if something else is written there.
      // RAM で占めるはずの大きさ。そこに別のものが書かれたときに気づくため。
      const bytes = textureBytes(plain < 7 ? plain : plain === 11 || plain === 12 ? 3 : 1, w, h);
      const old = this.copies.get(at);
      id = old && old.width === w && old.height === h ? old.id : this.nextId++;
      if (old && old.id !== id) this.gone.push(old.id);
      this.copies.set(at, { id, width: w, height: h, bytes, hash: this.hash(at, bytes), picture: this.n });
    }
    const at = this.newRecord(show ? SHOW : COPY);
    const r = this.records;
    r[at + C.texture] = id;
    r[at + C.x] = bp[0x49] & 0x3ff;
    r[at + C.y] = (bp[0x49] >> 10) & 0x3ff;
    r[at + C.width] = width;
    r[at + C.height] = height;
    r[at + C.format] = format;
    r[at + C.half] = (v >> 9) & 1;
    r[at + C.clear] = (v >> 11) & 1;
    r[at + C.colour] = ((bp[0x4f] & 0xffff) << 16) | (bp[0x50] & 0xffff); // alpha, red, green, blue
                                                                          // アルファ、赤、緑、青
    r[at + C.depthValue] = bp[0x51];
    r[at + C.depth] = bp[0x40];
    r[at + C.blend] = bp[0x41];
    this.changed |= TEXTURES;
    if (show) this.finish();
  }

  /** A copy: vertices are in the machine's memory, where generated code has put
   *  them, and that can't be given away.
   *  コピーを返す。頂点は、生成されたコードがマシンのメモリに置いたもので、その
   *  メモリは手放せない。 */
  private takeVertices(): ArrayBuffer {
    const words = this.vertexCount * VERTEX_WORDS;
    if (words > this.vertices.length) this.vertices = new Float32Array(Math.ceil(words * 1.2));
    this.vertices.set(this.mem.f32.subarray(VERTICES >> 2, (VERTICES >> 2) + words));
    return this.vertices.buffer as ArrayBuffer;
  }

  /** The picture is complete: hand it on. / 画像が完成したので渡す。 */
  private finish(): void {
    if (this.n % 64 === 0) this.sweep();
    this.onPicture({
      vertices: this.takeVertices(), vertexCount: this.vertexCount,
      indices: this.indices.buffer as ArrayBuffer, indexCount: this.indexCount,
      matrices: this.matrices.buffer as ArrayBuffer, matrixCount: this.matrixCount,
      colours: this.colours.buffer as ArrayBuffer, colourCount: this.colourCount,
      blocks: this.blocks.buffer as ArrayBuffer, blockBytes: this.blockBytes,
      records: this.records.buffer as ArrayBuffer, recordCount: this.recordCount,
      programs: this.programs, textures: this.textures, gone: this.gone,
    });
    this.begin();
  }

  // ---- vertices / 頂点 ---------------------------------------------------------------

  /** For each row of matrix memory: where the matrix that starts there is in
   *  the picture's table, or -1. In memory, for the generated code, which
   *  writes it into each vertex. The upper 16 bits are the current colours.
   *  行列メモリの行ごとに、そこから始まる行列が画像の表のどこにあるか。なければ
   *  -1。生成されたコードが各頂点に書き込むので、マシンのメモリに置いてある。
   *  上位 16 ビットは今の色の番号。 */
  private readonly slots: Int32Array;

  /** Put the matrix that starts at `row` into the table. Returns what vertices
   *  have to say to use it: its number, and that of the current colours.
   *  `row` から始まる行列を表に入れる。頂点がその行列を使うために持つべき値を
   *  返す。行列の番号と、今の色の番号を合わせたもの。 */
  private addMatrix(row: number): number {
    const n = this.matrixCount++;
    if (this.matrixCount * MATRIX_FLOATS > this.matrices.length) {
      const bigger = new Float32Array(this.matrices.length * 2);
      bigger.set(this.matrices);
      this.matrices = bigger;
    }
    const { matrices, xff } = this;
    const at = n * MATRIX_FLOATS;
    for (let i = 0; i < 12; i++) matrices[at + i] = xff[(4 * row + i) & 0xff];
    // Normals have their own matrices, 3 x 3, with the same numbers. If a
    // figure is stretched, its normals have to be turned differently.
    // 法線には専用の 3 x 3 の行列があり、番号は共通。キャラクターが引き伸ばされ
    // ているときは、法線の向きを位置とは違う方法で変える必要がある。
    const normal = 0x400 + 3 * (row & 31);
    for (let i = 0; i < 9; i++) matrices[at + 12 + i + Math.floor(i / 3)] = normal + i < 0x460 ? xff[normal + i] : 0;
    if (n > 0xffff) this.missing.add("too many matrices");
    return (this.slots[row] = (n & 0xffff) | ((this.colourCount - 1) << 16));
  }

  /** The last DRAW is of points, not of triangles.
   *  最後の DRAW は、三角形ではなく点。 */
  private points = false;

  /** Vertices: see Drawing in parser.ts. They are added to the current DRAW, or
   *  begin a new one. WebGL has strips and fans as well, but one can't be added
   *  to another. So everything becomes single triangles, by indices: numbers of
   *  vertices, three for each.
   *  頂点。parser.ts の Drawing を参照。今の DRAW に足すか、新しい DRAW を
   *  始める。WebGL にもストリップやファンはあるが、2 つをつなげることはでき
   *  ない。そこで、すべてをばらばらの三角形に直し、インデックスで表す。
   *  インデックスは頂点の番号で、三角形 1 つにつき 3 つ。 */
  primitive(kind: number, format: number, count: number, at: number, size: number): void {
    if (kind === 5 || kind === 6) {
      this.missing.add("lines");
      return;
    }
    if (this.vertexCount + count > MOST_VERTICES) {
      this.missing.add("too many vertices");
      return;
    }
    const { cp, xf } = this.parser;
    const parts = cp[0x50];
    // A texture matrix per vertex. Only the first vertex is asked.
    // 頂点ごとのテクスチャ行列。調べるのは最初の頂点だけ。
    if (parts & 0x1fe || this.ownRow >= 0) {
      const row = parts & 2 ? this.mem.u8[at + (parts & 1)] & 63 : -1;
      if (row !== this.ownRow) this.changed |= TRANSFORM;
      this.ownRow = row;
      if (parts & 0x1fc) this.missing.add("more than one texture matrix per vertex");
    }
    if (cp[0x60] >> 4) this.missing.add("more than two texture coordinates per vertex");
    if (this.points !== (kind === 7)) {
      this.points = !this.points;
      this.changed |= STATE;
    }
    if (this.changed) this.update();
    if (this.recoloured) this.addColours();

    const first = this.vertexCount;
    this.vertexCount += count;
    // All vertices use the same matrix, unless each brings the number of its own.
    // 頂点がそれぞれ行列の番号を持っていなければ、すべて同じ行列を使う。
    const row = xf[0x1018] & 63;
    const matrix = parts & 1 ? 0 : this.slots[row] >= 0 ? this.slots[row] : this.addMatrix(row);
    this.decoder(format, size)(at, VERTICES + 4 * VERTEX_WORDS * first, count, matrix);

    // Triangles.
    // 三角形を作る。
    if (this.indexCount + 3 * count > this.indices.length) {
      const bigger = new Uint32Array(this.indices.length * 2 + 3 * count);
      bigger.set(this.indices);
      this.indices = bigger;
    }
    const { indices } = this;
    let n = this.indexCount;
    const end = first + count;
    switch (kind) {
      case 0: case 1: // quadrangles / 四角形
        for (let i = first; i + 3 < end; i += 4, n += 6) {
          indices[n] = indices[n + 3] = i;
          indices[n + 1] = i + 1;
          indices[n + 2] = indices[n + 4] = i + 2;
          indices[n + 5] = i + 3;
        }
        break;
      case 2:
        for (let i = first, whole = end - (count % 3); i < whole; i++) indices[n++] = i;
        break;
      case 3: // a strip: each vertex makes one with the two before
              // ストリップ: 各頂点が、前の 2 つと三角形を作る
        // Every second one would show its back, so two of its vertices are
        // exchanged.
        // そのままでは 1 つおきに裏を向くので、2 つの頂点を入れ替える。
        for (let i = first; i + 2 < end; i++, n += 3) {
          const odd = (i - first) & 1;
          indices[n] = i + odd;
          indices[n + 1] = i + 1 - odd;
          indices[n + 2] = i + 2;
        }
        break;
      case 4: // a fan: all with the first / ファン: すべてが最初の頂点を共有する
        for (let i = first + 1; i + 1 < end; i++, n += 3) {
          indices[n] = first;
          indices[n + 1] = i;
          indices[n + 2] = i + 1;
        }
        break;
      case 7:
        for (let i = first; i < end; i++) indices[n++] = i;
    }
    this.records[this.current + R.count] += n - this.indexCount;
    this.indexCount = n;
  }

  /** The last decoder used for each of the 8 formats, and for which registers.
   *  Most of the time it still fits, and nothing has to be looked up.
   *  8 つのフォーマットごとの、最後に使ったデコーダと、そのときのレジスタの値。
   *  たいていはそのまま使えるので、何も探さずに済む。 */
  private readonly recent = Array.from({ length: 8 }, () => ({ parts: -1, textures: 0, a: 0, b: 0, decode: null as ReturnType<Decoders["get"]> | null }));
  private decoder(format: number, size: number): ReturnType<Decoders["get"]> {
    const { cp } = this.parser;
    const r = this.recent[format];
    if (r.parts !== cp[0x50] || r.textures !== cp[0x60] || r.a !== cp[0x70 + format] || r.b !== cp[0x80 + format]) {
      [r.parts, r.textures, r.a, r.b] = [cp[0x50], cp[0x60], cp[0x70 + format], cp[0x80 + format]];
      r.decode = this.decoders.get(r, size);
    }
    return r.decode!;
  }
}

const floatBits = new Uint32Array(1);
const floatValue = new Float32Array(floatBits.buffer);
/** A float of which there are only the upper 20 bits. The others are 0.
 *  上位 20 ビットだけの float。残りのビットは 0。 */
function shortFloat(v: number): number {
  floatBits[0] = (v & 0xfffff) << 12;
  return floatValue[0];
}
