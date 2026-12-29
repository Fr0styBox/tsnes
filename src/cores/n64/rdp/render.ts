/**
 * The reference renderer: draws the primitive described in setup.ts, one
 * pixel at a time, the way the chip's pipeline does.
 *
 *   span -> coverage -> interpolate -> texture -> combine -> alpha test
 *        -> depth test -> blend -> dither -> write color, coverage, depth
 *
 * This is the readable version, and what defines correct. jit/rdp.ts
 * compiles the same pipeline for speed and must match it bit for bit.
 *
 * Behaviour follows the n64brew wiki and parallel-rdp (Hans-Kristian
 * Arntzen, MIT license), whose shaders match real hardware, and has been
 * compared pixel by pixel with angrylion's RDP.
 *
 * 基準レンダラー: setup.ts にあるプリミティブを、チップのパイプラインと同じ手順
 * で、1 ピクセルずつ描く。
 *
 *   スパン -> カバレッジ -> 補間 -> テクスチャ -> コンバイナ
 *          -> アルファテスト -> 深度テスト -> ブレンド -> ディザ
 *          -> 色、カバレッジ、深度の書き込み
 *
 * こちらは読みやすさを優先した版で、何が正しいかの基準になる。jit/rdp.ts は、
 * 同じパイプラインを速度のためにコンパイルする。その結果は、ここの結果と 1
 * ビットも違ってはならない。
 *
 * 動作は、n64brew wiki と、シェーダーが実機と一致する parallel-rdp
 * （Hans-Kristian Arntzen 作、MIT ライセンス）に従っている。angrylion の RDP
 * とも、1 ピクセルずつ比較してある。
 */

import { HIDDEN_BASE, type N64Memory, RDRAM_MASK } from "../memory";
import * as S from "./setup";
import { Span } from "./span";
import { DITHER, DIVIDER } from "./tables";
import { TextureUnit } from "./texture";

/** 9-bit values wrap around -128, so slightly negative stays negative and
 *  slightly above 255 stays above.
 *  9 ビットの値は -128 を境に折り返す。そのため、少しだけ負の値は負のまま、255
 *  を少し超えた値は超えたままになる。 */
const expand9 = (v: number): number => (((v - 0x80) << 23) >> 23) + 0x80;
const clamp9 = (v: number): number => Math.min(Math.max(expand9(v), 0), 0xff);

const DEPTH_MAX = 0x3ffff;
/** The same for depth, which has 18 bits and one to spare.
 *  深度についても同じ。深度は 18 ビットで、余りが 1 ビットある。 */
const clampDepth = (v: number): number =>
  Math.min(Math.max((((v - 0x20000) << 13) >> 13) + 0x20000, 0), DEPTH_MAX);

/**
 * Depth is stored as 14-bit floating point: 3 exponent bits, 11 mantissa
 * bits, with the most precision near the far plane, where perspective
 * squeezes everything together.
 *
 * 深度は 14 ビットの浮動小数点数で格納される。指数が 3 ビット、仮数が 11 ビット
 * で、精度が最も高いのは遠方の面（far plane）の近く。透視投影では、遠くのもの
 * ほど値の差が詰まるため。
 */
export function decodeDepth(v: number): number {
  const exponent = v >> 11;
  return ((v & 0x7ff) << Math.max(6 - exponent, 0)) + (0x40000 - (0x40000 >> exponent));
}

export function encodeDepth(z: number): number {
  const exponent = Math.min(Math.max(Math.clz32(Math.max(DEPTH_MAX - z, 1)) - 14, 0), 7);
  return (exponent << 11) | ((z >> Math.max(6 - exponent, 0)) & 0x7ff);
}

/** Position of the highest set bit; 0 for 0. / 最上位の 1 のビットの位置。0 なら 0。 */
const log2 = (v: number): number => (v > 0 ? 31 - Math.clz32(v) : 0);

export class Renderer {
  private readonly span: Span;
  /** The line below, which 1-cycle TEXEL1 can peek into.
   *  1 つ下のライン。1 サイクルモードの TEXEL1 は、ここを参照することがある。 */
  private readonly below: Span;
  private readonly texture: TextureUnit;

  // Per pixel, RGBA lanes.
  // ピクセルごとの値。レーンは RGBA。
  private readonly shade = new Int32Array(4);
  private readonly texel0 = new Int32Array(4);
  private readonly texel1 = new Int32Array(4);
  private readonly combined = new Int32Array(4);
  /** For chroma keying: slot A, and the result with its fraction.
   *  クロマキー用。スロット A の値と、小数部を含む結果。 */
  private readonly keyed = new Int32Array(3);
  private readonly distance = new Int32Array(3);
  private readonly memory = new Int32Array(4);
  private readonly pixel = new Int32Array(4);
  private readonly blended = new Int32Array(4);

  private depth = 0;
  private coverage = 0; //       samples covered, 0-8 / 覆われたサンプル点の数、0〜8
  private alphaTested = 0; //    the alpha the alpha test looks at / アルファテストの対象になるアルファ
  private shadeAlpha = 0;
  private noise = 0;
  private ditherRgb = 0; //      threshold 0-7 per channel, 3 bits each
                         //      しきい値 0〜7、チャンネルごとに 3 ビット
  private ditherAlpha = 0;

