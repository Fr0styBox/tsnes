/**
 * How a line gets drawn: one dot per clock, straight to the LCD.
 *
 * There is no picture in memory anywhere in a Game Boy. While the LCD takes in
 * one dot after the other, the PPU works out the next ones just in time. Two
 * units work side by side:
 *
 *   The fetcher reads tiles from video memory, eight dots at a time. It takes
 *   two clocks for each read: tile number, lower bits, upper bits.
 *
 *   The shifter holds eight dots of background and up to eight of sprites,
 *   and gives away one of each per clock. The two are mixed on the way out.
 *
 *     video memory ==> fetcher ==8==> background dots --1--.
 *          '=========> (paused) ==8==> sprite dots ------1--+--> LCD
 *
 * Documentation calls the two rows of dots "FIFO", first in, first out. The
 * fetcher needs six clocks for what the shifter gives away in eight, so
 * normally it waits a little, and the LCD gets a dot in every clock.
 *
 * == What takes longer ==
 *
 * A line would be done after 172 clocks, but three things hold up the shifter.
 * The LCD waits meanwhile; it doesn't mind.
 *
 *   Scrolling: tiles come in whole. If SCX isn't a multiple of 8, the first
 *   SCX & 7 dots are thrown away, a clock each.
 *
 *   The window: when the line reaches it, all background dots are dropped and
 *   the fetcher starts over with the window's tiles. Six clocks.
 *
 *   Sprites: at the X of each sprite everything stops, and the fetcher gets
 *   that sprite's dots. Six clocks, and up to five more, since it finishes the
 *   background tile it is working on first.
 *
 * Games never had to know any of this, but it decides how much time is left
 * until the next line, and what happens if registers change in the middle of
 * one. The Mealybug Tearoom tests do exactly that and compare the picture.
 *
 * == X ==
 *
 * `lx` counts the dots given away. The screen is 0-159. Before that, eight
 * dots of a dummy tile go out to nowhere, -8 to -1, so that a sprite can stick
 * out at the left edge. Values below -8 are the time in which dots are thrown
 * away for scrolling.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import type { ColorPalettes } from "./palette";
import { Attribute, Lcdc, type VideoRegisters } from "./registers";

export const SCREEN_W = 160;
export const SCREEN_H = 144;
/** There can be this many sprites in a line. */
export const LINE_OBJECTS = 10;

/** Clocks from the beginning of mode 3 until the shifter starts. In them the
 *  chip fetches a tile that nobody sees. */
const START_DELAY = 4;

const NOWHERE = -128;

/** The fetcher's steps. Each read takes two clocks: put the address out, take
 *  the byte. */
const enum Fetch {
  NumberAddress,
  Number,
  LowAddress,
  Low,
  HighAddress,
  High,
  /** Waiting until the shifter has room, which means: until it is empty. */
  Push,
}

export class Pipeline {
  // ---- what to draw ---------------------------------------------------------------
  /** The sprites in this line, from left to right. */
  readonly objects = new Uint8Array(LINE_OBJECTS); // number in OAM
  readonly objectX = new Uint8Array(LINE_OBJECTS);
  readonly objectRow = new Uint8Array(LINE_OBJECTS); // which of its rows
  objectCount = 0;
  /** The first one that hasn't been passed yet. */
  private nextObject = 0;

  private line = 0;
  lx = 0;
  private delay = 0;

  // ---- fetcher ----------------------------------------------------------------------
  private step = Fetch.NumberAddress;
  /** Where on the screen the tile will be that the fetcher is working on. */
  private nextTileX = 0;
  private address = 0;
  private tile = 0;
  private tileY = 0;
  private attributes = 0;
  private low = 0;
  private high = 0;

  // ---- shifter ----------------------------------------------------------------------
  // The background's eight dots: two bytes that move left by one each time,
  // and the attributes of the tile they are from.
  private bgLow = 0;
  private bgHigh = 0;
  private bgAttributes = 0;
  private bgLeft = 0;
  // Sprite dots, in a ring that starts at `head`. Colour 0: nothing there.
  private readonly objColor = new Uint8Array(8);
  private readonly objAttributes = new Uint8Array(8);
  private readonly objNumber = new Uint8Array(8);
  private head = 0;
  // The dot at x = 0, for redrawFirstDot().
  private firstBg = 0;
  private firstObj = 0;
  private firstAttributes = 0;

