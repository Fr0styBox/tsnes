/**
 * The Video Interface (VI): turns the finished image in RDRAM into a picture.
 *
 * It does more than read out pixels. The RDP leaves some of the work to it, and
 * it does that on the fly, every time the image is shown:
 *
 *   antialiasing   a pixel on the edge of a surface has partial coverage.
 *                  The VI blends it with what it takes to be the
 *                  background: the neighbours that are fully covered.
 *   dither filter  16-bit color is dithered down from 24. Comparing a
 *                  pixel with its neighbours recovers most of the lost
 *                  bits.
 *   divot filter   a median of three along the line, to remove one-pixel
 *                  gaps where the antialiasing guessed wrong.
 *   gamma          a square root.
 *
 * The real chip then stretches the result over the 640 dots of a TV line,
 * interpolating. This leaves that to the browser, which has to scale the
 * picture anyway: `pixels` has the resolution the game rendered at. Another
 * liberty: no noise is added to hide gamma's rounding.
 *
 * Around the picture is a black edge, as on the real console, where a TV's
 * frame covered it: a few dots at either end of each line, and with the
 * standard modes the last 3 lines. It has to be there. Games know that nobody
 * sees that part, and leave garbage in it (both Zeldas do).
 *
 * This version is written to be read. jit/vi.ts filters whole rows at once and
 * must give the same result, bit for bit.
 *
 * ビデオインターフェース（VI: Video Interface）。RDRAM にある完成した画像を、
 * 画面に映る映像に変える。
 *
 * ピクセルを読み出すだけではない。RDP が残した仕上げの処理を、画像を表示する
 * たびにその場でこなす。
 *
 * - アンチエイリアス: 面の縁にあるピクセルは、一部だけが面に覆われている
 *   （カバレッジが最大ではない）。VI はこれを、背景と見なした色と混ぜる。背景に
 *   は、完全に覆われている周囲のピクセルを使う。
 * - ディザフィルタ: 16 ビットカラーは、24 ビットからディザリングで減らした
 *   もの。周囲のピクセルと比べることで、失われたビットの大部分を復元する。
 * - ディボットフィルタ（divot filter）: 横に並ぶ 3 ピクセルの中央値を取る。
 *   アンチエイリアスの推測が外れてできた、1 ピクセルの隙間を取り除く。
 * - ガンマ補正: 平方根を取る。
 *
 * 実機のチップは、この結果を補間しながらテレビの走査線の 640 ドットに
 * 引き伸ばす。ここではその処理をブラウザに任せる。どのみちブラウザが映像を拡大
 * 縮小するためで、`pixels` の解像度はゲームが描画したときのままになる。もう 1
 * つ実機と違う点として、ガンマ補正の丸めを目立たなくするためのノイズは加え
 * ない。
 *
 * 映像の周囲には、実機と同じく黒い縁がある。テレビの枠に隠れていた部分で、各
 * 走査線の両端の数ドットと、標準的なモードでは最後の 3 本の走査線がこれ
 * にあたる。この縁は省けない。ゲームは誰にも見えないことを知っていて、そこに
 * ゴミを残すからだ（N64 のゼルダは 2 作ともそうしている）。
 *
 * このファイルは読みやすさを優先した版。jit/vi.ts は 1 行をまとめて処理する版
 * で、結果が完全に一致しなければならない。
 */

import type { ViJit } from "./jit/vi";
import { HIDDEN_BASE, type N64Memory, RDRAM_MASK } from "./memory";

export const VI_STATUS = 0;
export const VI_ORIGIN = 1;
export const VI_WIDTH = 2;
export const VI_INTR = 3;
export const VI_CURRENT = 4;
export const VI_V_SYNC = 6;
export const VI_H_SYNC = 7;
export const VI_H_START = 9;
export const VI_V_START = 10;
export const VI_X_SCALE = 12;
export const VI_Y_SCALE = 13;

const BLACK = 0xff000000;

/** Square root, times 16: 0-255 to 0-254.
 *  平方根の 16 倍。0〜255 を 0〜254 に変換する。 */
export const GAMMA = Uint8Array.from({ length: 256 }, (_, i) => Math.floor(Math.sqrt(i << 6)) << 1);

/** What a row of output needs; decoded from VI_STATUS.
 *  出力の 1 行に必要な設定。VI_STATUS から読み取る。 */
export interface RowModes {
  /** 32-bit pixels rather than 16. / 16 ビットではなく 32 ビットのピクセルか。 */
  wide: boolean;
  antialias: boolean;
  ditherFilter: boolean;
  divot: boolean;
  gamma: boolean;
}

export class VideoOutput {
  width = 320;
  height = 240;
  /** ABGR, for a canvas. / canvas 用の ABGR。 */
  pixels = new Uint32Array(320 * 240).fill(BLACK);
  /** The other field of an interlaced picture isn't there yet.
   *  インターレース映像の、もう一方のフィールドがまだない。 */
  private incomplete = true;

