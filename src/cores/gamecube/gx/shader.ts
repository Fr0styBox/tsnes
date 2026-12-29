/**
 * From the graphics chip's settings to programs for today's ("shaders").
 *
 * The GameCube's chip can't be programmed, but it has so many switches that
 * it comes close. All of them together would make a program that is much too
 * slow, since most are off. So each combination that a game uses gets a
 * program of its own, with only what is on. Melee needs about 130 in its
 * first two fights.
 *
 * What isn't a switch but a number, such as a colour or a matrix, isn't part
 * of the program (picture.ts, "Blocks"). Otherwise there would be thousands.
 *
 * There are always two: the VERTEX program runs once for each vertex, and
 * says where on the screen it is, how light falls on it, and where in the
 * textures it is. It does the work of XF. The graphics chip then finds the
 * pixels of each triangle, and for each of them runs the PIXEL program, with
 * values in between those of the three corners. It does the work of TEV.
 *
 * The language is GLSL ES 3.00, that of WebGL 2. To see a finished program,
 * print one in tests/gamecube-gx.spec.ts. The settings come from picture.ts
 * (ProgramKey), and web/gamecube/renderer.ts compiles the result.
 *
 * グラフィックスチップの設定を、今のグラフィックスチップで動くプログラム
 * （シェーダー）に変換する。
 *
 * ゲームキューブのチップはプログラムできないが、スイッチがとても多く、それに
 * 近いことができる。すべてのスイッチに対応したプログラムを 1 つ作ると、ほとんど
 * が使われないまま、遅すぎるものになる。そこで、ゲームが使う組み合わせごとに、
 * オンになっているものだけを含む専用のプログラムを作る。大乱闘
 * スマッシュブラザーズ DX では、最初の 2 試合で約 130 個になる。
 *
 * 色や行列のように、スイッチではなく数値であるものは、プログラムには含めない
 * （picture.ts の「ブロック」）。含めると、プログラムが何千個にもなってしまう。
 *
 * プログラムは必ず 2 つで 1 組になる。頂点プログラムは頂点ごとに 1 回実行され、
 * 画面上の位置、光の当たり方、テクスチャ内の位置を求める。XF の仕事に当たる。
 * その後、グラフィックスチップが各三角形に含まれるピクセルを求め、1 つごとに
 * ピクセルプログラムを実行する。渡される値は、3 つの角の値の間を補間したもの。
 * こちらは TEV の仕事に当たる。
 *
 * 言語は GLSL ES 3.00 で、WebGL 2 の言語でもある。できあがったプログラムを見
 * たいときは、tests/gamecube-gx.spec.ts の中で表示させるとよい。設定は
 * picture.ts から届き（ProgramKey）、結果は web/gamecube/renderer.ts が
 * コンパイルする。
 */

import { type ProgramKey, readsExtras } from "./records";

/** The first lines of all programs. "highp" is 32 bits for each number; for some
 *  kinds, phones would take half of that.
 *  すべてのプログラムの先頭に置く行。"highp"は、数値 1 つに 32 ビットを使う
 *  という指定。種類によっては、スマートフォンだとその半分になってしまう。 */