  // ---- sprite being fetched ---------------------------------------------------------
  /** 0: none. Otherwise how far it is. */
  private objectStep = 0;
  private objectTile = 0;
  private objectAttributes = 0;
  private objectLow = 0;
  private objectHigh = 0;

  // ---- window -----------------------------------------------------------------------
  /** Has a line been equal to WY in this picture? Then the window may show in
   *  all lines from there on. */
  windowReached = false;
  /** Is this line past WX, so that the fetcher takes the window's tiles? */
  inWindow = false;
  /** The window counts its own lines. When it is off for a while, it goes on
   *  later where it stopped. */
  private windowLine = -1;
  private windowTile = 0;
  /** Where the window began in this line. */
  private windowStart = NOWHERE;
  /** The next line begins within the window. */
  private windowPending = false;
  private justMissed = false;
  /** Put a dot of colour 0 in between. */
  private extraDot = false;

  constructor(
    private readonly regs: VideoRegisters,
    private readonly palettes: ColorPalettes,
    private readonly color: boolean,
    /** 160 x 144 pixels. */
    private readonly screen: Uint32Array,
    /** Four colours for the first Game Boy's shades. */
    private shades: readonly number[],
  ) {}

  /** The Color, but with a game that knows only the first Game Boy: colours
   *  are looked up in BGP, OBP0 and OBP1 first, and those then select from the
   *  first palettes of the Color. */
  oldGame = false;
  /** The Color can do it the old way, too: who is further left wins. */
  priorityByX = false;
  /** The first picture after the LCD was switched on isn't shown. */
  hidden = false;

  setShades(shades: readonly number[]): void {
    this.shades = shades;
  }

  newPicture(): void {
    this.windowReached = false;
    this.windowLine = -1;
  }

  start(line: number): void {
    this.line = line;
    this.lx = -16;
    this.delay = START_DELAY;
    this.step = Fetch.NumberAddress;
    this.bgLow = this.bgHigh = this.bgAttributes = 0;
    this.bgLeft = 8; // the dummy tile
    this.nextTileX = 0;
    this.objColor.fill(0);
    this.head = 0;
    this.nextObject = 0;
    this.objectStep = 0;
    this.justMissed = this.extraDot = false;
    this.windowStart = NOWHERE;
    this.inWindow = this.windowPending;
    if (this.windowPending) {
      this.windowPending = false;
      this.windowLine++;
      this.windowTile = 1; // the first tile went by before the left edge
    }
  }

  /** One clock. Returns true when the last dot has gone out. */
  clock(): boolean {
    if (this.delay > 0) {
      this.delay--;
      return false;
    }
    if (this.objectStep === 0) this.lookForWindow();
    while (this.objectStep !== 0 || this.objectHere()) {
      if (this.fetchObject()) return false;
    }
    this.shift();
    this.fetch();
    return this.lx === SCREEN_W;
  }

  // ==========================================================================
  // Fetcher
  // ==========================================================================

  private fetch(): void {
    const { vram, lcdc } = this.regs;
    switch (this.step) {
      case Fetch.NumberAddress:
        this.address = this.mapAddress();
        this.step++;
        break;
      case Fetch.Number:
        if (!this.color && this.inWindow && !(lcdc & Lcdc.Window)) this.address = this.mapAddress();
        this.tile = vram[this.address];
        // The Color reads the second bank in the same moment.
        this.attributes = this.color && !this.oldGame ? vram[this.address + 0x2000] : 0;
        this.step++;
        break;
      case Fetch.LowAddress:
        this.address = this.tileAddress(lcdc);
        this.step++;
        break;
      case Fetch.Low:
        this.low = this.color ? this.glitchedRead(0) : vram[this.address];
        this.step++;
        break;
      case Fetch.HighAddress:
        this.address = this.tileAddress(lcdc) + 1;
        this.step++;
        break;
      case Fetch.High:
        this.high = this.color ? this.glitchedRead(1) : vram[this.address];
        this.step++;
        this.push();
        break;
      case Fetch.Push:
        this.push();
    }
  }