  // The depth test's result, for the blender.
  // 深度テストの結果。ブレンダが使う。
  private blending = false;
  private wraps = false; //      coverage of old and new exceeds a pixel
                         //      新旧のカバレッジの合計が 1 ピクセル分を超える
  private shiftA = 0;
  private shiftB = 0;

  constructor(
    private readonly mem: N64Memory,
    private readonly modes: S.Modes,
  ) {
    this.span = new Span(mem);
    this.below = new Span(mem);
    this.texture = new TextureUnit(mem, modes);
  }

  /**
   * All of a primitive, line by line and pixel by pixel. Four "cycle types"
   * trade features for speed. The real chip draws two-cycle pixels at half
   * the rate of one-cycle ones, and copies or fills 64 bits per clock: 4
   * pixels of 16 bits.
   *
   * プリミティブ全体を、1 ラインずつ、1 ピクセルずつ描く。4 種類の
   * 「サイクルタイプ」があり、機能が少ないものほど速い。実際のチップでは、2
   * サイクルモードの速度は 1 サイクルモードの半分。コピーとフィルは 1 クロック
   * に 64 ビット、つまり 16 ビットのピクセルなら 4 個を処理する。
   */
  draw(): void {
    const { i32 } = this.mem;
    const { span, modes } = this;
    const first = Math.max(i32[S.YH], i32[S.CLIP_Y0]) >> 2;
    const last = Math.min(i32[S.YL] - 1, i32[S.CLIP_Y1] - 1) >> 2;
    const copy = modes.cycleType === S.COPY;
    for (let y = first; y <= last; y++) {
      span.compute(y, copy);
      if (!span.valid) continue;
      if (modes.cycleType === S.ONE_CYCLE && (modes.nextTexel || modes.lod)) this.below.compute(y + 1, copy);
      for (let x = span.start; x <= span.end; x++) {
        if (copy) this.copyPixel(x, y);
        else if (modes.cycleType === S.FILL) this.fillPixel(x, y);
        else this.drawPixel(x, y);
      }
    }
  }

  // ---- fill and copy modes / フィルモードとコピーモード -------------------------

  /** FILL_COLOR is written as raw memory, 32 bits at a time.
   *  FILL_COLOR は、32 ビット単位でそのままメモリに書き込まれる。 */
  private fillPixel(x: number, y: number): void {
    const { i32 } = this.mem;
    const at = i32[S.COLOR_BASE] + y * i32[S.COLOR_WIDTH] + x;
    const color = i32[S.FILL_COLOR];
    const size = this.modes.colorSize;
    if (size === 3) this.writeRaw(at, color);
    else if (size === 2) this.writeRaw(at, (color >> (at & 1 ? 0 : 16)) & 0xffff);
    else if (size === 1) this.writeRaw(at, (color >> ((~at & 3) * 8)) & 0xff);
  }

  /** Copy mode interpolates once per 64 bits: the texture position holds
   *  for a whole group of pixels.
   *  コピーモードの補間は、64 ビットごとに 1 回。1 グループのピクセルは、同じ
   *  テクスチャ位置を共有する。 */
  private copyPixel(x: number, y: number): void {
    const { i32 } = this.mem;
    const { span, modes, texture } = this;
    const flip = i32[S.FLIP];
    const dx = flip ? x - span.start : span.end - x;
    const size = modes.colorSize;
    const shift = size === 1 ? 3 : 2;
    const forward = flip ? 1 : -1;
    const group = (dx >> shift) * forward;
    const divide = (n: number): void => {
      const at = (i: number): number => (span.stwz[i] + Math.imul(i32[S.STWZ_DX + i] & ~0x1f, n)) >> 16;
      texture.divide(at(0), at(1), at(2));
    };
    texture.tile0 = i32[S.TILE];
    if (modes.lodEnable) {
      // Judged by the distance between the two groups that follow.
      // 後に続く 2 つのグループの間の距離で判断する。
      texture.overflow = false;
      divide(group + 2 * forward);
      const farS = texture.s;
      const farT = texture.t;
      divide(group + forward);
      const { s, t } = texture;
      texture.selectLevel(i32[S.TILE], i32[S.MAX_LEVEL], s, t, farS, farT, s, t);
    }
    divide(group);
    const { s, t, tile0 } = texture;
    const offset = dx & ((1 << shift) - 1);
    let value = 0;
    if (size === 1) {
      value = texture.copyWord(tile0, s, t, offset >> 1);
      value = (value >> (offset & 1 ? 0 : 8)) & 0xff;
      if (modes.alphaTest) {
        // Each pair of pixels goes by one byte of the group's second half.
        // 2 ピクセルの組ごとに、グループ後半の 1 バイトを見て判定する。
        const pair = offset >> 1;
        const alpha = (texture.copyWord(tile0, s, t, 2 + (pair >> 1)) >> (pair & 1 ? 0 : 8)) & 0xff;
        let threshold = i32[S.BLEND_COLOR + 3];
        if (modes.alphaTestNoise) {
          this.makeNoise(group, y);
          threshold = (((this.noise & 0xff) * 0x101) >> (2 * pair)) & 0xff;
        }
        if (alpha < threshold) return;
      }
    } else if (size !== 0) {
      value = texture.copyWord(tile0, s, t, offset);
      if (modes.alphaTest && size === 2 && !(value & 1)) return;
    }
    if (size === 3) return; // the real chip hangs / 実機のチップはハングする
    this.writeRaw(i32[S.COLOR_BASE] + y * i32[S.COLOR_WIDTH] + x, value);
  }

