/**
 * Draws the pictures that gx/picture.ts makes, with WebGL 2. render-worker.ts
 * says when.
 *
 * == A picture's way ==
 *
 * draw() first sends what is new: shader programs to the compiler, textures,
 * and the big arrays with vertices, matrices and constants. Then it goes
 * through the list of records. Each DRAW becomes one call to drawElements(),
 * after setting what is different from the last one: program, blocks, textures,
 * depth, blending.
 *
 * == The screen ==
 *
 * The GameCube's graphics chip draws into 2 MB of memory of its own, EFB,
 * 640 x 528 pixels. That is `screen` here, a texture. Its first row is the
 * top one, as on the GameCube, while WebGL thinks of it as the bottom one.
 * As long as everybody agrees, it doesn't matter, and copies from the screen
 * can be used like all other textures. Only what goes to the canvas is
 * turned around.
 *
 * == WebGL in short ==
 *
 * It's a big set of switches: "bind" this texture, this buffer, "use" this
 * program, and what is drawn next goes by all that. A FRAMEBUFFER is what is
 * drawn to: textures for colour and depth, or, if it's null, the canvas.
 * Textures and blocks are handed to programs through numbered places, "units"
 * and "binding points". Ours are always the same:
 *
 *   texture units 0-7   the game's 8 maps        blocks 0   Transform
 *                 8     table of matrices               1   Lights
 *                 9     table of colours                2   Pixels
 *
 * (gl-bench.ts explains some more of WebGL's peculiarities.)
 *
 * gx/picture.ts が作った画像を、WebGL 2 で描画する。いつ描くかは
 * render-worker.ts が決める。
 *
 * == 1 枚の画像ができるまで ==
 *
 * draw()は、まず新しいものを送る。シェーダープログラムをコンパイラに渡し、
 * テクスチャと、頂点・行列・定数の入った大きな配列を送る。次に、レコード
 * （record）のリストを順に処理する。DRAW は 1 つごとに drawElements()の呼び出し
 * 1 回になる。その前に、プログラム、ブロック、テクスチャ、深度、ブレンドの
 * うち、直前と違うものを設定する。
 *
 * == スクリーン ==
 *
 * ゲームキューブのグラフィックスチップは、専用の 2 MB のメモリに描く。これが
 * EFB（内蔵フレームバッファ）で、大きさは 640×528 ピクセル。ここでは `screen`
 * というテクスチャがそれにあたる。先頭の行は、ゲームキューブと同じく一番上の
 * 行。WebGL の考え方では一番下の行になるが、すべての処理が同じ向きで扱っていれ
 * ば問題はなく、スクリーンからのコピーもほかのテクスチャと同じように使える。
 * 上下を反転するのは、キャンバスに出すときだけ。
 *
 * == WebGL の概要 ==
 *
 * WebGL は、大きなスイッチの集まりのようなもの。このテクスチャやバッファを
 * 「バインドする」（bind）、このプログラムを「使う」（use）と設定しておくと、次
 * の描画はそのすべてに従う。フレームバッファ（framebuffer）は描画先で、色と深度
 * のテクスチャからなる。null ならキャンバスに描く。テクスチャとブロックは、番号
 * の付いた場所を通してプログラムに渡す。それぞれ「テクスチャユニット」（texture
 * unit）、「バインディングポイント」（binding point）という。このファイルでの
 * 割り当ては、いつも同じ。
 *
 *   テクスチャユニット 0〜7  ゲームの 8 枚のマップ    ブロック 0   Transform
 *                         8  行列の表                          1   Lights
 *                         9  色の表                            2   Pixels
 *
 * （WebGL のほかの癖については、gl-bench.ts にも説明がある。）
 */

import {
  C, COLOUR_WORDS, COPY, DRAW, MATRIX_FLOATS, type Picture, PIXELS_BYTES, PIXELS_BYTES_INDIRECT, type ProgramKey, R, RECORD, SHOW,
} from "../../cores/gamecube/gx/records";
import { mapsOf, pixelShader, readsScreen, vertexShader } from "../../cores/gamecube/gx/shader";
import { decodeTexture, levelSize, textureBytes } from "../../cores/gamecube/gx/texture";
import { EXTRA_WORDS, VERTEX_WORDS } from "../../cores/gamecube/gx/vertices";
import { StateReader, StateWriter } from "../../cores/shared/serialize";
import { type FilterId, FilterRenderer } from "../filters";

const WIDTH = 640;
const HEIGHT = 528;
/** Rows of what is shown. / 表示する画像の行数。 */
const SHOWN_HEIGHT = 480;
/** Samples per pixel with anti-aliasing. Every WebGL 2 can do four.
 *  アンチエイリアスでの、1 ピクセルあたりのサンプル数。4 つなら、WebGL 2 の環境では必ず
 *  使える。 */
const SAMPLES = 4;
/** Images that don't come from the game: what the canvas shows, and the screen's depth as
 *  colours. The game's have numbers from 0 on.
 *  ゲームのものではない画像。キャンバスに表示中のものと、スクリーンの深度を色で表した
 *  もの。ゲームの画像の番号は 0 以上。 */
const SHOWN = -2;
const DEPTH = -3;
/** Entries per row of the textures that hold matrices and colours.
 *  行列と色を入れるテクスチャの、1 行あたりの項目数。 */
const PER_ROW = 128;
/** Sets of buffers. While the graphics chip still reads one, writing to it would
 *  mean waiting. One more than there are pictures on their way, usually.
 *  バッファの組の数。グラフィックスチップがまだ読んでいるものに書き込むと、待た
 *  されることになる。普段、処理の途中にある画像の数より 1 つ多い。 */
const TURNS = 3;

interface Program {
  program: WebGLProgram;
  shaders: WebGLShader[];
  /** Becomes true when it's compiled and set up.
   *  コンパイルと設定が終わると true になる。 */
  ready: boolean;
  /** Which of the 8 maps it reads. / 8 枚のマップのうち、どれを読むか。 */
  maps: number[];
  /** Bytes of its first block, which has room for as many matrices as it has
   *  texture coordinates; and of its third, which is longer with indirect
   *  textures. The second always has the same size.
   *  最初のブロックのバイト数。テクスチャ座標と同じ数の行列が入る大きさになる。
   *  次が 3 つ目のブロックで、インダイレクトテクスチャがあると長くなる。2 つ目の
   *  大きさは一定。 */
  transform: number;
  pixels: number;
  /** Where to set the alpha for the screen, if it isn't the pixel's own, and what
   *  it was set to last. -1: none.
   *  ピクセル自身のものとは別のアルファを画面に書くときの設定先と、最後に設定した
   *  値。-1: なし。 */
  alphaPlace: WebGLUniformLocation | null;
  alpha: number;
  /** It needs to know what is on the screen. / 画面に今ある色を必要とする。 */
  behind: boolean;
  /** When it was given to the compiler. / コンパイラに渡した時刻。 */
  since: number;
}
/** Numbers for the vertex programs to look things up in: a texture, as WebGL 2
 *  has nothing better for long tables.
 *  頂点プログラムが値を引くための数値の表。テクスチャを使うのは、長い表に向いた
 *  ものが WebGL 2 にはほかにないため。 */
interface Table {
  texture: WebGLTexture;
  /** How many rows it has room for. / 何行分の場所があるか。 */
  rows: number;
}
interface Image {
  texture: WebGLTexture;
  width: number;
  height: number;
  /** For drawing into it, if it's a copy of the screen.
   *  スクリーンのコピーなら、これを使って描き込む。 */
  target: WebGLFramebuffer | null;
}

/** What the player can choose. The console itself knows nothing of it.
 *  プレイヤーが選べる設定。本体はこれについて何も知らない。 */
export interface Look {
  /** Smooth edges. Each pixel gets four samples, at different places inside of it, and in
   *  the end the average of them. A pixel at the edge of a triangle gets some of both
   *  colours in this way. The console can do that as well, but then has only half the
   *  height for a picture, so hardly any game wants it.
   *  輪郭を滑らかにする（アンチエイリアス）。1 ピクセルの中の違う位置で 4 つのサンプルを
   *  取り、最後にその平均を使う。こうすると、三角形の縁にあるピクセルは両方の色が混ざった
   *  色になる。本体にも同じ機能があるが、使うと画像の高さが半分までに限られるので、使う
   *  ゲームはほとんどない。 */
  antialias: boolean;
  /** Mix each row with those above and below, as much as the game says: see copy() in
   *  gx/picture.ts.
   *  各行を、ゲームが決めた割合で上下の行と混ぜる。gx/picture.ts の copy()を参照。 */
  flickerFilter: boolean;
  /** Over the whole picture, like an old television (../filters.ts). For that, the canvas
   *  has as many pixels as the display has there: `width` and `height`. Otherwise, it has
   *  those of the console, and the browser enlarges it.
   *  画面全体にかけるフィルタ。古いテレビのような見た目など（../filters.ts）。使うときは、
   *  キャンバスのピクセル数を、ディスプレイ上での数（`width` と `height`）に合わせる。使わ
   *  ないときは本体のピクセル数のままで、ブラウザが拡大する。 */
  filter: FilterId;
  width: number;
  height: number;
}
/** As the console draws, without anything added. / 本体が描くとおりで、何も加えない。 */
export const PLAIN: Look = { antialias: false, flickerFilter: false, filter: "off", width: 0, height: 0 };

