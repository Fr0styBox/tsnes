/**
 * The sprites: up to 128 small pictures that can be anywhere.
 *
 * Nintendo calls them objects. Characters, bullets and cursors are made of
 * them. Each has 6 bytes in OAM:
 *
 *   attribute 0   bits 0-7    Y, the top line
 *                 bit  8      rotates
 *                 bit  9      if it rotates: twice the area. If not: hidden.
 *                 bits 10-11  1 blends with what is behind, 2 is a window
 *                 bit  12     mosaic
 *                 bit  13     256 colors
 *                 bits 14-15  shape: square, wide, tall
 *   attribute 1   bits 0-8    X, from -256 to 255
 *                 bits 9-13   if it rotates: which of 32 matrices
 *                 bits 12-13  if not: mirrored horizontally, vertically
 *                 bits 14-15  size
 *   attribute 2   bits 0-9    number of the first tile
 *                 bits 10-11  priority: before or behind which background
 *                 bits 12-15  palette, for 16 colors
 *
 * That leaves two bytes of every eight. They hold the matrices, 32 of them, and
 * each is spread over four sprites. (background.ts explains the numbers.)
 *
 * == A line ahead ==
 *
 * Backgrounds are read just before they are shown. With sprites, that can't
 * work: which of the 128 are on a line, and in which order, isn't known before
 * all have been looked at. So the chip has room for two lines. While one is
 * shown, it draws the sprites of the next line into the other.
 *
 * == Not all of them, always ==
 *
 * It goes through OAM from the first to the last. That takes time, and if
 * there isn't enough of it, the last sprites are missing. Two units work side by
 * side, and each does something every other cycle:
 *
 *   one reads OAM      2 cycles to see whether the sprite is on this line. If so,
 *                      2 more for attribute 2, and 8 for the matrix.
 *   one draws          2 cycles for two pixels, or for one if it rotates, and 2
 *                      to begin with in that case
 *
 * While the second unit draws a sprite, the first is ahead of it, but only a
 * little: it can read something during the first and the last two cycles. For
 * sprites that are 8 pixels wide it looks like this, with a column for every two
 * cycles (A attributes 0 and 1, 2 attribute 2, P pixels):
 *
 *   sprite 0   A 2 P P P P
 *   sprite 1       A     2 P P P P
 *   sprite 2               A     2 P P P P
 *
 * So a sprite takes as many cycles as it is wide; one that rotates, twice as
 * many and 10 more. The line begins at cycle 40, and ends at cycle 40 of the
 * next, 1232 cycles later. If a program wants to change OAM during H-blank, it
 * can say so (DISPCNT bit 5), and then the chip stops there. It has 960 cycles
 * in that case.
 *
 * The measurements are by the author of NanoBoyAdvance:
 * https://github.com/nba-emu/hw-docs (CC BY 4.0). (Test ROMs: alyosha's
 * ppu/Sprite_*.)
 *
 * スプライト。どこにでも置ける小さな絵で、最大 128 個。
 *
 * 任天堂はオブジェクト（OBJ）と呼ぶ。キャラクター、弾、
 * カーソルなどがこれでできている。OAM の中で、1 個につき 6 バイトを使う。
 *
 *   属性 0   ビット 0〜7    Y。いちばん上のライン
 *            ビット 8       回転する
 *            ビット 9       回転するなら、面積を 2 倍にする。しないなら、非表示
 *            ビット 10〜11  1 なら後ろとブレンド、2 ならウィンドウ
 *            ビット 12      モザイク
 *            ビット 13      256 色
 *            ビット 14〜15  形。正方形、横長、縦長
 *   属性 1   ビット 0〜8    X。-256〜255
 *            ビット 9〜13   回転するなら、32 個の行列のどれを使うか
 *            ビット 12〜13  回転しないなら、左右反転、上下反転
 *            ビット 14〜15  大きさ
 *   属性 2   ビット 0〜9    最初のタイルの番号
 *            ビット 10〜11  優先順位。どの背景より手前か、後ろか
 *            ビット 12〜15  パレット（16 色の場合）
 *
 * 8 バイトごとに 2 バイト余る。そこには 32 個の行列が入っていて、1 個の行列は 4
 * 個のスプライトにまたがっている。（数の意味は background.ts にある）
 *
 * == 1 ライン先に ==
 *
 * 背景は、表示する直前に読まれる。スプライトではそれができない。128
 * 個のうちのどれが、どの順でこのラインに来るかは、全部を
 * 調べるまでわからないからである。そこでチップには 2 ライン分の場所がある。
 * 片方を表示している間に、もう片方へ次のラインのスプライトを描く。
 *
 * == いつも全部描けるとは限らない ==
 *
 * チップは OAM を最初から最後まで順に調べる。それには時間がかかり、足りなければ
 * 最後のほうのスプライトは描かれない。2 つの部分が並んで動き、どちらも 2
 * サイクルに 1 回働く。
 *
 *   OAM を読む部分   スプライトがこのラインにあるかを見るのに 2 サイクル。
 *                    あれば、属性 2 にさらに 2、行列に 8 サイクル
 *   描く部分         2 ピクセルに 2 サイクル。回転するなら 1 ピクセルに
 *                    2 サイクルで、始めにもう 2 サイクル
 *
 * 描く部分が 1 つのスプライトを描いている間に、読む部分は次へ進む。ただし、
 * 進めるのは少しだけで、最初と最後の 2 サイクルにしか読めない。幅 8 ピクセルの
 * スプライトなら、上の図のようになる。1 文字が 2 サイクルで、A は属性 0 と 1、2
 * は属性 2、P はピクセル。
 *
 * つまりスプライトには、幅と同じだけのサイクルがかかる。回転するものは、その 2
 * 倍と、さらに 10 サイクル。ラインの作業はサイクル 40 に始まり、1232 サイクル
 * 後、次のラインのサイクル 40 に終わる。HBlank の間に OAM を書き換えたい
 * プログラムは、そう指定できる（DISPCNT のビット 5）。その場合、チップはそこで
 * 止まり、使えるのは 960 サイクルになる。
 *
 * 測定は NanoBoyAdvance の作者による: https://github.com/nba-emu/hw-docs（CC BY
 * 4.0）。（テスト ROM: alyosha 氏の ppu/Sprite_*）
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { type PictureMemory, SPRITE_TILES, SPRITE_TILES_BITMAP } from "./memory";
import { LINES, nextInBlock, type Registers, SCREEN_HEIGHT, SCREEN_WIDTH } from "./registers";

/** The cycle of a line in which the line that is being drawn is finished, and the
 *  next one begins. (Test ROM: alyosha's ppu/Sprite_Last_VRAM_Access.)
 *  描いているラインが終わり、次のラインを描き始めるサイクル。（テスト ROM:
 *  alyosha 氏の ppu/Sprite_Last_VRAM_Access） */
