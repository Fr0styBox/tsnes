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
import { type Backgrounds, DIRECT, LAYER, MARGIN, MOSAIC } from "./background";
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

const BACKDROP = Layer.Backdrop << LAYER;

function layerOf(value: number): number {
  return value & DIRECT ? 2 : (value >>> LAYER) & 7;
}

/** A line without anything on it. / 何もないライン。 */
const NOTHING = new Uint16Array(MARGIN + SCREEN_WIDTH);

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
  /** For each window, which pixels are inside: 1 or 0.
   *  ウィンドウごとに、各ピクセルが中にあるか。1 か 0。 */
  private readonly inside = [new Uint8Array(WINDOW_WIDTH), new Uint8Array(WINDOW_WIDTH)] as const;

  // The backgrounds that are there, from the front to the back. If there are fewer
  // than four, the rest are empty.
  // 表示されている背景。手前から順に。4 枚より少なければ、残りは空。
  private readonly lines: Uint16Array[] = [NOTHING, NOTHING, NOTHING, NOTHING];
  private readonly priority = new Uint8Array(4);
  /** Their bits in the windows' registers.
   *  ウィンドウのレジスタでのビット。 */
  private readonly bit = new Uint8Array(4);
  /** Lines with the mosaic. / モザイクをかけたライン。 */
  private readonly mosaics = [0, 1, 2, 3].map(() => new Uint16Array(MARGIN + SCREEN_WIDTH));
  private spritesShown = false;
  private windows = 0;

  // The line as it is being put together. / 重ねている途中のライン。
  /** For each pixel, the two layers that are in front: the first in the lower 16
   *  bits, the one behind it in the upper. What the bits mean is in background.ts.
   *  各ピクセルの、手前の 2 つのレイヤー。下位 16 ビットがいちばん手前、上位が
   *  その後ろ。ビットの意味は background.ts にある。 */
  private readonly layers = new Uint32Array(SCREEN_WIDTH);
  /** The sprites' pixels, with the mosaic.
   *  スプライトのピクセル。モザイク処理の後のもの。 */
  private readonly sprite = new Uint16Array(SCREEN_WIDTH);
  /** Which layers may be seen, and whether effects are allowed.
   *  見えてよいレイヤーと、効果が許されているかどうか。 */
  private readonly visible = new Uint8Array(SCREEN_WIDTH).fill(EVERYTHING);
  private readonly effect = new Uint8Array(SCREEN_WIDTH);
  /** The first color of a pixel has been read, but the second hasn't.
   *  あるピクセルの 1 つ目の色は読んだが、2 つ目はまだ。 */
  private half = false;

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

    const finished = Math.min(pixelAt(to, FIRST_PIXEL + SECOND_COLOR), SCREEN_WIDTH);
    if (this.half && finished >= begin) {
      this.half = false;
      this.applyEffects(begin - 1, begin);
    }
    const last = Math.min(end, SCREEN_WIDTH);
    if (begin < last) {
      if (this.registers.blank) {
        this.colors.fill(0x7fff, begin, last);
      } else {
        const effects = this.stack(begin, last);
        this.readColors(begin, last);
        if (effects) this.applyEffects(begin, finished);
        this.half = finished < last;
      }
    }
    this.output(pixelAt(from, FIRST_PIXEL + OUTPUT), pixelAt(to, FIRST_PIXEL + OUTPUT));
  }

  /** Is the palette read in this cycle? `run` must have been called up to here.
   *  このサイクルにパレットを読むか。先に `run` をここまで呼んでおくこと。 */
  reads(cycle: number): boolean {
    const since = cycle - FIRST_PIXEL;
    if (since < 0 || since >= PIXEL * SCREEN_WIDTH || since & 1 || this.registers.blank) return false;
    const x = since >> 2;
    if (since & 2) return this.half && this.effect[x] === Effect.Alpha && ((this.layers[x] >>> 16) & DIRECT) === 0;
    this.runWindows(x, x + 1);
    this.stack(x, x + 1);
    return (this.layers[x] & DIRECT) === 0;
  }

  // ---- windows / ウィンドウ --------------------------------------------------------

  private runWindows(from: number, to: number): void {
    const { raw } = this.registers;
    for (let n = 0; n < 2; n++) {
      const inside = this.inside[n];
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
        inside.fill(between && seen ? 1 : 0, x, until);
        x = until;
      }
      this.betweenX = between ? this.betweenX | bit : this.betweenX & ~bit;
    }
  }

  /** Which layers are visible at each pixel, and whether effects are allowed.
   *  Window 0 comes first, then window 1, then the sprites' window.
   *  各ピクセルで見えるレイヤーと、効果が許されているかどうか。ウィンドウ 0、
   *  ウィンドウ 1、スプライトのウィンドウの順に優先される。 */
  private lookThroughWindows(from: number, to: number): void {
    const { visible, windows } = this;
    if (windows === 0) {
      visible.fill(EVERYTHING, from, to);
      return;
    }
    const { raw } = this.registers;
    const { shown } = this.sprites;
    const [inside0, inside1] = this.inside;
    const [use0, use1] = [windows & 0x20, windows & 0x40];
    const useSprites = windows & SPRITE_WINDOW && this.spritesShown;
    const [in0, in1] = [raw[0x48 / 2] & 0x3f, (raw[0x48 / 2] >>> 8) & 0x3f];
    const [outside, inSprites] = [raw[0x4a / 2] & 0x3f, (raw[0x4a / 2] >>> 8) & 0x3f];
    for (let x = from; x < to; x++) {
      if (use0 && inside0[x]) visible[x] = in0;
      else if (use1 && inside1[x]) visible[x] = in1;
      else visible[x] = useSprites && shown[x] & WINDOW ? inSprites : outside;
    }
  }

  // ---- one on top of the other / 重ねる --------------------------------------------

  /** Sort the backgrounds. This stays the same while nobody writes to the
   *  registers.
   *  背景を並べる。誰もレジスタに書かないかぎり、変わらない。 */
  private prepare(from: number, to: number): void {
    const { registers, lines, priority, bit } = this;
    const { shown, raw } = registers;
    const width = (raw[0x4c / 2] & 15) + 1;
    let count = 0;
    for (let level = 0; level < 4; level++) {
      for (let n = 0; n < 4; n++) {
        if (((shown >>> n) & 1) === 0 || (registers.control(n) & 3) !== level) continue;
        const mosaic = width > 1 && (registers.control(n) & MOSAIC) !== 0;
        lines[count] = mosaic ? this.inBlocks(n, width, from, to) : this.backgrounds.pixels[n];
        priority[count] = level;
        bit[count] = 1 << n;
        count++;
      }
    }
    lines.fill(NOTHING, count);
    priority.fill(3, count);
    this.spritesShown = ((shown >>> Layer.Sprites) & 1) !== 0;
    this.windows = (raw[0] >>> 8) & ANY_WINDOW;
  }

  /** With the mosaic, all pixels of a block are the same as its first one.
   *  モザイクでは、ブロックのすべてのピクセルが最初のピクセルと同じになる。 */
  private inBlocks(n: number, width: number, from: number, to: number): Uint16Array {
    const mosaic = this.mosaics[n];
    const pixels = this.backgrounds.pixels[n];
    for (let x = from; x < to; x++) mosaic[MARGIN + x] = pixels[MARGIN + x - (x % width)];
    return mosaic;
  }

  /**
   * Put the layers on top of each other, and find out what to do with the two that
   * are in front in the end. Returns false if there is nothing to do.
   *
   * The chip looks from the front, and stops when it has found what it needs. Here
   * it goes from the back to the front, as if painting: whatever isn't transparent
   * pushes what was in front so far to the back. The result is the same, and there
   * is less to decide, which makes it faster.
   *
   * レイヤーを順に重ね、最後に手前に残った 2 つをどう処理するかを決める。何もしなくて
   * よければ false を返す。
   *
   * チップは手前から見て、必要なものが見つかったところで止まる。ここでは絵を描く
   * ように、奥から手前へ進む。透明でないものは、それまで手前にあったものを後ろへ
   * 押しやる。結果は同じで、判断することが少ない分、速くなる。
   */
  private stack(from: number, to: number): boolean {
    this.prepare(from, to);
    this.lookThroughWindows(from, to);
    const blending = this.spritesShown && this.prepareSprites(from, to);

    const { layers, sprite, visible, spritesShown } = this;
    const [line0, line1, line2, line3] = this.lines;
    const [bit0, bit1, bit2, bit3] = this.bit;
    const [priority0, priority1, priority2, priority3] = this.priority;
    for (let x = from; x < to; x++) {
      const seen = visible[x];
      let object = 0;
      let place = 0;
      if (spritesShown && sprite[x] & 0xff && (seen >>> Layer.Sprites) & 1) {
        object = (Layer.Sprites << LAYER) | SPRITE_COLORS | (sprite[x] & 0xff);
        place = (sprite[x] >>> PRIORITY_SHIFT) & 3;
      }
      let front = BACKDROP;
      let behind = BACKDROP;

      // A sprite comes right behind the backgrounds whose priority is better.
      // スプライトは、自分より優先順位が上の背景の、すぐ後ろに入る。
      if (place > priority3) { behind = front; front = object; object = place = 0; }
      const pixel3 = line3[MARGIN + x];
      if (pixel3 !== 0 && seen & bit3) { behind = front; front = pixel3; }

      if (place > priority2) { behind = front; front = object; object = place = 0; }
      const pixel2 = line2[MARGIN + x];
      if (pixel2 !== 0 && seen & bit2) { behind = front; front = pixel2; }

      if (place > priority1) { behind = front; front = object; object = place = 0; }
      const pixel1 = line1[MARGIN + x];
      if (pixel1 !== 0 && seen & bit1) { behind = front; front = pixel1; }

      if (place > priority0) { behind = front; front = object; object = place = 0; }
      const pixel0 = line0[MARGIN + x];
      if (pixel0 !== 0 && seen & bit0) { behind = front; front = pixel0; }

      if (object !== 0) { behind = front; front = object; }
      layers[x] = (behind << 16) | front;
    }
    return this.chooseEffects(from, to, blending);
  }

  /**
   * The sprites' pixels, with the mosaic. The blocks don't belong to a sprite, but
   * to the screen: a new one begins every so many pixels. One also begins where
   * there is a pixel without mosaic, or behind such a pixel, or if a pixel has
   * a better priority than the block. (Test ROM: hw-test's ppu/sprite-hmosaic.)
   *
   * スプライトのピクセル。モザイクも考慮する。ブロックは個々の
   * スプライトではなく、画面に対して決まっていて、一定のピクセル数ごとに
   * 新しくなる。モザイクのないピクセルや、その次のピクセル、ブロックより
   * 優先順位が上のピクセルでも、新しいブロックが始まる。（テスト ROM: hw-test
   * の ppu/sprite-hmosaic）
   *
   * Returns whether any of them asks for blending.
   * ブレンドを求めるものがあるかどうかを返す。
   */
  private prepareSprites(from: number, to: number): boolean {
    const { sprite } = this;
    const { shown } = this.sprites;
    const width = ((this.registers.raw[0x4c / 2] >>> 8) & 15) + 1;
    let blending = 0;
    for (let x = from; x < to; x++) {
      let pixel = shown[x];
      const held = width === 1 || x % width === 0 ? 0 : sprite[x - 1];
      const goesOn = (pixel & held & IN_MOSAIC) !== 0 && (pixel & LOWEST_PRIORITY) >= (held & LOWEST_PRIORITY);
      if (goesOn) pixel = held;
      sprite[x] = pixel;
      blending |= pixel & BLENDS;
    }
    return blending !== 0;
  }

  // ---- effects / 効果 --------------------------------------------------------------

  private chooseEffects(from: number, to: number, someBlend: boolean): boolean {
    const { layers, sprite, visible, effect } = this;
    const effects = this.registers.raw[0x50 / 2];
    const chosen = (effects >>> 6) & 3;
    if (chosen === Effect.None && !someBlend) {
      effect.fill(Effect.None, from, to);
      return false;
    }
    for (let x = from; x < to; x++) {
      const layer = layerOf(layers[x]);
      const second = ((effects >>> (8 + layerOf(layers[x] >>> 16))) & 1) !== 0;
      if (layer === Layer.Sprites && sprite[x] & BLENDS && second) effect[x] = Effect.Alpha;
      else if ((visible[x] & EFFECTS) === 0 || ((effects >>> layer) & 1) === 0) effect[x] = Effect.None;
      else effect[x] = chosen === Effect.Alpha && !second ? Effect.None : chosen;
    }
    return true;
  }

  private color(value: number): number {
    return (value & DIRECT ? value : this.memory.palette16[value & 0x1ff]) & 0x7fff;
  }

  private readColors(from: number, to: number): void {
    const { colors, layers } = this;
    for (let x = from; x < to; x++) colors[x] = this.color(layers[x]);
  }

  /** The second half of a pixel's work: change the color that was read.
   *  ピクセルの処理の後半。読んだ色を変える。 */
  private applyEffects(from: number, to: number): void {
    const { colors, effect, layers } = this;
    const { raw } = this.registers;
    const share = raw[0x52 / 2];
    const [first, second] = [sixteenths(share), sixteenths(share >>> 8)];
    const fade = sixteenths(raw[0x54 / 2]);
    for (let x = from; x < to; x++) {
      switch (effect[x]) {
        case Effect.Alpha: colors[x] = mix(colors[x], first, this.color(layers[x] >>> 16), second); break;
        case Effect.Brighter: colors[x] = mix(colors[x], 16 - fade, 0x7fff, fade); break;
        case Effect.Darker: colors[x] = mix(colors[x], 16 - fade, 0, 0); break;
      }
    }
  }

  // ---- to the screen / 画面へ ------------------------------------------------------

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
    w.u8(this.betweenX);
    w.u8(this.betweenY);
    // What `stack` leaves behind is only needed for a pixel that is half done, and
    // the sprites' for the block of the mosaic.
    // `stack` の結果が後で必要になるのは、途中のピクセルだけ。スプライトのものは、
    // モザイクのブロックにも必要。
    w.bool(this.half);
    for (const value of this.layers) w.u32(value);
    w.bytes(this.effect);
    for (const pixel of this.sprite) w.u16(pixel);
  }

  loadState(r: StateReader): void {
    for (let x = 0; x < SCREEN_WIDTH; x++) this.colors[x] = r.u16();
    this.betweenX = r.u8();
    this.betweenY = r.u8();
    this.half = r.bool();
    for (let x = 0; x < SCREEN_WIDTH; x++) this.layers[x] = r.u32();
    r.bytes(this.effect);
    for (let x = 0; x < SCREEN_WIDTH; x++) this.sprite[x] = r.u16();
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
