/**
 * The texture unit: from interpolated S, T, W to a filtered color.
 *
 *   perspective divide -> pick a mipmap (LOD) -> shift, clamp, wrap ->
 *   fetch up to four texels -> filter, or convert from YUV
 *
 * Coordinates are 10.5 fixed point: five fraction bits, used as filter
 * weights.
 *
 * テクスチャユニット: 補間された S、T、W から、フィルタリング済みの色を求める。
 *
 *   透視補正の除算 -> ミップマップの選択（LOD） -> シフト、クランプ、
 *   繰り返し -> 最大 4 テクセルの読み込み -> フィルタリング、または
 *   YUV からの変換
 *
 * 座標は 10.5 固定小数点。5 ビットの小数部が、フィルタリングの重みになる。
 */

import { type N64Memory, TMEM_BASE } from "../memory";
import * as S from "./setup";
import { PERSPECTIVE } from "./tables";

/** The intensity of a 4-bit IA texel: the top 3 bits, as 8.
 *  4 ビットの IA テクセルの輝度: 上位 3 ビットを 8 ビットに広げる。 */
const intensity3 = (v: number): number => ((v & 14) << 4) | ((v & 14) << 1) | ((v & 14) >> 2);

/** Sign-extend the low 9 bits. / 下位 9 ビットを符号拡張する。 */
const sext9 = (v: number): number => (v << 23) >> 23;

export class TextureUnit {
  // Results of divide().
  // divide()の結果。
  s = 0;
  t = 0;
  /** Sticky: a divide went out of range since this was last cleared.
   *  一度立つと残るフラグ。最後にクリアしてから、除算の結果が範囲を外れたことを
   *  示す。 */
  overflow = false;

  // Results of selectLevel().
  // selectLevel()の結果。
  tile0 = 0;
  tile1 = 0;
  lodFraction = 0;

  /** The four texels around the sample point, RGBA each: this one, one
   *  to the right, one down, and the diagonal.
   *  サンプル点を囲む 4 テクセル。それぞれ RGBA。順に、そのテクセル、右、下、
   *  斜め。 */
  private readonly t00 = new Int32Array(4);
  private readonly t10 = new Int32Array(4);
  private readonly t01 = new Int32Array(4);
  private readonly t11 = new Int32Array(4);

  constructor(
    private readonly mem: N64Memory,
    private readonly modes: S.Modes,
  ) {}

  // ---- perspective / 透視補正 ------------------------------------------------

  /**
   * S/W and T/W, for the integer parts of the interpolated values. There
   * is no divider: W is normalized, its reciprocal looked up, and the
   * product shifted back into place. Without perspective correction S and
   * T pass straight through.
   *
   * 補間された値の整数部から、S/W と T/W を求める。除算器はない。W を正規化して
   * 逆数を表から引き、積をシフトして元の桁に戻す。透視補正なしのときは、S と T
   * がそのまま通る。
   */
  divide(s: number, t: number, w: number): void {
    if (!this.modes.perspective) {
      this.s = s;
      this.t = t;
      return;
    }
    const { i32 } = this.mem;
    const magnitude = w & 0x7fff;
    const shift = Math.min(Math.clz32(magnitude) - 17, 14); // 0x4000-0x7fff: 0
    const normalized = (magnitude << shift) & 0x3fff;
    const entry = (PERSPECTIVE >> 2) + (normalized >> 8) * 2;
    const reciprocal = ((i32[entry + 1] * (normalized & 0xff)) >> 10) + i32[entry];
    this.s = this.scale(s * reciprocal, shift);
    this.t = this.scale(t * reciprocal, shift);
    if (w <= 0) {
      this.s = this.t = 0x7fff;
      this.overflow = true;
    }
  }

