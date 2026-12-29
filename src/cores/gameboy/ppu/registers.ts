/**
 * Video memory and the registers that say what to make of it.
 *
 * == Tiles ==
 *
 * As on the NES, a picture is made of tiles, 8 x 8 dots each. A tile takes up
 * 16 bytes, two for each row. A dot has two bits, so four possible colours;
 * one byte of the pair has the lower bit of all eight dots, the other one the
 * upper bit. The leftmost dot is bit 7.
 *
 *   $8000-$87FF  tiles 0-127 for sprites
 *   $8800-$8FFF  tiles 128-255, for sprites and the background alike
 *   $9000-$97FF  tiles 0-127 for the background, if LCDC bit 4 is 0
 *   $9800-$9BFF  a map of 32 x 32 tile numbers
 *   $9C00-$9FFF  another one
 *
 * With LCDC bit 4 = 1, the background takes its tiles 0-127 from $8000, too.
 * With 0, tile numbers are signed and count from $9000. The two ways overlap
 * in the middle third.
 *
 * Unlike on the NES, all of this is RAM, and it is in the console. The
 * program copies tiles from the cartridge whenever it likes, or makes them up.
 *
 * == Three layers ==
 *
 *   background  one of the maps, 256 x 256 dots, of which the screen shows
 *               160 x 144, starting at SCX, SCY. It wraps around at the edges.
 *   window      the other layer made from a map. It doesn't scroll: it starts
 *               at WX - 7, WY and covers everything right of and below that.
 *               Usually the bar with score and lives.
 *   sprites     40 objects of 8 x 8 or 8 x 16 dots, ten of them per line.
 *               The manual says OBJ, for "object", and so do the registers.
 *
 * == The Game Boy Color ==
 *
 * It has twice as much video memory. The second bank is at the same addresses
 * and has room for 384 more tiles. Behind each tile number in a map there is,
 * in the second bank, a byte with attributes for that place:
 *
 *   bits 0-2 palette   bit 3 tile bank   bit 5 mirrored   bit 6 upside down
 *   bit 7 in front of sprites
 *
 * On the first Game Boy only sprites could be turned around.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** LCDC, $FF40: the main switches. */
export const Lcdc = {
  /** Background on. On the Color: background and window may cover sprites. */
  Background: 0x01,
  Objects: 0x02,
  /** Sprites are 16 dots tall, made of two tiles. */
  TallObjects: 0x04,
  /** Background map at $9C00 rather than $9800. */
  BackgroundMap: 0x08,
  /** Tiles counted from $8000 rather than, with a sign, from $9000. */
  Tiles: 0x10,
  Window: 0x20,
  /** Window map at $9C00 rather than $9800. */
  WindowMap: 0x40,
  /** The whole LCD. Games switch it off to fill video memory in peace. */
  On: 0x80,
} as const;

/** Attributes of a sprite, and on the Color also of a place in a map. */
export const Attribute = {
  ColorPalette: 0x07, // Color
  Bank: 0x08, //         Color
  Palette: 0x10, //      first Game Boy: OBP0 or OBP1
  FlipX: 0x20,
  FlipY: 0x40,
  /** For a sprite: behind the background, except where that has colour 0.
   *  For a place in a map: in front of sprites. */
  Behind: 0x80,
} as const;

export class VideoRegisters {
  /** Both banks. The first Game Boy uses only the first half. */
  readonly vram = new Uint8Array(0x4000);
  /** "Object attribute memory": Y, X, tile number and attributes for each of
   *  40 sprites. X and Y are 8 and 16 too big, so that 0 is off screen. */
  readonly oam = new Uint8Array(0xa0);
  /** Where in there OAM DMA is writing right now, or -1. The bus sets it. */
  dmaAddress = -1;
  /** The PPU reads OAM two bytes at a time, and these are the last two: Y and X
   *  in mode 2, tile number and attributes in mode 3. */
  oamLow = 0;
  oamHigh = 0;

  lcdc = 0;
  scy = 0;
  scx = 0;
  wy = 0;
  wx = 0;
  /** Palettes of the first Game Boy: for each of the four colours in a tile,
   *  two bits that say which shade it gets. */
  bgp = 0;
  obp0 = 0;
  obp1 = 0;

  saveState(w: StateWriter): void {
    w.bytes(this.vram);
    w.bytes(this.oam);
    for (const v of [this.lcdc, this.scy, this.scx, this.wy, this.wx, this.bgp, this.obp0, this.obp1]) w.u8(v);
    w.i32(this.dmaAddress);
    w.u8(this.oamLow);
    w.u8(this.oamHigh);
  }

  loadState(r: StateReader): void {
    r.bytes(this.vram);
    r.bytes(this.oam);
    this.lcdc = r.u8();
    this.scy = r.u8();
    this.scx = r.u8();
    this.wy = r.u8();
    this.wx = r.u8();
    this.bgp = r.u8();
    this.obp0 = r.u8();
    this.obp1 = r.u8();
    this.dmaAddress = r.i32();
    this.oamLow = r.u8();
    this.oamHigh = r.u8();
  }
}