  // Row buffers: R, G, B and coverage for each pixel, one more at each end.
  // 1 行分のバッファ。ピクセルごとに R、G、B、カバレッジが並び、両端に 1
  // ピクセルずつ余分がある。
  private row = new Int32Array(4 * (320 + 2));
  /** Compiled filters (jit/vi.ts); null uses the ones here.
   *  コンパイル済みのフィルタ（jit/vi.ts）。null なら、このファイルのものを
   *  使う。 */
  jit: ViJit | null = null;

  constructor(private readonly mem: N64Memory) {}

  /** Forget the previous frame (after loading a savestate).
   *  前のフレームを忘れる（ステートセーブを読み込んだ後に使う）。 */
  reset(): void {
    this.incomplete = true;
  }

  /** Build the picture. `field`: which half of an interlaced frame.
   *  映像を組み立てる。`field` は、インターレースのフレームのどちらの半分か。 */
  scan(vi: Int32Array | Uint32Array, field: number): void {
    const status = vi[VI_STATUS];
    const xAdd = vi[VI_X_SCALE] & 0xfff;
    const yAdd = vi[VI_Y_SCALE] & 0xfff;
    const lines = (vi[VI_V_SYNC] & 0x3ff) > 550 ? 288 : 240; // PAL has more / PAL のほうが多い
    const pal = lines === 288;
    // An interlaced picture is two of these, one line apart. If the image
    // is already being shrunk to fit, just show all of it.
    // インターレースの映像は、1 ラインずれた 2 つのフィールドからなる。画像が
    // すでに縮小されて収まっている場合は、全体をそのまま表示する。
    const interlaced = (status & 0x40) !== 0 && yAdd <= 0x400;

    // How much of the image a full screen would show.
    // 画面いっぱいに表示すると、画像のどれだけの範囲が映るか。
    const width = Math.min(Math.round((640 * xAdd) / 1024), 1280);
    const height = Math.min(Math.round((lines * yAdd) / 1024), 960) << (interlaced ? 1 : 0);
    if (width >= 8 && height >= 8 && (width !== this.width || height !== this.height)) {
      this.width = width;
      this.height = height;
      this.pixels = new Uint32Array(width * height).fill(BLACK);
      this.row = new Int32Array(4 * (width + 2));
      this.incomplete = true;
    }

    // The part of the screen that is active, in dots and lines.
    // 画面のうち映像が出ている範囲。単位はドットと走査線。
    const left = ((vi[VI_H_START] >>> 16) & 0x3ff) - (pal ? 128 : 108);
    const right = (vi[VI_H_START] & 0x3ff) - (pal ? 128 : 108);
    const vStart = (vi[VI_V_START] >>> 16) & 0x3ff; // in half lines / 単位は半ライン
    const vEnd = vi[VI_V_START] & 0x3ff;
    const rows = (vEnd - vStart) >> 1;
    let top = (vStart - (pal ? 44 : 34)) >> 1;
    if (!pal) top -= interlaced ? field : 1; // where libultra's modes start / libultra のモードが始まる位置
    // Types 0 and 1 are "no picture"; games also blank by closing the window.
    // タイプ 0 と 1 は「映像なし」。表示範囲を閉じて画面を消すゲームもある。
    if (!(status & 2) || width < 8 || height < 8 || right <= left || rows <= 0) {
      this.pixels.fill(BLACK);
      this.incomplete = true;
      return;
    }

    // Everything from here on in image pixels.
    // ここから先は、すべて画像のピクセル単位。
    const scale = (v: number, add: number): number => Math.round((v * add) / 1024);
    const x0 = scale(left, xAdd);
    // The first 8 and last 7 dots stay black, except at an end where the game
    // opened the window further than the screen goes.
    // 最初の 8 ドットと最後の 7 ドットは黒いままにする。ただし、ゲームが表示
    // 範囲を画面の外まで広げている側では、そうしない。
    const visible = left < 0 ? 0 : scale(left + 8, xAdd);
    const x1 = Math.min(scale(right > 640 ? 640 : right - 7, xAdd), this.width);
    const y0 = scale(top, yAdd);
    const fieldRows = this.height >> (interlaced ? 1 : 0);
    const y1 = Math.min(y0 + scale(rows, yAdd), fieldRows);
    const wide = (status & 1) !== 0;
    const stride = vi[VI_WIDTH] & 0xfff;
    const aaMode = (status >>> 8) & 3;
    const modes: RowModes = {
      wide,
      antialias: aaMode < 2,
      ditherFilter: (status & 0x10000) !== 0,
      divot: (status & 0x10) !== 0,
      gamma: (status & 8) !== 0,
    };
    const firstColumn = (vi[VI_X_SCALE] >>> 16 & 0xfff) >> 10;
    const firstRow = yAdd > 0x400 && status & 0x40 ? 0 : (vi[VI_Y_SCALE] >>> 16 & 0xfff) >> 10;
    const origin = (vi[VI_ORIGIN] & 0xffffff) >> (wide ? 2 : 1);

    this.jit?.begin(modes, stride);
    const fromX = Math.min(visible, this.width);
    const { pixels } = this;
    const show = (y: number, parity: number): void => {
      const to = (interlaced ? 2 * y + parity : y) * this.width;
      if (y < y0 || y >= y1) {
        pixels.fill(BLACK, to, to + this.width);
        return;
      }
      pixels.fill(BLACK, to, to + fromX);
      pixels.fill(BLACK, to + Math.max(x1, 0), to + this.width);
      const at = origin + (firstRow + y - y0) * stride + firstColumn + fromX - x0;
      const count = x1 - fromX;
      if (count > 0 && !this.jit?.filterRow(at, count, pixels, to + fromX)) {
        this.filterRow(at, stride, count, modes, to + fromX);
      }
    };
    for (let y = 0; y < fieldRows; y++) {
      show(y, field);
      if (interlaced && this.incomplete) show(y, field ^ 1);
    }
    this.incomplete = false;
  }