  /** Which place in which map comes next? SCX and SCY are looked at for every
   *  tile anew, so changing them within a line has an effect. */
  private mapAddress(): number {
    const { lcdc, scx } = this.regs;
    if (!(lcdc & Lcdc.Window)) this.inWindow = false;
    const window = this.inWindow;
    const map = lcdc & (window ? Lcdc.WindowMap : Lcdc.BackgroundMap) ? 0x1c00 : 0x1800;
    let column: number;
    if (window) {
      column = this.windowTile;
      this.windowTile = (column + 1) & 31;
    } else {
      // The first Game Boy adds SCX to the position that the shifter has right
      // now, one dot further on. That makes a difference only if SCX changes
      // within the line (AGE: m3-bg-scx).
      const x = this.color ? this.nextTileX : Math.max(0, this.lx + 8);
      column = ((scx + x) >> 3) & 31;
    }
    this.tileY = this.mapY();
    return map + (this.tileY >> 3) * 32 + column;
  }

  private mapY(): number {
    return this.inWindow ? this.windowLine & 0xff : (this.regs.scy + this.line) & 0xff;
  }

  /**
   * Where the two bytes of the current row of dots are.
   *
   * The first Game Boy looks at SCY again for each of the two. If it changes in
   * between, the bytes are from different rows, and the dots get colours that
   * aren't in the tile. The Color, from revision D on, sticks to the row it had
   * for the tile's number (Mealybug: m3_scy_change).
   */
  private tileAddress(lcdc: number): number {
    let row = (this.color ? this.tileY : this.mapY()) & 7;
    if (this.attributes & Attribute.FlipY) row ^= 7;
    const start = lcdc & Lcdc.Tiles ? this.tile * 16 : 0x1000 + ((this.tile << 24) >> 24) * 16;
    return start + row * 2 + (this.attributes & Attribute.Bank ? 0x2000 : 0);
  }

  /**
   * The second clock of reading a tile's dots, on the Color. A flaw shows if
   * LCDC bit 4, the choice of tiles, changes between the two clocks.
   *
   *   1 to 0  the fetcher gets the tile's number instead of its dots
   *   0 to 1  it gets both tiles, joined with AND
   *
   * (Mealybug: m3_lcdc_tile_sel_change; AGE: m3-bg-lcdc. cgb-acid-hell draws
   * with the first one.)
   */
  private glitchedRead(half: number): number {
    const { vram, lcdc } = this.regs;
    const now = this.tileAddress(lcdc) + half;
    if (now === this.address || (this.tile & 0x80) !== 0) return vram[this.address];
    return lcdc & Lcdc.Tiles ? vram[this.address] & vram[now] : this.tile;
  }

  private push(): void {
    if (this.bgLeft > 0) return;
    const mirrored = (this.attributes & Attribute.FlipX) !== 0;
    this.bgLow = mirrored ? mirror(this.low) : this.low;
    this.bgHigh = mirrored ? mirror(this.high) : this.high;
    this.bgAttributes = this.attributes;
    this.bgLeft = 8;
    this.nextTileX = this.lx + 8;
    this.step = Fetch.NumberAddress;
  }

  // ==========================================================================
  // Window
  // ==========================================================================

