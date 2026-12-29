/**
 * Can this device's graphics chip draw what Melee sends, 60 times a second?
 *
 * Nothing here emulates anything. It is a made-up picture that is as much
 * work as one of a fight in Melee. How much that is was counted in what the
 * game sends to its graphics chip: 4,700 draw commands, which can be joined
 * into 850 where nothing changes in between, with 70,000 vertices, 90
 * different settings of the pixel stages, and 190 textures. A device that is too
 * slow for this is too slow for the real thing.
 *
 * It is drawn in two ways, to compare them: with WebGPU (gpu-bench.ts), and
 * with WebGL 2 (gl-bench.ts), which is older, but which every phone has. This
 * file has what they share: the scene, and measuring.
 *
 * There are two costs: our processor time for telling the graphics chip what
 * to do, and the chip's time for doing it. Both have to fit into a 60th of a
 * second, but they may overlap.
 *
 * Phones draw in TILES: small squares, each in fast memory of its own, copied
 * to and from normal memory at the start and end of a pass. That makes many
 * passes expensive. A GameCube game that copies the screen to a texture in
 * the middle of a picture, as Melee does six times, forces a new pass.
 *
 * この端末のグラフィックスチップは、スマブラ DX が送ってくる量の描画を毎秒 60
 * 回こなせるかを調べる。
 *
 * ここでは何もエミュレートしない。描くのは、スマブラ DX の対戦中の画像 1 枚と
 * 同じだけの負荷になるように作った場面。負荷の量は、ゲームが
 * グラフィックスチップに送るものを数えて決めた。描画コマンドは 4,700 個で、途中
 * で何も変わらないものをつなげると 850 個になる。頂点は 70,000 個、
 * ピクセルステージの設定は 90 種類、テクスチャは 190 枚。これが遅すぎる端末
 * では、実際のゲームも遅すぎる。
 *
 * 描き方は 2 通りあり、両方を比べる。WebGPU（gpu-bench.ts）と、より古いがどの
 * スマートフォンにもある WebGL 2（gl-bench.ts）である。このファイルには、両方に
 * 共通する場面と測定の部分がある。
 *
 * コストは 2 種類ある。グラフィックスチップに指示を出すためのプロセッサの時間
 * と、チップがそれを処理する時間。どちらも 60 分の 1 秒に収まらなければならない
 * が、2 つは重なってもよい。
 *
 * スマートフォンは画面をタイル（tile）に分けて描く。タイルは小さな正方形で、
 * それぞれが専用の高速なメモリで処理され、パスの始めと終わりに通常のメモリとの
 * 間でコピーされる。そのため、パスが多いと時間がかかる。スマブラ DX は 1 枚の
 * 画像の途中で画面をテクスチャに 6 回コピーする。ゲームキューブのゲームが
 * こうしたことをすると、そのたびに新しいパスが必要になる。
 */

/** What is drawn with one set of settings. / 同じ設定で続けて描くもの。 */
export const BATCHES = 850;
/** Per batch: strips of triangles, each one a draw command of the game.
 *  1 バッチあたりの三角形ストリップの数。ストリップ 1 つが、ゲームの描画
 *  コマンド 1 つにあたる。 */
export const STRIPS = 5;
const STRIP = 16; // vertices / 頂点数
export const INDICES_PER_STRIP = 3 * (STRIP - 2);
/** Different programs with their settings. "Pipeline" is WebGPU's name.
 *  プログラムとその設定の種類。「パイプライン」は WebGPU での呼び方。 */
export const PIPELINES = 90;
export const TEXTURES = 190;
export const TEXTURE = 128; // width and height / 幅と高さ
/** In between, the screen is copied to a texture.
 *  パスとパスの間で、画面をテクスチャにコピーする。 */
export const PASSES = 6;
/** How often each pixel is drawn over. This one isn't counted, but assumed.
 *  各ピクセルが何回重ねて描かれるか。これは数えたものではなく、仮定した値。 */
const LAYERS = 6;

/** Position (3 floats), normal and colour (4 bytes each), texture coordinates
 *  (2 floats), number of its matrix.
 *  位置（float が 3 つ）、法線と色（4 バイトずつ）、テクスチャ座標（float が 2
 *  つ）、行列の番号。 */
export const VERTEX_BYTES = 32;
/** Settings per batch. Offsets into a buffer have to be multiples of this.
 *  バッチごとの設定の大きさ。バッファ内のオフセットは、この値の倍数でなければ
 *  ならない。 */
export const UNIFORM = 256;
/** Bytes that they really have: see Motion. / 実際に使うバイト数。Motion を参照。 */
export const UNIFORM_USED = 128;
export const MATRICES = 1000; // 3 x 4 each: 12,000 numbers. Melee changes 33,000
                              // 1 つが 3×4 なので、数は 12,000 個。スマブラ DX が変更するのは 33,000 個