/** One triangle that is twice as wide and high as what is drawn to, and so covers
 *  all of it. Its corners are made from the numbers 0 to 2, without a buffer.
 *  `part` is which part of the screen: left, top, width, height, from 0 to 1.
 *  描画先の 2 倍の幅と高さを持つ 1 つの三角形。これで全体を覆う。頂点はバッファ
 *  を使わず、0〜2 の番号から計算する。`part` はスクリーンのどの部分かを、左、
 *  上、幅、高さの順に 0〜1 で表したもの。 */
const COPY_VERTEX = `#version 300 es
uniform vec4 part; out vec2 at;
void main() {
  vec2 p = vec2((gl_VertexID & 1) * 2, gl_VertexID & 2);
  at = part.xy + p * part.zw;
  gl_Position = vec4(p * 2.0 - 1.0, 0, 1);
}`;
/** Which parts of the screen's colour go where, by format. 16 is added for
 *  brightness, 32 for depth, and 64 if the screen has alpha: see copy() in
 *  gx/picture.ts. For depth, not all of them exist.
 *  Brightness goes from 16 to 235, as on television, not from 0 to 255. It takes the
 *  place of red. In those of green and blue are the "colour differences" (Cb and Cr), as on
 *  television as well: how blue and how red it is, where 128 means not at all.
 *  `rows` is what to multiply the colours of three rows with, in 64ths: the one above, the
 *  row itself, and the one below. `row` is the way from one to the next, and `limits` are the
 *  first and the last that may be read. `gamma` is a power to raise the sum to. The chip
 *  calculates with whole numbers; how it rounds is known from Dolphin's hardware tests
 *  gxtest/copyfilter and gxtest/intensity.
 *  スクリーンの色のどの成分をどこに入れるかを、フォーマットごとに決める。輝度
 *  なら 16、深度なら 32、スクリーンにアルファがあれば 64 が加わる。
 *  gx/picture.ts の copy()を参照。深度には、一部のフォーマットしかない。輝度の
 *  範囲は 0〜255 ではなく、テレビと同じ 16〜235 で、赤の場所に入る。緑と青の場所には、
 *  これもテレビと同じ「色差」（Cb と Cr）が入る。青みと赤みの強さを表し、128 なら
 *  どちらでもない。`rows` は、3 つの行の色に掛ける値（64 分の 1 単位）で、上の行、その行
 *  自身、下の行の順。`row` は隣の行までの距離、`limits` は読んでよい最初と最後の行。
 *  `gamma` は、合計に対するべき乗の指数。チップは整数で計算する。丸め方は、Dolphin の
 *  ハードウェアテスト gxtest/copyfilter と gxtest/intensity でわかっている。 */
const COPY_PIXEL = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D screen, far; uniform int format; uniform ivec3 rows; uniform vec2 limits; uniform float row, gamma;
in vec2 at; out vec4 result;
ivec3 colour(float y) { return ivec3(texture(screen, vec2(at.x, clamp(y, limits.x, limits.y))).rgb * 255.0 + 0.5); }
// What remains of a colour in so many bits. / 決まったビット数に減らしたあとの色。
vec4 only(vec4 c, vec4 bits) { return floor(floor(c * 255.0 + 0.5) / exp2(8.0 - bits)) / (exp2(bits) - 1.0); }
void main() {
  int f = format & 15;
  if ((format & 32) != 0) {
    // 24 bits: high, middle and low ones. (Not "+ 0.5": a float has 24 bits as
    // well, so the farthest depth would become one more, which here is 0.)
    // 24 ビットを上位、中位、下位に分ける。（"+ 0.5" にはしない。float の精度も
    // 24 ビットなので、最も遠い深度が 1 つ増え、ここでは 0 になってしまう。）
    int z = int(round(texture(far, at).r * 16777215.0));
    vec4 c = vec4(ivec4(z >> 16, z >> 8, z, 255) & 255) / 255.0;
    result = f == 0 || f == 1 || f == 8 ? c.rrrr : f == 9 ? c.gggg : f == 10 ? c.bbbb : f == 11 ? c.rrrg : f == 12 ? c.gggb : c;
    if (f == 0) result = only(result, vec4(4));
    return;
  }
  vec4 c = texture(screen, at);
  if ((format & 64) == 0) c.a = 1.0;
  ivec3 rgb = ivec3(c.rgb * 255.0 + 0.5) * rows.y;
  if (rows.x + rows.z > 0) rgb += colour(at.y - row) * rows.x + colour(at.y + row) * rows.z;
  rgb = min((rgb >> 6) & 511, 255);
  if (gamma != 1.0) rgb = ivec3(pow(vec3(rgb) / 255.0, vec3(gamma)) * 255.0 + 0.5);
  if ((format & 16) != 0) {
    ivec3 sums = rgb.r * ivec3(66, -38, 112) + rgb.g * ivec3(129, -74, -94) + rgb.b * ivec3(25, 112, -18);
    rgb = ((sums + 128) >> 8) + ivec3(16, 128, 128);
  }
  c.rgb = vec3(rgb) / 255.0;
  result = f == 0 || f == 1 || f == 8 ? c.rrrr : f == 2 || f == 3 ? c.rrra : f == 7 ? c.aaaa :
    f == 9 ? c.gggg : f == 10 ? c.bbbb : f == 11 ? c.rrrg : f == 12 ? c.gggb : f == 4 ? vec4(c.rgb, 1) : c;
  if (f == 0 || f == 2) result = only(result, vec4(4));
  else if (f == 4) result = only(result, vec4(5, 6, 5, 1));
  else if (f == 5) result = result.a >= 224.0 / 255.0 ? only(result, vec4(5, 5, 5, 1)) : only(result, vec4(4, 4, 4, 3));
}`;

/** Fill the screen, colours and depths, from two textures. The second one has the depth's 24
 *  bits in red, green and blue. A program can decide by itself how far away a pixel is.
 *  2 つのテクスチャから、スクリーンの色と深度を埋める。2 つ目のテクスチャには、24 ビット
 *  の深度が赤、緑、青に分かれて入っている。ピクセルの深度は、プログラムが自分で決めるこ
 *  ともできる。 */
const FILL_PIXEL = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D colours, depths; in vec2 at; out vec4 result;
void main() {
  result = texture(colours, at);
  ivec3 d = ivec3(texture(depths, at).rgb * 255.0 + 0.5);
  gl_FragDepth = float((d.r << 16) | (d.g << 8) | d.b) / 16777215.0;
}`;

/** By how much to brighten a copy, by the two bits for it. They stand for the
 *  differences between kinds of televisions.
 *  コピーを明るくする強さ。2 ビットの値で選ぶ。テレビの種類による違いに対応する。 */
const GAMMA = [1, 1.7, 2.2, 2.2];

export class Renderer {
  /** For measurements. `blocked`: milliseconds in which everything waited for
   *  a compiler. `fresh`: programs that weren't compiled ahead. `slowest`: the
   *  longest it took until a program could be used. `left`: draws left out
   *  because their program wasn't ready. `draws`, `textures`: how many.
   *  測定用の数値。`blocked`: コンパイラを待つために全体が止まっていたミリ秒
   *  数。`fresh`: 前もってコンパイルしていなかったプログラムの数。`slowest`:
   *  プログラムが使えるようになるまでの、最も長い時間。`left`: プログラムの準備
   *  ができておらず、省いた描画の数。`draws` と `textures`: それぞれの数。 */
  stats = { fresh: 0, blocked: 0, slowest: 0, left: 0, draws: 0, textures: 0 };
  /** What went wrong, for the report; each only once.
   *  起きた問題。レポート用で、同じものは 1 回だけ載せる。 */
  readonly problems = new Set<string>();
  readonly gl: WebGL2RenderingContext;