  private lookForWindow(): void {
    if (!this.windowReached) return;
    const on = (this.regs.lcdc & Lcdc.Window) !== 0;
    if (!this.color && this.lx === SCREEN_W - 1) {
      // With WX = 166 only the last dot would be left. The first Game Boy is done
      // with the line before the window shows, but it has begun, and nobody ends
      // it. So the whole next line is window, even if that is the first one of
      // the next picture (Gambatte: window/on_screen/wxA6).
      if (this.regs.wx === SCREEN_W + 6 && on) {
        if (!this.inWindow) this.windowLine++;
        this.windowPending = true;
      }
      return;
    }
    if (this.regs.wx === this.lx + 7) {
      if (on && !this.inWindow) this.startWindow();
      else {
        // A flaw. If WX matches again when the window is already there, one
        // dot of colour 0 gets in, and everything after it moves to the right.
        // It only happens at the edge of a tile (Mealybug: m3_wx_4_change). On
        // the first Game Boy it is enough that the window is switched off.
        const edge = this.bgLeft === 8 && this.step === Fetch.NumberAddress && this.lx !== this.windowStart;
        if (edge && (this.inWindow || !this.color)) this.extraDot = true;
        this.justMissed = !on && !this.color;
      }
    } else if (this.justMissed) {
      // If the window is switched on one dot too late, the first Game Boy still
      // starts it (m3_lcdc_win_en_change_multiple_wx).
      this.justMissed = false;
      if (on && !this.inWindow) this.startWindow();
    }
  }

  private startWindow(): void {
    // With WX = 0 it starts among the dots that are thrown away for SCX, which
    // takes a clock longer (AGE: stat-mode-window).
    if (this.regs.wx === 0 && this.regs.scx & 7) this.delay = 1;
    this.inWindow = true;
    this.windowStart = this.lx;
    this.windowLine++;
    this.windowTile = 0;
    this.bgLeft = 0;
    this.step = Fetch.NumberAddress;
  }

  // ==========================================================================
  // Sprites
  // ==========================================================================

  /** Does a sprite begin at this dot? If so, get ready to fetch it. */
  private objectHere(): boolean {
    // While dots are still being thrown away, the position counts as 0.
    const x = Math.max(0, this.lx + 8);
    while (this.nextObject < this.objectCount && this.objectX[this.nextObject] < x) this.nextObject++;
    if (this.nextObject >= this.objectCount || this.objectX[this.nextObject] !== x) return false;
    // With sprites off, the first Game Boy saves itself the time. The Color
    // fetches them anyway and just doesn't show them.
    if (!this.color && !(this.regs.lcdc & Lcdc.Objects)) return false;
    this.objectStep = 1;
    return true;
  }

  /** Do something about the current sprite. Returns true if that took this
   *  clock, false if the sprite is done. */
  private fetchObject(): boolean {
    if (this.objectStep === 1) {
      // Video memory can only be read by one at a time. Let the fetcher
      // finish the tile it is at, up to its last read.
      if (this.step < Fetch.High || this.bgLeft === 0) {
        this.fetch();
        return true;
      }
      this.objectStep = 2;
    }
    switch (this.objectStep++) {
      case 2: this.fetch(); return true;
      case 3: this.fetch(); this.lookUpObject(); return true;
      case 4: this.address = this.objectAddress(); return true;
      case 5: this.objectLow = this.regs.vram[this.color ? this.address : this.objectAddress()]; return true;
      case 6: this.address = this.objectAddress(); return true;
      case 7: this.objectHigh = this.regs.vram[(this.color ? this.address : this.objectAddress()) + 1]; return true;
    }
    this.placeObject();
    this.nextObject++;
    this.objectStep = 0;
    return false;
  }

  /** Sprites are being switched off. The first Game Boy then doesn't finish the
   *  one it is at, unless both bytes are already there (Mealybug:
   *  m3_lcdc_obj_en_change_variant). */
  dropObject(): void {
    if (this.objectStep === 0 || this.objectStep > 7) return;
    this.objectStep = 0;
    this.nextObject++;
  }

  /**
   * Y and X are known from mode 2. Now get the other two bytes, tile number and
   * attributes.
   *
   * While OAM DMA runs, it is the DMA that says which place in OAM is read. The
   * PPU doesn't know, and takes what it gets (Strikethrough).
   */
  private lookUpObject(): void {
    const { regs } = this;
    const at = regs.dmaAddress < 0 ? this.objects[this.nextObject] * 4 + 2 : regs.dmaAddress & 0xfe;
    this.objectTile = regs.oamLow = regs.oam[at];
    this.objectAttributes = regs.oamHigh = regs.oam[at + 1];
  }

