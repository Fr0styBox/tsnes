/**
 * From layers to pixels: what is in front, windows, and blending.
 *
 * Up to five layers are on top of each other: four backgrounds and the sprites.
 * Behind them is the backdrop, color 0 of the palette. For each pixel, the chip
 * looks for the first layer that isn't transparent there. Lower priorities are
 * in front. Among equals, sprites come first, then BG0, BG1, and so on.
 *
 * == Windows ==
 *
 * A window is a rectangle in which other layers are visible than outside: for
 * text boxes, or for the beam of a flashlight, if the program changes its edges
 * for each line. There are two of them, and sprites can form a third, with any
 * shape. WININ and WINOUT have six bits for each: one for every layer, and one
 * for effects.
 *
 * Inside the chip, a window is only a bit. It is set when the drawing reaches
 * the left edge, and cleared at the right edge. The same goes for top and bottom.
 * So if the left edge is to the right of the right one, the window goes around:
 * it covers both sides of the screen. And if the top is a line that doesn't
 * exist, it is never set. (Test ROM: mGBA's "Window offscreen reset".)
 *
 * == Effects ==
 *
 * BLDCNT says what happens with which layers:
 *
 *   1  alpha blending: mix the color with the one of the layer behind it, if
 *      they are chosen as first and second. For glass, shadows, ghosts.
 *   2  brighter, up to white
 *   3  darker, down to black. Both for fading in and out.
 *
 * Sprites can ask for blending themselves, whatever is chosen here.
 *
 * == When the palette is read ==
 *
 * Drawing begins at cycle 46 of a line, and there is a pixel every four cycles.
 * In the first of these, the color in front is read; in the third, the one behind
 * it, but only if it is needed. The CPU has to wait in these cycles.
 * (https://github.com/nba-emu/hw-docs, CC BY 4.0.)
 *
 * レイヤーからピクセルへ。どれが手前か、ウィンドウ、ブレンド。
 *
 * 最大 5 つのレイヤーが重なる。4 枚の背景とスプライトである。その後ろには、
 * パレットの色 0 で塗られた面（バックドロップ）がある。チップはピクセルごとに、
 * そこが透明でない最初のレイヤーを探す。優先順位の数が小さいほど手前になる。
 * 同じ数なら、スプライトが先で、次に BG0、BG1 と続く。
 *
 * == ウィンドウ ==
 *
 * ウィンドウは、外側とは違うレイヤーを表示できる長方形。文章の枠に使う。
 * ラインごとに端の位置を変えれば、懐中電灯の光にもなる。2 つあり、さらに
 * スプライトで、好きな形の 3 つ目を作れる。WININ と WINOUT には、それぞれに 6
 * ビットずつある。各レイヤーに 1 ビットと、効果に 1 ビット。
 *
 * チップの中では、ウィンドウは 1 つのビットにすぎない。描画が左端に来ると 1
 * になり、右端で 0 になる。上端と下端も同じ。そのため、左端が右端より
 * 右にあると、ウィンドウは回り込んで画面の両側を覆う。上端が存在しない
 * ラインなら、1 になることはない。（テスト ROM: mGBA の"Window offscreen
 * reset"）
 *
 * == 効果 ==
 *
 * BLDCNT で、どのレイヤーに何をするかを決める。
 *
 *   1  アルファブレンド。1 番目と 2 番目に選んだレイヤーが重なっていれば、
 *      色を後ろのレイヤーの色と混ぜる。ガラス、影、幽霊などに使う。
 *   2  明るくする。最大で白。
 *   3  暗くする。最小で黒。どちらもフェードに使う。
 *
 * スプライトは、ここの設定に関係なく、自分でブレンドを指定できる。
 *
 * == パレットを読む時刻 ==
 *
 * 描画はラインのサイクル 46 に始まり、4 サイクルごとに 1 ピクセル進む。その 1
 * サイクル目に手前の色を、3 サイクル目に後ろの色を読む。後ろの色は、
 * 必要なときだけ読む。CPU は、これらのサイクルでは待つことになる。
 * （https://github.com/nba-emu/hw-docs、CC BY 4.0）
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { type Backgrounds, DIRECT, MARGIN, MOSAIC } from "./background";
import type { PictureMemory } from "./memory";
import { Layer, PIXEL, type Registers, SCREEN_HEIGHT, SCREEN_WIDTH } from "./registers";
import { BLENDS, IN_MOSAIC, LOWEST_PRIORITY, PRIORITY_SHIFT, type Sprites, WINDOW } from "./sprites";

/** The cycle in which the first pixel's color is read.
 *  最初のピクセルの色を読むサイクル。 */