export const LINE_SWITCH = 40;
/** When it has to stop, if OAM is to be free during H-blank: 960 cycles later.
 *  (Test ROM: alyosha's ppu/Sprite_Last_VRAM_Access_Free. The last access is in
 *  cycle 998.)
 *  HBlank の間 OAM を空けておく場合に、止まるサイクル。960 サイクル
 *  後になる。（テスト ROM: alyosha 氏の ppu/Sprite_Last_VRAM_Access_Free。
 *  最後のアクセスはサイクル 998） */
const HBLANK = LINE_SWITCH + 960;

const COUNT = 128;

// Attribute 0. / 属性 0。
const ROTATES = 0x100;
const HIDDEN = 0x200; // or twice the area, if it rotates / 回転するなら、面積を 2 倍に
const MOSAIC = 0x1000;
const COLORS_256 = 0x2000;
// Attribute 1. / 属性 1。
const MIRROR_X = 0x1000;
const MIRROR_Y = 0x2000;

/** Width and height by shape and size. (Shape 3 doesn't exist.)
 *  形と大きさごとの幅と高さ。（形 3 は存在しない） */
const WIDTHS = [8, 16, 32, 64, 16, 32, 32, 64, 8, 8, 16, 32, 8, 8, 8, 8];
const HEIGHTS = [8, 16, 32, 64, 8, 8, 16, 32, 16, 32, 32, 64, 8, 8, 8, 8];