  private objectAddress(): number {
    const height = this.regs.lcdc & Lcdc.TallObjects ? 16 : 8;
    let row = this.objectRow[this.nextObject] & (height - 1);
    if (this.objectAttributes & Attribute.FlipY) row ^= height - 1;
    // A tall sprite always has an even tile above the following odd one.
    const tile = height === 16 ? this.objectTile & 0xfe : this.objectTile;
    const bank = this.color && !this.oldGame && this.objectAttributes & Attribute.Bank ? 0x2000 : 0;
    return bank + tile * 16 + row * 2;
  }

  /**
   * Lay the sprite's eight dots over those of earlier ones.
   *
   * Where two sprites overlap, the first Game Boy shows the one further left.
   * It follows from how this works: that one was here first, and only empty
   * places are filled. The Color prefers the one that comes first in OAM, as
   * the NES does, so it has to compare.
   */
  private placeObject(): void {
    const number = this.objects[this.nextObject];
    const attributes = this.objectAttributes;
    const flipped = (attributes & Attribute.FlipX) !== 0;
    const low = flipped ? mirror(this.objectLow) : this.objectLow;
    const high = flipped ? mirror(this.objectHigh) : this.objectHigh;
    const compare = this.color && !this.priorityByX;
    for (let i = 0; i < 8; i++) {
      const color = ((low >> (7 - i)) & 1) | (((high >> (7 - i)) & 1) << 1);
      const at = (this.head + i) & 7;
      if (color === 0) continue;
      if (this.objColor[at] !== 0 && !(compare && number < this.objNumber[at])) continue;
      this.objColor[at] = color;
      this.objAttributes[at] = attributes;
      this.objNumber[at] = number;
    }
  }

  // ==========================================================================
  // Shifter and mixing
  // ==========================================================================

  /** Give away one dot, if there is one. */
  private shift(): void {
    if (this.bgLeft === 0) return;

    if (this.lx < -8) {
      // Throw dots away until as many are gone as SCX & 7 says. The chip
      // compares in every clock. If SCX changes at a bad moment, it misses the
      // match and goes around once more.
      if ((this.lx & 7) === (this.regs.scx & 7)) this.lx = -8;
      else if (this.lx === -9) this.lx = -17;
    }

    let bg = 0;
    if (this.extraDot) this.extraDot = false;
    else {
      bg = (this.bgLow >> 7) | ((this.bgHigh >> 6) & 2);
      this.bgLow = (this.bgLow << 1) & 0xff;
      this.bgHigh = (this.bgHigh << 1) & 0xff;
      this.bgLeft--;
    }
    if (this.lx < -8) {
      this.lx++;
      return;
    }

    const { head } = this;
    const obj = this.objColor[head];
    this.objColor[head] = 0;
    this.head = (head + 1) & 7;
    if (this.lx >= 0 && !this.hidden) {
      this.screen[this.line * SCREEN_W + this.lx] = this.mix(bg, obj, this.objAttributes[head]);
      if (this.lx === 0) {
        this.firstBg = bg;
        this.firstObj = obj;
        this.firstAttributes = this.objAttributes[head];
      }
    }
    this.lx++;
  }

  /**
   * Draw the first dot of the line again. The LCD of the first Game Boy keeps
   * that one open for another clock, so if LCDC or a palette changes just then,
   * it still counts (Mealybug: m3_lcdc_obj_en_change, AGE: m3-bg-bgp).
   */
  redrawFirstDot(): void {
    if (this.hidden) return;
    this.screen[this.line * SCREEN_W] = this.mix(this.firstBg, this.firstObj, this.firstAttributes);
  }