  private scale(product: number, shift: number): number {
    // The bits that shifting back would lose must all equal the sign.
    // シフトで戻すときに失われるビットは、すべて符号と同じでなければならない。
    const lost = 0x3fffffff & -(0x20000000 >> shift);
    const high = product & lost;
    const shifted = shift === 14 ? product << 1 : product >> (13 - shift);
    if (high !== 0 && high !== lost) {
      this.overflow = true;
      return (shift === 14 ? product : shifted) & 0x20000000 ? -0x8000 : 0x7fff;
    }
    return Math.min(Math.max(shifted, -0x10000), 0xffff);
  }

  // ---- level of detail / 詳細度（LOD） -----------------------------------------

  /**
   * Choose mipmaps from how far apart neighbouring pixels land in the
   * texture. Each level is its own tile; the fraction left over blends
   * two of them (that is up to the combiner). Takes the coordinates of
   * this pixel, its horizontal neighbour and the one below.
   *
   * 隣り合うピクセルがテクスチャ上でどれだけ離れるかによって、ミップマップを
   * 選ぶ。各レベルは別々のタイルになっている。余った小数部は、2 つのレベルを
   * ブレンドするのに使う（混ぜるのはコンバイナの役目）。引数は、このピクセル、
   * 横の隣、1 つ下の座標。
   */
  selectLevel(
    tile: number, maxLevel: number,
    s: number, t: number, sx: number, tx: number, sy: number, ty: number,
  ): void {
    const { modes } = this;
    const minLevel = this.mem.i32[S.MIN_LEVEL];
    // One less than the absolute value if negative.
    // 負の値なら、絶対値より 1 小さくなる。
    const size = (d: number): number => d ^ (d >> 31);
    const step = Math.max(size(sx - s), size(tx - t), size(sy - s), size(ty - t));
    const extrapolate = modes.sharpen || modes.detail;
    let magnified = false;
    let distant = false;
    let level = 0;
    let fraction = 0xff;
    if (this.overflow) {
      distant = true;
    } else if (step >= 0x4000) {
      distant = true;
      level = maxLevel;
    } else if (step < 32) {
      // Less than one texel per pixel.
      // 1 ピクセルあたり 1 テクセル未満。
      magnified = true;
      distant = maxLevel === 0;
      if (extrapolate) fraction = (Math.max(minLevel, step) << 3) - (modes.sharpen ? 0x100 : 0);
      else fraction = distant ? 0xff : 0;
    } else {
      const log = 31 - Math.clz32(step >> 5);
      distant = log >= maxLevel;
      if (!distant || extrapolate) {
        level = log;
        fraction = ((step << 3) >> log) & 0xff;
      }
    }
    this.lodFraction = fraction;
    this.tile0 = tile;
    this.tile1 = (tile + 1) & 7;
    if (!modes.lodEnable) return;
    if (distant) level = maxLevel;
    if (modes.detail) {
      // Tile 0 is the detail texture, so the levels start one further.
      // タイル 0 は細部用のテクスチャなので、レベルは 1 つ後ろから始まる。
      this.tile1 = (tile + level + (distant || magnified ? 1 : 2)) & 7;
      this.tile0 = (tile + level + (magnified ? 0 : 1)) & 7;
    } else {
      this.tile0 = (tile + level) & 7;
      this.tile1 = distant || (!modes.sharpen && magnified) ? this.tile0 : (this.tile0 + 1) & 7;
    }
  }

  // ---- coordinates within a tile / タイル内の座標 ----------------------------------

  /** Scale by the tile's shift: right for 0-10, left for 11-15.
   *  タイルの shift で座標を拡大縮小する。0〜10 は右シフト、11〜15 は左シフト。 */
  private shifted(v: number, shift: number): number {
    v = Math.min(Math.max(v, -0x8000), 0x7fff);
    return shift < 11 ? v >> shift : (v << (32 - shift)) >> 16;
  }