const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp isampler2D;
`;

/** Does a stage use the constant that is chosen for it? `c` and `a` are its two
 *  registers, see combine(): each has four inputs, and 14 (for alpha 6) is the
 *  constant.
 *  ステージは、選ばれている定数を実際に使うか。`c` と `a` はそのステージの 2 つ
 *  のレジスタ（combine()を参照）。どちらにも入力が 4 つあり、14（アルファでは
 *  6）が定数を表す。 */
const usesConstant = (c: number, a: number): boolean =>
  [12, 8, 4, 0].some((s) => ((c >> s) & 15) === 14) || [13, 10, 7, 4].some((s) => ((a >> s) & 7) === 6);

/** What a program reads of the table of colours (picture.ts, addColours): which
 *  of the four registers, and whether it needs constants. The vertex program
 *  looks it up and passes it on: that is once per vertex, not per pixel.
 *  (Colour inputs 0 to 7 are the registers, each as colour and as alpha; alpha
 *  inputs 0 to 3 are the same registers.)
 *  プログラムが色の表（picture.ts の addColours）から何を読むか。4 つのレジスタ
 *  のうちどれか、定数が必要か、の 2 つを調べる。表を引くのは頂点プログラムで、
 *  値はピクセルプログラムに渡す。こうすると、ピクセルごとではなく頂点ごとに 1
 *  回で済む。（色の入力 0〜7 はレジスタで、それぞれ色として使う場合とアルファ
 *  として使う場合がある。アルファの入力 0〜3 も同じレジスタ。） */
function coloursOf({ stages }: ProgramKey): { registers: number[]; constants: boolean } {
  const read = new Set<number>();
  let constants = false;
  for (let i = 0; i < stages.length; i += 4) {
    const [c, a] = [stages[i], stages[i + 1]];
    for (const s of [12, 8, 4, 0]) if (((c >> s) & 15) < 8) read.add(((c >> s) & 15) >> 1);
    for (const s of [13, 10, 7, 4]) if (((a >> s) & 7) < 4) read.add((a >> s) & 7);
    constants ||= usesConstant(c, a);
  }
  return { registers: [...read].sort(), constants };
}
/** The variables for that. "flat": they aren't a mixture of the three corners,
 *  but the same for the whole triangle.
 *  そのための変数。"flat"は、3 つの角の値を混ぜず、三角形全体で同じ値にする
 *  という指定。 */
const passed = (key: ProgramKey, way: "in" | "out"): string => {
  const { registers, constants } = coloursOf(key);
  return registers.map((i) => `flat ${way} ivec4 start${i};\n`).join("") + (constants ? `flat ${way} ivec4 constants;\n` : "");
};

/** Lights 0 to 7 that are on for a channel: bits 2-5 and 11-14.
 *  チャンネルに対してオンになっている光源 0〜7: ビット 2-5 と 11-14。 */
const lightsOf = (control: number): number[] => {
  const mask = ((control >> 2) & 15) | ((control >> 7) & 0xf0);
  return [0, 1, 2, 3, 4, 5, 6, 7].filter((i) => (mask >> i) & 1);
};

/**
 * One channel: a colour or an alpha. Without light it's just the material's.
 * With it, light is added up, beginning with that of the surroundings, and
 * the material is multiplied by it. Both can be constant or come with the
 * vertex. `part` is "rgb" or "a". `control` is XF's register for it:
 *
 *   bit 0       material: constant, or the vertex's colour
 *   bit 1       with light
 *   bit 6       light of the surroundings: constant, or the vertex's colour
 *   bits 7-8    does it matter how the surface is turned? 0 no, 1 yes, 2 yes,
 *               but from behind, light doesn't become negative
 *   bits 9-10   1 a highlight, 3 a spotlight, else equally strong everywhere
 *
 * In the text, p is the vertex's place, n its normal. The product dot(n, to) is
 * 1 if the surface faces the light, and 0 if light only grazes it.
 *
 * The last step is done with whole numbers from 0 to 255, as on the chip. It multiplies
 * by up to 256 and divides by that, rounding down: full light leaves the material as it
 * is, but half of 1 is 0. (GLSL's colours go from 0 to 1, hence all the 255s.)
 *
 * 1 つのチャンネル、つまり色またはアルファを計算する。光を使わなければ、
 * マテリアル（素材の色）がそのまま結果になる。使う場合は、環境光から始めて光を
 * 足していき、その合計をマテリアルに掛ける。環境光とマテリアルは、それぞれ定数
 * でも、頂点が持つ色でもよい。`part` は"rgb"か"a"。`control` はこのチャンネルの
 * XF レジスタ:
 *
 *   ビット 0     マテリアル: 定数か、頂点の色か
 *   ビット 1     光を使う
 *   ビット 6     環境光: 定数か、頂点の色か
 *   ビット 7-8   面の向きを考慮するか。0 しない、1 する、2 するが、
 *                裏側から当たる光を負の値にしない
 *   ビット 9-10  1 ハイライト、3 スポットライト、それ以外はどこでも同じ強さ
 *
 * 生成するコードの中では、p が頂点の位置、n がその法線。内積 dot(n, to)は、面が
 * 光の方を向いていれば 1、光が面をかすめるだけなら 0 になる。
 *
 * 最後の計算は、チップと同じく 0〜255 の整数で行う。最大 256 を掛けて 256 で割り、端
 * 数は切り捨てる。光が最大ならマテリアルの色はそのままだが、1 の半分は 0 になる。
 * （GLSL の色は 0〜1 なので、255 が何度も出てくる。）
 */
function channel(i: number, control: number, part: "rgb" | "a"): string {
  const type = part === "a" ? "float" : "vec3";
  const own = `colour${i}.${part}`;
  const material = control & 1 ? own : `l.material[${i}].${part}`;
  if (!(control & 2)) return `  result${i}.${part} = ${material};\n`;
  const attenuation = (control >> 9) & 3;
  const diffuse = (control >> 7) & 3;
  let text = `  { ${type} sum = ${control & 64 ? own : `l.ambient[${i}].${part}`};\n`;
  for (const n of lightsOf(control)) {
    const light = `l.lights[${n}]`;
    text += "    { ";
    if (attenuation === 3) { // a spotlight: weaker with the angle and the distance
                             // スポットライト: 角度と距離に応じて弱くなる
      text += `vec3 to = ${light}.position.xyz - p; float d = length(to); to /= d;
      float angle = max(dot(to, ${light}.direction.xyz), 0.0);
      float weight = max(dot(${light}.angle.xyz, vec3(1, angle, angle * angle)), 0.0) / dot(${light}.distance.xyz, vec3(1, d, d * d));\n`;
    } else if (attenuation === 1) { // a highlight: "direction" is halfway between the light and us
                                    // ハイライト: "direction"は、光源の方向と視点の方向の中間
      text += `vec3 to = normalize(${light}.position.xyz - p);
      float angle = dot(n, to) >= 0.0 ? max(dot(n, ${light}.direction.xyz), 0.0) : 0.0;
      vec3 far = ${diffuse ? `normalize(${light}.distance.xyz)` : `${light}.distance.xyz`};
      float weight = max(dot(${light}.angle.xyz, vec3(1, angle, angle * angle)), 0.0) / dot(far, vec3(1, angle, angle * angle));\n`;
    } else text += `vec3 to = normalize(${light}.position.xyz - p); float weight = 1.0;\n`;
    if (diffuse) text += `      weight *= ${diffuse === 2 ? "max(dot(n, to), 0.0)" : "dot(n, to)"};\n`;
    text += `      sum += weight * ${light}.colour.${part}; }\n`;
  }
  return `${text}    sum = floor(clamp(sum, 0.0, 1.0) * 255.0 + 0.5);
    result${i}.${part} = floor(floor(${material} * 255.0 + 0.5) * (sum + floor(sum / 128.0)) / 256.0) / 255.0; }\n`;
}

/** The two tangents of a vertex, in its second table (EXTRA_WORDS in vertices.ts).
 *  頂点の 2 つの接線。2 つ目の表にある（vertices.ts の EXTRA_WORDS）。 */
const TANGENTS = ["intBitsToFloat(extra(4).xyz)", "vec3(intBitsToFloat(extra(4).w), intBitsToFloat(extra(5).xy))"];

/** Where a texture coordinate is made from: the position, the normal, a tangent (3, 4),
 *  or one of the vertex's own, which begin at 5. If `three` isn't set (bit 2 of the register),
 *  only two numbers of it count, and the third is 1.
 *  テクスチャ座標を何から作るか: 位置、法線、接線（3 と 4）、または頂点が持つ
 *  テクスチャ座標。
 *  最後のものは 5 から始まる。`three`（レジスタのビット 2）が立っていなければ、
 *  使うのは最初の 2 つの数だけで、3 つ目は 1 になる。 */
function source(row: number, three: boolean): string {
  if (row === 3 || row === 4) return `vec4(${TANGENTS[row - 3]}, 1)`;
  if (row > 6) return `vec4(intBitsToFloat(extra(${(row - 7) >> 1}).${row & 1 ? "xy" : "zw"}), 1, 1)`;
  if (row === 0) return three ? "vec4(position, 1)" : "vec4(position.xy, 1, 1)";
  if (row === 1) return three ? "vec4(normal.xyz * NORMAL, 1)" : "vec4(normal.xy * NORMAL, 1, 1)";
  return `vec4(${row === 6 ? "uv1" : "uv0"}, 1, 1)`;
}

/** Lines and points that are drawn as rectangles: move this corner of it away from the
 *  middle, by half the width. See expand() in picture.ts, also for what is in the table.
 *  A line isn't as wide in all directions: if it's rather flat, it's that high, else
 *  that wide. `across` is 0 on one side and 1 on the other, for texture coordinates: a
 *  point has both, but across a line, only the first one changes, however it lies.
 *  長方形として描く線と点。この角を、幅の半分だけ中心から離す。表の内容も含めて、
 *  picture.ts の expand()を参照。線の太さは、向きによって測り方が変わる。横に近い線
 *  では高さが、縦に近い線では幅が、その太さになる。`across` は一方の側で 0、もう一方
 *  で 1 になる値で、テクスチャ座標に使う。点では 2 つの座標が両方とも変わるが、線では
 *  向きに関係なく、1 つ目の座標だけが変わる。 */
const corner = (point: boolean): string => `  ivec4 end = extra(4);
  int side = end.w >> 16;
${point ? `  vec2 across = vec2(side & 1, side >> 1);
  place.xy += (across - 0.5) * t.pointSize * place.w;` : `  // Its direction on the screen, without dividing by w, which may be 0 or negative.
  // 画面の上での向き。w は 0 や負にもなるので、割らずに求める。
  vec4 there = project(moved(end.w & 0xffff, vec4(intBitsToFloat(end.xyz), 1)));
  vec2 along = abs(place.xy * there.w - there.xy * place.w);
  vec2 across = vec2(side, 0);
  place.xy += (along.x > along.y ? vec2(0, 1) : vec2(1, 0)) * (float(side) - 0.5) * t.pointSize * place.w;`}