  /** `bg` and `obj` are colour numbers, 0-3. */
  private mix(bg: number, obj: number, objAttributes: number): number {
    const { regs } = this;
    const { colors } = this.palettes;
    const objects = (regs.lcdc & Lcdc.Objects) !== 0;

    if (this.color && !this.oldGame) {
      // Who is in front? Sprites, where they have a colour, unless the
      // background has one other than 0, one of the two asks for it, and LCDC
      // bit 0 allows it at all.
      const behind = bg !== 0 && ((this.bgAttributes | objAttributes) & Attribute.Behind) !== 0 && regs.lcdc & Lcdc.Background;
      if (obj !== 0 && objects && !behind) return colors[32 + (objAttributes & Attribute.ColorPalette) * 4 + obj];
      return colors[(this.bgAttributes & Attribute.ColorPalette) * 4 + bg];
    }

    if (!(regs.lcdc & Lcdc.Background)) bg = 0; // that includes the window
    if (obj !== 0 && objects && !(objAttributes & Attribute.Behind && bg !== 0)) {
      const second = (objAttributes & Attribute.Palette) !== 0;
      const shade = ((second ? regs.obp1 : regs.obp0) >> (obj * 2)) & 3;
      return this.oldGame ? colors[(second ? 36 : 32) + shade] : this.shades[shade];
    }
    const shade = (regs.bgp >> (bg * 2)) & 3;
    return this.oldGame ? colors[shade] : this.shades[shade];
  }

  // ---- savestate ---------------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.objects);
    w.bytes(this.objectX);
    w.bytes(this.objectRow);
    w.bytes(this.objColor);
    w.bytes(this.objAttributes);
    w.bytes(this.objNumber);
    for (const v of [
      this.objectCount, this.nextObject, this.line, this.delay, this.step, this.tile, this.tileY, this.attributes,
      this.low, this.high, this.bgLow, this.bgHigh, this.bgAttributes, this.bgLeft, this.head,
      this.objectStep, this.objectTile, this.objectAttributes, this.objectLow, this.objectHigh, this.windowTile,
      this.firstBg, this.firstObj, this.firstAttributes,
    ]) w.u8(v);
    w.i32(this.lx);
    w.i32(this.nextTileX);
    w.i32(this.address);
    w.i32(this.windowLine);
    w.i32(this.windowStart);
    for (const v of [
      this.windowReached, this.inWindow, this.windowPending, this.justMissed, this.extraDot,
      this.oldGame, this.priorityByX, this.hidden,
    ]) w.bool(v);
  }

  loadState(r: StateReader): void {
    r.bytes(this.objects);
    r.bytes(this.objectX);
    r.bytes(this.objectRow);
    r.bytes(this.objColor);
    r.bytes(this.objAttributes);
    r.bytes(this.objNumber);
    this.objectCount = r.u8();
    this.nextObject = r.u8();
    this.line = r.u8();
    this.delay = r.u8();
    this.step = r.u8();
    this.tile = r.u8();
    this.tileY = r.u8();
    this.attributes = r.u8();
    this.low = r.u8();
    this.high = r.u8();
    this.bgLow = r.u8();
    this.bgHigh = r.u8();
    this.bgAttributes = r.u8();
    this.bgLeft = r.u8();
    this.head = r.u8();
    this.objectStep = r.u8();
    this.objectTile = r.u8();
    this.objectAttributes = r.u8();
    this.objectLow = r.u8();
    this.objectHigh = r.u8();
    this.windowTile = r.u8();
    this.firstBg = r.u8();
    this.firstObj = r.u8();
    this.firstAttributes = r.u8();
    this.lx = r.i32();
    this.nextTileX = r.i32();
    this.address = r.i32();
    this.windowLine = r.i32();
    this.windowStart = r.i32();
    this.windowReached = r.bool();
    this.inWindow = r.bool();
    this.windowPending = r.bool();
    this.justMissed = r.bool();
    this.extraDot = r.bool();
    this.oldGame = r.bool();
    this.priorityByX = r.bool();
    this.hidden = r.bool();
  }
}

/** Turn a row of dots around: bit 7 becomes bit 0. */
function mirror(v: number): number {
  v = ((v & 0xf0) >> 4) | ((v & 0x0f) << 4);
  v = ((v & 0xcc) >> 2) | ((v & 0x33) << 2);
  return ((v & 0xaa) >> 1) | ((v & 0x55) << 1);
}