/** The GameCube draws pictures of 640 by 528 at most.
 *  ゲームキューブが描く画像は最大で 640×528。 */
export const WIDTH = 640;
export const HEIGHT = 528;

const FIELD = 1000 / 59.94;

/** Where text goes: what is being done now, and lines of the report.
 *  文字列の出力先。いま何をしているかと、レポートの行を受け取る。 */
export interface Output {
  now(text: string): void;
  line(text: string): void;
}

/** The same random numbers every time, from 0 to 1 ("xorshift"). So all devices
 *  draw the same scene.
 *  毎回同じ順番で出てくる 0〜1 の乱数（"xorshift"）。どの端末も同じ場面を描く
 *  ことになる。 */
export function random(seed: number): () => number {
  let x = seed;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 2 ** 32;
  };
}

/** What kind of pipeline number `n` is: with a second texture, with holes
 *  where the texture is transparent, or mixed with what is behind it.
 *  `n` 番のパイプラインの種類。2 枚目のテクスチャを使うもの、テクスチャの透明な
 *  部分が穴になるもの、背後の色と混ぜるもの。 */
export const hasTwo = (n: number): boolean => n % 2 === 1;
export const hasHoles = (n: number): boolean => n % 3 === 0;
export const isMixed = (n: number): boolean => n % 3 === 1;

/**
 * Pixel programs like those that a GameCube game needs. Its pixel unit, TEV,
 * has up to 16 stages. Each calculates, with whole numbers,
 *
 *   d + a * (1 - c) + b * c
 *
 * from textures, light, constants and the result of the stage before. Which
 * of them goes where is a setting, so each setting becomes a program. (The real
 * ones are made in cores/gamecube/gx/shader.ts.)
 *
 * Returns the stages of pipeline `n`. `int4` is what the language calls four
 * whole numbers; apart from that, WGSL and GLSL look the same here.
 *
 * ゲームキューブのゲームが必要とするものに似せたピクセルプログラム。
 * ゲームキューブのピクセル処理部である TEV には、最大 16 のステージがある。各
 * ステージは、整数で次の計算をする。
 *
 *   d + a * (1 - c) + b * c
 *
 * 入力はテクスチャ、光、定数、前のステージの結果。どれをどこに入れるかは設定で
 * 決まるので、設定ごとに別のプログラムになる。（実際のゲーム用のプログラムは
 * cores/gamecube/gx/shader.ts で作る。）
 *
 * `n` 番のパイプラインのステージを返す。`int4` は、4 つの整数を表す型のその言語
 * での名前。それ以外の部分は、WGSL でも GLSL でも同じ書き方になる。
 */
export function stages(n: number, int4: "vec4i" | "ivec4"): string {
  const pick = random(n * 7919 + 1);
  const inputs = ["prev", "light", "tex0", hasTwo(n) ? "tex1" : "tex0", "u.colour", `${int4}(128)`];
  const input = (): string => inputs[Math.floor(pick() * inputs.length)];
  let text = "";
  for (let i = 0; i < 1 + (n % 4); i++) {
    const [b, c, d] = [input(), input(), i === 0 ? `${int4}(0)` : "prev"];
    const a = i === 0 ? "tex0" : input();
    text += `  prev = clamp((${a} * (${int4}(256) - ${c}) + ${b} * ${c}) / 256 + ${d} / 2, ${int4}(0), ${int4}(255));\n`;
  }
  return text;
}

/** One texture after the other: a colour and a pattern, some of it
 *  transparent.
 *  テクスチャを 1 枚ずつ作る。1 つの色に模様を付け、一部を透明にしたもの。 */
export function* textures(): Generator<Uint8Array<ArrayBuffer>> {
  const chance = random(1234567);
  for (let n = 0; n < TEXTURES; n++) {
    const texels = new Uint8Array(TEXTURE * TEXTURE * 4);
    const [r, g, b, bits] = [chance() * 255, chance() * 255, chance() * 255, 3 + Math.floor(chance() * 3)];
    for (let i = 0; i < TEXTURE * TEXTURE; i++) {
      const light = ((i >> bits) ^ (i >> (7 + bits))) & 1 ? 1 : 0.6;
      texels.set([r * light, g * light, b * light, light === 1 ? 255 : 30], 4 * i);
    }
    yield texels;
  }
}
/** Which second texture goes with texture `n`.
 *  `n` 番のテクスチャと組み合わせる 2 枚目のテクスチャ。 */
export const partner = (n: number): number => (n * 7 + 3) % TEXTURES;

/** A batch is a patch somewhere on the screen, at some depth; all together
 *  cover it LAYERS times.
 *  1 つのバッチは、画面のどこか、ある深度に置かれた四角い部分。全部合わせると、
 *  画面を LAYERS 回覆う。 */