`;

/** How far outside of the depths from 0 to 1 something may be. / 0〜1 の深度から、どれだけ外れてもよいか。 */
export const HAIR = 0.000001;

/** The place in a pixel, from its left and upper edge, that decides whether a triangle covers
 *  it, and that its colours and texture coordinates are calculated for. Measured by Dolphin's
 *  hardware test gxtest/rasterization, by drawing very narrow rectangles.
 *  三角形がピクセルを覆うかどうかを判定する、ピクセル内の位置（左端と上端から測る）。色
 *  とテクスチャ座標も、この位置について計算する。Dolphin のハードウェアテスト
 *  gxtest/rasterization が、とても細い長方形を描いて測った値。 */
export const SAMPLE = 7 / 12;

/**
 * The vertex program.
 *
 * What it reads: the blocks "Transform" and "Lights", which transformBlock() and
 * lightBlock() in picture.ts have filled; the two tables, as textures; and the
 * vertex itself (vertices.ts). `which` has the numbers of its matrix and of its
 * colours. In a table, 128 entries are next to each other in a row, and a matrix
 * is six texels of four numbers: three rows for the position, three for the
 * normal. An entry for colours is five texels.
 *
 * What it does, in this order: matrix, projection, light, texture coordinates.
 * The last are made in two steps. The first multiplies one of the inputs with a
 * matrix, and that way, textures are moved, turned, or projected onto things.
 * The second one, if there is one, does it again with another matrix. Register
 * 1040 + n says how, for coordinate n:
 *
 *   bit 1        three numbers, to be divided by the third for each pixel
 *   bit 2        the input has three numbers, too
 *   bits 4-6     0 as described, 1 for bumps, 2 or 3 the first or second colour
 *   bits 7-11    the input, see source()
 *   bits 12-14   for bumps: which coordinate to begin with
 *   bits 15-17   for bumps: which light
 *
 * 頂点プログラム。
 *
 * 読み込むもの: picture.ts の transformBlock()と lightBlock()が値を入れた
 * ブロック"Transform"と"Lights"、テクスチャの形にした 2 つの表、そして頂点
 * そのもの（vertices.ts）。`which` には、頂点が使う行列の番号と色の番号が入って
 * いる。表では、1 行に 128 項目が並ぶ。行列 1 つは、4 つの数を持つテクセル 6 個
 * 分で、3 行が位置用、3 行が法線用。色の項目 1 つはテクセル 5 個分になる。
 *
 * 処理の順番: 行列、投影、光、テクスチャ座標。テクスチャ座標は 2 段階で作る。1
 * 段階目では、入力の 1 つに行列を掛ける。この方法で、テクスチャを動かしたり、回
 * したり、物に投影したりできる。2 段階目がある場合は、別の行列でもう一度同じ
 * ことをする。座標 n の作り方はレジスタ 1040 + n で決まる:
 *
 *   ビット 1      数値を 3 つ作り、ピクセルごとに 3 つ目で割る
 *   ビット 2      入力も 3 つの数を使う
 *   ビット 4-6    0 上の説明のとおり、1 バンプ用、2 と 3 は 1 つ目、2 つ目の色
 *   ビット 7-11   入力。source() を参照
 *   ビット 12-14  バンプ用: どの座標から始めるか
 *   ビット 15-17  バンプ用: どの光源か
 */
export function vertexShader(key: ProgramKey): string {
  const { channels, control, coordinates, second } = key;
  const extra = key.extra ?? 0;
  const extras = extra !== 0 || coordinates.some(readsExtras);
  let text = `${HEAD}
layout(std140) uniform Transform {
  vec4 projection; vec2 projection2; float ortho, pointSize;
  vec2 size, origin; float depthRange, depthFar, offset, base;
  vec4 matrix[${6 * Math.max(coordinates.length, 1)}];
} t;
struct Light { vec4 colour, angle, distance, position, direction; };
layout(std140) uniform Lights { vec4 ambient[2], material[2]; Light lights[8]; } l;
uniform sampler2D matrices;
uniform isampler2D colours;
${extras ? "uniform isampler2D extras;\n" : ""}uniform float zoom; // pixels that we draw for one of the console's / 本体の 1 ピクセルを何ピクセルで描くか

layout(location = 0) in vec3 position;
layout(location = 1) in vec4 normal;
layout(location = 2) in vec4 colour0;
layout(location = 3) in vec4 colour1;
layout(location = 4) in uint which;
layout(location = 5) in vec2 uv0;
layout(location = 6) in vec2 uv1;
out vec4 light0, light1;
${coordinates.map((_, i) => `out vec3 at${i};\n`).join("")}${passed(key, "out")}
const float NORMAL = 2.0; // 16 bits with 14 behind the point, but WebGL thinks 15
                          // 16 ビットのうち小数部は 14 ビットだが、WebGL は 15 ビットとして扱う

vec4 row(int n, int i) { return texelFetch(matrices, ivec2((n & 127) * 6 + i, n >> 7), 0); }
ivec4 colour(int n, int i) { return texelFetch(colours, ivec2((n & 127) * 5 + i, n >> 7), 0); }
${extras ? "ivec4 extra(int i) { int n = gl_VertexID - int(t.base); return texelFetch(extras, ivec2((n & 127) * 6 + i, n >> 7), 0); }\n" : ""}
vec3 moved(int m, vec4 v) { return vec3(dot(row(m, 0), v), dot(row(m, 1), v), dot(row(m, 2), v)); }

// Projection, and then to pixels. (Everything still has to be divided by w.)
// 投影し、その後ピクセルに直す。（この時点では、どの値もまだ w で割る前。）
vec4 project(vec3 p) {
  bool level = mod(t.ortho, 2.0) != 0.0;
  float w = level ? 1.0 : -p.z;
  float k = level ? 1.0 : p.z;
  vec2 xy = vec2(t.projection.x * p.x + t.projection.y * k, t.projection.z * p.y + t.projection.w * k);
  float z = t.projection2.x * p.z + t.projection2.y;
  return vec4(xy * t.size + w * t.origin, z * t.depthRange + w * t.depthFar, w);
}

