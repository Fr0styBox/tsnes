/**
 * Turning a primitive's edges into spans, one scanline at a time.
 *
 * The RDP walks both edges down the screen in quarter lines. At each of
 * those four it knows where the primitive begins and ends to 1/8 pixel,
 * and from that counts which of a pixel's eight sample points are inside:
 * its coverage. The points form a checkerboard:
 *
 *     quarter 0   x . . . x . . .      bits 0, 1
 *     quarter 1   . . x . . . x .      bits 2, 3
 *     quarter 2   x . . . x . . .      bits 4, 5
 *     quarter 3   . . x . . . x .      bits 6, 7
 *
 * Rectangles go through the same machinery, as triangles with vertical
 * edges.
 *
 * プリミティブのエッジを、1 走査線ずつスパンに変える。
 *
 * RDP は、両側のエッジを 1/4 ラインずつ画面の下へたどる。1 走査線につき 4 か所
 * で、プリミティブの始まりと終わりの位置が 1/8 ピクセル単位でわかる。そこから、
 * ピクセルに 8 個あるサンプル点のうち、どれが内側にあるかを調べる。これが
 * カバレッジ。サンプル点は市松模様に並ぶ。
 *
 *     1/4 ライン 0   x . . . x . . .      ビット 0, 1
 *     1/4 ライン 1   . . x . . . x .      ビット 2, 3
 *     1/4 ライン 2   x . . . x . . .      ビット 4, 5
 *     1/4 ライン 3   . . x . . . x .      ビット 6, 7
 *
 * 矩形も、エッジが垂直な三角形として、同じ仕組みで処理する。
 */

import type { N64Memory } from "../memory";
import * as S from "./setup";

/** Quarter lines outside the primitive: nothing is right of this...
 *  プリミティブの外にある 1/4 ライン: この値より右には何もなく... */
const NOWHERE_LEFT = 0xffff;
/** ...or left of this. / ...この値より左にも何もない。 */
const NOWHERE_RIGHT = 0;

export class Span {
  /** False if no pixel of this line is drawn.
   *  このラインに描くピクセルがなければ false。 */
  valid = false;
  /** Extent of the span at each quarter line, 1/8 pixels.
   *  1/4 ラインごとのスパンの範囲。1/8 ピクセル単位。 */
  readonly left = new Int32Array(4);
  readonly right = new Int32Array(4);
  /** First and last pixel touched. / 少しでもかかる最初と最後のピクセル。 */
  start = 0;
  end = 0;
  /** The pixel where the attributes below apply. / 下の属性の値に対応するピクセル。 */
  baseX = 0;
  readonly rgba = new Int32Array(4);
  readonly stwz = new Int32Array(4);

  constructor(private readonly mem: N64Memory) {}

  /** `copy`: copy mode ignores where in the pixel the edge falls.
   *  `copy`: コピーモードでは、エッジがピクセルの中のどこにあるかを無視する。 */
  compute(y: number, copy: boolean): void {
    const { i32 } = this.mem;
    this.edges(y);
    const field = i32[S.FIELD];
    if (field >= 0 && (y & 1) !== field) this.valid = false;

    // Attributes at the major edge. They were given for the scanline that
    // contains YH.
    // 主エッジでの属性。渡された値は、YH を含む走査線でのもの。
    const lines = y - (i32[S.YH] >> 2);
    const slope = i32[S.DXHDY];
    const last = i32[S.LAST_QUARTER];
    const x = (i32[S.XH] + Math.imul(slope, lines * 4 + (last ? 3 : 0))) | 0;
    this.baseX = x >> 15;
    const fraction = copy ? 0 : (x >> 7) & 0xff;
    this.attributes(this.rgba, S.RGBA, lines, last, fraction);
    this.attributes(this.stwz, S.STWZ, lines, last, fraction);
  }