  /** Filter `count` pixels starting at index `at` of RDRAM.
   *  RDRAM の `at` 番目のピクセルから `count` 個にフィルタをかける。 */
  private filterRow(at: number, stride: number, count: number, modes: RowModes, to: number): void {
    const { row, pixels } = this;
    for (let i = -1; i <= count; i++) this.filterPixel(4 * (i + 1), at + i, stride, modes);
    for (let i = 0; i < count; i++) {
      let color = BLACK;
      for (let c = 0; c < 3; c++) {
        const o = 4 * (i + 1) + c;
        let v = row[o];
        if (modes.divot && (row[4 * i + 3] & row[4 * i + 7] & row[4 * i + 11]) !== 7) {
          const l = row[o - 4];
          const r = row[o + 4];
          v = Math.max(Math.min(l, v), Math.min(Math.max(l, v), r)); // the median / 中央値
        }
        if (modes.gamma) v = GAMMA[v];
        color |= v << (8 * c);
      }
      pixels[to + i] = color;
    }
  }

  /** Coverage of a pixel in memory, 0-7. / メモリにあるピクセルのカバレッジ。0〜7。 */
  private coverage(at: number, wide: boolean): number {
    if (wide) return (this.mem.u32[at & (RDRAM_MASK >> 2)] >> 5) & 7;
    at &= RDRAM_MASK >> 1;
    return (this.mem.u16[at ^ 1] & 1 ? 7 : 0) ^ this.mem.u8[HIDDEN_BASE + at];
  }

  /** One channel (0-2: R, G, B). 16-bit pixels have only the top 5 bits.
   *  1 つの色成分（0〜2: R、G、B）。16 ビットのピクセルでは上位 5 ビットしか
   *  ない。 */
  private channel(at: number, wide: boolean, c: number): number {
    if (wide) return (this.mem.u32[at & (RDRAM_MASK >> 2)] >>> (24 - 8 * c)) & 0xff;
    return ((this.mem.u16[(at & (RDRAM_MASK >> 1)) ^ 1] >> (11 - 5 * c)) & 31) << 3;
  }

  private filterPixel(o: number, at: number, stride: number, modes: RowModes): void {
    const { row } = this;
    const { wide } = modes;
    const cover = modes.antialias ? this.coverage(at, wide) : 7;
    row[o + 3] = cover;
    for (let c = 0; c < 3; c++) {
      const v = this.channel(at, wide, c);
      if (cover !== 7) {
        // The background is somewhere between the extremes among the
        // neighbours. The very lowest and highest may be outliers, so use
        // the second ones.
        // 背景の色は、周囲のピクセルの最小値と最大値の間のどこかにある。一番
        // 小さい値と一番大きい値は外れ値かもしれないので、それぞれ 2 番目の値を
        // 使う。
        let min = v;
        let max = v;
        let second = v;
        let penultimate = v;
        for (const n of [-stride - 1, -stride + 1, -2, 2, stride - 1, stride + 1]) {
          if (this.coverage(at + n, wide) !== 7) continue;
          const u = this.channel(at + n, wide, c);
          second = Math.min(second, Math.max(u, min));
          penultimate = Math.max(penultimate, Math.min(u, max));
          min = Math.min(min, u);
          max = Math.max(max, u);
        }
        row[o + c] = (v + (((second + penultimate - 2 * v) * (7 - cover) + 4) >> 3)) & 0xff;
      } else if (modes.ditherFilter) {
        // One step towards each neighbour.
        // 周囲のピクセルそれぞれに向かって 1 段階ずつ近づける。
        let sum = v;
        for (const line of [-stride, 0, stride]) {
          for (let x = -1; x <= 1; x++) {
            sum += Math.sign((this.channel(at + line + x, wide, c) >> 3) - (v >> 3));
          }
        }
        row[o + c] = sum;
      } else {
        row[o + c] = v;
      }
    }
  }
}