const FIRST_PIXEL = 46;
/** From the first color to the second. / 1 つ目の色から 2 つ目の色まで。 */
const SECOND_COLOR = 2;
/**
 * From the first color until the pixel is on its way to the screen. Only the
 * green swap shows this. hw-test's ppu/greenswap ends it at cycle 399 of the
 * line: pixel 84 is still swapped, pixel 85 isn't. So it is 13 to 16 cycles.
 *
 * 1 つ目の色を読んでから、ピクセルが画面へ送られるまで。これがわかるのは、
 * グリーンスワップだけである。hw-test の ppu/greenswap は、ラインのサイクル 399
 * で交換を終える。ピクセル 84 はまだ交換されていて、85 はされていない。つまり
 * 13〜16 サイクルになる。
 */
const OUTPUT = 14;

/** Windows are looked at for some more pixels than there are on the screen.
 *  ウィンドウの端は、画面の幅より少し先まで調べられる。 */
const WINDOW_WIDTH = 256;

// DISPCNT, in its upper byte. / DISPCNT の上位バイト。
const SPRITE_WINDOW = 0x80;
const ANY_WINDOW = 0xe0;

const enum Effect {
  None,
  Alpha,
  Brighter,
  Darker,
}
/** The bit for effects, behind those for the layers.
 *  効果のビット。レイヤーのビットの次にある。 */
const EFFECTS = 0x20;
const EVERYTHING = 0x3f;

/** The number of the first of the sprites' colors.
 *  スプライト用の最初の色の番号。 */
const SPRITE_COLORS = 0x100;

/** From the GBA's 15 bits to the canvas's 32: red is lowest in both.
 *  GBA の 15 ビットから canvas の 32 ビットへ。どちらも赤が最下位。 */
const TO_SCREEN = new Uint32Array(0x8000);
for (let color = 0; color < TO_SCREEN.length; color++) {
  const red = color & 31;
  const green = (color >>> 5) & 31;
  const blue = color >>> 10;
  const wide = (value: number) => (value << 3) | (value >>> 2);
  TO_SCREEN[color] = 0xff000000 | (wide(blue) << 16) | (wide(green) << 8) | wide(red);
}

export class Compositor {
  readonly framebuffer = new Uint32Array(SCREEN_WIDTH * SCREEN_HEIGHT).fill(0xff000000);
  /** The current line's colors. / 今のラインの色。 */
  private readonly colors = new Uint16Array(SCREEN_WIDTH);

  // Windows 0 and 1. / ウィンドウ 0 と 1。
  /** Between left and right, and between top and bottom: a bit for each.
   *  左端と右端の間か、上端と下端の間か。それぞれ 1 ビット。 */
  private betweenX = 0;
  private betweenY = 0;
  /** The same for each pixel, both together.
   *  同じことを両方合わせて、ピクセルごとに。 */
  private readonly inside = new Uint8Array(WINDOW_WIDTH);

  // The backgrounds that are there, from the front to the back.
  // 表示されている背景。手前から順に。
  private count = 0;
  private readonly order = new Uint8Array(4);
  private readonly priority = new Uint8Array(4);
  /** Width of the mosaic's blocks, for each.
   *  それぞれの、モザイクのブロックの幅。 */
  private readonly block = new Uint8Array(4);
  private spritesShown = false;
  private windows = 0;

  // The pixel that is being worked on. / 処理中のピクセル。
  /** The first color has been read, but the pixel isn't finished.
   *  1 つ目の色は読んだが、ピクセルはまだできていない。 */
  private half = false;
  /** What is in front, and what is behind it: numbers of colors, or colors.
   *  手前のものと、その後ろのもの。色の番号、または色。 */
  private front = 0;
  private behind = 0;
  private effect = Effect.None;
  private frontColor = 0;
  /** The sprites' pixel that is repeated by the mosaic.
   *  モザイクで繰り返している、スプライトのピクセル。 */
  private held = 0;