export function makeVertices(): Float32Array<ArrayBuffer> {
  const chance = random(7654321);
  const vertices = new Float32Array(BATCHES * STRIPS * STRIP * VERTEX_BYTES / 4);
  const bits = new Uint32Array(vertices.buffer);
  const side = Math.sqrt((LAYERS * 4) / BATCHES); // the screen is 2 by 2 / 画面の大きさは 2×2
  for (let n = 0, at = 0; n < BATCHES; n++) {
    const [x, y, z] = [chance() * 2 - 1, chance() * 2 - 1, chance() * 0.9 + 0.05];
    for (let strip = 0; strip < STRIPS; strip++) {
      for (let i = 0; i < STRIP; i++, at += VERTEX_BYTES / 4) {
        // A strip goes from left to right, up and down: / \ / \ /
        // ストリップは上下に折れながら左から右へ進む: / \ / \ /
        const u = (i >> 1) / (STRIP / 2 - 1);
        const v = (strip + (i & 1)) / STRIPS;
        vertices.set([x + (u - 0.5) * side, y + (v - 0.5) * side, z], at);
        bits[at + 3] = 0x7f0000; // the normal: towards us / 法線。手前を向いている
        bits[at + 4] = 0xffffffff;
        vertices.set([u, v], at + 5);
        bits[at + 7] = n % MATRICES;
      }
    }
  }
  return vertices;
}

/** Strips can't be joined, but triangles can: every three neighbours.
 *  ストリップ同士はつなげられないが、三角形ならつなげられる。隣り合う頂点 3 つ
 *  ごとに 1 つの三角形にする。 */
export function makeIndices(): Uint32Array<ArrayBuffer> {
  const indices = new Uint32Array(BATCHES * STRIPS * INDICES_PER_STRIP);
  for (let strip = 0, at = 0; strip < BATCHES * STRIPS; strip++) {
    for (let i = 0; i < STRIP - 2; i++) for (let k = 0; k < 3; k++) indices[at++] = strip * STRIP + i + k;
  }
  return indices;
}

/** Everything moves a little, so that everything has to be sent anew. A matrix
 *  has 3 rows of 4: here, a 1 in each row for "no turning", and in the fourth
 *  column how far it's moved.
 *  すべてを少しずつ動かし、全部を送り直す必要があるようにする。行列は 4 列の行
 *  が 3 つ。ここでは各行に 1 を 1 つ置いて「回転なし」とし、4 列目に移動量を
 *  入れる。 */
export class Motion {
  readonly matrices = new Float32Array(MATRICES * 12);
  readonly uniforms = new Float32Array(BATCHES * UNIFORM / 4);
  private readonly bits = new Int32Array(this.uniforms.buffer);

  to(frame: number): void {
    const { matrices, uniforms, bits } = this;
    for (let n = 0; n < MATRICES; n++) {
      const m = 12 * n;
      matrices[m] = matrices[m + 5] = matrices[m + 10] = 1;
      matrices[m + 3] = Math.sin(frame * 0.02 + n) * 0.1;
      matrices[m + 7] = Math.cos(frame * 0.02 + n) * 0.1;
    }
    for (let n = 0; n < BATCHES; n++) {
      const at = n * UNIFORM / 4;
      uniforms[at] = uniforms[at + 5] = uniforms[at + 10] = uniforms[at + 15] = 1; // no projection / 投影なし
      uniforms[at + 18] = 1; //                 light from the front, / 正面からの光
      uniforms[at + 19] = 0.7; //               and how strong / その強さ
      uniforms.fill(0.3, at + 20, at + 24); //  from everywhere / あらゆる方向からの光
      bits.fill(200, at + 24, at + 28); //      a constant colour / 定数の色
      uniforms[at + 28] = uniforms[at + 29] = 1; // texture: size and place / テクスチャの大きさと位置
      uniforms[at + 30] = frame * 0.001;
    }
  }
}

/** Pipeline and texture of a batch: another one each time.
 *  バッチが使うパイプラインとテクスチャ。毎回別のものになる。 */
export const pipelineOf = (batch: number): number => (batch * 31) % PIPELINES;
export const textureOf = (batch: number): number => (batch * 17) % TEXTURES;
/** The first batch of a pass. / パスの最初のバッチ。 */
export const passStart = (pass: number): number => Math.floor((BATCHES * pass) / PASSES);

/** What to draw. / 何を描くか。 */
export interface Test {
  name: string;
  /** Pixels in each direction, compared to the console.
   *  縦と横それぞれのピクセル数が、実機の何倍か。 */
  scale: number;
  /** Draw commands one by one, or joined.
   *  描画コマンドを 1 つずつ送るか、つなげて送るか。 */
  joined: boolean;
}
export const TESTS: readonly Test[] = [
  { name: "joined, 640 x 528", scale: 1, joined: true },
  { name: "joined, 1280 x 1056", scale: 2, joined: true },
  { name: "not joined, 640 x 528", scale: 1, joined: false },
];