  /**
   * Texture coordinate to position in the tile: apply the shift, subtract the
   * tile's corner, clamp to its bounds. `lo` and `hi` are in quarter texels.
   *
   * テクスチャ座標を、タイル内の位置に変える。シフトを適用し、タイルの角を
   * 引き、範囲内に収める。`lo` と `hi` は 1/4 テクセル単位。
   */
  private position(v: number, shift: number, clamp: number, lo: number, hi: number): number {
    v = this.shifted(v, shift);
    if (!clamp) return v - (lo << 3);
    if (v >> 3 >= hi) return (((hi >> 2) - (lo >> 2)) & 0x3ff) << 5; // fraction gone too / 小数部も消える
    return Math.max(v - (lo << 3), 0);
  }

  /** Repeat every 2^mask texels, optionally turning around each time.
   *  2^mask テクセルごとに繰り返す。設定によっては、繰り返すたびに反転する。 */
  private wrap(v: number, mask: number, mirror: number): number {
    if (!mask) return v;
    const size = 1 << mask;
    if (mirror && v & size) v ^= size - 1;
    return v & (size - 1);
  }

  // ---- texels / テクセル ----------------------------------------------------------

  /** 5-5-5-1. Repeating the top bits at the bottom turns 31 into 255.
   *  5-5-5-1 形式。上位ビットを下にも繰り返すことで、31 が 255 になる。 */
  private rgba16(out: Int32Array, v: number): void {
    const r = v >> 11;
    const g = (v >> 6) & 31;
    const b = (v >> 1) & 31;
    out[0] = (r << 3) | (r >> 2);
    out[1] = (g << 3) | (g >> 2);
    out[2] = (b << 3) | (b >> 2);
    out[3] = v & 1 ? 0xff : 0;
  }

  private gray(out: Int32Array, i: number, a: number): void {
    out[0] = out[1] = out[2] = i;
    out[3] = a;
  }

  /** Fetch one texel. `bank` picks among a palette entry's four copies.
   *  1 テクセルを読み込む。`bank` は、パレットの各色に 4 つあるコピーのどれを
   *  使うか。 */
  private fetch(out: Int32Array, tile: number, s: number, t: number, bank: number): void {
    const { i32, u8, u16 } = this.mem;
    const { modes } = this;
    const format = i32[tile + S.T_FORMAT];
    const size = format & 3;
    const row = i32[tile + S.T_ADDR] + i32[tile + S.T_STRIDE] * t;
    // Filtering needs texels from two rows at once. TMEM consists of banks
    // that each deliver one value per clock, and exchanging the word halves
    // on odd rows puts neighbouring texels in different banks. LoadBlock and
    // LoadTile store them that way (see tmem.ts).
    // フィルタリングでは、2 つの行のテクセルが同時に必要になる。TMEM は複数の
    // バンクからなり、それぞれが 1 クロックに 1 つの値を出す。奇数行でワードの
    // 前半と後半を入れ替えると、隣り合うテクセルが別々のバンクに入る。LoadBlock
    // と LoadTile は、この形で格納する（tmem.ts を参照）。
    const swap = (t & 1) << 2; // odd rows have their word halves exchanged
                               // 奇数行ではワードの前半と後半が入れ替わっている
    const byte = (o: number, mask: number): number => u8[TMEM_BASE + (((o & mask) ^ swap) ^ 3)];
    const half = (o: number, mask: number): number =>
      u16[(TMEM_BASE + ((((o & mask) ^ swap) ^ 2) & ~1)) >> 1];
    const nibble = (mask: number): number => (byte(row + (s >> 1), mask) >> (s & 1 ? 0 : 4)) & 15;

    if (modes.tlut) {
      // The upper half of TMEM holds the palette, so texels have the lower.
      // With a palette ("TLUT"), what is in the texture is a number to look
      // up. Palettes hold 256 colors, each stored four times so that all
      // corners of a filtered lookup can read one at the same time. 4-bit
      // textures use one of 16 palettes of 16 colors.
      // TMEM の上位半分はパレットが使うので、テクセルに使えるのは下位半分。
      // パレット（「TLUT」）を使う場合、テクスチャに入っているのは、表を引く
      // ための番号。パレットは 256 色で、各色は 4 回ずつ格納されている。これ
      // は、フィルタリングで使う 4 つの角が、同時に 1 つずつ読めるようにする
      // ため。4 ビットのテクスチャは、16 色のパレット 16 個のうち 1 つを使う。
      const index = size === 0
        ? i32[tile + S.T_PALETTE] | nibble(0x7ff)
        : size === 1 ? byte(row + s, 0x7ff) : half(row + s * 2, 0x7ff) >> 8;
      const color = u16[(TMEM_BASE >> 1) + ((0x400 + index * 4 + bank) ^ 1)];
      if (modes.tlutIA) this.gray(out, color >> 8, color & 0xff);
      else this.rgba16(out, color);
      return;
    }

    switch (format >> 2) {
      case S.RGBA_FORMAT:
        if (size === 2) return this.rgba16(out, half(row + s * 2, 0xfff));
        if (size === 3) {
          const low = half(row + s * 2, 0x7ff);
          const high = half((row + s * 2) | 0x800, 0xfff);
          out[0] = low >> 8;
          out[1] = low & 0xff;
          out[2] = high >> 8;
          out[3] = high & 0xff;
          return;
        }
        break; // 4 and 8 bits read as intensity / 4 ビットと 8 ビットは輝度として読まれる
      case S.CI_FORMAT:
        // A palette format without the palette: the raw index.
        // パレット用の形式なのにパレットを使わない場合は、番号をそのまま使う。
        if (size === 0) {
          const v = i32[tile + S.T_PALETTE] | nibble(0xfff);
          return this.gray(out, v, v);
        }
        break;
      case S.IA_FORMAT:
        if (size === 0) {
          const v = nibble(0xfff);
          return this.gray(out, intensity3(v), v & 1 ? 0xff : 0);
        }
        if (size === 1) {
          const v = byte(row + s, 0xfff);
          return this.gray(out, (v >> 4) * 17, (v & 15) * 17);
        }
        if (size === 2) {
          const v = half(row + s * 2, 0xfff);
          return this.gray(out, v >> 8, v & 0xff);
        }
        break;
    }
    if (size === 0) {
      const v = nibble(0xfff) * 17;
      this.gray(out, v, v);
    } else if (size === 1) {
      const v = byte(row + s, 0xfff);
      this.gray(out, v, v);
    } else {
      const v = half(row + s * 2, 0xfff);
      out[0] = out[2] = v >> 8;
      out[1] = out[3] = v & 0xff;
    }
  }