void main() {
  int m = int(which & 0xffffu);
  vec3 p = moved(m, vec4(position, 1));
  vec3 n = vec3(dot(row(m, 3).xyz, normal.xyz), dot(row(m, 4).xyz, normal.xyz), dot(row(m, 5).xyz, normal.xyz));
  n = dot(n, n) > 0.0 ? normalize(n) : n;

  vec4 place = project(p);
  // What is nearer than allowed by a hair, or farther, counts as on the limit. The chip's
  // numbers are less exact than ours, so it doesn't notice. But here, a picture that is
  // drawn exactly on the limit would be cut off because of rounding.
  // 描ける範囲より、ほんのわずかに手前か奥にあるものは、境界の上にあるとみなす。チップ
  // の数値はここでの計算ほど正確ではないので、その差に気づかない。そのままでは、境界
  // ちょうどに描かれた絵が、丸めのせいで切り取られてしまう。
  float hair = place.w * ${HAIR};
  if (place.z > place.w && place.z < place.w + hair) place.z = place.w;
  if (place.z < 0.0 && place.z > -hair) place.z = 0.0;
  // Games can switch this limit off. Then a triangle is drawn as a whole, unless all of it
  // is beyond the limit. WebGL can't do that, so move corners from there to just behind the
  // limit: nothing is left of a triangle that has all three there, and next to nothing is
  // missing from others. (Depths in between are then not quite the same.) Dolphin's hardware
  // test gxtest/clipping has both cases.
  // ゲームは、この制限をなくすこともできる。すると三角形は、全体が範囲の外にない限り、
  // 切り取られずに描かれる。WebGL にはその機能がないので、外にある角を、境界のすぐ外側に
  // 移す。3 つとも外にある三角形は何も残らず、それ以外の三角形はほとんど欠けない。（そ
  // のため、途中の深度は少し変わる。）どちらの場合も、Dolphin のハードウェアテスト
  // gxtest/clipping にある。
  if (t.ortho >= 2.0 && place.w > 0.0) place.z = clamp(place.z, -2.0 * hair, place.w + 2.0 * hair);
${extra & 6 ? corner((extra & 4) !== 0) : ""}
  // To decide whether a pixel is inside of a triangle, WebGL looks at its middle, and the
  // chip at a place a little to the right and below: see SAMPLE. Move everything by the
  // difference to the other side, and it comes out the same.
  // ピクセルが三角形の内側にあるかどうかを、WebGL はピクセルの中央で判定するが、チップは
  // それより少し右下で判定する（SAMPLE を参照）。その差の分だけ全体を逆向きに動かせば、同じ結果になる。
  place.xy -= place.w * ${(SAMPLE - 0.5).toFixed(6)} / zoom;
  // From pixels to what WebGL wants: -1 to 1 for the whole screen.
  // ピクセルから、WebGL の座標（画面全体が -1〜1）に直す。
  gl_Position = vec4(place.xy / vec2(320, 264) - place.w, 2.0 * place.z - place.w, place.w);
  gl_PointSize = t.pointSize * zoom; // only used for points / 点を描くときだけ使う

  vec4 result0 = vec4(1), result1 = vec4(1);
`;
  for (let i = 0; i < channels; i++) text += channel(i, control[i], "rgb") + channel(i, control[2 + i], "a");
  text += "  light0 = result0;\n  light1 = result1;\n";
  // From the table of colours: texels 0 to 3 are the registers, 4 the constants.
  // 色の表から読む。テクセル 0〜3 がレジスタ、4 が定数。
  const { registers, constants } = coloursOf(key);
  for (const i of registers) text += `  start${i} = colour(int(which >> 16), ${i});\n`;
  if (constants) text += "  constants = colour(int(which >> 16), 4);\n";
  coordinates.forEach((c, i) => {
    const type = (c >> 4) & 7;
    // The matrix is the same for the whole draw, or each vertex says which of the big
    // table it uses.
    // 行列は、DRAW 全体で同じか、大きな表のどれを使うかを頂点ごとに指定する。
    const matrix = (k: number): string => (extra & 1 && k < 3 ? `row(own, ${k})` : `t.matrix[${6 * i + k}]`);
    if (type === 1) {
      // For bumps. A texture has their heights, and is read twice, by two stages: the
      // second time a little moved towards the light. The difference is large where
      // the height changes in that direction. How far depends on how the light falls
      // along the surface, for which there are the two tangents.
      // バンプ（凹凸）用。高さを入れたテクスチャを、2 つのステージで 2 回読む。2 回目
      // は、光の方へ少しずらして読む。その方向に高さが変わる場所では、2 つの差が
      // 大きくなる。どれだけずらすかは、面に沿って光がどう当たるかで決まり、そのため
      // に 2 つの接線がある。
      const [from, light] = [(c >> 12) & 7, (c >> 15) & 7];
      const along = (k: number): string => `dot(to, vec3(dot(row(m, 3).xyz, ${TANGENTS[k]}), dot(row(m, 4).xyz, ${TANGENTS[k]}), dot(row(m, 5).xyz, ${TANGENTS[k]})))`;
      text += `  { vec3 to = normalize(l.lights[${light}].position.xyz - p);
    at${i} = ${from < i ? `at${from}` : "vec3(uv0, 1)"} + vec3(${along(0)},\n      ${along(1)}, 0); }\n`;
      return;
    }
    if (type >= 2) { // a colour as a place in a texture: for cartoons
                     // 色をテクスチャ内の位置として使う。アニメ調の陰影に使われる
      text += `  at${i} = vec3(result${type === 3 ? 1 : 0}.rg, 1);\n`;
      return;
    }
    text += `  { ${extra & 1 ? `int own = extra(3)[${i >> 1}] >> ${16 * (i & 1)} & 0xffff; ` : ""}vec4 s = ${source((c >> 7) & 31, (c & 4) !== 0)};
    vec3 q = vec3(dot(${matrix(0)}, s), dot(${matrix(1)}, s), ${c & 2 ? `dot(${matrix(2)}, s)` : "1.0"});\n`;
    if (second[i] >= 0) {
      if (second[i]) text += "    q = normalize(q);\n";
      text += `    q = vec3(dot(${matrix(3)}, vec4(q, 1)), dot(${matrix(4)}, vec4(q, 1)), dot(${matrix(5)}, vec4(q, 1)));\n`;
    }
    text += `    at${i} = q; }\n`;
  });
  // Across a line or a point, see offsets() in picture.ts.
  // 線や点の端から端までの変化。picture.ts の offsets()を参照。
  coordinates.forEach((_, i) => {
    if ((extra >> (8 + i)) & 1) text += `  at${i}.xy += across * t.offset;\n`;
  });
  return `${text}}\n`;
}

// ---- pixels / ピクセル ---------------------------------------------------------------

/**
 * TEV, the colour stages ("texture environment"). Each has four inputs, a to d,
 * for colour and for alpha, and calculates, with whole numbers where 255 is 1,
 *
 *   d + a * (1 - c) + b * c       (or minus; then times 1, 2, 4 or a half)
 *
 * or compares a with b, and adds c if it's larger. The result goes to one of
 * four registers, that later stages can use.
 *
 * Nearly everything can be expressed that way. A texture with light on it: b is
 * the texture, c the light, a and d are 0. A mixture of two textures: a is the
 * one from the stage before, b that of this stage, and c how much of it.
 *
 * Inputs by number: the four registers, each as colour and as alpha; the
 * stage's texture; its light ("ras", for the rasterizer that brings it); 1 and
 * a half; its constant; 0. The first register is called "previous", because
 * stages hand on their result in it. For alpha there are fewer.
 *
 * TEV（texture environment）は、色を作るステージの並び。各ステージは、色用と
 * アルファ用にそれぞれ 4 つの入力 a〜d を持ち、255 を 1 とみなす整数で次の計算
 * をする。
 *
 *   d + a * (1 - c) + b * c       （引き算も可。その後 1、2、4 倍か半分）
 *
 * または、a と b を比べ、a の方が大きければ c を足す。結果は 4 つのレジスタの
 * どれかに入り、後のステージで使える。
 *
 * これでほとんどのことが表せる。テクスチャに光を当てるなら、b がテクスチャ、c
 * が光、a と d は 0。2 つのテクスチャを混ぜるなら、a が前のステージの
 * テクスチャ、b がこのステージのテクスチャ、c が混ぜる割合になる。
 *
 * 入力の番号は順に、4 つのレジスタ（それぞれ色として、アルファとして）、
 * ステージのテクスチャ、ステージの光（"ras"。光の値を届けるラスタライザの略）、
 * 1 と 2 分の 1、ステージの定数、0。最初のレジスタが"previous"と呼ばれるのは、
 * 各ステージがここに結果を入れて次へ渡すため。アルファ用の入力はこれより
 * 少ない。
 */
const COLOUR_INPUT = [
  "prev.rgb", "prev.aaa", "c0.rgb", "c0.aaa", "c1.rgb", "c1.aaa", "c2.rgb", "c2.aaa",
  "tex.rgb", "tex.aaa", "ras.rgb", "ras.aaa", "ivec3(255)", "ivec3(128)", "constant.rgb", "ivec3(0)",
];
const ALPHA_INPUT = ["prev.a", "c0.a", "c1.a", "c2.a", "tex.a", "ras.a", "constant.a", "0"];
const REGISTER = ["prev", "c0", "c1", "c2"];

/** The constant of a stage: 0 to 7 are 8 eighths to 1 eighth, 12 to 15 one of
 *  four registers, and from 16 on one part of one: four times red, four times
 *  green and so on. A register is one number with 8 bits for each part.
 *  ステージの定数。0〜7 は 8 分の 8 から 8 分の 1 まで。12〜15 は 4 つの
 *  レジスタのどれか。16 からは、そのうち 1 つの成分だけで、赤が 4 つ、緑が 4
 *  つ、と続く。レジスタは 1 つの数で、成分ごとに 8 ビットを使う。 */
function constant(select: number, alpha: boolean): string {
  const all = (x: string): string => (alpha ? x : `ivec3(${x})`);
  if (select < 8) return all(String(Math.round((255 * (8 - select)) / 8)));
  if (select < 12) return all("0");
  if (select < 16) return alpha ? "0" : `(ivec3(constants.${"xyzw"[select - 12]}) >> ivec3(0, 8, 16) & 255)`;
  return all(`(constants.${"xyzw"[select & 3]} >> ${8 * ((select - 16) >> 2)} & 255)`);
}

/**
 * One stage's calculation, from the number that describes it: the registers
 * c0 + 2n for colour, c1 + 2n for alpha.
 *
 *   colour   bits 0-3 d, 4-7 c, 8-11 b, 12-15 a
 *   alpha    bits 4-6 d, 7-9 c, 10-12 b, 13-15 a (0-3: see swap() below)
 *   both     bits 16-17   add 0, a half, or minus a half; 3: compare
 *            bit 18       minus; or, comparing, "equal" instead of "larger"
 *            bit 19       limit the result to 0 to 255
 *            bits 20-21   times 1, 2, 4, or a half; or what to compare
 *            bits 22-23   the register for the result
 *
 * (Mind the brackets: + comes before << in this language, as in most.)
 *
 * 1 つのステージの計算を、それを表す数から作る。色はレジスタ c0 + 2n、アルファ
 * は c1 + 2n。
 *
 *   色        ビット 0-3 d、4-7 c、8-11 b、12-15 a
 *   アルファ  ビット 4-6 d、7-9 c、10-12 b、13-15 a（0-3 は後の swap() を参照）
 *   共通      ビット 16-17  0、2 分の 1、マイナス 2 分の 1 を足す。3 は比較
 *             ビット 18     引き算。比較のときは「大きい」の代わりに「等しい」
 *             ビット 19     結果を 0〜255 に収める
 *             ビット 20-21  1、2、4 倍か半分。比較のときは何を比べるか
 *             ビット 22-23  結果を入れるレジスタ
 *
 * （括弧に注意。この言語でも、多くの言語と同じく、+ は<<より先に計算される。）
 */
export function combine(e: number, alpha: boolean): string {
  const inputs = alpha ? ALPHA_INPUT : COLOUR_INPUT;
  const at = (shift: number): string => inputs[(e >> shift) & (alpha ? 7 : 15)];
  const [a, b, c, d] = alpha ? [at(13), at(10), at(7), at(4)] : [at(12), at(8), at(4), at(0)];
  const type = alpha ? "int" : "ivec3";
  const [bias, minus, scale] = [(e >> 16) & 3, (e >> 18) & 1, (e >> 20) & 3];
  let result: string;
  if (bias === 3) {
    // Compare: only red; red and green as one number; all three; or each
    // for itself.
    // 比較の対象: 赤だけ、赤と緑をつないだ 1 つの数、3 色すべてをつないだ数、
    // または色ごとに別々。
    const test = minus ? "==" : ">";
    const number = (x: string): string => scale === 0 ? `(${x}.r & 255)` :
      scale === 1 ? `((${x}.g & 255) << 8 | (${x}.r & 255))` : `((${x}.b & 255) << 16 | (${x}.g & 255) << 8 | (${x}.r & 255))`;
    if (scale < 3) result = `${d} + (${number("ca")} ${test} ${number("cb")} ? (${c} & 255) : ${type}(0))`; // of the colours, also for alpha
                                                                                                            // アルファでも色を比べる
    else if (alpha) result = `${d} + ((${a} & 255) ${test} (${b} & 255) ? (${c} & 255) : 0)`;
    else result = `${d} + (${c} & 255) * ivec3(${minus ? "equal" : "greaterThan"}(${a} & 255, ${b} & 255))`;
  } else {
    const times = (x: string): string => (scale === 1 || scale === 2 ? `(${x} << ${scale})` : x);
    // For rounding, before the division by 256; so that half goes up, also if
    // it's subtracted.
    // 256 で割る前に足す、丸めのための値。引き算のときも、ちょうど半分なら
    // 大きい方へ丸められるようにする。
    const half = scale === 3 ? "" : minus ? " + 127" : " + 128";
    const start = times(`(${d}${bias ? (bias === 1 ? " + 128" : " - 128") : ""})`);
    result = `(${start} ${minus ? "-" : "+"} ((${times(`mix8(${a}, ${b}, ${c})`)}${half}) >> 8))${scale === 3 ? " >> 1" : ""}`;
  }
  // Clamped to a colour, or to what a register can hold: 11 bits with sign.
  // 色として使える範囲、またはレジスタに入る範囲（符号付き 11 ビット）に
  // 収める。
  return (e >> 19) & 1 ? `clamp(${result}, 0, 255)` : `clamp(${result}, -1024, 1023)`;
}

/**
 * INDIRECT TEXTURES: a texture whose colours aren't seen, but move the coordinates
 * with which another one is read. That is how water shimmers, how air flickers
 * above a fire, and how one picture can be put together from many small ones.
 *
 * Up to four are read before the first stage. Of each pixel, three parts count: s is
 * its alpha, t its blue, u its green. A stage says in 21 bits what to do with one
 * of them:
 *
 *   bits 0-1     which of the four
 *   bits 2-3     how many of the 8 bits to use: 8, or the upper 5, 4 or 3. The
 *                other ones can serve as light instead ("bump alpha")
 *   bits 4-6     for s, t and u: make them signed, by subtracting 128. With fewer
 *                than 8 bits, 1 is added instead
 *   bits 7-8     use s (1), t (2) or u (3) as light, for inputs 5 and 6 of a stage
 *   bits 9-10    multiply them with matrix 1, 2 or 3, which gives two numbers. 0:
 *                nothing is moved
 *   bits 11-12   0 as said; else multiply the coordinate with s (1) or t (2)
 *   bits 13-15   the own coordinate begins again after 256, 128, 64, 32 or 16
 *   and 16-18    texels, or stays 0 (6), for each direction
 *   bit 19       choose the level of the texture as if nothing was moved
 *   bit 20       add the coordinate of the stage before
 *
 * Coordinates are whole numbers here, in 128ths of a texel.
 *
 * インダイレクトテクスチャ: 色として見えるのではなく、別のテクスチャを読む座標
 * をずらすためのテクスチャ。水面のゆらめきや、火の上のかげろうに使う。小さな絵を
 * 並べて 1 枚の絵を作ることもできる。
 *
 * 最初のステージの前に、4 枚まで読む。各ピクセルで使うのは 3 つの成分で、s が
 * アルファ、t が青、u が緑。それをどう使うかを、ステージごとに 21 ビットで指定
 * する。
 *
 *   ビット 0-1    4 枚のうちのどれか
 *   ビット 2-3    8 ビットのうち何ビットを使うか。全部か、上位の 5、4、3 ビッ
 *                 ト。残りのビットは、光の代わりに使える（バンプアルファ）
 *   ビット 4-6    s、t、u を符号付きにする。8 ビットなら 128 を引き、それより
 *                 少なければ、代わりに 1 を足す
 *   ビット 7-8    s（1）、t（2）、u（3）を光として使う。ステージの入力 5 と 6
 *   ビット 9-10   行列 1、2、3 のどれかを掛けて、2 つの数にする。0: ずらさない
 *   ビット 11-12  0 なら上のとおり。1 なら座標に s を、2 なら t を掛ける
 *   ビット 13-15  元の座標を 256、128、64、32、16 テクセルごとに繰り返すか、0 に
 *   と 16-18      する（6）。横と縦のそれぞれについて指定する
 *   ビット 19     ずらさなかったものとして、テクスチャのレベルを選ぶ
 *   ビット 20     前のステージの座標を足す
 *
 * ここでは座標を整数で表し、1 が 1 テクセルの 128 分の 1 になる。
 */
/** How far to shift for that; and for the light, of which the upper 5 bits count.
 *  そのためのシフト量と、光として使うときの式。光は上位 5 ビットだけが有効。 */
const SHIFTS = [0, 3, 4, 5];
const LIGHT = ["& 0xf8", "<< 5 & 0xe0", "<< 4 & 0xf0", "<< 3 & 0xf8"];

/** 1 divided by the size of a map, and the size that a coordinate counts in: see
 *  pixelBlock() in picture.ts.
 *  マップのサイズの逆数と、座標の単位になっているサイズ。picture.ts の
 *  pixelBlock()を参照。 */
const scaleOf = (map: number): string => `d.scale[${map >> 1}].${map & 1 ? "zw" : "xy"}`;
const sizeOf = (coordinate: number): string => `d.sizes[${coordinate >> 1}].${coordinate & 1 ? "zw" : "xy"}`;
/** From 128ths of a texel to what WebGL wants, where 1 is the whole texture.
 *  128 分の 1 テクセル単位から、WebGL の座標（1 がテクスチャ全体）に直す。 */
const toTexture = (map: number, place: string): string => `vec2(${place}) / 128.0 * ${scaleOf(map)}`;
/** What to add to the level of a texture that the graphics chip chooses.
 *  グラフィックスチップが選ぶミップマップのレベルに加える値。 */
const levelBias = (map: number): string => `float(d.test.${map < 4 ? "z" : "w"} << ${24 - 8 * (map & 3)} >> 24) / 32.0`;

/** Before the first stage: all coordinates as whole numbers, and read the indirect
 *  textures.
 *  最初のステージの前に、すべての座標を整数にして、インダイレクトテクスチャを
 *  読む。 */
function indirectStart(key: ProgramKey): string {
  const [count, order, first, second] = key.indirect!;
  let text = `  ivec2 moved = ivec2(0); int bump = 0;
  ivec2 place[${Math.max(key.coordinates.length, 1)}];\n`;
  key.coordinates.forEach((_, i) => (text += `  place[${i}] = ivec2(floor(at${i}.xy / at${i}.z * ${sizeOf(i)} * 128.0));\n`));
  for (let i = 0; i < count; i++) {
    const [map, coordinate] = [(order >> (6 * i)) & 7, (order >> (6 * i + 3)) & 7];
    const smaller = (i < 2 ? first : second) >> (8 * (i & 1));
    const place = coordinate < key.coordinates.length ? `place[${coordinate}] >> ivec2(${smaller & 15}, ${(smaller >> 4) & 15})` : "ivec2(0)";
    text += `  ivec3 indirect${i} = ivec3(texture(map${map}, ${toTexture(map, place)}, ${levelBias(map)}).abg * 255.0 + 0.5);\n`;
  }
  return text;
}

/** A stage's own coordinate, and what is added to it. The result is in `moved`.
 *  ステージの元の座標に、ずらす分を足す。結果は `moved` に入る。 */
function indirect(key: ProgramKey, command: number, coordinate: number): string {
  const own = coordinate < key.coordinates.length ? `place[${coordinate}]` : "ivec2(0)";
  if (!command) return `  moved = ${own};\n`;
  const bits = (at: number, count: number): number => (command >> at) & ((1 << count) - 1);
  let text = `  { ivec2 own = ${own}, move = ivec2(0);\n`;
  if (bits(0, 2) < key.indirect![0]) {
    const [format, signed, light, matrix, how] = [bits(2, 2), bits(4, 3), bits(7, 2), bits(9, 2), bits(11, 2)];
    text += `    ivec3 v = indirect${bits(0, 2)};\n`;
    if (light) text += `    bump = v.${"xyz"[light - 1]} ${LIGHT[format]};\n`;
    if (matrix) {
      text += `    v = (v >> ${SHIFTS[format]}) + ivec3(${[1, 2, 4].map((b) => (signed & b ? (format ? 1 : -128) : 0)).join(", ")});\n`;
      const rows = `d.moves[${2 * matrix - 2}]`;
      if (how) text += `    move = own * v.${how === 1 ? "x" : "y"} >> 8;\n`;
      else {
        const row = (k: number): string => `v.x * d.moves[${2 * matrix - 2 + k}].x + v.y * d.moves[${2 * matrix - 2 + k}].y + v.z * d.moves[${2 * matrix - 2 + k}].z`;
        text += `    move = ivec2(${row(0)},\n      ${row(1)}) >> 3;\n`;
      }
      text += `    move = ${rows}.w >= 0 ? move >> ${rows}.w : move << -${rows}.w;\n`;
    }
  }
  "xy".split("").forEach((part, i) => {
    const wrap = bits(13 + 3 * i, 3);
    if (wrap) text += `    own.${part} ${wrap < 6 ? `&= ${(512 >> wrap) * 128 - 1}` : "= 0"};\n`;
  });
  return `${text}    moved = own + move${bits(20, 1) ? " + moved" : ""}; }\n`;
}

/** The alpha test's comparisons, by number. REF becomes what to compare with.
 *  アルファテストの比較を番号順に並べたもの。REF は比較する値に置き換える。 */
const COMPARE = ["false", "a < REF", "a == REF", "a <= REF", "a > REF", "a != REF", "a >= REF", "true"];

/**
 * The pixel program: the stages one after the other, then the alpha test, the
 * depth, and fog. It reads the block "Pixels" (pixelBlock() in picture.ts).
 *
 * Everything is calculated with whole numbers, as in the original. With floats,
 * results would be off by one here and there, and comparisons would go wrong.
 *
 * What a stage reads is in half of a RAS1_TREF register: bits 0-2 the texture,
 * 3-5 the coordinate, 6 whether it reads one at all, 7-9 the light: 0 or 1 for
 * the two colours of the vertex, 5 and 6 from an indirect texture (6 so that it goes
 * up to 255), and all others are 0.
 *
 * ピクセルプログラム。ステージを順番に計算し、その後にアルファテスト、深度、
 * フォグ（霧）が続く。ブロック"Pixels"（picture.ts の pixelBlock()）を読む。
 *
 * 計算には、実機と同じく、すべて整数を使う。float を使うと、結果がところどころ
 * で 1 ずれ、比較も正しくできない。
 *
 * ステージが何を読むかは、RAS1_TREF レジスタの半分で決まる。ビット 0-2 が
 * テクスチャ、3-5 が座標、6 がテクスチャを読むかどうか、7-9 が光。光は 0 と 1
 * が頂点の 2 つの色、5 と 6 がインダイレクトテクスチャの値
 * （6 は 255 まで届くようにしたもの）、それ以外はすべて 0。
 */
export function pixelShader(key: ProgramKey): string {
  const { coordinates, stages, swaps, alphaTest, fog, depth } = key;
  let text = `${HEAD}