/** A way to draw it. / 描画の方法。 */
export interface Painter {
  /** Hand in everything for one picture, and show it if `visible`. Resolves
   *  when it has been drawn: with the milliseconds that the graphics chip
   *  worked on it, or null if it can't tell.
   *  1 枚の画像に必要なものをすべて渡し、`visible` なら画面に出す。描き終わる
   *  と、グラフィックスチップがかけたミリ秒数を返す。わからなければ null。 */
  draw(frame: number, visible: boolean): Promise<number | null>;
  /** Number of different colours in the last picture. / 最後の画像に含まれる色の数。 */
  colours(): Promise<number>; // tells an empty picture from a real one / 空の画像と本物を見分けるため
  close(): void;
}

/** Median and slowest 5%. / 中央値と、遅いほうの 5%。 */
function spread(times: number[]): string {
  if (!times.length) return "unknown";
  const sorted = Float64Array.from(times).sort();
  return `${sorted[sorted.length >> 1].toFixed(1)} ms, slowest 5% from ${sorted[Math.floor(sorted.length * 0.95)].toFixed(1)}`;
}

/** How long to measure at full speed, and at the speed of a game.
 *  全速力で測る時間と、ゲームの速さで測る時間。 */
const FLAT_OUT = 5000; // milliseconds / ミリ秒
const NORMAL = 15_000;

/** Draw one test's pictures for a while, and write what came out.
 *  1 つのテストの画像をしばらく描き、結果を書き出す。 */
export async function measure(test: Test, painter: Painter, out: Output): Promise<void> {
  let chip: number[] = []; //   times of the graphics chip / グラフィックスチップの時間
  let ours: number[] = []; //   of us, telling it what to do / 指示を出すのにかかったこちら側の時間
  let waits: number[] = []; //  from handing in until done / 渡してから描き終わるまで
  let working = 0; //           pictures the graphics chip hasn't finished
                   //           グラフィックスチップがまだ終えていない画像の数
  let done = 0;
  const draw = async (frame: number, visible: boolean): Promise<void> => {
    const began = performance.now();
    const result = painter.draw(frame, visible);
    const sent = performance.now();
    ours.push(sent - began);
    working++;
    const time = await result;
    working--;
    done++;
    waits.push(performance.now() - sent);
    if (time !== null) chip.push(time);
  };
  const results = (): string => `commands ${spread(ours)}; ` +
    (chip.length ? `graphics chip ${spread(chip)}` : `until drawn ${spread(waits)}`);
  const reset = (): void => {
    [chip, ours, waits, done] = [[], [], [], 0];
  };

  // As fast as possible, for how much is left over. Two at a time, so that
  // the graphics chip doesn't wait for us.
  // できるだけ速く描き、どれだけ余裕があるかを調べる。グラフィックスチップが
  // こちらを待たないように、2 枚ずつ進める。
  out.now(`${test.name}: as fast as possible`);
  for (let i = 0; i < 20; i++) await draw(i, false); // warm up / 準備運転
  reset();
  let begin = performance.now();
  const row = async (): Promise<void> => {
    for (let i = 0; performance.now() - begin < FLAT_OUT; i++) await draw(i, false);
  };
  await Promise.all([row(), row()]);
  out.line(`${test.name}, as fast as possible: ${((1000 * done) / (performance.now() - begin)).toFixed(0)} pictures per second; ${results()}`);

  // At the speed of the game.
  // ゲームの速さで描く。
  reset();
  begin = performance.now();
  let [due, late, shown] = [begin, 0, begin];
  for (let i = 0; ;) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const now = performance.now();
    if (now - begin > NORMAL) break;
    if (now < due - 2) continue; // screens may be faster than 60 per second / 毎秒 60 回より速い画面もある
    if (working >= 2) continue; //  it doesn't keep up / 描画が追いついていない
    while (now > due + FIELD) { //  a picture was missed / 画像を 1 枚逃した
      late++;
      due += FIELD;
    }
    due += FIELD;
    void draw(i++, true);
    if (now - shown > 1000) {
      shown = now;
      out.now(`${test.name}: ${((NORMAL - now + begin) / 1000).toFixed(0)} s left`);
    }
  }
  const pace = (1000 * done) / (performance.now() - begin);
  while (working) await new Promise((resolve) => setTimeout(resolve, 5));
  out.line(`${test.name}, at normal speed: ${pace.toFixed(1)} pictures per second, ${late} missed; ${results()}`);

  // Is there a picture at all?
  // そもそも画像が描けているか。
  const colours = await painter.colours();
  if (colours < 1000) out.line(`the picture is wrong: only ${colours} colours`);
  painter.close();
}