  /** YUV: one U and V per two texels, in the lower half of TMEM.
   *  YUV: U と V は 2 テクセルに 1 つずつで、TMEM の下位半分にある。 */
  private fetchYuv(out: Int32Array, tile: number, s: number, t: number, pair: number): void {
    const { i32, u8 } = this.mem;
    const row = i32[tile + S.T_ADDR] + i32[tile + S.T_STRIDE] * t;
    const swap = (t & 1) << 2;
    const chroma = (row + pair * 2) & 0x7fe;
    out[0] = u8[TMEM_BASE + ((chroma ^ swap) ^ 3)] - 0x80;
    out[1] = u8[TMEM_BASE + (((chroma | 1) ^ swap) ^ 3)] - 0x80;
    out[2] = out[3] = u8[TMEM_BASE + 0x800 + ((((row + s) & 0x7ff) ^ swap) ^ 3)];
  }

  // ---- filtering / フィルタリング ---------------------------------------------------

  /**
   * One texture lookup at (s, t). `bilerp` says whether this cycle filters
   * or converts. `previous` is cycle 0's result if this cycle converts it.
   *
   * (s, t) でのテクスチャ参照 1 回。`bilerp` は、このサイクルでフィルタリングと
   * 変換のどちらをするかを示す。`previous` は、このサイクルがサイクル 0 の結果
   * を変換する場合に、その結果を渡す。
   */
  sample(
    out: Int32Array, tileIndex: number, s: number, t: number,
    bilerp: boolean, previous: Int32Array | null,
  ): void {
    const { i32 } = this.mem;
    const { modes, t00, t10, t01, t11 } = this;
    if (previous && !bilerp) {
      this.convert(out, previous);
      return;
    }
    const tile = S.TILES + tileIndex * S.TILE_SLOTS;
    const maskS = i32[tile + S.T_MASK_S];
    const maskT = i32[tile + S.T_MASK_T];
    const mirrorS = i32[tile + S.T_MIRROR_S];
    const mirrorT = i32[tile + S.T_MIRROR_T];
    s = this.position(s, i32[tile + S.T_SHIFT_S], i32[tile + S.T_CLAMP_S], i32[tile + S.T_SL], i32[tile + S.T_SH]);
    t = this.position(t, i32[tile + S.T_SHIFT_T], i32[tile + S.T_CLAMP_T], i32[tile + S.T_TL], i32[tile + S.T_TH]);
    const filtering = modes.quad || modes.tlut;
    const fs = filtering ? s & 31 : 0;
    const ft = filtering ? t & 31 : 0;
    s >>= 5;
    t >>= 5;
    const s0 = this.wrap(s, maskS, mirrorS);
    let s1 = this.wrap(s + 1, maskS, mirrorS);
    let t0 = this.wrap(t, maskT, mirrorT);
    let t1 = this.wrap(t + 1, maskT, mirrorT);
    // Rows are addressed with 8 bits; the next row is relative to that.
    // 行は 8 ビットで指定される。次の行は、そこからの相対位置になる。
    const down = Math.max(t1 - t0, -255);
    t0 &= 0xff;
    t1 = t0 + down;

    if (i32[tile + S.T_FORMAT] >> 2 === S.YUV_FORMAT && !modes.tlut) {
      this.sampleYuv(out, tile, s0, s1, t0, t1, fs, ft, bilerp, previous);
      return;
    }

    // Three texels are enough: the ones on this side of the diagonal. The
    // corner weight comes from the other two.
    // テクセルは 3 つで足りる。対角線のこちら側にある 3 つを使う。角の重みは、
    // ほかの 2 つの重みから決まる。
    const middle = modes.midTexel && bilerp && fs === 16 && ft === 16;
    const beyond = fs + ft >= 32;
    const upper = beyond && !middle;
    if (modes.tlut && !modes.quad) {
      // Palettes always look up four; without filtering, all the same.
      // パレットは常に 4 回引かれる。フィルタリングしないときは、4 つとも同じ
      // テクセル。
      s1 = s0;
      t1 = t0;
    }
    // Which copy of the palette each corner reads.
    // それぞれの角が、パレットのどのコピーを読むか。
    const flip = beyond ? 3 : 0;
    if (upper) this.fetch(t11, tile, s1, t1, 3 ^ flip);
    else this.fetch(t00, tile, s0, t0, flip);
    const base = upper ? t11 : t00;
    if (filtering) {
      this.fetch(t10, tile, s1, t0, 1 ^ flip);
      this.fetch(t01, tile, s0, t1, 2 ^ flip);
    }
    if (middle) this.fetch(t11, tile, s1, t1, 3 ^ flip);

    if (previous) {
      this.filterByPrevious(out, 0, 4, base, upper, middle, previous);
    } else if (bilerp) {
      if (middle) this.average(out, 0, 4);
      else if (filtering) this.triangle(out, 0, 4, base, upper, fs, ft);
      else out.set(base);
    } else {
      this.convert(out, base);
    }
  }