  /** Write a pixel whose hidden bits just repeat bit 0.
   *  隠しビットがビット 0 の繰り返しになるピクセルを書き込む。 */
  private writeRaw(at: number, value: number): void {
    const { u8, u16, u32 } = this.mem;
    switch (this.modes.colorSize) {
      case 0:
        u8[(at & RDRAM_MASK) ^ 3] = 0;
        return;
      case 1:
        u8[(at & RDRAM_MASK) ^ 3] = value;
        if (at & 1) u8[HIDDEN_BASE + ((at & RDRAM_MASK) >> 1)] = 0;
        return;
      case 2:
        at &= RDRAM_MASK >> 1;
        u16[at ^ 1] = value;
        u8[HIDDEN_BASE + at] = 0;
        return;
      case 3:
        at &= RDRAM_MASK >> 2;
        u32[at] = value;
        u8[HIDDEN_BASE + at * 2] = u8[HIDDEN_BASE + at * 2 + 1] = 0;
        return;
    }
  }

  // ---- 1-cycle and 2-cycle modes / 1 サイクルモードと 2 サイクルモード --------------

  /**
   * The whole pipeline for one pixel, up to twenty steps deep on the chip,
   * which starts a new pixel on every clock. Here it is one after the other.
   * Any stage can reject the pixel.
   *
   * 1 ピクセル分のパイプライン全体。実際のチップでは最大で 20 段ほどあり、毎
   * クロック新しいピクセルの処理を始める。ここでは順番に 1 つずつ処理する。どの
   * 段でも、ピクセルを捨てることがある。
   */
  private drawPixel(x: number, y: number): void {
    const { i32 } = this.mem;
    const { modes, span } = this;
    const covered = span.coverage(x);
    // Without antialiasing only the pixel's first sample point counts.
    // アンチエイリアスなしでは、ピクセルの最初のサンプル点だけを見る。
    if (covered === 0 || (!modes.antialias && !(covered & 1))) return;
    this.coverage = 0;
    for (let c = covered; c; c &= c - 1) this.coverage++;

    this.makeNoise(x, y);
    this.interpolate(x, covered);
    this.sampleTextures(x);
    if (!this.combine(x, y)) return;

    const at = y * i32[S.COLOR_WIDTH] + x;
    this.readColor(i32[S.COLOR_BASE] + at);
    if (!this.testDepth(i32[S.DEPTH_BASE] + at)) return;
    if (modes.antialias && this.coverage === 0) return;
    this.blend();
    this.writeColor(i32[S.COLOR_BASE] + at);
    if (modes.depthWrite) this.writeDepth(i32[S.DEPTH_BASE] + at);
  }