  /** By the ids that records use. / レコードで使われる id で引く。 */
  private readonly programs = new Map<number, Program>();
  /** The same by their settings, as text (JSON).
   *  同じプログラムを、設定を文字列（JSON）にしたもので引く。 */
  private readonly known = new Map<string, Program>();
  /** Textures, also by id. / テクスチャ。これも id で引く。 */
  private readonly images = new Map<number, Image>();
  /** Ways to read a texture, see sampler(). / テクスチャの読み方。sampler()を参照。 */
  private readonly samplers = new Map<number, WebGLSampler>();
  /** One is used per picture, see TURNS. A "vertex array" remembers which buffers
   *  belong together, and what is where in a vertex.
   *  画像ごとに 1 組を使う。TURNS を参照。「頂点配列」（vertex array）は、どの
   *  バッファが組になっているかと、頂点のどこに何があるかを覚えておく。 */
  private readonly turns: { array: WebGLVertexArrayObject; vertices: WebGLBuffer; indices: WebGLBuffer; blocks: WebGLBuffer; sizes: number[]; matrices: Table; colours: Table; extras: Table }[];
  private turn = 0;
  private readonly screen: Image;
  /** How far away everything on it is. A texture, so that it can be copied.
   *  スクリーン上の各点の遠さ（深度）。コピーできるように、テクスチャにして
   *  ある。 */
  private readonly far: WebGLTexture;
  /** A copy of the screen, for programs that need to know what is there. Few games do
   *  that, so it's only made when the first one asks.
   *  スクリーンのコピー。そこにある色を必要とするプログラムが使う。そうするゲームは
   *  少ないので、最初に必要になったときに作る。 */
  private behind: WebGLTexture | null = null;
  private readonly copyProgram: WebGLProgram;
  private readonly copyPlaces: Record<"part" | "format" | "rows" | "limits" | "row" | "gamma", WebGLUniformLocation | null>;
  private readonly fillProgram: WebGLProgram;
  /** With anti-aliasing, this is what is drawn to, instead of `screen`. It has four samples
   *  for each pixel, and can't be read as a texture. See resolve().
   *  アンチエイリアスを使うときの描画先。`screen` の代わりになる。1 ピクセルに 4 つのサン
   *  プルがあり、テクスチャとしては読めない。resolve()を参照。 */
  private samples: { target: WebGLFramebuffer; buffers: WebGLRenderbuffer[] } | null = null;
  private flickerFilter = false;
  private filter: FilterId = "off";
  private filters: FilterRenderer | null = null;
  /** What such a filter reads: the picture, with smaller copies of it.
   *  フィルタが読み取る画像。縮小版も付いている。 */
  private frame: Image | null = null;
  /** The last SHOW, and whether its picture is still on the screen: it's cleared only when
   *  the next picture begins. That way, it can be saved for as long as it's seen.
   *  最後の SHOW と、その画像がまだスクリーンに残っているかどうか。消去するのは、次の画像
   *  が始まるとき。そうすれば、表示している間は保存できる。 */
  private shown: Int32Array | null = null;
  private uncleared = false;
  /** What the last picture was the last to use. The canvas may still show it.
   *  最後の画像で使い終わったもの。まだキャンバスに表示されているかもしれない。 */
  private gone: readonly number[] = [];
  /** For drawing without vertices from a buffer.
   *  バッファの頂点を使わずに描くためのもの。 */
  private readonly nothing: WebGLVertexArrayObject;
  /** Instead of a texture that isn't there.
   *  テクスチャがないときに、代わりに使うもの。 */
  private readonly white: WebGLTexture;

