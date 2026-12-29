/**
 * Where the RDP's drawing state lives in the machine's memory, and what the
 * mode registers mean.
 *
 * Numbers that change from one primitive to the next are in memory, as 32-bit
 * slots, because two implementations read them: the reference renderer
 * (render.ts) and the code jit/rdp.ts compiles. Modes, which decide what is
 * computed, are decoded once into the Modes object.
 *
 * Slot constants are indices into `mem.i32`.
 *
 * RDP の描画状態がエミュレーターのメモリのどこにあるか、そしてモードレジスタの
 * 意味。
 *
 * プリミティブごとに変わる数値は、32 ビットのスロットとしてメモリに置く。基準
 * レンダラー（render.ts）と、jit/rdp.ts がコンパイルするコードという、2 つの
 * 実装が読むため。何を計算するかを決めるモードは、一度だけデコードして Modes
 * オブジェクトに入れる。
 *
 * スロットの定数は、`mem.i32` の添字。
 */

import { RDP_SETUP } from "../memory";

const slot = (n: number): number => (RDP_SETUP >> 2) + n;

// ---- the primitive / プリミティブ --------------------------------------------

// Edges. Y in quarter lines; X in 1/32768 pixel; slopes per quarter line.
// H is the "major" edge, running the full height. The other side is M
// down to YM, then L.
// エッジ。Y は 1/4 ライン単位、X は 1/32768 ピクセル単位、傾きは 1/4 ライン
// あたり。H は「主エッジ」（major edge）で、全体の高さにわたって続く。反対側
// は、YM までが M、その下が L。
export const YH = slot(0);
export const YM = slot(1);
export const YL = slot(2);
export const XH = slot(3);
export const XM = slot(4);
export const XL = slot(5);
export const DXHDY = slot(6);
export const DXMDY = slot(7);
export const DXLDY = slot(8);
/** 1 if the major edge is on the left. / 主エッジが左側にあれば 1。 */
export const FLIP = slot(9);
/** 1 if attributes are taken at the scanline's last quarter, not its first.
 *  属性を、走査線の最初の 1/4 ではなく最後の 1/4 の位置で取るなら 1。 */
export const LAST_QUARTER = slot(10);
export const TILE = slot(11);
export const MAX_LEVEL = slot(12);
/** How much Z can change within a pixel, a power of two, and its log2.
 *  1 ピクセルの中で Z がどれだけ変わりうるか（2 のべき乗）と、その log2。 */
export const DZ = slot(13);
export const DZ_LOG = slot(14);
/** Counts primitives; seeds the noise generator.
 *  プリミティブを数える。ノイズ生成の種になる。 */
export const SEED = slot(15);

// Attributes, four lanes each: R G B A and S T W Z, all s15.16. The
// value at the start of the major edge, then per pixel in X, per
// scanline along the edge, per scanline straight down.
// 属性。R G B A と S T W Z の 4 レーンずつで、すべて s15.16。順に、主エッジの
// 始点での値、X 方向に 1 ピクセルごとの変化、エッジに沿って 1 走査線ごとの
// 変化、真下へ 1 走査線ごとの変化。
export const RGBA = slot(16);
export const RGBA_DX = slot(20);
export const RGBA_DE = slot(24);
export const RGBA_DY = slot(28);
export const STWZ = slot(32);
export const STWZ_DX = slot(36);
export const STWZ_DE = slot(40);
export const STWZ_DY = slot(44);

// ---- state that lasts across primitives / プリミティブをまたいで残る状態 --------

/** Scissor box in quarter pixels. / シザーの矩形。1/4 ピクセル単位。 */
export const CLIP_X0 = slot(48);
export const CLIP_Y0 = slot(49);
export const CLIP_X1 = slot(50);
export const CLIP_Y1 = slot(51);
/** Which lines interlaced rendering keeps: -1 all, 0 even, 1 odd.
 *  インターレース描画で残すライン: -1 はすべて、0 は偶数、1 は奇数。 */
export const FIELD = slot(52);
/** Color and depth image, as indices of their pixel size.
 *  カラーイメージと深度イメージ。それぞれのピクセルサイズを単位とする添字で
 *  表す。 */
export const COLOR_BASE = slot(53);
export const COLOR_WIDTH = slot(54);
export const DEPTH_BASE = slot(55);
export const MIN_LEVEL = slot(56);
export const PRIM_LOD_FRAC = slot(57);
export const K4 = slot(58);
export const K5 = slot(59);
export const FILL_COLOR = slot(60);

// Colors, one byte per lane.
// 色。1 レーンに 1 バイト。
export const PRIM_COLOR = slot(64);
export const ENV_COLOR = slot(68);
export const BLEND_COLOR = slot(72);
export const FOG_COLOR = slot(76);
export const KEY_CENTER = slot(80);
export const KEY_SCALE = slot(84);
/** YUV conversion factors K0-K3, as 2k+1. / YUV 変換の係数 K0〜K3。2k+1 の形で持つ。 */
export const CONVERT = slot(88);
/** Chroma key half width, 4.8 fixed point. / クロマキーの幅の半分。4.8 固定小数点。 */
export const KEY_WIDTH = slot(92);