/** A pixel of the finished line: number of the color in the lower 8 bits (0 is
 *  transparent), the priority in bits 8-9, and these.
 *  できあがったラインの 1 ピクセル。下位 8 ビットが色の番号（0 は透明）、
 *  ビット 8〜9 が優先順位、それに次のもの。 */
export const PRIORITY_SHIFT = 8;
export const BLENDS = 0x400;
export const WINDOW = 0x800;
export const IN_MOSAIC = 0x1000;
export const LOWEST_PRIORITY = 0x300;

/** What the unit that reads OAM does next. / OAM を読む部分が次にすること。 */
const enum Next {
  /** Attributes 0 and 1: is it on this line?
   *  属性 0 と 1。このラインにあるか。 */
  Look,
  Attribute2,
  Matrix, // four of them / 4 つある
  /** Everything is there. Wait until the other unit is done.
   *  全部そろった。描く部分が終わるまで待つ。 */
  Ready = Matrix + 4,
}

export class Sprites {
  /** The line that is shown. / 表示しているライン。 */
  shown = new Uint16Array(SCREEN_WIDTH);
  /** The line that is being drawn, and its number. -1: none.
   *  描いているラインと、その番号。-1 ならない。 */
  private drawn = new Uint16Array(SCREEN_WIDTH);
  private line = -1;
  /** How many lines ago the current block of the mosaic began.
   *  モザイクの今のブロックが、何ライン前に始まったか。 */
  private mosaicLine = 0;

  // The unit that reads OAM. / OAM を読む部分。
  private next = Next.Look;
  /** Number of the sprite. / スプライトの番号。 */
  private index = 0;
  private attribute0 = 0;
  private attribute1 = 0;
  private attribute2 = 0;
  private readonly matrix = new Int16Array(4);

  // The unit that draws. / 描く部分。
  /** Steps of two cycles: how many the current sprite takes, and how many are
   *  left.
   *  2 サイクルを 1 段として、今のスプライトにかかる段数と、残りの段数。 */
  private steps = 0;
  private left = 0;
  /** What it needs to know about the sprite.
   *  スプライトについて知っておくこと。 */
  private x = 0;
  private flags = 0;
  private tile = 0;
  /** All that goes into the finished pixels besides the color.
   *  できあがったピクセルに入るもののうち、色以外のすべて。 */
  private look = 0;
  private width = 0;
  private height = 0;
  /** The line within the sprite. / スプライトの中でのライン。 */
  private row = 0;
  /** If it rotates: which point is at the next pixel, and the way from one to
   *  the next.
   *  回転する場合。次のピクセルに来る点と、1 ピクセルごとの進み方。 */
  private pointX = 0;
  private pointY = 0;
  private stepX = 0;
  private stepY = 0;

  constructor(private readonly registers: Registers, private readonly memory: PictureMemory) {}

  /** Is the unit that reads OAM doing so in this cycle? `run` must have been
   *  called up to here.
   *  OAM を読む部分は、このサイクルに読むか。先に `run` をここまで
   *  呼んでおくこと。 */
  readsOam(cycle: number): boolean {
    return this.works(cycle) && this.free && this.next !== Next.Ready && this.index < COUNT;
  }

  /** The same for the other one, and VRAM.
   *  描く部分と VRAM について、同じことを調べる。 */
  readsVram(cycle: number): boolean {
    return this.works(cycle) && this.left > 0 && !(this.flags & ROTATES && this.left === this.steps);
  }