  constructor(
    private readonly registers: Registers,
    private readonly memory: PictureMemory,
    private readonly backgrounds: Backgrounds,
    private readonly sprites: Sprites,
  ) {}

  /** The windows' top and bottom are compared with every line, visible or not.
   *  ウィンドウの上端と下端は、画面の外も含めて、すべてのラインと比べられる。 */
  beginLine(): void {
    const { raw, line } = this.registers;
    for (let n = 0; n < 2; n++) {
      const edges = raw[0x44 / 2 + n];
      if (line === edges >>> 8) this.betweenY |= 1 << n;
      if (line === (edges & 0xff)) this.betweenY &= ~(1 << n);
    }
  }

  /** Draw what is drawn in the cycles from `from` up to `to` (without `to`).
   *  `from` から `to` の前までのサイクルに描くものを描く。 */
  run(from: number, to: number): void {
    if (to <= FIRST_PIXEL) return;
    const begin = pixelAt(from, FIRST_PIXEL);
    const end = pixelAt(to, FIRST_PIXEL);
    if (begin < WINDOW_WIDTH) this.runWindows(begin, Math.min(end, WINDOW_WIDTH));

    const finished = pixelAt(to, FIRST_PIXEL + SECOND_COLOR);
    if (this.half && finished >= begin) this.finish(begin - 1);
    if (begin < Math.min(end, SCREEN_WIDTH)) {
      this.prepare();
      const { colors } = this;
      const last = Math.min(finished, SCREEN_WIDTH);
      if (this.registers.blank) {
        colors.fill(0x7fff, begin, Math.min(end, SCREEN_WIDTH));
      } else {
        for (let x = begin; x < last; x++) {
          this.choose(x);
          this.frontColor = this.color(this.front);
          this.finish(x);
        }
        if (end > last && last < SCREEN_WIDTH) {
          this.choose(last);
          this.frontColor = this.color(this.front);
          this.half = true;
        }
      }
    }
    this.output(pixelAt(from, FIRST_PIXEL + OUTPUT), pixelAt(to, FIRST_PIXEL + OUTPUT));
  }

  /** Is the palette read in this cycle? `run` must have been called up to here.
   *  このサイクルにパレットを読むか。先に `run` をここまで呼んでおくこと。 */
  reads(cycle: number): boolean {
    const since = cycle - FIRST_PIXEL;
    if (since < 0 || since >= PIXEL * SCREEN_WIDTH || since & 1 || this.registers.blank) return false;
    if (since & 2) return this.half && this.effect === Effect.Alpha && (this.behind & DIRECT) === 0;
    const x = since >> 2;
    this.runWindows(x, x + 1);
    this.prepare();
    this.choose(x);
    return (this.front & DIRECT) === 0;
  }

  // ---- windows / ウィンドウ --------------------------------------------------------

  private runWindows(from: number, to: number): void {
    const { raw } = this.registers;
    const { inside } = this;
    for (let n = 0; n < 2; n++) {
      const bit = 1 << n;
      const left = raw[0x40 / 2 + n] >>> 8;
      const right = raw[0x40 / 2 + n] & 0xff;
      let between = (this.betweenX & bit) !== 0;
      const seen = (this.betweenY & bit) !== 0;
      for (let x = from; x < to; ) {
        if (x === left) between = true;
        if (x === right) between = false;
        // Nothing changes until the next edge. / 次の端までは、何も変わらない。
        let until = to;
        if (left > x && left < until) until = left;
        if (right > x && right < until) until = right;
        const value = between && seen ? bit : 0;
        for (; x < until; x++) inside[x] = (inside[x] & ~bit) | value;
      }
      this.betweenX = between ? this.betweenX | bit : this.betweenX & ~bit;
    }
  }

  /** Which layers are visible at a pixel, and whether effects are allowed.
   *  このピクセルで見えるレイヤーと、効果が許されているかどうか。 */
  private visible(x: number): number {
    const { raw } = this.registers;
    const inside = this.inside[x] & (this.windows >>> 5);
    if (inside & 1) return raw[0x48 / 2] & 0x3f;
    if (inside & 2) return (raw[0x48 / 2] >>> 8) & 0x3f;
    if (this.windows & SPRITE_WINDOW && this.spritesShown && this.sprites.shown[x] & WINDOW) {
      return (raw[0x4a / 2] >>> 8) & 0x3f;
    }
    return raw[0x4a / 2] & 0x3f;
  }