// ---- tile descriptors / タイルディスクリプタ ----------------------------------------

export const TILES = slot(96);
export const TILE_SLOTS = 16;
// Within a tile:
// タイルの中の配置:
export const T_ADDR = 0; //      TMEM byte address / TMEM のバイトアドレス
export const T_STRIDE = 1; //    bytes per row / 1 行のバイト数
export const T_FORMAT = 2; //    format << 2 | size
export const T_PALETTE = 3; //   already shifted into place for CI4 / CI4 用の位置にシフト済み
export const T_SHIFT_S = 4;
export const T_SHIFT_T = 5;
export const T_MASK_S = 6;
export const T_MASK_T = 7;
export const T_MIRROR_S = 8;
export const T_MIRROR_T = 9;
export const T_CLAMP_S = 10;
export const T_CLAMP_T = 11;
export const T_SL = 12; //       corners, 10.2 / 角の座標、10.2 形式
export const T_TL = 13;
export const T_SH = 14;
export const T_TH = 15;

/** Everything from slot 0 up to here is saved in savestates.
 *  スロット 0 からここまでが、すべてステートセーブに保存される。 */
export const SETUP_SLOTS = 96 + 8 * TILE_SLOTS;

// Texel formats and sizes (4, 8, 16, 32 bits).
// テクセルの形式とサイズ（4、8、16、32 ビット）。
export const RGBA_FORMAT = 0;
export const YUV_FORMAT = 1;
export const CI_FORMAT = 2;
export const IA_FORMAT = 3;
export const I_FORMAT = 4;

// ---- modes / モード --------------------------------------------------------------------

/** One cycle of the color combiner, (A - B) * C + D, by mux setting.
 *  カラーコンバイナの 1 サイクル、(A - B) * C + D。値はマルチプレクサの設定。 */
export interface CombinerCycle {
  a: number; b: number; c: number; d: number;
  alphaA: number; alphaB: number; alphaC: number; alphaD: number;
}

/** One cycle of the blender, (P * A + M * B) / (A + B), by mux setting.
 *  ブレンダの 1 サイクル、(P * A + M * B) / (A + B)。値はマルチプレクサの設定。 */
export interface BlenderCycle {
  p: number; a: number; m: number; b: number;
}

export const ONE_CYCLE = 0;
export const TWO_CYCLE = 1;
export const COPY = 2;
export const FILL = 3;

/** SET_OTHER_MODES, SET_COMBINE and the color image format, decoded.
 *  SET_OTHER_MODES、SET_COMBINE、カラーイメージの形式をデコードしたもの。 */
export class Modes {
  cycleType = 0;
  perspective = false;
  detail = false; //       one extra tile of close-up detail / 近くで見たときの細部用に、タイルを 1 枚追加
  sharpen = false; //      extrapolate beyond the largest mipmap / 最大のミップマップより先を外挿する
  lodEnable = false;
  tlut = false; //         texels index a palette... / テクセルはパレットの番号
  tlutIA = false; //       ...of IA16 rather than RGBA16 colors / パレットの色が RGBA16 ではなく IA16
  quad = false; //         sample 2x2 texels and filter / 2x2 テクセルを読んでフィルタリングする
  midTexel = false; //     average all four at a texel corner / テクセルの角では 4 つすべてを平均する
  /** Per cycle: filter texels, or else run the YUV conversion.
   *  サイクルごとの設定。テクセルをフィルタリングするか、しない場合は YUV 変換
   *  をするか。 */
  bilerp0 = false;
  bilerp1 = false;
  convertOne = false; //   cycle 1 converts cycle 0's texel / サイクル 1 がサイクル 0 のテクセルを変換する
  key = false; //          alpha from the distance to a key color / キーの色との距離からアルファを決める
  rgbDither = 0; //        0 magic square, 1 Bayer, 2 noise, 3 off / 0 魔方陣、1 ベイヤー、2 ノイズ、3 なし
  alphaDither = 0; //      0 pattern, 1 inverted, 2 noise, 3 off / 0 パターン、1 反転、2 ノイズ、3 なし
  forceBlend = false;
  alphaCoverage = false; // coverage replaces alpha / カバレッジをアルファの代わりにする
  coverageTimesAlpha = false;
  depthMode = 0; //        0 opaque, 1 interpenetrating, 2 transparent, 3 decal
                 //        0 不透明、1 相互貫通、2 半透明、3 デカール
  coverageMode = 0; //     0 clamp, 1 wrap, 2 full, 3 keep / 0 クランプ、1 折り返し、2 最大、3 そのまま
  colorOnCoverage = false;
  imageRead = false;
  depthWrite = false;
  depthTest = false;
  antialias = false;
  primDepth = false; //    Z from SET_PRIM_DEPTH / Z は SET_PRIM_DEPTH の値
  alphaTest = false;
  alphaTestNoise = false;
  readonly combiner: [CombinerCycle, CombinerCycle];
  readonly blender: [BlenderCycle, BlenderCycle];
  colorFormat = 0;
  colorSize = 0;