  private edges(y: number): void {
    const { i32 } = this.mem;
    const { left, right } = this;
    const top = Math.max(i32[S.YH], i32[S.CLIP_Y0]);
    const bottom = Math.min(i32[S.YL], i32[S.CLIP_Y1]);
    const x0 = i32[S.CLIP_X0] << 1;
    const x1 = i32[S.CLIP_X1] << 1;
    const yh = i32[S.YH] & ~3;
    // An edge change above the first line is never noticed.
    // 最初のラインより上でエッジが切り替わっても、認識されない。
    const ym = i32[S.YM] < yh ? 0x7fff : i32[S.YM];
    let valid = false;
    let allOver = true;
    let allUnder = true;
    this.start = NOWHERE_LEFT >> 3;
    this.end = NOWHERE_RIGHT;
    for (let q = 0; q < 4; q++) {
      const at = y * 4 + q;
      const major = i32[S.XH] + Math.imul(i32[S.DXHDY], at - yh);
      const minor = at < ym
        ? i32[S.XM] + Math.imul(i32[S.DXMDY], at - yh)
        : i32[S.XL] + Math.imul(i32[S.DXLDY], at - ym);
      const h = eighths(major);
      const m = eighths(minor);
      let l = i32[S.FLIP] ? h : m;
      let r = i32[S.FLIP] ? m : h;
      const crossed = l >> 1 > r >> 1;
      if (Math.min(l, r) < x1) allOver = false;
      if (Math.max(l, r) >= x0) allUnder = false;
      l = Math.min(Math.max(l, x0), x1);
      r = Math.min(Math.max(r, x0), x1);
      if (crossed || at < top || at >= bottom) {
        l = NOWHERE_LEFT;
        r = NOWHERE_RIGHT;
      } else {
        valid = true;
      }
      left[q] = l;
      right[q] = r;
      this.start = Math.min(this.start, l >> 3);
      this.end = Math.max(this.end, r >> 3);
    }
    this.valid = valid && !allOver && !allUnder;
  }

  private attributes(out: Int32Array, base: number, lines: number, last: number, fraction: number): void {
    const { i32 } = this.mem;
    for (let i = 0; i < 4; i++) {
      const dx = i32[base + 4 + i];
      const de = i32[base + 8 + i];
      let v = (i32[base + i] + Math.imul(de, lines)) & ~0x1ff;
      if (last) {
        // Three quarters of a line further down the edge, but not down
        // the screen: that part is left to the per-pixel correction.
        // エッジに沿って、さらに 3/4 ライン下の値にする。ただし、画面を真下へ
        // 進む分は含めず、ピクセルごとの補正に任せる。
        const e = de & ~0x1ff;
        const d = i32[base + 12 + i] & ~0x1ff;
        v += e - (e >> 2) - d + (d >> 2);
      }
      out[i] = (v - Math.imul((dx >> 8) & ~1, fraction)) & ~0x3ff;
    }
  }

  /** Which of the pixel's eight sample points are inside.
   *  ピクセルの 8 個のサンプル点のうち、内側にあるもの。 */
  coverage(x: number): number {
    const { left, right } = this;
    let bits = 0;
    for (let q = 0; q < 4; q++) {
      const first = x * 8 + (q & 1) * 2;
      if (first >= left[q] && first < right[q]) bits |= 1 << (q * 2);
      if (first + 4 >= left[q] && first + 4 < right[q]) bits |= 2 << (q * 2);
    }
    return bits;
  }
}

/** An edge position in 1/8 pixels. The last bit is sticky: set if the
 *  position isn't exact. Edges wrap at 27 bits.
 *  エッジの位置を 1/8 ピクセル単位で返す。最後のビットはスティッキービットで、
 *  位置に端数があれば 1 になる。エッジの位置は 27 ビットで折り返す。 */
function eighths(x: number): number {
  const v = (x << 5) >> 5;
  return (v >> 12) | (v & 0xfff ? 1 : 0);
}
