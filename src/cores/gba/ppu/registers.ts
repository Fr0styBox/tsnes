/**
 * The picture chip's registers, and a few numbers that all its parts need.
 *
 *   000  DISPCNT    mode, and what is switched on
 *   004  DISPSTAT   where the chip is, and interrupts
 *   006  VCOUNT     the current line
 *   008  BGxCNT     each background: priority, tiles, map, size
 *   010  BGxHOFS    scrolling, two registers for each
 *   020  BG2PA...   rotation of backgrounds 2 and 3
 *   040  WINxH...   windows
 *   04C  MOSAIC
 *   050  BLDCNT...  blending
 *
 * 画面用チップのレジスタと、各部分で使ういくつかの数。
 *
 *   000  DISPCNT    モードと、何をオンにするか
 *   004  DISPSTAT   チップの現在位置と、割り込み
 *   006  VCOUNT     今のライン
 *   008  BGxCNT     各背景の優先順位、タイル、マップ、大きさ
 *   010  BGxHOFS    スクロール。それぞれ 2 つのレジスタ
 *   020  BG2PA...   背景 2 と 3 の回転
 *   040  WINxH...   ウィンドウ
 *   04C  MOSAIC     モザイク
 *   050  BLDCNT...  ブレンド
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** Cycles for a pixel. / 1 ピクセルのサイクル数。 */
export const PIXEL = 4;
export const SCREEN_WIDTH = 240;
export const SCREEN_HEIGHT = 160;
/** Lines of a frame, with the pause.
 *  1 フレームのライン数。休みの間も含む。 */
export const LINES = 228;
/**
 * The cycle of a line in which layers that were switched on come a step closer.
 * mGBA's "Layer toggle 2" writes to DISPCNT in cycles 11 and 21, and that still
 * counts for the line. It must be before cycle 31, when the first tile is read,
 * because no tile is missing in the first line of a layer.
 *
 * オンにしたレイヤーが表示に一歩近づく、ラインの中のサイクル。mGBA の"Layer
 * toggle 2"は、サイクル 11 と 21 で DISPCNT に書き込み、それはまだそのラインの
 * 分として数えられる。また、最初のタイルを読むサイクル 31 より前のはずである。
 * レイヤーが現れる最初のラインで、欠けているタイルはないからである。
 */
export const LATCH = 22;

// DISPCNT.
/** Show the other one of two bitmaps.
 *  2 枚のビットマップのうち、もう 1 枚を表示する。 */
const SECOND_BITMAP = 0x10;
/** Leave OAM alone during H-blank. / HBlank の間、OAM を使わない。 */
const HBLANK_FREE = 0x20;
/** A sprite's tiles follow one after the other.
 *  スプライトのタイルが、1 列に続けて並んでいる。 */
const TILES_IN_ROW = 0x40;
/** Forced blank: draw nothing, only white.
 *  強制ブランク。何も描かず、白だけになる。 */
const BLANK = 0x80;

/** Numbers of the layers, as bits in DISPCNT (from bit 8), in the windows'
 *  registers and in BLDCNT: 0-3 are the backgrounds.
 *  レイヤーの番号。DISPCNT（ビット 8 から）、ウィンドウのレジスタ、BLDCNT
 *  でのビットの位置。0〜3 は背景。 */
export const enum Layer {
  Sprites = 4,
  Backdrop = 5,
}

export class Registers {
  /** All of them, as written, by address / 2.
   *  書き込まれたままの、すべてのレジスタ。添字はアドレス / 2。 */
  readonly raw = new Uint16Array(0x58 / 2);
  /** VCOUNT. */
  line = 0;
  /** DISPCNT as it was two lines ago, one line ago, and in this line, each time
   *  at cycle `LATCH`. See `shown`.
   *  2 ライン前、1 ライン前、今のラインの DISPCNT。いずれもサイクル `LATCH`
   *  での値。`shown` を参照。 */
  private readonly earlier = new Uint16Array(3);
  /** How many lines ago the current block of the backgrounds' mosaic began.
   *  背景のモザイクの今のブロックが、何ライン前に始まったか。 */
  mosaicLine = 0;

  // ---- DISPCNT ---------------------------------------------------------------------