  /** Chroma has half the horizontal resolution, so it is filtered with
   *  its own fraction and may be on the other side of the diagonal.
   *  色差は水平解像度が半分なので、専用の小数部でフィルタリングする。対角線の
   *  どちら側かが、輝度と違うこともある。 */
  private sampleYuv(
    out: Int32Array, tile: number, s0: number, s1: number, t0: number, t1: number,
    fs: number, ft: number, bilerp: boolean, previous: Int32Array | null,
  ): void {
    const { modes, t00, t10, t01, t11 } = this;
    const pair0 = s0 >> 1;
    const pair1 = (s1 + (s1 - s0)) >> 1;
    this.fetchYuv(t00, tile, s0, t0, pair0);
    if (!modes.quad) {
      if (previous) out.fill(sext9(previous[2]));
      else if (bilerp) out.set(t00);
      else this.convert(out, t00);
      return;
    }
    this.fetchYuv(t10, tile, s1, t0, pair1);
    this.fetchYuv(t01, tile, s0, t1, pair0);
    this.fetchYuv(t11, tile, s1, t1, pair1);
    const fc = ((s0 & 1) << 4) | (fs >> 1);
    for (let from = 0; from < 4; from += 2) {
      const f = from ? fs : fc;
      const middle = modes.midTexel && bilerp && f === 16 && ft === 16;
      const upper = f + ft >= 32 && !middle;
      const base = upper ? t11 : t00;
      if (previous) this.filterByPrevious(out, from, from + 2, base, upper, middle, previous);
      else if (middle) this.average(out, from, from + 2);
      else if (bilerp) this.triangle(out, from, from + 2, base, upper, f, ft);
      else {
        out[from] = base[from];
        out[from + 1] = base[from + 1];
      }
    }
    if (!previous && !bilerp) this.convert(out, out);
  }