layout(std140) uniform Pixels {
  ivec4 test; vec4 scale[4]; vec4 fogColour, fog; ivec4 depth; vec4 sizes[4], range[3];${key.indirect ? " ivec4 moves[6];" : ""}
} d;
${key.constantAlpha ? "uniform float constantAlpha; // below 0: none\n" : ""}${readsScreen(key) ? "uniform sampler2D behind;\n" : ""}${fog & 16 ? "uniform float zoom;\n" : ""}${mapsOf(key).map((m) => `uniform sampler2D map${m};\n`).join("")}
in vec4 light0, light1;
${coordinates.map((_, i) => `in vec3 at${i};\n`).join("")}${passed(key, "in")}
out vec4 result;

// a * (1 - c) + b * c, times 256. 255 has to count as 1, so c is raised a bit.
// a * (1 - c) + b * c の 256 倍。255 を 1 とみなす必要があるので、c を少し増やす。
int mix8(int a, int b, int c) { a &= 255; b &= 255; c &= 255; return (a << 8) + (b - a) * (c + (c >> 7)); }
ivec3 mix8(ivec3 a, ivec3 b, ivec3 c) { a &= 255; b &= 255; c &= 255; return (a << 8) + (b - a) * (c + (c >> 7)); }

void main() {
  ivec4 ${REGISTER.map((name, i) => `${name} = ${coloursOf(key).registers.includes(i) ? `start${i}` : "ivec4(0)"}`).join(", ")};
  ivec4 lit0 = ivec4(light0 * 255.0 + 0.5), lit1 = ivec4(light1 * 255.0 + 0.5);
  ivec4 tex, ras, constant; ivec3 colour, ca, cb; int alpha;
${depth ? "  ivec4 texDepth = ivec4(0);\n" : ""}${key.indirect ? indirectStart(key) : ""}`;
  /** Parts of a colour in another order: one of four tables, chosen for the light
   *  by bits 0-1 of the stage's register for alpha, and for the texture by bits
   *  2-3. That's how a stage for alpha gets the red of a texture, for example.
   *  色の成分を並べ替える。並べ方の表は 4 つあり、アルファ用レジスタのビット
   *  0-1 で光に使う表を、ビット 2-3 でテクスチャに使う表を選ぶ。例えば、
   *  アルファの計算でテクスチャの赤を使いたいときは、この仕組みを使う。 */
  const swap = (table: number): string => {
    const [rg, ba] = [swaps[2 * table], swaps[2 * table + 1]];
    return [rg & 3, rg >> 2, ba & 3, ba >> 2].map((i) => "rgba"[i]).join("");
  };
  for (let i = 0; i < stages.length; i += 4) {
    const [c, a, order, constants] = stages.slice(i, i + 4);
    const [map, coordinate, lit] = [order & 7, (order >> 3) & 7, (order >> 7) & 7];
    text += `  // stage ${i / 4}\n`;
    const command = key.indirect?.[4 + i / 4] ?? 0;
    if (key.indirect) text += indirect(key, command, coordinate);
    if (order & 64 && command) {
      const from = toTexture(map, "moved");
      // The level depends on how far apart the coordinates of neighbouring pixels
      // are. dFdx() is that distance, to the right.
      // レベルは、隣り合うピクセルの座標がどれだけ離れているかで決まる。dFdx()
      // は、右隣との差を表す。
      const size = `at${coordinate}.xy / at${coordinate}.z * ${sizeOf(coordinate)} * ${scaleOf(map)}`;
      const read = (command >> 19) & 1 && coordinate < coordinates.length
        ? `textureGrad(map${map}, ${from}, dFdx(${size}), dFdy(${size}))` : `texture(map${map}, ${from}, ${levelBias(map)})`;
      text += `  tex = ivec4(${read} * 255.0 + 0.5).${swap((a >> 2) & 3)};\n`;
      if (depth) text += "  texDepth = tex;\n";
    } else if (order & 64) {
      const at = coordinate < coordinates.length ? `at${coordinate}` : "vec3(0, 0, 1)";
      text += `  tex = ivec4(texture(map${map}, ${at}.xy / ${at}.z * (${sizeOf(coordinate)} * ${scaleOf(map)}), ${levelBias(map)}) * 255.0 + 0.5).${swap((a >> 2) & 3)};\n`;
      if (depth) text += "  texDepth = tex;\n"; // of these, the last one counts
                                                // この中で最後のものが使われる
    } else text += "  tex = ivec4(255);\n";
    const light = lit === 5 && key.indirect ? "ivec4(bump)" : lit === 6 && key.indirect ? "ivec4(bump | bump >> 5)" : "ivec4(0)";
    text += `  ras = ${lit === 0 ? "lit0" : lit === 1 ? "lit1" : light}.${swap(a & 3)};\n`;
    if (usesConstant(c, a)) text += `  constant = ivec4(${constant(constants & 31, false)}, ${constant(constants >> 5, true)});\n`;
    if (((a >> 16) & 3) === 3 || ((c >> 16) & 3) === 3) text += `  ca = ${COLOUR_INPUT[(c >> 12) & 15]}; cb = ${COLOUR_INPUT[(c >> 8) & 15]};\n`;
    text += `  colour = ${combine(c, false)};\n  alpha = ${combine(a, true)};\n`;
    text += `  ${REGISTER[(c >> 22) & 3]}.rgb = colour; ${REGISTER[(a >> 22) & 3]}.a = alpha;\n`;
  }
  // What counts is what the last stage wrote, wherever that went. The screen has
  // 8 bits, so a register's other bits are cut off.
  // 結果になるのは、最後のステージが書いた値。どのレジスタに書いたかは関係
  // ない。画面は 8 ビットなので、レジスタの残りのビットは切り捨てる。
  const [c, a] = stages.slice(-4);
  text += `  prev = ivec4(${REGISTER[(c >> 22) & 3]}.rgb, ${REGISTER[(a >> 22) & 3]}.a) & 255;\n`;
  // The alpha test: leaves of a tree are squares with holes, for example.
  // "Discard" means that the pixel isn't drawn, and leaves no depth either.
  // アルファテスト。例えば木の葉は、穴の開いた四角形として描かれる。"discard"
  // は、そのピクセルを描かず、深度も残さないという意味。
  const tests = [COMPARE[alphaTest & 7], COMPARE[(alphaTest >> 3) & 7]].map((t, i) => `(${t.replaceAll("a ", "prev.a ").replace("REF", `d.test.${"xy"[i]}`)})`);
  const pass = `${tests[0]} ${["&&", "||", "!=", "=="][alphaTest >> 6]} ${tests[1]}`;
  if (pass !== "(true) && (true)" && pass !== "(true) || (true)") text += `  if (!(${pass})) discard;\n`;
  if (depth) {
    // A texture can hold how far away each of its pixels is. Then what is drawn
    // isn't flat, though it's only a rectangle: each pixel is compared with
    // the screen by itself. A depth has 24 bits, 8 in each of three colours.
    // Smaller ones have the lower 8 bits as brightness and the rest as alpha.
    // テクスチャの各ピクセルに、どれだけ遠いかを持たせることもできる。すると、
    // 描くのはただの長方形でも、平らには見えない。ピクセルごとに画面の深度と
    // 比べられるからだ。深度は 24 ビットで、3 つの色に 8 ビットずつ入っている。
    // 小さい形式では、下位 8 ビットが明るさに、残りがアルファに入る。
    const parts = ["ivec4(0, 0, 0, 1)", "ivec4(1, 0, 0, 256)", "ivec4(65536, 256, 1, 0)"][depth & 3] ?? "ivec4(0)";
    text += `  { ivec4 v = texDepth * ${parts};
    int far = v.r + v.g + v.b + v.a + d.depth.x${depth >> 2 === 1 ? " + int(round(gl_FragCoord.z * 16777215.0))" : ""};
    gl_FragDepth = float(far & 0xffffff) / 16777215.0; }\n`;
  }
  if (fog) {
    // The depth that is stored isn't the distance, but goes up less and less.
    // Turn it back, except if there is no perspective. Then how much fog there
    // is, from 0 to 1: in proportion to the distance (type 2), or by one of four
    // curves (4 to 7).
    // 保存される深度は距離そのものではなく、遠くなるほど増え方が小さくなる。
    // これを距離に戻す（遠近感のない投影ではそのまま）。次に、霧の濃さを 0〜1
    // で求める。距離に比例する場合（種類 2）と、4 つの曲線のどれかを使う場合
    // （4〜7）がある。
    text += `  float z = ${depth ? "gl_FragDepth" : "gl_FragCoord.z"};
  float far = ${fog & 1 ? "d.fog.x * z" : "d.fog.x / (d.fog.y - z * d.fog.w)"};\n`;
    // That is the distance to the plane of the screen. What is seen at the left or
    // right is farther away than that. How much, is in a table with a factor for every
    // 32 pixels from the middle (the first, for the middle itself, is always 1).
    // ここまでの値は、画面の平面からの距離。左右の端に見えるものは、実際にはそれより
    // 遠い。どれだけ遠いかは、中央から 32 ピクセルごとの倍率として表に入っている
    // （先頭は中央の値で、常に 1）。
    if (fog & 16) {
      text += `  float column = min(abs(gl_FragCoord.x / zoom - d.range[0].x) / 32.0, 10.0);
  int before = min(int(column), 9);
  #define FACTOR(i) (i == 0 ? 1.0 : d.range[i >> 2][i & 3])
  far *= mix(FACTOR(before), FACTOR((before + 1)), column - float(before));\n`;
    }
    text += "  far = clamp(far - d.fog.z, 0.0, 1.0);\n";
    const type = (fog >> 1) & 7;
    if (type >= 4) text += `  far = ${["1.0 - exp2(-8.0 * far)", "1.0 - exp2(-8.0 * far * far)", "exp2(-8.0 * (1.0 - far))", "exp2(-8.0 * (1.0 - far) * (1.0 - far))"][type - 4]};\n`;
    text += "  result = vec4(mix(vec3(prev.rgb) / 255.0, d.fogColour.rgb, far), float(prev.a) / 255.0);\n";
  } else text += "  result = vec4(prev) / 255.0;\n";
  if (key.logic) {
    // Mixing the bits of the colours, instead of the colours: see LOGIC.
    // 色ではなく、そのビットどうしを組み合わせる。LOGIC を参照。
    text += `  { ivec4 s = ivec4(result * 255.0 + 0.5)${readsScreen(key) ? ", d = ivec4(texelFetch(behind, ivec2(gl_FragCoord.xy), 0) * 255.0 + 0.5)" : ""};
    result = vec4(${LOGIC[key.logic - 1]} & 255) / 255.0; }\n`;
  }
  if (key.constantAlpha) text += "  if (constantAlpha >= 0.0) result.a = constantAlpha;\n";
  return `${text}}\n`;
}
/** The 16 logic operations, by number: bits of the new colour (s) and of the one on the
 *  screen (d, as in "destination"). Before it was easy to blend, an inverted cursor was
 *  made with "xor", for example. Today's chips have this as well, but WebGL doesn't let
 *  us use it, so the program does it.
 *  16 種類の論理演算を番号順に並べたもの。新しい色のビット（s）と、画面にある色のビット
 *  （d は "destination" の略）を組み合わせる。ブレンドが手軽になる前は、たとえば反転する
 *  カーソルを "xor" で描いていた。今のチップにも同じ機能があるが、WebGL からは使えない
 *  ので、プログラムで計算する。 */