  // What this combination of modes makes the texture unit do.
  // このモードの組み合わせで、テクスチャユニットがすること。
  texel0 = false;
  texel1 = false;
  /** 1-cycle mode asking for TEXEL1 gets the next pixel's TEXEL0.
   *  1 サイクルモードで TEXEL1 を使うと、次のピクセルの TEXEL0 になる。 */
  nextTexel = false;
  lod = false;

  constructor() {
    const cc = (): CombinerCycle => ({ a: 0, b: 0, c: 0, d: 0, alphaA: 0, alphaB: 0, alphaC: 0, alphaD: 0 });
    const bc = (): BlenderCycle => ({ p: 0, a: 0, m: 0, b: 0 });
    this.combiner = [cc(), cc()];
    this.blender = [bc(), bc()];
  }

  /** The two words of SET_OTHER_MODES, the two of SET_COMBINE.
   *  SET_OTHER_MODES の 2 ワードと、SET_COMBINE の 2 ワード。 */
  decode(hi: number, lo: number, c0: number, c1: number): void {
    const bit = (w: number, n: number): boolean => ((w >>> n) & 1) !== 0;
    this.cycleType = (hi >>> 20) & 3;
    this.perspective = bit(hi, 19);
    this.detail = bit(hi, 18);
    this.sharpen = bit(hi, 17);
    this.lodEnable = bit(hi, 16);
    this.tlut = bit(hi, 15);
    this.tlutIA = bit(hi, 14);
    this.quad = bit(hi, 13);
    this.midTexel = bit(hi, 12);
    this.bilerp0 = bit(hi, 11);
    this.bilerp1 = bit(hi, 10);
    this.convertOne = bit(hi, 9);
    this.key = bit(hi, 8);
    this.rgbDither = (hi >>> 6) & 3;
    this.alphaDither = (hi >>> 4) & 3;

    for (let i = 0; i < 2; i++) {
      const b = this.blender[i];
      b.p = (lo >>> (30 - 2 * i)) & 3;
      b.a = (lo >>> (26 - 2 * i)) & 3;
      b.m = (lo >>> (22 - 2 * i)) & 3;
      b.b = (lo >>> (18 - 2 * i)) & 3;
    }
    this.forceBlend = bit(lo, 14);
    this.alphaCoverage = bit(lo, 13);
    this.coverageTimesAlpha = bit(lo, 12);
    this.depthMode = (lo >>> 10) & 3;
    this.coverageMode = (lo >>> 8) & 3;
    this.colorOnCoverage = bit(lo, 7);
    this.imageRead = bit(lo, 6);
    this.depthWrite = bit(lo, 5);
    this.depthTest = bit(lo, 4);
    this.antialias = bit(lo, 3);
    this.primDepth = bit(lo, 2);
    this.alphaTestNoise = bit(lo, 1);
    this.alphaTest = bit(lo, 0);

    const [first, second] = this.combiner;
    first.a = (c0 >>> 20) & 15;
    first.c = (c0 >>> 15) & 31;
    first.alphaA = (c0 >>> 12) & 7;
    first.alphaC = (c0 >>> 9) & 7;
    second.a = (c0 >>> 5) & 15;
    second.c = c0 & 31;
    first.b = (c1 >>> 28) & 15;
    second.b = (c1 >>> 24) & 15;
    second.alphaA = (c1 >>> 21) & 7;
    second.alphaC = (c1 >>> 18) & 7;
    first.d = (c1 >>> 15) & 7;
    first.alphaB = (c1 >>> 12) & 7;
    first.alphaD = (c1 >>> 9) & 7;
    second.d = (c1 >>> 6) & 7;
    second.alphaB = (c1 >>> 3) & 7;
    second.alphaD = c1 & 7;

    // 1-cycle mode runs the second cycle's combiner settings.
    // 1 サイクルモードで使われるのは、2 サイクル目のコンバイナの設定。
    const two = this.cycleType === TWO_CYCLE;
    const uses = (c: CombinerCycle, texel: 1 | 2): boolean =>
      c.a === texel || c.b === texel || c.c === texel || c.d === texel || c.c === 7 + texel ||
      c.alphaA === texel || c.alphaB === texel || c.alphaC === texel || c.alphaD === texel;
    // By the time cycle 1 runs, the pipeline has moved on: its TEXEL0 is
    // this pixel's TEXEL1.
    // サイクル 1 が動くころには、パイプラインは先へ進んでいる。サイクル 1 から
    // 見た TEXEL0 は、このピクセルの TEXEL1 になる。
    this.texel1 = two && (uses(first, 2) || uses(second, 1));
    this.texel0 = two
      ? uses(first, 1) || uses(second, 2) || (this.texel1 && this.convertOne)
      : uses(second, 1);
    this.nextTexel = !two && uses(second, 2);
    const usesLod = (c: CombinerCycle): boolean => c.c === 13 || c.alphaC === 0;
    this.lod = this.lodEnable || usesLod(second) || (two && usesLod(first));
  }
}