  /** base + (right - base) * fs + (down - base) * ft. On the far side of
   *  the diagonal everything is measured from the opposite corner.
   *  base + (right - base) * fs + (down - base) * ft。対角線の向こう側では、
   *  すべて反対側の角を基準に計算する。 */
  private triangle(out: Int32Array, from: number, to: number, base: Int32Array, upper: boolean, fs: number, ft: number): void {
    const x = upper ? 32 - ft : fs;
    const y = upper ? 32 - fs : ft;
    for (let i = from; i < to; i++) {
      const b = base[i];
      out[i] = b + (((this.t10[i] - b) * x + (this.t01[i] - b) * y + 16) >> 5);
    }
  }

  /**
   * MID_TEXEL: at the exact middle of four texels, take all of them. That is
   * where every pixel lands when a texture is drawn at half its size, which
   * would show the triangles of the usual filter.
   *
   * MID_TEXEL: 4 テクセルのちょうど真ん中では、4 つすべてを使う。テクスチャを
   * 半分の大きさで描くと、どのピクセルもこの位置に来て、通常のフィルタでは
   * 三角形の形が見えてしまうため。
   */
  private average(out: Int32Array, from: number, to: number): void {
    for (let i = from; i < to; i++) {
      out[i] = (this.t00[i] + this.t10[i] + this.t01[i] + this.t11[i] + 2) >> 2;
    }
  }

  /** CONVERT_ONE with filtering: cycle 0's color supplies the weights.
   *  CONVERT_ONE でフィルタリングもする場合: サイクル 0 の色が重みになる。 */
  private filterByPrevious(
    out: Int32Array, from: number, to: number, base: Int32Array,
    upper: boolean, middle: boolean, previous: Int32Array,
  ): void {
    const { t10, t01, t11 } = this;
    if (!this.modes.quad && !this.modes.tlut) {
      for (let i = from; i < to; i++) out[i] = sext9(previous[2]);
      return;
    }
    const x = sext9(previous[upper ? 1 : 0]);
    const y = sext9(previous[upper ? 0 : 1]);
    for (let i = from; i < to; i++) {
      const v = middle
        ? x * (t01[i] - t11[i]) + y * (t10[i] - t11[i]) + ((base[i] - t11[i]) << 6)
        : x * (t10[i] - base[i]) + y * (t01[i] - base[i]);
      out[i] = ((v + 0x80) >> 8) + sext9(previous[2]);
    }
  }

