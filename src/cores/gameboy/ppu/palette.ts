/**
 * From the console's colours to the ones on a modern screen.
 *
 * Pixels are 32-bit numbers with red in the lowest byte, "ABGR", because
 * that is how a browser's canvas has them in memory.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

const abgr = (r: number, g: number, b: number): number => (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;

/**
 * The first Game Boy's liquid crystals can only block light, in four steps. The
 * colour came from what was behind them. From light to dark:
 */
export const SHADES = {
  /** The original, yellowish green in sunlight. */
  green: [abgr(0xd3, 0xe2, 0x9a), abgr(0x97, 0xb3, 0x58), abgr(0x4f, 0x75, 0x44), abgr(0x1f, 0x3a, 0x33)],
  /** The Game Boy Pocket, more or less. Also what the test ROMs' reference
   *  pictures use. */
  grey: [abgr(0xff, 0xff, 0xff), abgr(0xaa, 0xaa, 0xaa), abgr(0x55, 0x55, 0x55), abgr(0, 0, 0)],
} as const;

export type Shades = keyof typeof SHADES;

/**
 * The Game Boy Color's palettes: eight for the background, eight for sprites,
 * four colours each. (Sprites only use three; colour 0 is transparent.)
 *
 * They are in a memory of their own that the CPU can't address. There are two
 * registers for each half instead: one says where, the other one is the byte
 * at that place.
 *
 *   BCPS $FF68, OCPS $FF6A  bits 0-5: which byte; bit 7: move on after a write
 *   BCPD $FF69, OCPD $FF6B  the byte
 *
 * A colour has 15 bits in two bytes, the lower one first: five for red, then
 * green, then blue.
 */
export class ColorPalettes {
  /** Background first, then sprites. */
  private readonly bytes = new Uint8Array(128);
  /** The same colours ready for the screen. 0-31 background, 32-63 sprites. */
  readonly colors = new Uint32Array(64);
  private readonly select = new Uint8Array(2);

  constructor() {
    this.bytes.fill(0xff); // white, until the program says otherwise
    for (let i = 0; i < 64; i++) this.update(i);
  }

  /** `half`: 0 for the background, 1 for sprites. */
  readSelect(half: number): number {
    return this.select[half] | 0x40;
  }

  writeSelect(half: number, value: number): void {
    this.select[half] = value & 0xbf;
  }

  readData(half: number): number {
    return this.bytes[half * 64 + (this.select[half] & 0x3f)];
  }

  /**
   * While a line is being drawn, the PPU needs this memory itself and a write
   * is lost. The place moves on all the same (SameSuite:
   * ppu/blocking_bgpi_increase).
   */
  writeData(half: number, value: number, locked: boolean): void {
    const at = half * 64 + (this.select[half] & 0x3f);
    if (!locked) {
      this.bytes[at] = value;
      this.update(at >> 1);
    }
    if (this.select[half] & 0x80) this.select[half] = 0x80 | ((this.select[half] + 1) & 0x3f);
  }

  /** Set a colour directly, as the boot ROM does for old games. */
  set(index: number, color: number): void {
    this.bytes[index * 2] = color & 0xff;
    this.bytes[index * 2 + 1] = color >> 8;
    this.update(index);
  }

  private update(index: number): void {
    const color = this.bytes[index * 2] | (this.bytes[index * 2 + 1] << 8);
    // Five bits to eight. Repeating the upper three at the bottom makes 31
    // into exactly 255, and keeps the steps even.
    const widen = (v: number): number => (v << 3) | (v >> 2);
    this.colors[index] = abgr(widen(color & 31), widen((color >> 5) & 31), widen((color >> 10) & 31));
  }

  saveState(w: StateWriter): void {
    w.bytes(this.bytes);
    w.bytes(this.select);
  }

  loadState(r: StateReader): void {
    r.bytes(this.bytes);
    r.bytes(this.select);
    for (let i = 0; i < 64; i++) this.update(i);
  }
}