  /** The chip's noise source can't be predicted; ours has to be the same
   *  on every replay, so it is a hash of the pixel and the primitive.
   *  チップのノイズ源は予測できない。こちらは再生のたびに同じ値になる必要がある
   *  ので、ピクセルとプリミティブから計算したハッシュを使う。 */
  private makeNoise(x: number, y: number): void {
    let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b) ^ Math.imul(this.mem.i32[S.SEED], 0xc2b2ae35);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
    this.noise = h >>> 16;
  }

  /**
   * Attributes at this pixel. Where the pixel is only partly covered its
   * top left corner may lie outside the primitive, so shade and depth are
   * corrected to the first sample point that is inside.
   *
   * このピクセルでの属性。一部だけ覆われたピクセルでは、左上の角がプリミティブ
   * の外にあることがある。そのため、シェードと深度は、内側にある最初のサンプル
   * 点の値に補正する。
   */
  private interpolate(x: number, covered: number): void {
    const { i32 } = this.mem;
    const { span } = this;
    const dx = x - span.baseX;
    const first = log2(covered & -covered);
    const down = first >> 1; //                         in quarter pixels / 1/4 ピクセル単位
    const right = (first & 1) * 2 + (down & 1);
    for (let i = 0; i < 4; i++) {
      const step = i32[S.RGBA_DX + i];
      const v = (span.rgba[i] + Math.imul(step & ~0x1f, dx)) >> 14;
      this.shade[i] = clamp9((v * 4 + right * (step >> 14) + down * (i32[S.RGBA_DY + i] >> 14)) >> 4);
    }
    const step = i32[S.STWZ_DX + 3];
    const z = (span.stwz[3] + Math.imul(step, dx)) >> 10;
    this.depth = clampDepth((z * 4 + right * (step >> 10) + down * (i32[S.STWZ_DY + 3] >> 10)) >> 5);
  }

  // ---- texturing / テクスチャ処理 ---------------------------------------------------

  /** Texture coordinates `steps` pixels into a line, counted in drawing
   *  order from its major edge. Leaves them in texture.s and .t.
   *  ラインの中を `steps` ピクセル進んだ位置のテクスチャ座標。主エッジから描画
   *  する向きに数える。結果は texture.s と texture.t に残す。 */
  private locate(line: Span, steps: number): void {
    const { i32 } = this.mem;
    const pixels = i32[S.FLIP] ? steps : -steps;
    const at = (i: number): number => (line.stwz[i] + Math.imul(i32[S.STWZ_DX + i] & ~0x1f, pixels)) >> 16;
    this.texture.divide(at(0), at(1), at(2));
  }

  /**
   * Texture coordinates and mipmap level for this pixel, then the lookups. In
   * 2-cycle mode there is a lookup in each cycle, so two textures; in 1-cycle
   * mode just one.
   *
   * このピクセルのテクスチャ座標とミップマップのレベルを求め、テクスチャを参照
   * する。2 サイクルモードではサイクルごとに 1 回参照するので、テクスチャを 2
   * つ使える。1 サイクルモードでは 1 つだけ。
   */
  private sampleTextures(x: number): void {
    const { i32 } = this.mem;
    const { modes, span, below, texture } = this;
    const steps = Math.abs(x - span.baseX);
    const last = Math.abs((i32[S.FLIP] ? span.end : span.start) - span.baseX);
    texture.tile0 = i32[S.TILE];
    texture.tile1 = (i32[S.TILE] + 1) & 7;
    texture.lodFraction = 0;

    if (modes.cycleType === S.TWO_CYCLE) {
      texture.overflow = false;
      this.locate(span, steps);
      const { s, t } = texture;
      if (modes.lod) {
        this.locate(span, steps + 1);
        const sx = texture.s;
        const tx = texture.t;
        const dx = x - span.baseX;
        const down = (i: number): number =>
          (span.stwz[i] + Math.imul(i32[S.STWZ_DX + i] & ~0x1f, dx) + (i32[S.STWZ_DY + i] & ~0x7fff)) >> 16;
        texture.divide(down(0), down(1), down(2));
        texture.selectLevel(i32[S.TILE], i32[S.MAX_LEVEL], s, t, sx, tx, texture.s, texture.t);
      }
      if (modes.texel0) texture.sample(this.texel0, texture.tile0, s, t, modes.bilerp0, null);
      if (modes.texel1) {
        texture.sample(this.texel1, texture.tile1, s, t, modes.bilerp1, modes.convertOne ? this.texel0 : null);
      }
      return;
    }

    // 1-cycle mode looks up one texel per pixel. TEXEL1 can still be
    // selected, but by then the pipeline is a pixel ahead: it is the next
    // pixel's TEXEL0.
    // 1 サイクルモードで参照するのは、1 ピクセルにつき 1 テクセル。TEXEL1 も
    // 選べるが、その時点でパイプラインは 1 ピクセル先に進んでいるので、得られる
    // のは次のピクセルの TEXEL0 になる。
    if (modes.nextTexel) {
      if (modes.lod) this.selectLevelAhead(steps + 1, last);
      // At the end of a long line, the next pixel is on the next line.
      // 長いラインの終わりでは、次のピクセルは次のラインにある。
      if (steps === last && last >= 8 && below.valid) this.locate(below, 0);
      else this.locate(span, steps + 1);
      texture.sample(this.texel1, texture.tile0, texture.s, texture.t, modes.bilerp0, null);
    }
    if (modes.lod) this.selectLevelAhead(steps, last);
    if (modes.texel0) {
      this.locate(span, steps);
      texture.sample(this.texel0, texture.tile0, texture.s, texture.t, modes.bilerp0, null);
    }
  }

  /**
   * Level of detail in 1-cycle mode. There is no time to look at the pixel
   * below, so it goes by the distance between the two pixels that follow.
   * Those may be on the next line, which begins as soon as this one ends,
   * unless the line is shorter than the pipeline (8 pixels).
   *
   * 1 サイクルモードの詳細度（LOD）。下のピクセルを見る時間がないので、後に続く
   * 2 ピクセルの間の距離で決める。このラインが終わるとすぐに次のラインが始まる
   * ので、その 2 ピクセルは次のラインにあることもある。ただし、ラインが
   * パイプラインの長さ（8 ピクセル）より短ければ、そうはならない。
   */
  private selectLevelAhead(steps: number, last: number): void {
    const { i32 } = this.mem;
    const { span, below, texture } = this;
    const beyond = steps - last;
    let line = span;
    let next = steps + 1;
    let far = steps + 2;
    if (below.valid) {
      if ((beyond === 0 && last >= 8) || (beyond === 1 && last >= 7)) {
        line = below;
        next = beyond - (last === 7 ? 1 : 0);
        far = next + 1;
      } else if (beyond === (last >= 8 ? -1 : 7 - last)) {
        far = steps - 1; // too late to look further ahead / これ以上先を見るには遅すぎる
      }
    }
    texture.overflow = false;
    this.locate(line, far);
    const { s, t } = texture;
    this.locate(line, next);
    texture.selectLevel(i32[S.TILE], i32[S.MAX_LEVEL], texture.s, texture.t, s, t, texture.s, texture.t);
  }

  // ---- color combiner / カラーコンバイナ ----------------------------------------------

  /** (A - B) * C + D for every channel, up to twice. False if the alpha
   *  test rejects the pixel.
   *  全チャンネルについて (A - B) * C + D を、最大 2 回計算する。アルファテスト
   *  でピクセルが捨てられるなら false。 */
  private combine(x: number, y: number): boolean {
    const { modes, combined } = this;
    const { i32 } = this.mem;
    this.dither(x, y);
    const two = modes.cycleType === S.TWO_CYCLE;
    if (two) {
      combined.fill(0);
      this.combineCycle(modes.combiner[0], this.texel0, this.texel1, 0);
      // The alpha test runs alongside cycle 1, on cycle 0's alpha. On the
      // chip that is already the next pixel's cycle 0; the same goes for
      // the shade alpha the blender's second cycle uses, and the TEXEL1 the
      // combiner's does. Like parallel-rdp, this leaves out the shift by
      // one pixel.
      // アルファテストはサイクル 1 と並行して動き、サイクル 0 のアルファを
      // 使う。実際のチップでは、それはもう次のピクセルのサイクル 0 の値になって
      // いる。ブレンダの 2 サイクル目が使うシェードのアルファと、コンバイナの 2
      // サイクル目が使う TEXEL1 も同様。parallel-rdp と同じく、この 1 ピクセル
      // のずれは再現していない。
      if (modes.alphaTest) this.alphaTested = this.finishAlpha(clamp9(combined[3]), false);
      this.combineCycle(modes.combiner[1], this.texel1, this.texel0, 1);
    } else {
      combined.fill(0);
      this.combineCycle(modes.combiner[1], this.texel0, this.texel1, 0);
    }
    for (let i = 0; i < 4; i++) combined[i] = clamp9(combined[i]);
    combined[3] = this.finishAlpha(combined[3], true);
    if (modes.key) {
      for (let i = 0; i < 3; i++) combined[i] = clamp9(this.keyed[i]);
      if (!modes.alphaCoverage) combined[3] = this.keyAlpha();
    }
    if (!two) this.alphaTested = combined[3];
    this.shadeAlpha = Math.min(this.shade[3] + this.ditherAlpha, 0xff);

    if (modes.antialias && this.coverage === 0) return false;
    if (modes.alphaTest) {
      const threshold = modes.alphaTestNoise ? this.noise & 0xff : i32[S.BLEND_COLOR + 3];
      if (this.alphaTested < threshold) return false;
    }
    return true;
  }

  /**
   * One pass through the combiner. The factor C is signed and has 9 bits,
   * with 256 for 1. A, B and D use the same 9 bits for -128 to 383, so that a
   * result a bit out of range survives until the second cycle.
   *
   * Some usual settings, as (A - B) * C + D:
   *
   *   texture, lit        (TEXEL0 - 0) * SHADE + 0
   *   fade in a color     (ENV - TEXEL0) * ENV_ALPHA + TEXEL0
   *   blend mipmaps       (TEXEL1 - TEXEL0) * LOD_FRACTION + TEXEL0
   *
   * コンバイナの 1 回分の処理。係数 C は符号付き 9 ビットで、256 が 1 を表す。
   * A、B、D は、同じ 9 ビットで -128〜383 を表す。そのため、少し範囲を外れた
   * 結果も、2 サイクル目まで失われずに残る。
   *
   * よくある設定を (A - B) * C + D の形で示す。
   *
   *   テクスチャに陰影を付ける  (TEXEL0 - 0) * SHADE + 0
   *   ある色へフェードする      (ENV - TEXEL0) * ENV_ALPHA + TEXEL0
   *   ミップマップを混ぜる      (TEXEL1 - TEXEL0) * LOD_FRACTION + TEXEL0
   */
  private combineCycle(c: S.CombinerCycle, texel0: Int32Array, texel1: Int32Array, cycle: number): void {
    const { combined, blended: result } = this;
    for (let i = 0; i < 3; i++) {
      const a = expand9(this.inputA(c.a, i, texel0, texel1, cycle));
      const b = expand9(this.inputB(c.b, i, texel0, texel1));
      const f = (this.inputC(c.c, i, texel0, texel1) << 23) >> 23;
      const d = expand9(this.inputD(c.d, i, texel0, texel1));
      result[i] = (((a - b) * f + 0x80) >> 8) + d;
      this.keyed[i] = a;
      this.distance[i] = (a - b) * f + 0x80 + (d << 8);
    }
    const a = expand9(this.inputD(c.alphaA, 3, texel0, texel1));
    const b = expand9(this.inputD(c.alphaB, 3, texel0, texel1));
    const f = (this.alphaC(c.alphaC, texel0, texel1) << 23) >> 23;
    const d = expand9(this.inputD(c.alphaD, 3, texel0, texel1));
    result[3] = (((a - b) * f + 0x80) >> 8) + d;
    combined.set(result);
  }

  /** The inputs every slot offers: selections 0 to 5.
   *  どのスロットでも選べる入力。選択番号 0〜5。 */
  private common(select: number, i: number, texel0: Int32Array, texel1: Int32Array): number {
    const { i32 } = this.mem;
    switch (select) {
      case 0: return this.combined[i];
      case 1: return texel0[i];
      case 2: return texel1[i];
      case 3: return i32[S.PRIM_COLOR + i];
      case 4: return this.shade[i];
      default: return i32[S.ENV_COLOR + i];
    }
  }

  /**
   * Slots A, B and C each have a few inputs of their own beside the common
   * ones: noise, the chroma key, YUV factors, alphas.
   *
   * スロット A、B、C にはそれぞれ、共通の入力のほかに専用の入力がいくつかある。
   * ノイズ、クロマキー、YUV の係数、アルファなど。
   */
  private inputA(select: number, i: number, texel0: Int32Array, texel1: Int32Array, cycle: number): number {
    if (select < 6) return this.common(select, i, texel0, texel1);
    if (select === 6) return 0x100;
    // Three random bits; each cycle has its own.
    // 3 ビットの乱数。サイクルごとに別のビットを使う。
    if (select === 7) return (((this.noise >> (cycle * 3)) & 7) << 6) | 0x20;
    return 0;
  }

  private inputB(select: number, i: number, texel0: Int32Array, texel1: Int32Array): number {
    const { i32 } = this.mem;
    if (select < 6) return this.common(select, i, texel0, texel1);
    if (select === 6) return i32[S.KEY_CENTER + i];
    if (select === 7) return i32[S.K4];
    return 0;
  }

  private inputC(select: number, i: number, texel0: Int32Array, texel1: Int32Array): number {
    const { i32 } = this.mem;
    if (select < 6) return this.common(select, i, texel0, texel1);
    switch (select) {
      case 6: return i32[S.KEY_SCALE + i];
      case 7: case 8: case 9: case 10: case 11: case 12:
        return this.common(select - 7, 3, texel0, texel1); // the same inputs' alpha / 同じ入力のアルファ
      case 13: return this.texture.lodFraction;
      case 14: return i32[S.PRIM_LOD_FRAC];
      case 15: return i32[S.K5];
      default: return 0;
    }
  }

  /** Slot D, and slots A, B and D of the alpha combiner.
   *  スロット D と、アルファ側のコンバイナのスロット A、B、D。 */
  private inputD(select: number, i: number, texel0: Int32Array, texel1: Int32Array): number {
    if (select < 6) return this.common(select, i, texel0, texel1);
    return select === 6 ? 0x100 : 0;
  }

  /**
   * The factor for alpha: like C, but with fewer choices, and LOD_FRACTION in
   * place of COMBINED.
   *
   * アルファ用の係数。C と似ているが選択肢は少なく、COMBINED の代わりに
   * LOD_FRACTION がある。
   */
  private alphaC(select: number, texel0: Int32Array, texel1: Int32Array): number {
    if (select === 0) return this.texture.lodFraction;
    if (select === 6) return this.mem.i32[S.PRIM_LOD_FRAC];
    return select === 7 ? 0 : this.common(select, 3, texel0, texel1);
  }

  /** Alpha can shrink coverage, and coverage can replace alpha.
   *  アルファでカバレッジを減らすことも、カバレッジをアルファの代わりに使うこと
   *  もできる。 */
  private finishAlpha(alpha: number, final: boolean): number {
    const { modes } = this;
    // 255 counts as 256, so that full alpha means exactly 1.
    // 255 を 256 として扱い、最大のアルファがちょうど 1 を表すようにする。
    const full = alpha + ((alpha + 1) >> 8);
    let covered = this.coverage << 5;
    if (modes.coverageTimesAlpha) {
      covered = (full * this.coverage + 4) >> 3;
      if (final) this.coverage = covered >> 5;
    }
    return Math.min(modes.alphaCoverage ? covered : full + this.ditherAlpha, 0xff);
  }

  /**
   * Chroma keying ("green screen"): the combiner is set up to compute
   * (color - key center) * scale. The closer that is to 0 in every
   * channel, the more opaque the pixel; the color itself bypasses.
   *
   * クロマキー（グリーンバック合成）。コンバイナは (色 - キーの中心) * スケール
   * を計算するように設定される。結果が全チャンネルで 0 に近いほど、ピクセルは
   * 不透明になる。色そのものは、この計算を通らずに出力される。
   */
  private keyAlpha(): number {
    let alpha = 0xff;
    for (let i = 0; i < 3; i++) {
      let d = (this.distance[i] << 15) >> 15;
      if (d > 0) d = (d & 15) === 8 ? 16 - d : -d;
      alpha = Math.min(alpha, (this.mem.i32[S.KEY_WIDTH + i] << 4) + d);
    }
    return Math.max(alpha, 0);
  }

  /** Pick this pixel's dither thresholds. / このピクセルのディザのしきい値を選ぶ。 */
  private dither(x: number, y: number): void {
    const { modes, noise } = this;
    if (this.mem.i32[S.FIELD] >= 0) y >>= 1;
    const pattern = (which: number): number => this.mem.u8[DITHER + which * 16 + (y & 3) * 4 + (x & 3)];
    if (modes.rgbDither < 2) this.ditherRgb = pattern(modes.rgbDither) * 0o111;
    else this.ditherRgb = modes.rgbDither === 2 ? noise & 0x1ff : 0;
    if (modes.alphaDither === 3) this.ditherAlpha = 0;
    else if (modes.alphaDither === 2) this.ditherAlpha = noise & 7;
    else this.ditherAlpha = pattern(modes.rgbDither & 1) ^ (modes.alphaDither === 1 ? 7 : 0);
  }

  // ---- memory / メモリ --------------------------------------------------------------

  /** The pixel already there. Its fourth lane is coverage, 0-7.
   *  すでにそこにあるピクセル。4 つ目のレーンはカバレッジで、0〜7。 */
  private readColor(at: number): void {
    const { u8, u16, u32 } = this.mem;
    const { memory, modes } = this;
    memory[3] = 7;
    switch (modes.colorSize) {
      case 0:
        memory[0] = memory[1] = memory[2] = 0;
        return;
      case 1:
        memory[0] = memory[1] = memory[2] = u8[(at & RDRAM_MASK) ^ 3];
        return;
      case 2: {
        at &= RDRAM_MASK >> 1;
        const v = u16[at ^ 1];
        if (modes.colorFormat === S.RGBA_FORMAT) {
          memory[0] = (v >> 8) & 0xf8;
          memory[1] = (v >> 3) & 0xf8;
          memory[2] = (v << 2) & 0xf8;
          if (modes.imageRead) memory[3] = (v & 1 ? 7 : 0) ^ u8[HIDDEN_BASE + at];
        } else {
          memory[0] = memory[1] = memory[2] = v >> 8;
          if (modes.imageRead) memory[3] = (v >> 5) & 7;
        }
        return;
      }
      case 3: {
        const v = u32[(at & RDRAM_MASK >> 2)];
        memory[0] = v >>> 24;
        memory[1] = (v >> 16) & 0xff;
        memory[2] = (v >> 8) & 0xff;
        if (modes.imageRead) memory[3] = (v >> 5) & 7;
        return;
      }
    }
  }

  /**
   * The finished pixel to memory. Three bits of coverage go along: with 32
   * bits per pixel in the unused alpha channel, with 16 in the alpha bit and
   * the two hidden ones. The VI needs them to smooth edges (see ../vi.ts).
   *
   * 完成したピクセルをメモリに書く。3 ビットのカバレッジも一緒に入れる。1
   * ピクセルが 32 ビットなら使われていないアルファチャンネルに、16 ビットなら
   * アルファの 1 ビットと 2 つの隠しビットに入る。VI はこれを使って輪郭を滑らか
   * にする（../vi.ts を参照）。
   */
  private writeColor(at: number): void {
    const { blended, modes } = this;
    const cover = this.mergeCoverage();
    const r = blended[0];
    const g = blended[1];
    const b = blended[2];
    switch (modes.colorSize) {
      case 0:
        this.writeRaw(at, 0);
        return;
      case 1:
        this.writeRaw(at, at & 1 ? g : r);
        return;
      case 2: {
        if (modes.colorFormat !== S.RGBA_FORMAT) {
          this.writeRaw(at, (r << 8) | (cover << 5));
          return;
        }
        const v = ((r & 0xf8) << 8) | ((g & 0xf8) << 3) | ((b & 0xf8) >> 2) | (cover >> 2);
        at &= RDRAM_MASK >> 1;
        this.mem.u16[at ^ 1] = v;
        this.mem.u8[HIDDEN_BASE + at] = (cover & 3) ^ (cover & 4 ? 3 : 0);
        return;
      }
      case 3:
        this.writeRaw(at, (r << 24) | (g << 16) | (b << 8) | (cover << 5));
        return;
    }
  }

  /** What becomes of a pixel's coverage when two primitives share it.
   *  2 つのプリミティブが同じピクセルを覆うとき、カバレッジがどうなるか。 */
  private mergeCoverage(): number {
    const old = this.memory[3];
    switch (this.modes.coverageMode) {
      case 0: return this.blending ? Math.min(7, old + this.coverage) : (this.coverage - 1) & 7;
      case 1: return (old + this.coverage) & 7;
      case 2: return 7;
      default: return old;
    }
  }

  private writeDepth(at: number): void {
    at &= RDRAM_MASK >> 1;
    const slope = this.mem.i32[S.DZ_LOG];
    const v = (encodeDepth(this.depth) << 2) | (slope >> 2);
    this.mem.u16[at ^ 1] = v;
    this.mem.u8[HIDDEN_BASE + at] = (slope & 3) ^ (v & 1 ? 3 : 0);
  }

  // ---- depth / 深度 -----------------------------------------------------------------

  /**
   * Compare with the depth image, allowing for how much both surfaces
   * slope within a pixel (DZ). Two surfaces closer than that are taken to
   * be the same one, continued by a neighbouring triangle: then their
   * coverages add up instead of one hiding the other. That is how
   * antialiased edges between triangles stay seamless.
   *
   * 深度イメージと比較する。両方の面がピクセルの中でどれだけ傾いているか（DZ）
   * の分だけ、差を許容する。差がそれより小さい 2 つの面は、隣の三角形へ続く同じ
   * 面とみなす。その場合は、一方が他方を隠すのではなく、カバレッジを足し
   * 合わせる。三角形どうしの境目をアンチエイリアスしても隙間が見えないのは、
   * この仕組みによる。
   */
  private testDepth(at: number): boolean {
    const { modes, depth: z } = this;
    const { i32, u8, u16 } = this.mem;
    const dzLog = i32[S.DZ_LOG];
    this.wraps = this.coverage + this.memory[3] >= 8;
    if (!modes.depthTest) {
      this.shiftA = 0;
      this.shiftB = Math.min(15 - dzLog, 4);
      this.blending = modes.forceBlend || (!this.wraps && modes.antialias);
      return true;
    }
    at &= RDRAM_MASK >> 1;
    const word = u16[at ^ 1];
    const old = decodeDepth(word >> 2);
    const oldDzLog = ((word & 3) << 2) | ((word & 1 ? 3 : 0) ^ u8[HIDDEN_BASE + at]);
    this.shiftA = Math.min(Math.max(dzLog - oldDzLog, 0), 4);
    this.shiftB = Math.min(Math.max(oldDzLog - dzLog, 0), 4);

    // Except in the farthest eighth of the range, depths are stored too
    // coarsely for the slope alone to cover the error.
    // 最も奥の 1/8 を除くと、深度は格納するときの精度が粗く、傾きだけでは誤差を
    // 吸収できない。
    let oldDz = 1 << oldDzLog;
    let coplanar = false;
    const exponent = word >> 13;
    if (exponent < 3) {
      if (oldDz === 0x8000) {
        coplanar = true;
        oldDz = 0xffff;
      } else {
        oldDz = Math.max(oldDz << 1, 16 >> exponent);
      }
    }
    const slack = 1 << log2(i32[S.DZ] | oldDz);
    const margin = slack << 3;
    const farther = coplanar || z + margin >= old;
    const nearer = coplanar || z - margin <= old;
    const front = z < old;
    const empty = old === DEPTH_MAX;
    this.blending = modes.forceBlend || (!this.wraps && modes.antialias && farther);

    if (modes.depthMode === 1 && front && farther && this.wraps) {
      // Interpenetrating: the surfaces cross inside this pixel. Weaken
      // the new one's coverage by how close they are.
      // 相互貫通（interpenetrating）: 2 つの面がこのピクセルの中で交差して
      // いる。両者の近さに応じて、新しい面のカバレッジを減らす。
      const shift = log2(slack);
      const distance = ((old >> shift) - (z >> shift)) & 15;
      this.coverage = Math.min((distance * this.coverage) >> 3, 8);
      return true;
    }
    if (modes.depthMode === 2) return front || empty; // transparent / 半透明
    // Decal: only onto a surface that is already there.
    // デカール: すでに面がある場所にだけ描く。
    if (modes.depthMode === 3) return farther && nearer && !empty;
    return empty || (this.wraps ? front : nearer);
  }

  // ---- blender / ブレンダ ------------------------------------------------------------

  /**
   * Mix with what is in memory. A cycle works on (P, A) and (M, B), chosen
   * from the pixel, memory, and the blend and fog colors. Fog is a first
   * cycle that mixes the pixel with the fog color by shade alpha, which the
   * RSP has set from the distance.
   *
   * メモリの内容と混ぜる。1 サイクルで (P, A) と (M, B) を扱い、それぞれ
   * ピクセル、メモリ、ブレンド色、フォグ色から選ぶ。フォグでは、1 サイクル目
   * で、シェードのアルファに従ってピクセルとフォグ色を混ぜる。このアルファは、
   * RSP が距離から求めて設定したもの。
   */
  private blend(): void {
    const { modes, pixel, blended, combined } = this;
    pixel.set(combined);
    if (modes.cycleType === S.TWO_CYCLE) {
      this.blendCycle(modes.blender[0], false);
      for (let i = 0; i < 3; i++) pixel[i] = blended[i];
      this.blendCycle(modes.blender[1], true);
    } else {
      this.blendCycle(modes.blender[0], true);
    }
    if (modes.rgbDither === 3) return;
    // 8 bits become 5: round up if the lost bits exceed the threshold.
    // 8 ビットを 5 ビットにする。失われるビットがしきい値を超えていれば
    // 切り上げる。
    for (let i = 0; i < 3; i++) {
      const v = blended[i];
      if ((v & 7) > ((this.ditherRgb >> (3 * i)) & 7)) blended[i] = v > 247 ? 255 : (v & 0xf8) + 8;
    }
  }

  private color(select: number): Int32Array | number {
    switch (select) {
      case 0: return this.pixel;
      case 1: return this.memory;
      case 2: return S.BLEND_COLOR;
      default: return S.FOG_COLOR;
    }
  }

  /** (P * A + M * B) / (A + B). */
  private blendCycle(c: S.BlenderCycle, final: boolean): void {
    const { modes, blended } = this;
    const { i32, u8 } = this.mem;
    const p = this.color(c.p);
    const m = this.color(c.m);
    const lane = (from: Int32Array | number, i: number): number => (typeof from === "number" ? i32[from + i] : from[i]);
    if (final) {
      // Color-on-coverage: until a pixel is full, only coverage changes.
      // カラーオンカバレッジ（color-on-coverage）: ピクセルが埋まるまでは、
      // カバレッジだけが変わる。
      const keep = modes.colorOnCoverage && !this.wraps;
      const opaque = !this.blending || (c.a === 0 && c.b === 0 && this.pixel[3] === 0xff);
      if (keep || opaque) {
        for (let i = 0; i < 3; i++) blended[i] = lane(keep ? m : p, i);
        return;
      }
    }
    let a = c.a === 0 ? this.pixel[3] : c.a === 1 ? i32[S.FOG_COLOR + 3] : c.a === 2 ? this.shadeAlpha : 0;
    let b = c.b === 0 ? ~a & 0xff : c.b === 1 ? this.memory[3] << 5 : c.b === 2 ? 0xff : 0;
    a >>= 3;
    b >>= 3;
    if (c.b === 1) {
      // Weighting by memory's coverage: the steeper surface counts less.
      // メモリ側のカバレッジで重み付けする場合。傾きの急な面ほど軽く扱う。
      a = (a >> this.shiftA) & 0x3c;
      b = (b >> this.shiftB) | 3;
    }
    const divisor = (a >> 2) + (b >> 2) + 1;
    for (let i = 0; i < 3; i++) {
      const sum = lane(p, i) * a + lane(m, i) * (b + 1);
      // FORCE_BLEND promises that the weights add up to 1.
      // FORCE_BLEND は、重みの合計が 1 になることを前提にする。
      blended[i] = !final || modes.forceBlend
        ? (sum >> 5) & 0xff
        : u8[DIVIDER + ((divisor << 11) | ((sum >> 2) & 0x7ff))];
    }
  }
}