const LOGIC = [
  "ivec4(0)", "(s & d)", "(s & ~d)", "s", "(~s & d)", "d", "(s ^ d)", "(s | d)",
  "~(s | d)", "~(s ^ d)", "~d", "(s | ~d)", "~s", "(~s | d)", "~(s & d)", "ivec4(255)",
];
/** Does a program need to know what is on the screen? A program can't read what it draws
 *  to, so it gets a copy (`behind`, see drawTriangles() in the renderer).
 *  プログラムは、画面に今ある色を必要とするか。描いている先は読めないので、コピーを渡す
 *  （`behind`。レンダラーの drawTriangles()を参照）。 */
export const readsScreen = (key: ProgramKey): boolean => key.logic !== undefined && LOGIC[key.logic - 1].includes("d");

/** Which of the 8 maps a program looks at. / プログラムが 8 つのマップのどれを読むか。 */
export function mapsOf(key: ProgramKey): number[] {
  const maps = new Set<number>();
  for (let i = 0; i < key.stages.length; i += 4) if (key.stages[i + 2] & 64) maps.add(key.stages[i + 2] & 7);
  if (key.indirect) for (let i = 0; i < key.indirect[0]; i++) maps.add((key.indirect[1] >> (6 * i)) & 7);
  return [...maps];
}