  private works(cycle: number): boolean {
    return (cycle & 1) === 0 && this.line >= 0 && this.registers.spritesOn && !this.stopped(cycle);
  }

  private stopped(cycle: number): boolean {
    return this.registers.hblankFree && (cycle >= HBLANK || cycle < LINE_SWITCH);
  }

  /** Can the unit that reads OAM do something?
   *  OAM を読む部分に、できることがあるか。 */
  private get free(): boolean {
    return this.left <= 1 || this.left === this.steps;
  }

  /** At `LINE_SWITCH`: show what has been drawn, and begin with the next line.
   *  サイクル `LINE_SWITCH` で、描いたものを表示に回し、次のラインを始める。 */
  beginLine(): void {
    const { shown, drawn } = this;
    this.shown = drawn;
    this.drawn = shown;
    shown.fill(LOWEST_PRIORITY);
    const { line, raw } = this.registers;
    const next = line === LINES - 1 ? 0 : line + 1;
    this.line = next <= SCREEN_HEIGHT ? next : -1;
    this.mosaicLine = next === 0 ? 0 : nextInBlock(this.mosaicLine, raw[0x4c / 2] >>> 12);
    this.next = Next.Look;
    this.index = 0;
    this.left = 0;
  }

  /** Do what has to be done in the cycles from `from` up to `to` (without `to`)
   *  of the current line.
   *  今のラインの `from` から `to` の前までのサイクルにすることをする。 */
  run(from: number, to: number): void {
    if (this.line < 0 || !this.registers.spritesOn) return;
    if (this.registers.hblankFree) {
      if (from < LINE_SWITCH) return;
      to = Math.min(to, HBLANK);
    }
    for (let cycle = (from + 1) & ~1; cycle < to; cycle += 2) {
      if (this.left === 0 && this.index === COUNT && this.next === Next.Look) return;
      const all = this.left;
      if (all > 1 && all === this.steps && cycle + 2 * all <= to) {
        // Nobody will disturb us before this sprite is finished.
        // このスプライトが終わるまで、誰にも邪魔されない。
        this.readOam();
        this.drawSteps(all - 1);
        cycle += 2 * (all - 1);
      }
      if (this.free) this.readOam();
      if (this.left > 0) this.drawSteps(1);
      if (this.left === 0 && this.next === Next.Ready) this.handOver();
    }
  }

  // ---- reading OAM / OAM を読む ----------------------------------------------------

  private readOam(): void {
    const { oam16 } = this.memory;
    const at = 4 * this.index;
    switch (this.next) {
      case Next.Look:
        if (this.index === COUNT) return;
        this.attribute0 = oam16[at];
        this.attribute1 = oam16[at + 1];
        if (this.onThisLine()) this.next = Next.Attribute2;
        else this.index++;
        return;
      case Next.Attribute2:
        this.attribute2 = oam16[at + 2];
        this.index++;
        this.next = this.attribute0 & ROTATES ? Next.Matrix : Next.Ready;
        return;
      case Next.Ready:
        return;
      default: {
        const number = (this.attribute1 >>> 9) & 31;
        const i = this.next - Next.Matrix;
        this.matrix[i] = oam16[16 * number + 4 * i + 3];
        this.next++;
      }
    }
  }

  private onThisLine(): boolean {
    const { attribute0 } = this;
    const twice = (attribute0 & ROTATES) !== 0 && (attribute0 & HIDDEN) !== 0;
    if (!twice && attribute0 & HIDDEN) return false;
    const height = HEIGHTS[shapeAndSize(attribute0, this.attribute1)] << (twice ? 1 : 0);
    return ((this.lineOf(attribute0) - attribute0) & 0xff) < height;
  }

  /** With the mosaic, all lines of a block are drawn like the first one.
   *  モザイクでは、ブロックのすべてのラインが最初のラインと同じように
   *  描かれる。 */
  private lineOf(attribute0: number): number {
    return attribute0 & MOSAIC ? this.line - this.mosaicLine : this.line;
  }