  /** `scale`: how many pixels to draw for each of the console's, in both
   *  directions.
   *  `scale`: 本体の 1 ピクセルに対して描くピクセル数。縦横とも同じ。 */
  constructor(private readonly canvas: OffscreenCanvas | HTMLCanvasElement, private readonly scale: number) {
    // The canvas only gets finished pictures, so it needs neither depth nor alpha.
    // キャンバスには完成した画像しか送らないので、深度もアルファも要らない。
    const gl = canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, powerPreference: "high-performance",
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error("there is no WebGL 2 here");
    this.gl = gl;
    this.parallel = gl.getExtension("KHR_parallel_shader_compile") as { COMPLETION_STATUS_KHR: number } | null;
    // The screen: a texture for colours and one for depths, with 24 bits as on
    // the console.
    // スクリーン。色のテクスチャと、本体と同じ 24 ビットの深度のテクスチャから
    // なる。
    this.screen = this.newTarget(WIDTH * scale, HEIGHT * scale);
    this.far = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.far);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, WIDTH * scale, HEIGHT * scale);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); // it can't be smoothed
                                                                        // 深度は滑らかにできない
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.screen.target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.far, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.nothing = gl.createVertexArray();
    this.white = this.newTexture(1, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));

    this.copyProgram = this.link(COPY_VERTEX, COPY_PIXEL).program;
    const place = (name: string): WebGLUniformLocation | null => gl.getUniformLocation(this.copyProgram, name);
    this.copyPlaces = {
      part: place("part"), format: place("format"), rows: place("rows"), limits: place("limits"), row: place("row"), gamma: place("gamma"),
    };
    gl.useProgram(this.copyProgram);
    gl.uniform1i(place("far"), 1);
    gl.uniform1f(place("row"), 1 / HEIGHT);
    this.fillProgram = this.link(COPY_VERTEX, FILL_PIXEL).program;
    gl.useProgram(this.fillProgram);
    gl.uniform1i(gl.getUniformLocation(this.fillProgram, "depths"), 1);

    // Vertices, see gx/vertices.ts. For each part: how many numbers of which
    // type, if whole numbers become 0 to 1 (or -1 to 1), bytes per vertex, and
    // where in it the part begins. "IPointer" is for numbers that stay whole. The
    // first number is the "location" in the vertex program.
    // 頂点。gx/vertices.ts を参照。部分ごとに、数の個数と型、整数を 0〜1
    // （または-1〜1）に変換するかどうか、1 頂点のバイト数、頂点の中での開始位置
    // を指定する。"IPointer"は、整数のまま渡すためのもの。最初の数は、頂点
    // プログラムでの"location"。
    this.turns = Array.from({ length: TURNS }, () => {
      const [array, vertices, indices, blocks] = [gl.createVertexArray(), gl.createBuffer(), gl.createBuffer(), gl.createBuffer()];
      const size = 4 * VERTEX_WORDS;
      gl.bindVertexArray(array);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
      gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
      for (let i = 0; i < 7; i++) gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, size, 0);
      gl.vertexAttribPointer(1, 4, gl.SHORT, true, size, 12);
      gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, size, 20);
      gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, size, 24);
      gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_INT, size, 28);
      gl.vertexAttribPointer(5, 2, gl.FLOAT, false, size, 32);
      gl.vertexAttribPointer(6, 2, gl.FLOAT, false, size, 40);
      const table = (): Table => ({ texture: gl.createTexture(), rows: 0 });
      return { array, vertices, indices, blocks, sizes: [0, 0, 0], matrices: table(), colours: table(), extras: table() };
    });
    // For what is the same in a whole triangle, one of its corners decides, by
    // default the last. Metal and Vulkan take the first, so the browser would
    // have to rearrange all triangles. In ours, the corners agree anyway.
    // 三角形全体で同じ値になるものは、頂点の 1 つで決まる。標準では最後の頂点に
    // なる。Metal と Vulkan は最初の頂点を使うので、そのままではブラウザが
    // すべての三角形を並べ替えなければならない。ここでは 3 つの頂点の値がいつも
    // 同じなので、どれを使っても結果は変わらない。
    const corner = gl.getExtension("WEBGL_provoking_vertex") as { FIRST_VERTEX_CONVENTION_WEBGL: number; provokingVertexWEBGL(which: number): void } | null;
    corner?.provokingVertexWEBGL(corner.FIRST_VERTEX_CONVENTION_WEBGL);
  }

  // ---- programs / プログラム ---------------------------------------------------------

  /** Text to program: compiled one by one, then joined. All this only hands it to
   *  the browser, see `parallel`.
   *  テキストからプログラムを作る。2 つを別々にコンパイルし、つなぎ合わせる。
   *  ここではブラウザに渡すだけ。`parallel` を参照。 */
  private link(vertex: string, pixel: string): { program: WebGLProgram; shaders: WebGLShader[] } {
    const { gl } = this;
    const program = gl.createProgram();
    const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, pixel]].map(([type, text]) => {
      const shader = gl.createShader(type as number)!;
      gl.shaderSource(shader, text as string);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      return shader;
    });
    gl.linkProgram(program);
    return { program, shaders };
  }

  /** A program that a picture brings. It may be known by its settings, from the
   *  list of the last time. Then only its id is new.
   *  画像と一緒に届いたプログラム。前回の一覧にあり、設定からすでに知っている
   *  こともある。その場合は、id だけが新しい。 */
  private add(id: number, key: ProgramKey): void {
    const settings = JSON.stringify(key);
    if (!this.known.has(settings)) {
      this.compile(settings);
      this.stats.fresh++;
    }
    this.programs.set(id, this.known.get(settings)!);
  }

  private compile(settings: string): void {
    const key = JSON.parse(settings) as ProgramKey;
    const program: Program = {
      ...this.link(vertexShader(key), pixelShader(key)), ready: false, maps: mapsOf(key),
      transform: 64 + 96 * Math.max(key.coordinates.length, 1), pixels: key.indirect ? PIXELS_BYTES_INDIRECT : PIXELS_BYTES,
      alphaPlace: null, alpha: -1, behind: readsScreen(key), since: performance.now(),
    };
    this.known.set(settings, program);
    this.pending.push(program);
    if (program.behind) this.behind ??= this.newTexture(WIDTH * this.scale, HEIGHT * this.scale);
  }

  /** The settings of all programs, for the next time (remember.ts).
   *  すべてのプログラムの設定。次回のために使う（remember.ts）。 */
  get learned(): string[] {
    return [...this.known.keys()];
  }
  /** Including those that are still being compiled. / まだコンパイル中のものも含む。 */
  get programCount(): number {
    return this.known.size;
  }
  /** Compile what was used the last time. Returns how to go on: call that now
   *  and then, until it says that it's done, which is 1.
   *  前回使われたものをコンパイルする。続きを進める関数を返すので、終わりを表す
   *  1 が返るまで、ときどきそれを呼ぶ。 */
  compileAhead(all: readonly string[]): () => number {
    for (const settings of all) if (!this.known.has(settings)) this.compile(settings);
    return () => {
      this.finishPrograms(30);
      if (this.pending.length) return 1 - this.pending.length / this.known.size;
      this.stats.blocked = this.stats.slowest = 0; // only what follows is of interest
                                                   // 知りたいのはこれから先の値
      return 1;
    };
  }

  /**
   * Compiling a program takes a phone about 40 ms, and a new fight needs dozens
   * of them at once: it would stand still for seconds. But compileShader() and
   * linkProgram() only hand the text over. The waiting begins with the first
   * question about the result, and with this extension there is one that can be
   * asked without waiting: is it done?
   *
   * What needs a program that isn't done is left out of the picture. So for a
   * moment, some things are missing in a new scene, while the rest moves. If
   * the picture is copied to a texture just then, and that is kept, it stays
   * incomplete. We accept that here.
   *
   * スマートフォンでは、プログラム 1 つのコンパイルに約 40 ms かかる。新しい
   * 対戦が始まると一度に何十個も必要になるので、待っていると画面が何秒も止
   * まってしまう。しかし、compileShader()と linkProgram()はテキストを渡すだけ
   * で、待たされるのは、結果について最初に尋ねたとき。この拡張機能があれば、終
   * わったかどうかだけは待たずに尋ねられる。
   *
   * まだ終わっていないプログラムを使うものは、画像から省く。そのため、新しい
   * 場面では、一部のものが少しの間だけ欠けたまま、ほかのものが動く。ちょうど
   * そのとき画像がテクスチャにコピーされ、それがずっと使われると、欠けたままに
   * なる。ここでは、それを受け入れている。
   */
  readonly parallel: { COMPLETION_STATUS_KHR: number } | null;
  /** Programs that aren't ready, oldest first. / まだ使えないプログラム。古い順。 */
  private readonly pending: Program[] = [];

  /** Get those ready that are compiled. The questions take time as well, so
   *  only ask for some, and stop after `most` milliseconds.
   *  コンパイルの終わったものを使えるようにする。尋ねるのにも時間がかかるので、
   *  一部だけを調べ、`most` ミリ秒が過ぎたらやめる。 */
  private finishPrograms(most: number): void {
    const { gl, parallel, pending } = this;
    const start = performance.now();
    let busy = 0;
    for (let i = 0; i < pending.length && busy < 4 && performance.now() - start < most;) {
      if (parallel && !gl.getProgramParameter(pending[i].program, parallel.COMPLETION_STATUS_KHR)) {
        busy++;
        i++;
      } else this.prepare(pending.splice(i, 1)[0]);
    }
  }

  /** The program is compiled. If not, this waits for it.
   *  プログラムのコンパイルが終わっている。終わっていなければ、ここで待つことに
   *  なる。 */
  private prepare(p: Program): void {
    const { gl } = this;
    const start = performance.now();
    p.ready = true;
    if (!gl.getProgramParameter(p.program, gl.LINK_STATUS)) {
      this.problems.add(`program: ${gl.getProgramInfoLog(p.program) ?? ""} ${p.shaders.map((s) => gl.getShaderInfoLog(s) ?? "").join(" ")}`);
    }
    // Tell it once and for all in which places it finds its blocks and textures.
    // (A program that doesn't use one of them has no place for it.)
    // ブロックとテクスチャがどの場所にあるかを、最初に一度だけ教える。
    // （プログラムが使わないものには、場所がない。）
    gl.useProgram(p.program);
    ["Transform", "Lights", "Pixels"].forEach((name, i) => {
      const block = gl.getUniformBlockIndex(p.program, name);
      if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(p.program, block, i);
    });
    for (const map of p.maps) gl.uniform1i(gl.getUniformLocation(p.program, `map${map}`), map);
    gl.uniform1i(gl.getUniformLocation(p.program, "matrices"), 8);
    gl.uniform1i(gl.getUniformLocation(p.program, "colours"), 9);
    gl.uniform1i(gl.getUniformLocation(p.program, "extras"), 10);
    gl.uniform1i(gl.getUniformLocation(p.program, "behind"), 11);
    gl.uniform1f(gl.getUniformLocation(p.program, "zoom"), this.scale);
    p.alphaPlace = gl.getUniformLocation(p.program, "constantAlpha");
    gl.uniform1f(p.alphaPlace, p.alpha);
    for (const s of p.shaders) gl.deleteShader(s);
    const now = performance.now();
    this.stats.blocked += now - start;
    this.stats.slowest = Math.max(this.stats.slowest, now - p.since);
  }

  // ---- textures / テクスチャ ---------------------------------------------------------

  /** Texture unit 0 is used for making them, which changes what is bound there:
   *  see forget().
   *  作るときにテクスチャユニット 0 を使うので、そこにバインドされているものが
   *  変わる。forget()を参照。 */
  private newTexture(width: number, height: number, levels = 1): WebGLTexture {
    const { gl } = this;
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }
  /** A texture that can be drawn to. / 描画先にもなるテクスチャ。 */
  private newTarget(width: number, height: number, levels = 1): Image {
    const { gl } = this;
    const texture = this.newTexture(width, height, levels);
    const target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return { texture, width, height, target };
  }
  private remove(id: number): void {
    const image = this.images.get(id);
    if (!image) return;
    this.gl.deleteTexture(image.texture);
    if (image.target) this.gl.deleteFramebuffer(image.target);
    this.images.delete(id);
  }

  /** How to read a texture: beyond its edges, smoothed or not, and which of
   *  its levels. `mode` is explained at findTextures() in picture.ts. In
   *  WebGL, that is a "sampler", an object of its own, as one texture may be read
   *  in different ways. MAG is for textures that are enlarged, MIN for smaller
   *  ones. In names like LINEAR_MIPMAP_NEAREST, the first part is about texels,
   *  the second about levels: mix the nearest ones, or take only one.
   *  テクスチャの読み方。端の外側をどうするか、滑らかにするか、どのレベルを使う
   *  か。`mode` の説明は、picture.ts の findTextures()にある。1 枚の
   *  テクスチャを違う方法で読むことがあるので、WebGL ではこれを「サンプラー」
   *  （sampler）という別のオブジェクトにする。MAG は拡大するとき、MIN は縮小
   *  するときの設定。LINEAR_MIPMAP_NEAREST のような名前では、前半がテクセル、
   *  後半がレベルの扱いを表す。近いものを混ぜるか、1 つだけを使うかの違い。 */
  private sampler(mode: number): WebGLSampler {
    const { gl } = this;
    let s = this.samplers.get(mode);
    if (!s) {
      s = gl.createSampler();
      const wrap = (v: number): number => (v === 1 ? gl.REPEAT : v === 2 ? gl.MIRRORED_REPEAT : gl.CLAMP_TO_EDGE);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrap(mode & 3));
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, wrap((mode >> 2) & 3));
      gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, mode & 16 ? gl.LINEAR : gl.NEAREST);
      const smooth = (mode & 128) !== 0;
      gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, [
        smooth ? gl.LINEAR : gl.NEAREST,
        smooth ? gl.LINEAR_MIPMAP_NEAREST : gl.NEAREST_MIPMAP_NEAREST,
        smooth ? gl.LINEAR_MIPMAP_LINEAR : gl.NEAREST_MIPMAP_LINEAR,
      ][(mode >> 5) & 3] ?? gl.LINEAR);
      gl.samplerParameterf(s, gl.TEXTURE_MIN_LOD, ((mode >> 8) & 255) / 16);
      gl.samplerParameterf(s, gl.TEXTURE_MAX_LOD, ((mode >> 16) & 255) / 16);
      this.samplers.set(mode, s);
    }
    return s;
  }

  // ---- a picture / 画像 --------------------------------------------------------------

  /** Send `length` bytes to one of this turn's buffers: 0 vertices, 1 indices, 2
   *  blocks. A buffer that is too small is replaced by a larger one.
   *  今回使う組のバッファの 1 つに、`length` バイトを送る。0 が頂点、1 が
   *  インデックス、2 がブロック。小さすぎるバッファは、もっと大きなものに
   *  取り替える。 */
  private fill(kind: number, at: number, bytes: ArrayBuffer, length: number): void {
    const { gl } = this;
    const turn = this.turns[this.turn];
    const target = [gl.ARRAY_BUFFER, gl.ELEMENT_ARRAY_BUFFER, gl.UNIFORM_BUFFER][kind];
    gl.bindBuffer(target, [turn.vertices, turn.indices, turn.blocks][kind]);
    if (length > turn.sizes[kind]) gl.bufferData(target, (turn.sizes[kind] = Math.ceil(length * 1.5)), gl.DYNAMIC_DRAW);
    if (length) gl.bufferSubData(target, at, new Uint8Array(bytes, 0, length));
  }

  /** Send a table: `count` entries of `words` words each, to a texture at `unit`.
   *  Four words are a texel, so an entry is a few neighbours in a row. Textures
   *  can't be very wide, so there are several rows. Smoothing must be off: it
   *  would mix the numbers of neighbours.
   *  表を送る。`words` ワードの項目が `count` 個あり、`unit` のテクスチャに
   *  入れる。4 ワードで 1 テクセルなので、1 つの項目は横に並んだ数テクセルに
   *  なる。テクスチャの幅には限りがあるため、複数の行に分ける。隣の数値と混
   *  ざってしまうので、フィルタリングは切っておかなければならない。 */
  private fillTable(unit: number, table: Table, bytes: ArrayBuffer, count: number, words: number, floats: boolean): void {
    const { gl } = this;
    const [inside, format, type] = floats ? [gl.RGBA32F, gl.RGBA, gl.FLOAT] : [gl.RGBA32I, gl.RGBA_INTEGER, gl.INT];
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, table.texture);
    const rows = Math.max(Math.ceil(count / PER_ROW), 1);
    const width = (PER_ROW * words) / 4;
    if (rows > table.rows) {
      table.rows = rows * 2;
      gl.texImage2D(gl.TEXTURE_2D, 0, inside, width, table.rows, 0, format, type, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }
    const whole = rows * PER_ROW * words;
    const Words = floats ? Float32Array : Int32Array;
    // The array may end before the last row does.
    // 配列が、最後の行の途中で終わることもある。
    const all = 4 * whole <= bytes.byteLength ? new Words(bytes, 0, whole) : new Words(whole);
    if (all.buffer !== bytes) all.set(new Words(bytes));
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, rows, format, type, all);
  }

  /** Draw a whole picture, and show it. / 1 枚の画像を全部描き、表示する。 */
  draw(p: Picture): void {
    const { gl, stats } = this;
    // Before anything new is sent: a question may have to wait until the
    // browser's graphics process is done with all that was sent before.
    // 新しいものを送る前に調べる。尋ねると、それまでに送ったものをブラウザの
    // グラフィックス用プロセスが処理し終えるまで、待たされることがあるため。
    this.finishPrograms(4);
    for (const id of this.gone) this.remove(id);
    for (const { id, key } of p.programs) this.add(id, key);
    for (const t of p.textures) {
      const texture = this.newTexture(t.width, t.height, t.levels);
      for (let level = 0, at = 0; level < t.levels; level++) {
        const [w, h] = [levelSize(t.width, level), levelSize(t.height, level)];
        const texels = decodeTexture(t.format, w, h, t.bytes.subarray(at), t.palette, t.paletteFormat);
        gl.texSubImage2D(gl.TEXTURE_2D, level, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(texels.buffer));
        at += textureBytes(t.format, w, h);
      }
      this.images.set(t.id, { texture, width: t.width, height: t.height, target: null });
      stats.textures++;
    }

    // The big arrays, into the buffers that have gone unused the longest.
    // 大きな配列を送る。使うバッファは、最も長く使われていないもの。
    this.turn = (this.turn + 1) % TURNS;
    const turn = this.turns[this.turn];
    gl.bindVertexArray(turn.array);
    this.fill(0, 0, p.vertices, 4 * VERTEX_WORDS * p.vertexCount);
    this.fill(1, 0, p.indices, 4 * p.indexCount);
    this.fill(2, 0, p.blocks, p.blockBytes);
    this.fillTable(8, turn.matrices, p.matrices, p.matrixCount, MATRIX_FLOATS, true);
    this.fillTable(9, turn.colours, p.colours, p.colourCount, COLOUR_WORDS, false);
    if (p.extraCount) this.fillTable(10, turn.extras, p.extras, p.extraCount, EXTRA_WORDS, false);

    // And now the list.
    // 次に、リストを処理する。
    this.clearShown();
    gl.bindVertexArray(turn.array);
    this.toScreen();
    const r = new Int32Array(p.records, 0, p.recordCount * RECORD);
    for (let at = 0; at < r.length; at += RECORD) {
      if (r[at] === DRAW) this.drawTriangles(r, at, turn.blocks);
      else {
        if (r[at] === COPY) {
          this.copy(r, at);
          this.clear(r, at);
        } else {
          this.shown = r.slice(at, at + RECORD);
          this.uncleared = true;
          this.present();
        }
        gl.bindVertexArray(turn.array);
        this.toScreen();
      }
    }
    this.gone = p.gone;
  }

  // ---- not too far ahead / 先に進みすぎないようにする ----------------------------------

  // Calls to WebGL return long before anything is drawn: they are put into a
  // queue. So it's easy to send more than the graphics chip can do, and then all
  // is seen later and later. A FENCE is a mark in that queue, and one can ask if
  // it has gone by.
  // WebGL の関数は、実際に描かれるよりずっと前に戻ってくる。コマンドはキューに
  // 入るだけ。そのため、グラフィックスチップがこなせる以上の量を送ってしまいや
  // すく、そうなると、見えるのがどんどん遅れていく。フェンス（fence）はこの
  // キューに付ける目印で、そこを通り過ぎたかどうかを尋ねられる。

  /** One mark in the graphics chip's queue behind each picture.
   *  グラフィックスチップのキューに、各画像のあとで 1 つずつ付ける目印。 */
  private readonly fences: WebGLSync[] = [];
  /** Call this after draw(). / draw()のあとに呼ぶ。 */
  mark(): void {
    const { gl } = this;
    this.fences.push(gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!);
    gl.flush(); // begin now, don't wait for more / 次を待たず、すぐに始めさせる
  }
  /** Does the graphics chip have fewer than `most` pictures to do? It gets
   *  through with some only between two tasks of this thread, so `most` is
   *  also how many can be drawn in one.
   *  グラフィックスチップに残っている画像は `most` 枚より少ないか。画像が終
   *  わったとわかるのは、このスレッドのタスクとタスクの間だけ。そのため `most`
   *  は、1 つのタスクで描ける枚数でもある。 */
  keepsUp(most: number): boolean {
    const { gl, fences } = this;
    while (fences.length && gl.getSyncParameter(fences[0], gl.SYNC_STATUS) === gl.SIGNALED) gl.deleteSync(fences.shift()!);
    return fences.length < most;
  }

  /** What was last set, so as not to set it again: each call to WebGL costs
   *  something, and games change only little from one draw to the next.
   *  最後に設定した値。同じ設定をくり返さないためのもの。WebGL の呼び出しには 1
   *  回ごとにコストがかかり、描画と描画の間で変わるものは少ない。 */
  private readonly last = {
    program: -1, state: "", blocks: new Int32Array(3), size: 0, pixels: 0, textures: new Int32Array(8), samplers: new Int32Array(8),
  };
  /** Something else has changed the switches: set everything anew.
   *  ほかの処理が設定を変えたので、すべて設定し直す。 */
  private forget(): void {
    const { last } = this;
    [last.program, last.state] = [-1, ""];
    last.blocks.fill(-1);
    last.textures.fill(-2); // -1 is "none" / -1 は「なし」を表す
    last.samplers.fill(-1);
  }
  /** Draw to the screen again, after something else.
   *  ほかの処理のあと、描画先をスクリーンに戻す。 */
  private toScreen(): void {
    const { gl, scale } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.samples?.target ?? this.screen.target);
    gl.viewport(0, 0, WIDTH * scale, HEIGHT * scale);
    gl.enable(gl.SCISSOR_TEST);
    this.forget();
  }

  /** One DRAW: the record's words are explained in records.ts. 704 is the
   *  size of the block "Lights".
   *  DRAW を 1 つ処理する。レコードの各ワードの説明は records.ts にある。704 は、
   *  ブロック"Lights"の大きさ。 */
  private drawTriangles(r: Int32Array, at: number, blocks: WebGLBuffer): void {
    const { gl, last, scale } = this;
    if (!r[at + R.count]) return;
    const program = this.programs.get(r[at + R.program])!;
    if (!program.ready) {
      this.stats.left++;
      return;
    }
    if (last.program !== r[at + R.program]) {
      gl.useProgram(program.program);
      last.program = r[at + R.program];
    }
    if (last.blocks[0] !== r[at + R.transform] || last.size !== program.transform) {
      last.size = program.transform; // it depends on the program / プログラムによって違う
      gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, blocks, (last.blocks[0] = r[at + R.transform]), program.transform);
    }
    if (last.blocks[1] !== r[at + R.lights]) gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, blocks, (last.blocks[1] = r[at + R.lights]), 704);
    if (last.blocks[2] !== r[at + R.pixels] || last.pixels !== program.pixels) {
      last.pixels = program.pixels;
      gl.bindBufferRange(gl.UNIFORM_BUFFER, 2, blocks, (last.blocks[2] = r[at + R.pixels]), program.pixels);
    }
    for (const map of program.maps) {
      const [id, sampler] = [r[at + R.texture + map], r[at + R.sampler + map]];
      if (last.textures[map] !== id) {
        last.textures[map] = id;
        gl.activeTexture(gl.TEXTURE0 + map);
        gl.bindTexture(gl.TEXTURE_2D, this.images.get(id)?.texture ?? this.white);
      }
      if (last.samplers[map] !== sampler) gl.bindSampler(map, this.sampler((last.samplers[map] = sampler)));
    }
    // What is there now, for logic operations. Triangles of this draw don't see each
    // other: where they overlap, only the last one counts.
    // 論理演算のための、今の画面の色。この DRAW の三角形どうしは互いに見えないので、
    // 重なったところでは最後のものだけが効く。
    if (program.behind) {
      if (this.samples) {
        this.resolve(0, 0, WIDTH, HEIGHT, false);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.screen.target);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.samples.target);
      }
      gl.activeTexture(gl.TEXTURE0 + 11);
      gl.bindTexture(gl.TEXTURE_2D, this.behind);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, WIDTH * scale, HEIGHT * scale);
    }
    const draw = (depth: number, blend: number, alpha: number): void => {
      if (alpha !== program.alpha) gl.uniform1f(program.alphaPlace, (program.alpha = alpha));
      if (!this.setState(r, at, depth, blend, alpha >= 0)) return;
      gl.drawElements(r[at + R.points] === 1 ? gl.POINTS : gl.TRIANGLES, r[at + R.count], gl.UNSIGNED_INT, 4 * r[at + R.first]);
      this.stats.draws++;
    };
    const [depth, blend] = [r[at + R.depth], r[at + R.blend]];
    if (!r[at + R.alpha]) return draw(depth, blend, -1);
    // The screen shall get another alpha than the one from the program. But if that
    // one is needed for blending (factors 4 and 5), a program can't put out both.
    // So draw it twice: first only colour, then only alpha. The second time, the
    // depth is that of the first (2: "equal"), if it was written.
    // 画面に、プログラムの計算とは別のアルファを書く。ただし、ブレンド（係数 4
    // と 5）で計算したアルファも必要なら、1 つのプログラムで両方は出力できな
    // い。その場合は 2 回描く。最初は色だけ、次にアルファだけ。深度を書いていれ
    // ば、2 回目の深度は 1 回目と同じになる（2: 等しい）。
    const alpha = (r[at + R.alpha] - 1) / 255;
    if (!(blend & 1 && blend & 8 && (((blend >> 8) & 6) === 4 || ((blend >> 5) & 6) === 4) && !(blend & 0x800))) return draw(depth, blend, alpha);
    draw(depth, blend & ~16, -1);
    draw((depth & 17) === 17 ? 1 | (2 << 1) : depth, blend & ~9, alpha);
  }

  /** Depth, blending and so on, from the registers 40 and 41: their bits are at
   *  BP_CHANGES and blending() in picture.ts. `constant`: alpha isn't blended, but
   *  simply written. False if nothing would be seen.
   *  深度やブレンドなどの設定。レジスタ 40 と 41 から決まり、ビットの意味は
   *  picture.ts の BP_CHANGES と blending()にある。`constant`: アルファはブレンド
   *  せず、そのまま書く。何も見えないなら false。 */
  private setState(r: Int32Array, at: number, depth: number, blend: number, constant: boolean): boolean {
    const { gl, scale } = this;
    const cull = r[at + R.cull];
    if (cull === 3) return false;
    // "Scissor": the part of the screen to draw to. It may begin outside.
    // 「シザー」（scissor）は、スクリーンのうち描画してよい範囲。スクリーンの外
    // から始まることもある。
    const x = Math.max(r[at + R.x], 0);
    const y = Math.max(r[at + R.y], 0);
    const [w, h] = [r[at + R.x] + r[at + R.width] - x, r[at + R.y] + r[at + R.height] - y];
    if (w <= 0 || h <= 0) return false;
    const state = `${depth},${blend},${constant},${cull},${x},${y},${w},${h}`;
    if (state === this.last.state) return true;
    this.last.state = state;
    gl.scissor(x * scale, y * scale, w * scale, h * scale);
    if (cull) {
      gl.enable(gl.CULL_FACE);
      gl.cullFace(cull === 1 ? gl.BACK : gl.FRONT);
    } else gl.disable(gl.CULL_FACE);
    if (depth & 1) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.NEVER + ((depth >> 1) & 7)); // the same order: never, <, =, <=, >, !=, >=, always
                                                   // 順番は同じ: never、<、=、<=、>、!=、>=、always
      gl.depthMask((depth & 16) !== 0);
    } else gl.disable(gl.DEPTH_TEST); // which also means that no depth is written
                                      // 深度の書き込みもされなくなる
    const colour = (blend & 8) !== 0;
    gl.colorMask(colour, colour, colour, (blend & 16) !== 0);
    if (blend & 1) {
      gl.enable(gl.BLEND);
      if (blend & 0x800) { // the old colour minus the new one, whatever the factors are
                           // 係数に関係なく、元の色から新しい色を引く
        gl.blendEquationSeparate(gl.FUNC_REVERSE_SUBTRACT, constant ? gl.FUNC_ADD : gl.FUNC_REVERSE_SUBTRACT);
        gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, constant ? gl.ZERO : gl.ONE);
      } else {
        gl.blendEquation(gl.FUNC_ADD);
        // By number. 2 and 3 are "the other colour", so they depend on which of
        // the two is multiplied. WebGL has each "1 minus" right behind its factor.
        // 番号で選ぶ。2 と 3 は「もう一方の色」なので、どちらの色に掛けるか
        // によって変わる。WebGL の定数では、どの係数も、すぐ次の値が「1 から引
        // いたもの」になっている。
        const factors = (other: number): number[] =>
          [gl.ZERO, gl.ONE, other, other + 1, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA];
        const [source, target] = [factors(gl.DST_COLOR)[(blend >> 8) & 7], factors(gl.SRC_COLOR)[(blend >> 5) & 7]];
        gl.blendFuncSeparate(source, target, constant ? gl.ONE : source, constant ? gl.ZERO : target);
      }
    } else gl.disable(gl.BLEND);
    return true;
  }

  /** From the screen to a texture. By drawing a triangle, since a program can put
   *  the parts of the colours elsewhere, and read depths; WebGL's own ways to copy
   *  can't. If the copy is half as large, smoothing mixes four pixels to one.
   *  スクリーンからテクスチャにコピーする。三角形を描くのは、プログラムなら色の
   *  成分を別の場所に入れたり、深度を読んだりできるため。WebGL のコピー機能では
   *  できない。半分の大きさでコピーするときは、フィルタリングによって 4 つの
   *  ピクセルが 1 つに混ざる。 */
  private copy(r: Int32Array, at: number): void {
    const { gl, scale } = this;
    this.resolveFor(r, at, (r[at + C.format] & 32) !== 0);
    const half = r[at + C.half];
    const [width, height] = [(r[at + C.width] >> half) * scale, (r[at + C.height] >> half) * scale];
    let image = this.images.get(r[at + C.texture]);
    if (!image || image.width !== width || image.height !== height || !image.target) {
      this.remove(r[at + C.texture]);
      this.images.set(r[at + C.texture], (image = this.newTarget(width, height)));
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, image.target);
    gl.viewport(0, 0, width, height);
    this.paint(r, at, r[at + C.format], false);
  }
  /** The triangle for that. `turned`: with the first row at the bottom.
   *  そのための三角形を描く。`turned`: 先頭の行を一番下にする。 */
  private paint(r: Int32Array, at: number, format: number, turned: boolean): void {
    const { gl } = this;
    for (const x of [gl.SCISSOR_TEST, gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE]) gl.disable(x);
    gl.colorMask(true, true, true, true);
    gl.useProgram(this.copyProgram);
    const [top, height] = [r[at + C.y] / HEIGHT, r[at + C.height] / HEIGHT];
    gl.uniform4f(this.copyPlaces.part, r[at + C.x] / WIDTH, turned ? top + height : top, r[at + C.width] / WIDTH, turned ? -height : height);
    gl.uniform1i(this.copyPlaces.format, format);
    if (this.flickerFilter) gl.uniform3i(this.copyPlaces.rows, r[at + C.above], r[at + C.sum] - r[at + C.above] - r[at + C.below], r[at + C.below]);
    else gl.uniform3i(this.copyPlaces.rows, 0, r[at + C.sum], 0);
    // The middle of a row, half a pixel from its edge. / 行の中心。縁から半ピクセルの位置。
    const [first, last] = [top + 0.5 / HEIGHT, top + height - 0.5 / HEIGHT];
    gl.uniform2f(this.copyPlaces.limits, r[at + C.limits] & 1 ? first : 0, r[at + C.limits] & 2 ? last : 1);
    gl.uniform1f(this.copyPlaces.gamma, 1 / GAMMA[r[at + C.gamma]]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.screen.texture);
    gl.bindSampler(0, null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.far);
    gl.bindSampler(1, null);
    gl.bindVertexArray(this.nothing);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Put the picture on the canvas, through the filter if there is one.
   *  画像をキャンバスに出す。フィルタがあれば、それを通す。 */
  private present(): void {
    const { gl, shown, filter, scale } = this;
    if (!shown) return;
    if (filter === "off") {
      this.show(shown, null);
      return;
    }
    if (!this.frame) {
      this.frame = this.newTarget(WIDTH * scale, SHOWN_HEIGHT * scale, Math.floor(Math.log2(WIDTH * scale)) + 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    }
    this.show(shown, this.frame);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (const x of [gl.SCISSOR_TEST, gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE]) gl.disable(x);
    gl.colorMask(true, true, true, true);
    gl.clearColor(0, 0, 0, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frame.texture);
    gl.bindSampler(0, null);
    gl.bindVertexArray(this.nothing);
    this.filters!.paint(filter, this.frame.width, this.frame.height);
  }

  /** With anti-aliasing: make one of four samples, in this part of `screen`. Before
   *  anything is read from there. (What to read isn't stretched or moved, as WebGL can't do
   *  that at the same time.)
   *  アンチエイリアスを使うとき、4 つのサンプルを 1 つにまとめて、`screen` のこの部分に書
   *  く。`screen` から何かを読む前に呼ぶ。（同時に拡大や移動をすることは、WebGL ではでき
   *  ない。） */
  private resolve(x: number, y: number, width: number, height: number, depths: boolean): void {
    const { gl, scale, samples } = this;
    if (!samples) return;
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, samples.target);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.screen.target);
    const [left, top] = [Math.max(x, 0) * scale, Math.max(y, 0) * scale];
    const [right, bottom] = [Math.min(x + width, WIDTH) * scale, Math.min(y + height, HEIGHT) * scale];
    gl.blitFramebuffer(left, top, right, bottom, left, top, right, bottom, gl.COLOR_BUFFER_BIT | (depths ? gl.DEPTH_BUFFER_BIT : 0), gl.NEAREST);
    gl.enable(gl.SCISSOR_TEST);
  }
  /** The part that a copy reads, with a row more on both sides for the flicker filter.
   *  コピーが読む部分。ちらつき防止フィルターのために、上下に 1 行ずつ広げる。 */
  private resolveFor(r: Int32Array, at: number, depths: boolean): void {
    this.resolve(r[at + C.x], r[at + C.y] - 1, r[at + C.width], r[at + C.height] + 2, depths);
  }

  /** To the canvas, turned around: its first row is the bottom one. If the canvas
   *  has another size, "blit" makes it fit. The scissor would count here, too. `to`: into
   *  this image instead, which isn't turned around.
   *  上下を反転してキャンバスに出す。キャンバスでは、先頭の行が一番下になる
   *  ため。大きさが違えば、"blit"が合わせてくれる。シザーはここでも効くので、
   *  切っておく。`to` があれば、キャンバスではなくその画像に、反転せずに出す。 */
  private show(r: Int32Array, to: Image | null): void {
    const { gl, scale } = this;
    const { width, height } = to ?? this.canvas;
    let [from, x, y, w, h] = [this.screen.target, r[C.x] * scale, r[C.y] * scale, r[C.width] * scale, r[C.height] * scale];
    const image = this.images.get(r[C.texture]); // a picture that the processor has written, or one from a save state
                                                 // プロセッサが書いた画像か、ステートの画像
    if (image) {
      // To be read by a blit, it has to belong to a framebuffer.
      // ブリットで読むには、フレームバッファに取り付ける必要がある。
      image.target ??= gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, image.target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, image.texture, 0);
      [from, x, y, w, h] = [image.target, 0, 0, image.width, image.height];
    } else {
      this.resolveFor(r, 0, false);
      if (r[C.sum] !== 64 || r[C.gamma] || (this.flickerFilter && r[C.above] + r[C.below])) { // not as it is: format 6 is all colours
                                                                                              // そのままではない場合。形式 6 はすべての色
        gl.bindFramebuffer(gl.FRAMEBUFFER, to?.target ?? null);
        gl.viewport(0, 0, width, height);
        this.paint(r, 0, 6, !to);
        return;
      }
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, from);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, to?.target ?? null);
    // A canvas that has a new size counts as empty until something is drawn or cleared, and
    // in Chrome, a blit alone isn't enough: it stays black.
    // 大きさを変えたキャンバスは、描画か消去をするまで空とみなされる。Chrome では、ブリット
    // だけでは足りず、黒いままになる。
    if (!to) gl.clear(gl.COLOR_BUFFER_BIT);
    gl.blitFramebuffer(x, y, x + w, y + h, 0, to ? 0 : height, width, to ? height : 0, gl.COLOR_BUFFER_BIT, gl.LINEAR);
  }

  /** What follows after SHOW, but only when nobody needs the picture any more.
   *  SHOW の後の消去。画像がもう要らなくなってから行う。 */
  private clearShown(): void {
    if (this.uncleared) this.clear(this.shown!, 0);
    this.uncleared = false;
  }

  /** After a copy, the part of the screen that was copied can be cleared for the
   *  next picture. The scissor limits it, and colour and depth are only cleared if
   *  the game allows writing them.
   *  コピーのあと、コピーした範囲を次の画像のために消去できる。範囲はシザーで
   *  限る。色と深度は、ゲームが書き込みを許しているときだけ消す。 */
  private clear(r: Int32Array, at: number): void {
    if (!r[at + C.clear]) return;
    const { gl, scale } = this;
    this.toScreen();
    const colour = r[at + C.colour];
    gl.scissor(r[at + C.x] * scale, r[at + C.y] * scale, r[at + C.width] * scale, r[at + C.height] * scale);
    gl.clearColor(((colour >> 16) & 255) / 255, ((colour >> 8) & 255) / 255, (colour & 255) / 255, (colour >>> 24) / 255);
    gl.clearDepth(r[at + C.depthValue] / 0xffffff);
    const visible = (r[at + C.blend] & 8) !== 0;
    gl.colorMask(visible, visible, visible, (r[at + C.blend] & 16) !== 0);
    gl.depthMask((r[at + C.depth] & 16) !== 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  }

  // ---- settings, save states / 設定、ステートセーブ ------------------------------------

  /** Make the picture that is seen an image of its own, so that the screen can be cleared.
   *  表示中の画像を独立した画像にして、スクリーンを消去できるようにする。 */
  private keepShown(): void {
    const { scale, shown } = this;
    if (shown && shown[C.texture] !== SHOWN) {
      const image = this.newTarget(WIDTH * scale, SHOWN_HEIGHT * scale);
      this.show(shown, image);
      this.clearShown();
      this.showLater(image);
    }
    this.gl.bindVertexArray(this.nothing);
  }
  /** From now on, this is the picture that is seen. It goes when the next one begins.
   *  これからは、この画像が表示中の画像になる。次の画像が始まると消える。 */
  private showLater(image: Image): void {
    this.images.set(SHOWN, image);
    this.gone = [...this.gone, SHOWN];
    this.shown = new Int32Array(RECORD);
    this.shown[0] = SHOW;
    this.shown[C.texture] = SHOWN;
  }

  /** The screen's depths, as an image with their 24 bits in red, green and blue.
   *  スクリーンの深度を、24 ビットが赤、緑、青に分かれた画像にする。 */
  private depthImage(): Image {
    const r = new Int32Array(RECORD);
    r[C.texture] = DEPTH;
    [r[C.width], r[C.height], r[C.format]] = [WIDTH, HEIGHT, 32 | 6];
    this.copy(r, 0);
    const image = this.images.get(DEPTH)!;
    this.images.delete(DEPTH);
    return image;
  }

  private fillScreen(colours: Image, depths: Image): void {
    const { gl } = this;
    this.toScreen();
    for (const x of [gl.SCISSOR_TEST, gl.BLEND, gl.CULL_FACE]) gl.disable(x);
    gl.colorMask(true, true, true, true);
    gl.enable(gl.DEPTH_TEST); // or no depth is written / 無効だと、深度は書かれない
    gl.depthFunc(gl.ALWAYS);
    gl.depthMask(true);
    gl.useProgram(this.fillProgram);
    gl.uniform4f(gl.getUniformLocation(this.fillProgram, "part"), 0, 0, 1, 1);
    [colours, depths].forEach(({ texture }, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.bindSampler(unit, null);
    });
    // The bits of a depth can't be mixed with those of its neighbour.
    // 深度のビットを、隣の深度のビットと混ぜてはならない。
    for (const which of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, which, gl.NEAREST);
    gl.bindVertexArray(this.nothing);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Between two pictures. What is on the screen stays there.
   *  画像と画像の間に呼ぶ。スクリーンの内容はそのまま残る。 */
  setLook({ antialias, flickerFilter, filter, width, height }: Look): void {
    const { gl, canvas, scale, samples } = this;
    if (antialias !== (samples !== null)) {
      this.keepShown();
      if (samples) {
        this.resolve(0, 0, WIDTH, HEIGHT, true);
        this.samples = null;
        gl.deleteFramebuffer(samples.target);
        for (const b of samples.buffers) gl.deleteRenderbuffer(b);
      } else {
        const depths = this.depthImage();
        const target = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, target);
        const buffers = [[gl.RGBA8, gl.COLOR_ATTACHMENT0], [gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT]].map(([format, place]) => {
          const buffer = gl.createRenderbuffer();
          gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
          gl.renderbufferStorageMultisample(gl.RENDERBUFFER, SAMPLES, format, WIDTH * scale, HEIGHT * scale);
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, place, gl.RENDERBUFFER, buffer);
          return buffer;
        });
        this.samples = { target, buffers };
        this.fillScreen(this.screen, depths);
        this.discard(depths);
      }
    }
    this.flickerFilter = flickerFilter;
    this.filter = "off";
    if (filter !== "off" && width && height) {
      try {
        (this.filters ??= FilterRenderer.within(gl)).prepare(filter);
        this.filter = filter;
      } catch (error) {
        this.problems.add(String(error));
      }
    }
    const [w, h] = this.filter === "off" ? [WIDTH, SHOWN_HEIGHT] : [width, height];
    if (canvas.width !== w || canvas.height !== h) [canvas.width, canvas.height] = [w, h]; // empties it / 中身は消える
    this.present();
  }

  private discard({ texture, target }: Image): void {
    this.gl.deleteTexture(texture);
    if (target) this.gl.deleteFramebuffer(target);
  }

  /**
   * For a save state: everything that exists only here. The game made these images from its
   * screen, and never sees them itself, so the console's part of the state doesn't have them.
   *
   *   the images with these numbers (PictureMaker.images)
   *   what the canvas shows
   *   the screen, colours and depths, as the last picture left it
   *
   * Each has its width and height in front, 0 if there is none. Reading from the graphics
   * chip means to wait until it's done with everything, which takes some milliseconds.
   *
   * ステートセーブのために、ここにしかないものをすべて返す。これらはゲームがスクリーンから
   * 作ったもので、ゲーム自身が見ることはなく、ステートの本体側の部分には含まれていない。
   *
   *   指定された番号の画像（PictureMaker.images）
   *   キャンバスに表示中の画像
   *   最後の画像を描き終えた時点での、スクリーンの色と深度
   *
   * それぞれの前に幅と高さが付く。画像がなければ 0。グラフィックスチップから読むには、
   * チップがすべてを終えるのを待つ必要があり、数ミリ秒かかる。
   */
  save(images: readonly number[]): Uint8Array<ArrayBuffer> {
    const { gl } = this;
    // Phones may take the graphics chip away from a page that nobody sees. Then there's
    // nothing left to save, and nothing works before the page is loaded anew.
    // スマートフォンは、見えていないページからグラフィックスチップを取り上げることがある。
    // そうなると保存できるものは残っておらず、ページを開き直すまで何も動かない。
    if (gl.isContextLost()) return new Uint8Array(0);
    this.keepShown();
    const w = new StateWriter(1 << 23);
    const write = (image: Image | undefined): void => {
      const { width, height, target } = image?.target ? image : { width: 0, height: 0, target: null };
      w.u32(width);
      w.u32(height);
      if (!width) return;
      const pixels = new Uint8Array(4 * width * height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      w.bytes(pixels);
    };
    w.u32(images.length);
    for (const id of images) write(this.images.get(id));
    write(this.images.get(SHOWN));
    this.resolve(0, 0, WIDTH, HEIGHT, true);
    write(this.screen);
    const depths = this.depthImage();
    write(depths);
    this.discard(depths);
    return w.finish();
  }

  /** The other way round. The images may have other numbers now, but in the same order. All
   *  textures from before are gone. Without data, it's as if just switched on.
   *  その逆を行う。画像の番号は変わっているかもしれないが、順序は同じ。それまでのテクス
   *  チャはすべて消える。データが空なら、電源を入れた直後の状態になる。 */
  load(data: Uint8Array, images: readonly number[]): void {
    const { gl } = this;
    for (const id of [...this.images.keys()]) this.remove(id);
    [this.gone, this.shown, this.uncleared] = [[], null, false];
    if (!data.length) {
      this.toScreen();
      gl.scissor(0, 0, WIDTH * this.scale, HEIGHT * this.scale);
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      gl.clearColor(0, 0, 0, 0);
      gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      return;
    }
    const r = new StateReader(data);
    const read = (): Image | null => {
      const [width, height] = [r.u32(), r.u32()];
      if (!width) return null;
      const pixels = new Uint8Array(4 * width * height);
      r.bytes(pixels);
      const image = this.newTarget(width, height);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return image;
    };
    for (let i = 0, n = r.u32(); i < n; i++) {
      const image = read();
      if (image && i < images.length) this.images.set(images[i], image);
    }
    const [shown, colours, depths] = [read(), read()!, read()!];
    this.fillScreen(colours, depths);
    this.discard(colours);
    this.discard(depths);
    if (!shown) return;
    this.showLater(shown);
    this.present();
  }
}