  // ---- what is in front / どれが手前か ---------------------------------------------

  /** What stays the same while nobody writes to the registers.
   *  誰もレジスタに書かないかぎり、変わらないもの。 */
  private prepare(): void {
    const { registers, order, priority, block } = this;
    const { shown, raw } = registers;
    const width = (raw[0x4c / 2] & 15) + 1;
    this.count = 0;
    for (let level = 0; level < 4; level++) {
      for (let n = 0; n < 4; n++) {
        if (((shown >>> n) & 1) === 0 || (registers.control(n) & 3) !== level) continue;
        order[this.count] = n;
        priority[this.count] = level;
        block[this.count] = registers.control(n) & MOSAIC ? width : 1;
        this.count++;
      }
    }
    this.spritesShown = ((shown >>> Layer.Sprites) & 1) !== 0;
    this.windows = (raw[0] >>> 8) & ANY_WINDOW;
  }

  /** Find the layer in front, the one behind it, and what to do with them.
   *  手前のレイヤーとその後ろのレイヤーを探し、どう処理するかを決める。 */
  private choose(x: number): void {
    const { order, priority, block } = this;
    const { pixels } = this.backgrounds;
    const visible = this.windows === 0 ? EVERYTHING : this.visible(x);

    let sprite = 0;
    let spritePriority = 4;
    if (this.spritesShown) {
      sprite = this.spriteAt(x);
      if ((sprite & 0xff) !== 0 && (visible >>> Layer.Sprites) & 1) spritePriority = (sprite >>> PRIORITY_SHIFT) & 3;
    }

    const effects = this.registers.raw[0x50 / 2];
    // The layer behind only matters for blending.
    // 後ろのレイヤーが必要なのは、ブレンドのときだけ。
    const both = ((effects >>> 6) & 3) === Effect.Alpha || (sprite & BLENDS) !== 0;
    let front = 0;
    let behind = 0;
    let frontLayer = Layer.Backdrop as number;
    let behindLayer = Layer.Backdrop as number;
    let found = 0;
    for (let i = 0; i <= this.count; i++) {
      // The sprites come before the first background with the same priority.
      // 同じ優先順位なら、スプライトは最初の背景より先に来る。
      if (spritePriority < 4 && (i === this.count || spritePriority <= priority[i])) {
        spritePriority = 4;
        const color = SPRITE_COLORS | (sprite & 0xff);
        if (found++ === 0) {
          front = color;
          frontLayer = Layer.Sprites;
          if (!both) break;
        } else {
          behind = color;
          behindLayer = Layer.Sprites;
          break;
        }
      }
      if (i === this.count) break;
      const n = order[i];
      if (((visible >>> n) & 1) === 0) continue;
      const color = pixels[n][MARGIN + (block[i] === 1 ? x : x - (x % block[i]))];
      if (color === 0) continue;
      if (found++ === 0) {
        front = color;
        frontLayer = n;
        if (!both) break;
      } else {
        behind = color;
        behindLayer = n;
        break;
      }
    }
    this.front = front;
    this.behind = behind;

    const second = ((effects >>> (8 + behindLayer)) & 1) !== 0;
    this.effect = Effect.None;
    if (frontLayer === Layer.Sprites && sprite & BLENDS && second) {
      this.effect = Effect.Alpha;
    } else if (visible & EFFECTS && (effects >>> frontLayer) & 1) {
      const effect = (effects >>> 6) & 3;
      if (effect !== Effect.Alpha || second) this.effect = effect;
    }
  }