  // ---- drawing / 描く --------------------------------------------------------------

  /** One unit has read everything about a sprite, the other one takes it.
   *  片方がスプライトの情報をすべて読み終え、もう片方がそれを受け取る。 */
  private handOver(): void {
    const { attribute0, attribute1, attribute2, matrix } = this;
    const form = shapeAndSize(attribute0, attribute1);
    this.width = WIDTHS[form];
    this.height = HEIGHTS[form];
    this.x = (attribute1 << 23) >> 23;
    this.flags = attribute0;
    this.tile = attribute2 & 0x3ff;
    this.look = ((attribute2 >>> 10) & 3) << PRIORITY_SHIFT;
    if (attribute0 & MOSAIC) this.look |= IN_MOSAIC;
    if (((attribute0 >>> 10) & 3) === 1) this.look |= BLENDS;
    if ((attribute0 & COLORS_256) === 0) this.look |= (attribute2 >>> 8) & 0xf0; // palette / パレット
    this.row = (this.lineOf(attribute0) - attribute0) & 0xff;

    if (attribute0 & ROTATES) {
      const area = attribute0 & HIDDEN ? 2 : 1;
      this.steps = area * this.width + 1;
      // The matrix turns the sprite around its center.
      // 行列は、スプライトの中心を軸に回す。
      const right = (-area * this.width) / 2;
      const down = this.row - (area * this.height) / 2;
      this.stepX = matrix[0];
      this.stepY = matrix[2];
      this.pointX = matrix[0] * right + matrix[1] * down + (this.width << 7);
      this.pointY = matrix[2] * right + matrix[3] * down + (this.height << 7);
    } else {
      this.steps = this.width / 2;
      if (attribute1 & MIRROR_Y) this.row = this.height - 1 - this.row;
      this.flags |= attribute1 & MIRROR_X ? MIRRORED : 0;
    }
    this.left = this.steps;
    this.next = Next.Look;
  }

  private drawSteps(count: number): void {
    const done = this.steps - this.left;
    this.left -= count;
    if (this.flags & ROTATES) {
      // The first step is only for getting started. / 最初の 1 段は準備だけ。
      if (done > 0) this.drawRotated(this.x + done - 1, count);
      else if (count > 1) this.drawRotated(this.x, count - 1);
      return;
    }
    const mirror = this.flags & MIRRORED ? this.width - 1 : 0;
    for (let i = 2 * done; i < 2 * (done + count); i++) {
      const x = this.x + i;
      if (x >= 0 && x < SCREEN_WIDTH) this.plot(x, this.colorAt(i ^ mirror, this.row));
    }
  }

  private drawRotated(x: number, count: number): void {
    const { width, height } = this;
    for (let i = 0; i < count; i++, x++) {
      const column = this.pointX >> 8;
      const row = this.pointY >> 8;
      this.pointX += this.stepX;
      this.pointY += this.stepY;
      if (x < 0 || x >= SCREEN_WIDTH) continue;
      const inside = column >= 0 && column < width && row >= 0 && row < height;
      this.plot(x, inside ? this.colorAt(column, row) : 0);
    }
  }

  /**
   * A pixel of the sprite. Its tiles are either all in a row, or they are cut
   * out of a picture that is 32 tiles wide (DISPCNT bit 6). Tiles with 256
   * colors take the space of two.
   *
   * スプライトの 1 ピクセル。タイルは 1 列に続けて並んでいるか、幅 32 タイルの
   * 絵から切り出されるかのどちらか（DISPCNT のビット 6）。256 色のタイルは 2
   * 枚分の場所を取る。
   */
  private colorAt(column: number, row: number): number {
    const { registers } = this;
    const wide = this.flags & COLORS_256 ? 1 : 0;
    let tile: number;
    if (registers.tilesInRow) {
      tile = this.tile + (((row >> 3) * (this.width >> 3) + (column >> 3)) << wide);
    } else {
      const first = wide ? this.tile & ~1 : this.tile;
      tile = ((first + 32 * (row >> 3)) & ~31) | ((first + ((column >> 3) << wide)) & 31);
    }
    const address = SPRITE_TILES + 32 * (tile & 0x3ff) + ((row & 7) << (2 + wide)) + ((column & 7) >> (1 - wide));
    if (address < SPRITE_TILES_BITMAP && registers.mode >= 3) return 0;
    const pixels = this.memory.vram[address];
    return wide ? pixels : (pixels >> (4 * (column & 1))) & 15;
  }