  /** 0-2 have tiles, 3-5 a bitmap. / 0〜2 はタイル、3〜5 はビットマップ。 */
  get mode(): number {
    return this.raw[0] & 7;
  }

  get secondBitmap(): boolean {
    return (this.raw[0] & SECOND_BITMAP) !== 0;
  }

  get hblankFree(): boolean {
    return (this.raw[0] & HBLANK_FREE) !== 0;
  }

  get tilesInRow(): boolean {
    return (this.raw[0] & TILES_IN_ROW) !== 0;
  }

  /**
   * The layers that are really there, one bit each.
   *
   * Switching one off works at once. But one that is switched on appears only
   * two or three lines later: the bit is handed on in each line, through three
   * stages, and both the first and the last have to be set. The same goes for
   * the end of a forced blank. (Test ROMs: hw-test's ppu/dispcnt-latch, mGBA's
   * "Layer toggle".)
   *
   * 実際に表示されるレイヤー。それぞれ 1 ビット。
   *
   * オフにすると、すぐに効く。しかしオンにしたレイヤーは、2〜3
   * ラインあとにやっと現れる。ビットはラインごとに 1 段ずつ、3 段を通って
   * 渡され、最初と最後の両方が 1 でなければならない。強制ブランクの終わりも
   * 同じ。（テスト ROM: hw-test の ppu/dispcnt-latch、mGBA の"Layer toggle"）
   */
  get shown(): number {
    return this.blank ? 0 : ((this.raw[0] & this.earlier[0]) >>> 8) & 0x1f;
  }

  get blank(): boolean {
    return ((this.raw[0] | this.earlier[0]) & BLANK) !== 0;
  }

  /** Sprites are prepared a line ahead, without waiting for that.
   *  スプライトは 1 ライン先に準備される。これは上の遅れを待たない。 */
  get spritesOn(): boolean {
    return (this.raw[0] & (0x100 << Layer.Sprites)) !== 0;
  }

  /** As the BIOS leaves them for a game: nothing is shown, and the backgrounds
   *  aren't rotated.
   *  BIOS がゲームに渡すときの状態。何も表示されず、背景は回転していない。 */
  prepare(line: number): void {
    this.line = line;
    this.raw[0] = BLANK;
    this.earlier.fill(BLANK);
    for (const i of [0x20 / 2, 0x26 / 2, 0x30 / 2, 0x36 / 2]) this.raw[i] = 0x100;
  }

  // ---- the rest / そのほか ---------------------------------------------------------

  control(background: number): number {
    return this.raw[0x08 / 2 + background];
  }

  scrollX(background: number): number {
    return this.raw[0x10 / 2 + 2 * background] & 0x1ff;
  }

  scrollY(background: number): number {
    return this.raw[0x12 / 2 + 2 * background] & 0x1ff;
  }

  /** At cycle `LATCH`, DISPCNT moves on by a stage.
   *  サイクル `LATCH` に、DISPCNT が 1 段進む。 */
  latch(): void {
    const { earlier } = this;
    earlier[0] = earlier[1];
    earlier[1] = earlier[2];
    earlier[2] = this.raw[0];
  }

  /** A line begins. / ラインが始まる。 */
  beginLine(line: number): void {
    this.line = line;
    this.mosaicLine = line === 0 ? 0 : nextInBlock(this.mosaicLine, (this.raw[0x4c / 2] >>> 4) & 15);
  }

  saveState(w: StateWriter): void {
    for (const register of this.raw) w.u16(register);
    w.u8(this.line);
    for (const value of this.earlier) w.u16(value);
    w.u8(this.mosaicLine);
  }

  loadState(r: StateReader): void {
    for (let i = 0; i < this.raw.length; i++) this.raw[i] = r.u16();
    this.line = r.u8();
    for (let i = 0; i < this.earlier.length; i++) this.earlier[i] = r.u16();
    this.mosaicLine = r.u8();
  }
}

/** For the mosaic: count from 0 to `last`, and start over.
 *  モザイク用。0 から `last` まで数えて、また 0 に戻る。 */
export function nextInBlock(line: number, last: number): number {
  return line === last ? 0 : (line + 1) & 15;
}