  /**
   * The sprites' pixel, with the mosaic. The blocks don't belong to a sprite, but
   * to the screen: a new one begins every so many pixels. One also begins where
   * there is a pixel without mosaic, or behind such a pixel, or if a pixel has
   * a better priority than the block. (Test ROM: hw-test's ppu/sprite-hmosaic.)
   *
   * スプライトのピクセル。モザイクも考慮する。ブロックは個々の
   * スプライトではなく、画面に対して決まっていて、一定のピクセル数ごとに
   * 新しくなる。モザイクのないピクセルや、その次のピクセル、ブロックより
   * 優先順位が上のピクセルでも、新しいブロックが始まる。（テスト ROM: hw-test
   * の ppu/sprite-hmosaic）
   */
  private spriteAt(x: number): number {
    const pixel = this.sprites.shown[x];
    const { held } = this;
    const width = ((this.registers.raw[0x4c / 2] >>> 8) & 15) + 1;
    if (width === 1 || x % width === 0 || (pixel & held & IN_MOSAIC) === 0 ||
        (pixel & LOWEST_PRIORITY) < (held & LOWEST_PRIORITY)) {
      this.held = pixel;
    }
    return this.held;
  }

  // ---- colors / 色 -----------------------------------------------------------------

  private color(value: number): number {
    return (value & DIRECT ? value : this.memory.palette16[value]) & 0x7fff;
  }

  private finish(x: number): void {
    this.half = false;
    const { raw } = this.registers;
    let color = this.frontColor;
    switch (this.effect) {
      case Effect.None: break;
      case Effect.Alpha: {
        const share = raw[0x52 / 2];
        color = mix(color, sixteenths(share), this.color(this.behind), sixteenths(share >>> 8));
        break;
      }
      case Effect.Brighter: {
        const share = sixteenths(raw[0x54 / 2]);
        color = mix(color, 16 - share, 0x7fff, share);
        break;
      }
      case Effect.Darker: {
        const share = sixteenths(raw[0x54 / 2]);
        color = mix(color, 16 - share, 0, 0);
        break;
      }
    }
    this.colors[x] = color;
  }

  /** Pixels leave for the screen. / ピクセルを画面へ送る。 */
  private output(from: number, to: number): void {
    to = Math.min(to, SCREEN_WIDTH);
    if (from >= to) return;
    const { colors, framebuffer } = this;
    const at = SCREEN_WIDTH * this.registers.line;
    const swap = (this.registers.raw[0x02 / 2] & 1) !== 0;
    for (let x = from; x < to; x++) {
      let color = colors[x];
      if (swap) color = (color & ~GREEN) | (colors[x ^ 1] & GREEN);
      framebuffer[at + x] = TO_SCREEN[color];
    }
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    for (const color of this.colors) w.u16(color);
    w.bytes(this.inside);
    w.u8(this.betweenX);
    w.u8(this.betweenY);
    w.bool(this.half);
    w.u16(this.front);
    w.u16(this.behind);
    w.u8(this.effect);
    w.u16(this.frontColor);
    w.u16(this.held);
  }

  loadState(r: StateReader): void {
    for (let x = 0; x < SCREEN_WIDTH; x++) this.colors[x] = r.u16();
    r.bytes(this.inside);
    this.betweenX = r.u8();
    this.betweenY = r.u8();
    this.half = r.bool();
    this.front = r.u16();
    this.behind = r.u16();
    this.effect = r.u8();
    this.frontColor = r.u16();
    this.held = r.u16();
  }
}

const GREEN = 0x03e0;

/** The first pixel for which something that begins at cycle `first`, and is
 *  repeated every four cycles, isn't over before `cycle`.
 *  サイクル `first` に始まって 4 サイクルごとに繰り返すことのうち、`cycle`
 *  より前に終わっていない最初のピクセル。 */
function pixelAt(cycle: number, first: number): number {
  return Math.max((cycle - first + PIXEL - 1) >> 2, 0);
}

/** 5 bits, but everything from 16 on means "all of it".
 *  5 ビットあるが、16 以上はすべて「全部」を意味する。 */
function sixteenths(value: number): number {
  return Math.min(value & 31, 16);
}

/** Add two colors, each with its share, separately for red, green and blue.
 *  2 つの色を、それぞれの割合で足す。赤、緑、青は別々に計算する。 */
function mix(a: number, shareA: number, b: number, shareB: number): number {
  const red = ((a & 31) * shareA + (b & 31) * shareB) >> 4;
  const green = (((a >> 5) & 31) * shareA + ((b >> 5) & 31) * shareB) >> 4;
  const blue = ((a >> 10) * shareA + (b >> 10) * shareB) >> 4;
  return Math.min(red, 31) | (Math.min(green, 31) << 5) | (Math.min(blue, 31) << 10);
}