  /** YUV to RGB, with the factors from SET_CONVERT. Runs whenever a cycle
   *  doesn't filter, whatever the texture format.
   *  SET_CONVERT の係数で、YUV を RGB に変換する。フィルタリングしないサイクル
   *  では、テクスチャの形式に関係なく必ず動く。 */
  private convert(out: Int32Array, yuv: Int32Array): void {
    const { i32 } = this.mem;
    const u = sext9(yuv[0]);
    const v = sext9(yuv[1]);
    const y = sext9(yuv[2]);
    out[0] = y + ((i32[S.CONVERT] * v + 0x80) >> 8);
    out[1] = y + ((i32[S.CONVERT + 1] * u + i32[S.CONVERT + 2] * v + 0x80) >> 8);
    out[2] = y + ((i32[S.CONVERT + 3] * u + 0x80) >> 8);
    out[3] = y;
  }

  // ---- copy mode / コピーモード ----------------------------------------------------

  /**
   * Copy mode moves 64 bits per clock from TMEM to the image, four 16-bit
   * pixels or eight 8-bit ones, with no filtering. (s, t) is where the
   * group starts, `offset` the 16-bit unit within it. (YUV textures would
   * read differently; nothing copies those.)
   *
   * コピーモードは、1 クロックに 64 ビットを TMEM からイメージへ移す。16 ビット
   * なら 4 ピクセル、8 ビットなら 8 ピクセルで、フィルタリングはしない。(s, t)
   * はグループの開始位置、`offset` はその中の位置で、16 ビット単位。（YUV の
   * テクスチャなら読み方が変わるが、それをコピーするものはない。）
   */
  copyWord(tileIndex: number, s: number, t: number, offset: number): number {
    const { i32, u16 } = this.mem;
    const { modes } = this;
    const tile = S.TILES + tileIndex * S.TILE_SLOTS;
    const size = i32[tile + S.T_FORMAT] & 3;
    const format = i32[tile + S.T_FORMAT] >> 2;
    const scale = Math.min(size, 2);
    s = (this.shifted(s, i32[tile + S.T_SHIFT_S]) - (i32[tile + S.T_SL] << 3)) >> 5;
    t = (this.shifted(t, i32[tile + S.T_SHIFT_T]) - (i32[tile + S.T_TL] << 3)) >> 5;
    t = this.wrap(t, i32[tile + S.T_MASK_T], i32[tile + S.T_MIRROR_T]);
    const row = (i32[tile + S.T_ADDR] + i32[tile + S.T_STRIDE] * t) * 2;
    const mask = size === 3 || modes.tlut ? 0x3ff : 0x7ff;
    /** Position in TMEM, counted in 4-bit units.
     *  TMEM 内の位置。4 ビット単位で数える。 */
    const place = (at: number): number =>
      ((row + (this.wrap(at, i32[tile + S.T_MASK_S], i32[tile + S.T_MIRROR_S]) << scale)) & 0x1fff) ^ ((t & 1) << 3);
    const read = (at: number): number => u16[(TMEM_BASE >> 1) + (((at >> 2) & mask) ^ 1)];

    if (offset < 2 && size !== 2 && !modes.tlut) {
      // The first half of the group widens small texels to 8 bits each.
      // グループの前半では、小さいテクセルを 8 ビットずつに広げる。
      const texel = (at: number): number => {
        const v = read(at);
        if (size === 3) return v >> 8;
        if (size === 1) {
          const i = (v >> (8 - 4 * (at & 2))) & 0xff;
          return format === S.IA_FORMAT ? (i >> 4) * 17 : i;
        }
        const i = (v >> (12 - 4 * (at & 3))) & 15;
        if (format === S.CI_FORMAT) return i32[tile + S.T_PALETTE] | i;
        return format === S.IA_FORMAT ? intensity3(i) : i * 17;
      };
      return (texel(place(s + 2 * offset)) << 8) | texel(place(s + 2 * offset + 1));
    }
    const at = place(s + offset);
    const word = read(at);
    if (!modes.tlut) return word;
    const index = size === 0
      ? i32[tile + S.T_PALETTE] | ((word >> (12 - 4 * (at & 3))) & 15)
      : (word >> (8 - 4 * (at & 2))) & 0xff;
    return u16[(TMEM_BASE >> 1) + ((0x400 + index * 4 + offset) ^ 1)];
  }
}
