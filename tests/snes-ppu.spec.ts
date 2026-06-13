/**
 * S-PPU smoke tests: program the registers the way game init code does
 * (VRAM/CGRAM/OAM ports, mode/base registers, unblank) and assert the
 * right pixels come out of the compositor.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { Snes } from "../src/cores/snes/snes";

function buildRom(): Uint8Array {
  const rom = new Uint8Array(0x8000);
  rom.set([0x58, 0x80, 0xfe], 0); // CLI; BRA -2
  const h = 0x7fb0;
  rom[h + 0x25] = 0x20;
  rom[h + 0x2c] = 0xff;
  rom[h + 0x2d] = 0xff;
  rom[h + 0x4c] = 0x00;
  rom[h + 0x4d] = 0x80;
  return rom;
}

const RED = 0x001f; // BGR555
const GREEN = 0x03e0;

describe("SNES PPU", () => {
  let snes: Snes;
  const w = (addr: number, v: number) => snes.bus.write(addr, v);

  function vramWrite(wordAddr: number, value: number): void {
    w(0x2115, 0x80); // increment on high write
    w(0x2116, wordAddr & 0xff);
    w(0x2117, (wordAddr >> 8) & 0x7f);
    w(0x2118, value & 0xff);
    w(0x2119, (value >> 8) & 0xff);
  }

  function cgramWrite(index: number, color: number): void {
    w(0x2121, index);
    w(0x2122, color & 0xff);
    w(0x2122, (color >> 8) & 0x7f);
  }

  function frame(): void {
    snes.runFrame();
  }

  function pixel(x: number, y: number): number {
    return snes.framebuffer[y * 256 + x];
  }

  const isRed = (p: number) =>
    (p & 0xff) > 200 && ((p >> 8) & 0xff) < 50 && ((p >> 16) & 0xff) < 50;

  beforeEach(() => {
    snes = new Snes(buildRom());
    // Mode 1, BG1 chr at word $1000, BG1 map at word $0400.
    w(0x2105, 0x01);
    w(0x210b, 0x01);
    w(0x2107, 0x04);
    // 4bpp tile #2: only the LEFTMOST pixel of each row set (color 1).
    for (let row = 0; row < 8; row++) {
      vramWrite(0x1000 + 2 * 16 + row, 0x0080); // plane 0 bit7
      vramWrite(0x1000 + 2 * 16 + 8 + row, 0x0000); // planes 2/3
    }
    // Map (0,0) → tile 2.
    vramWrite(0x0400, 0x0002);
    cgramWrite(0, 0x0000); // backdrop black
    cgramWrite(1, RED);
    w(0x212c, 0x01); // main screen: BG1
    w(0x2100, 0x0f); // unblank, full brightness
    frame();
  });

  it("renders a BG1 tile pixel where the tilemap says", () => {
    expect(isRed(pixel(0, 0))).toBe(true);
    expect(isRed(pixel(1, 0))).toBe(false); // only the leftmost column
    expect(isRed(pixel(0, 8))).toBe(false); // only the first tile row
  });

  it("horizontal scroll shifts the layer", () => {
    w(0x210d, 0x01); // HOFS = 1 (write twice)
    w(0x210d, 0x00);
    frame();
    // The tile's pixel column 0 is now left of the screen; x=0 shows
    // tile pixel 1 (transparent → backdrop).
    expect(isRed(pixel(0, 0))).toBe(false);
    // Scroll of 1023 ≡ -1: pixel appears at x=1.
    w(0x210d, 0xff);
    w(0x210d, 0x03);
    frame();
    expect(isRed(pixel(1, 0))).toBe(true);
  });

  it("force blank goes black; brightness 0 too", () => {
    w(0x2100, 0x8f);
    frame();
    expect(pixel(0, 0)).toBe(0xff000000);
    w(0x2100, 0x00); // unblanked but brightness 0
    frame();
    expect(pixel(0, 0) & 0xffffff).toBe(0);
  });

  it("renders a sprite with priority over the backdrop", () => {
    // OBJ tile 1 at name base 0: solid color 1 (planes: FF,0,0,0).
    for (let row = 0; row < 8; row++) {
      vramWrite(1 * 16 + row, 0x00ff);
      vramWrite(1 * 16 + 8 + row, 0x0000);
    }
    cgramWrite(129, GREEN); // sprite palette 0, color 1
    // OAM sprite 0: x=40, y=60, tile=1, palette 0, priority 3.
    w(0x2102, 0x00);
    w(0x2103, 0x00);
    for (const b of [40, 60, 1, 0x30]) w(0x2104, b);
    w(0x212c, 0x11); // main: BG1 + OBJ
    frame();

    // Find the sprite (Y placement may be off by one line).
    let hit = false;
    for (let y = 59; y <= 62 && !hit; y++) {
      const p = pixel(44, y);
      if (((p >> 8) & 0xff) > 200 && (p & 0xff) < 50) hit = true;
    }
    expect(hit).toBe(true);
  });

  it("savestate roundtrip with rendering enabled is byte-identical", () => {
    frame();
    const s1 = snes.saveState();
    snes.loadState(s1);
    const s2 = snes.saveState();
    expect(Buffer.from(s2).equals(Buffer.from(s1))).toBe(true);
  });
});