  /**
   * Sprites with a lower number are in front, and they are drawn first. So a
   * pixel stays, unless the new one has a better priority.
   *
   * Transparent pixels don't leave it at that. If they have the better priority,
   * it is noted even though the color stays, and the mosaic's bit as well. So a
   * sprite can lift another one in front of a background, where only its empty
   * corners touch it. (Test ROM: hw-test's ppu/sprite-hmosaic.)
   *
   * 番号の小さいスプライトが手前で、先に描かれる。そのため、新しいピクセルの
   * 優先順位が上でないかぎり、先に描いたピクセルが残る。
   *
   * 透明なピクセルも、何もしないわけではない。優先順位が上なら、
   * 色はそのままで、優先順位とモザイクのビットだけが書き換わる。そのため、ある
   * スプライトの透明な隅が重なっただけで、別のスプライトが背景の手前に
   * 出てくることがある。（テスト ROM: hw-test の ppu/sprite-hmosaic）
   */
  private plot(x: number, color: number): void {
    const { drawn, look } = this;
    const before = drawn[x];
    if (((this.flags >>> 10) & 3) === 2) {
      if (color !== 0) drawn[x] = before | WINDOW;
      return;
    }
    const attributes = look & (LOWEST_PRIORITY | IN_MOSAIC);
    const better = (look & LOWEST_PRIORITY) < (before & LOWEST_PRIORITY);
    if (!better && (before & 0xff) !== 0) return;
    if (color !== 0) drawn[x] = (before & WINDOW) | look | color;
    else drawn[x] = (before & (0xff | BLENDS | WINDOW)) | attributes;
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    for (const pixel of this.shown) w.u16(pixel);
    for (const pixel of this.drawn) w.u16(pixel);
    for (const value of [
      this.line, this.mosaicLine, this.next, this.index, this.attribute0, this.attribute1, this.attribute2, ...this.matrix,
      this.steps, this.left, this.x, this.flags, this.tile, this.look, this.width, this.height, this.row,
      this.pointX, this.pointY, this.stepX, this.stepY,
    ]) w.i32(value);
  }

  loadState(r: StateReader): void {
    for (let x = 0; x < SCREEN_WIDTH; x++) this.shown[x] = r.u16();
    for (let x = 0; x < SCREEN_WIDTH; x++) this.drawn[x] = r.u16();
    this.line = r.i32();
    this.mosaicLine = r.i32();
    this.next = r.i32();
    this.index = r.i32();
    this.attribute0 = r.i32();
    this.attribute1 = r.i32();
    this.attribute2 = r.i32();
    for (let i = 0; i < 4; i++) this.matrix[i] = r.i32();
    this.steps = r.i32();
    this.left = r.i32();
    this.x = r.i32();
    this.flags = r.i32();
    this.tile = r.i32();
    this.look = r.i32();
    this.width = r.i32();
    this.height = r.i32();
    this.row = r.i32();
    this.pointX = r.i32();
    this.pointY = r.i32();
    this.stepX = r.i32();
    this.stepY = r.i32();
  }
}

/** Besides the bits of attribute 0, in `flags`.
 *  `flags` で、属性 0 のビットのほかに使うもの。 */
const MIRRORED = 0x10000;

function shapeAndSize(attribute0: number, attribute1: number): number {
  return ((attribute0 >>> 12) & 12) | (attribute1 >>> 14);
}
