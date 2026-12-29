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

describe("SNES PPU layering & multiply", () => {
  let snes: Snes;
  const w = (addr: number, v: number) => snes.bus.write(addr, v);
  const r = (addr: number) => snes.bus.read(addr);

  function vramWrite(wordAddr: number, value: number): void {
    w(0x2115, 0x80);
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

  const pixel = (x: number, y: number) => snes.framebuffer[y * 256 + x];
  const isRed = (p: number) => (p & 0xff) > 200 && ((p >> 8) & 0xff) < 50;
  const isGreen = (p: number) => ((p >> 8) & 0xff) > 200 && (p & 0xff) < 50;

  /** A solid RED priority-3 sprite (tile 1, 8x8) at the top-left, and
   *  a solid GREEN tile for whichever BG the test enables. */
  function placeSprite(): void {
    for (let row = 0; row < 8; row++) {
      vramWrite(1 * 16 + row, 0x00ff); // OBJ tile 1: color 1 everywhere
      vramWrite(1 * 16 + 8 + row, 0x0000);
    }
    cgramWrite(129, RED); // sprite palette 0, color 1
    w(0x2102, 0x00);
    w(0x2103, 0x00);
    for (const b of [0, 0, 1, 0x30]) w(0x2104, b); // x=0 y=0 tile=1 prio=3
  }

  beforeEach(() => {
    snes = new Snes(buildRom());
  });

  it("$2134-6 multiply M7A by the LATEST $211C byte, not the stale latch", () => {
    // The canonical sequence: M7A written twice, M7B once. The shared
    // write-twice latch then holds M7A's high byte where M7B's low
    // byte would assemble — the multiplier must be the fresh byte.
    w(0x211b, 0x23);
    w(0x211b, 0x01); // M7A = $0123
    w(0x211c, 0x05); // multiplier = 5
    expect(r(0x2134)).toBe(0xaf); // $0123 * 5 = $0005AF
    expect(r(0x2135)).toBe(0x05);
    expect(r(0x2136)).toBe(0x00);

    w(0x211b, 0xd4);
    w(0x211b, 0xfe); // M7A = -300
    w(0x211c, 0xfb); // × -5
    expect(r(0x2134)).toBe(0xdc); // 1500 = $0005DC
    expect(r(0x2135)).toBe(0x05);
    expect(r(0x2136)).toBe(0x00);

    w(0x211c, 0x05); // -300 × 5 = -1500 = $FFFA24 (24-bit two's compl.)
    expect(r(0x2134)).toBe(0x24);
    expect(r(0x2135)).toBe(0xfa);
    expect(r(0x2136)).toBe(0xff);
  });

  it("mode 1 BG3-priority tiles render in front of priority-3 sprites", () => {
    // ALTTP's HUD: BG3 high-priority tiles + $2105 bit 3 must beat
    // every sprite, OBJ priority 3 included.
    w(0x2109, 0x00); // BG3 map at word 0
    w(0x210c, 0x01); // BG3 chr at word $1000
    for (let row = 0; row < 8; row++) {
      vramWrite(0x1000 + 1 * 8 + row, 0x00ff); // 2bpp tile 1: color 1
    }
    vramWrite(0x0000, 0x2001); // map (0,0): tile 1, priority bit
    cgramWrite(1, GREEN);
    placeSprite();
    w(0x212c, 0x14); // main: BG3 + OBJ
    w(0x2100, 0x0f);

    w(0x2105, 0x09); // mode 1 + BG3 priority
    snes.runFrame();
    expect(isGreen(pixel(2, 2))).toBe(true); // HUD over the sprite

    w(0x2105, 0x01); // bit off: BG3.1 drops below OBJ1
    snes.runFrame();
    expect(isRed(pixel(2, 2))).toBe(true); // sprite covers it again
  });

  it("priority-3 sprites cover BG1 high-priority tiles", () => {
    // Mode 1 order is OBJ3 > BG1h — a score tie that resolves the
    // wrong way puts every actor behind high-priority scenery.
    w(0x2105, 0x01);
    w(0x2107, 0x04); // BG1 map at word $0400
    w(0x210b, 0x01); // BG1 chr at word $1000
    for (let row = 0; row < 8; row++) {
      vramWrite(0x1000 + 2 * 16 + row, 0x00ff); // 4bpp tile 2: color 1
      vramWrite(0x1000 + 2 * 16 + 8 + row, 0x0000);
    }
    vramWrite(0x0400, 0x2002); // map (0,0): tile 2, priority bit
    cgramWrite(1, GREEN);
    placeSprite();
    w(0x212c, 0x11); // main: BG1 + OBJ
    w(0x2100, 0x0f);
    snes.runFrame();
    expect(isRed(pixel(2, 2))).toBe(true);
  });
});

/**
 * $2139/$213A return a word that was read AHEAD of time. The PPU refills
 * that buffer before it steps the address, so after setting an address the
 * first word arrives twice; games issue one dummy read (fullsnes "RDVRAML",
 * SNESdev wiki "VMDATALREAD").
 */
describe("SNES PPU VRAM read port", () => {
  let snes: Snes;
  const w = (addr: number, v: number) => snes.bus.write(addr, v);
  const r = (addr: number) => snes.bus.read(addr);
  const setAddress = (a: number) => {
    w(0x2116, a & 0xff);
    w(0x2117, a >> 8);
  };

  beforeEach(() => {
    snes = new Snes(buildRom());
    w(0x2100, 0x80); // forced blank: VRAM is accessible
    for (let i = 0; i < 0x200; i++) snes.ppu.vram[i] = 0x4000 + i;
  });

  it("repeats the first word, then goes on in order (increment on high)", () => {
    w(0x2115, 0x80);
    setAddress(0x10);
    const words = [0, 1, 2, 3].map(() => r(0x2139) | (r(0x213a) << 8));
    expect(words).toEqual([0x4010, 0x4010, 0x4011, 0x4012]);
  });

  it("does the same with increment on low, and with steps of 32", () => {
    w(0x2115, 0x01);
    setAddress(0x10);
    expect([0, 1, 2, 3].map(() => r(0x2139))).toEqual([0x10, 0x10, 0x30, 0x50]);
  });

  it("only refills on the read that steps the address", () => {
    w(0x2115, 0x80);
    setAddress(0x10);
    expect([r(0x2139), r(0x2139), r(0x213a), r(0x2139)]).toEqual([0x10, 0x10, 0x40, 0x10]);
    r(0x213a);
    expect(r(0x2139)).toBe(0x11);
  });

  it("is left alone by writes", () => {
    w(0x2115, 0x80);
    setAddress(0x10);
    w(0x2118, 0xcd);
    w(0x2119, 0xab);
    expect(snes.ppu.vram[0x10]).toBe(0xabcd);
    expect(r(0x2139) | (r(0x213a) << 8)).toBe(0x4010); // fetched before the write
    expect(r(0x2139) | (r(0x213a) << 8)).toBe(0x4011); // address was stepped by it
  });

  it("applies address translation, also when the address is set", () => {
    w(0x2115, 0x84); // 8-bit rotate: aaaaaaaaYYYxxxxx -> aaaaaaaaxxxxxYYY
    setAddress(0x21); // YYY=1, x=1 -> $09
    expect(r(0x2139)).toBe(0x09);
    r(0x213a);
    expect(r(0x2139)).toBe(0x09);
    r(0x213a);
    expect(r(0x2139)).toBe(0x11); // x=2
  });
});

/**
 * CGWSEL $2130 bits 4-7 — the color window's two jobs: force the main
 * screen black in a region (ALTTP's spotlight door-wipe: without it the
 * green overworld backdrop shows where hardware paints black), and gate
 * where color math may apply. The two fields' value orderings run in
 * OPPOSITE directions (force-black: 0=never..3=always; math-enable:
 * 0=always..3=never), so every arm is pinned here.
 */
describe("SNES PPU CGWSEL color window", () => {
  let snes: Snes;
  const w = (addr: number, v: number) => snes.bus.write(addr, v);

  function vramWrite(wordAddr: number, value: number): void {
    w(0x2115, 0x80);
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
  const pixel = (x: number, y: number) => snes.framebuffer[y * 256 + x];
  const rgb = (p: number) => [p & 0xff, (p >> 8) & 0xff, (p >> 16) & 0xff];
  const isRed = (p: number) => (p & 0xff) > 200 && ((p >> 8) & 0xff) < 50;
  const isGreen = (p: number) => ((p >> 8) & 0xff) > 200 && (p & 0xff) < 50;
  const isBlack = (p: number) => (p & 0xffffff) === 0;
  const isYellow = (p: number) => (p & 0xff) > 200 && ((p >> 8) & 0xff) > 200 && ((p >> 16) & 0xff) < 50;

  beforeEach(() => {
    snes = new Snes(buildRom());
    // Mode 1; BG1 solid-RED tiles across x 0..15 (map (0,0) and (1,0)).
    w(0x2105, 0x01);
    w(0x2107, 0x04); // BG1 map at word $0400
    w(0x210b, 0x21); // BG1 chr $1000, BG2 chr $2000
    for (let row = 0; row < 8; row++) {
      vramWrite(0x1000 + 2 * 16 + row, 0x00ff); // 4bpp tile 2: color 1 solid
      vramWrite(0x1000 + 2 * 16 + 8 + row, 0x0000);
    }
    vramWrite(0x0400, 0x0002);
    vramWrite(0x0401, 0x0002);
    cgramWrite(0, 0x0000); // black backdrop
    cgramWrite(1, RED);
    w(0x212c, 0x01); // main: BG1
    w(0x2100, 0x0f);
    // Color window W1 (not inverted) covering x in [0..3].
    w(0x2125, 0x20); // WOBJSEL high nibble: color window W1 enable
    w(0x2126, 0);    // WH0
    w(0x2127, 3);    // WH1
  });

  it("force-black 'always' blacks the whole main screen and back", () => {
    w(0x2130, 0xc0);
    snes.runFrame();
    expect(isBlack(pixel(2, 2)), String(rgb(pixel(2, 2)))).toBe(true);
    expect(isBlack(pixel(12, 2))).toBe(true);
    w(0x2130, 0x00);
    snes.runFrame();
    expect(isRed(pixel(2, 2))).toBe(true);
    expect(isRed(pixel(12, 2))).toBe(true);
  });

  it("force-black value 2 = inside the window (ALTTP's spotlight)", () => {
    w(0x2130, 0x80); // bits 7-6 = 2
    snes.runFrame();
    expect(isBlack(pixel(2, 2)), "inside must be black").toBe(true);
    expect(isRed(pixel(12, 2)), "outside must stay red").toBe(true);
  });

  it("force-black value 1 = outside the window", () => {
    w(0x2130, 0x40); // bits 7-6 = 1
    snes.runFrame();
    expect(isRed(pixel(2, 2)), "inside must stay red").toBe(true);
    expect(isBlack(pixel(12, 2)), "outside must be black").toBe(true);
  });

  describe("math-enable region (bits 5-4)", () => {
    beforeEach(() => {
      // Additive math on BG1 with a green fixed color: math ⇒ yellow.
      w(0x2131, 0x01); // add, BG1 participates
      w(0x2132, 0x40 | 0x1f); // COLDATA: green channel to max
    });

    it("value 0 = math everywhere (regression guard)", () => {
      w(0x2130, 0x00);
      snes.runFrame();
      expect(isYellow(pixel(2, 2))).toBe(true);
      expect(isYellow(pixel(12, 2))).toBe(true);
    });

    it("value 1 = math inside the window only", () => {
      w(0x2130, 0x10);
      snes.runFrame();
      expect(isYellow(pixel(2, 2))).toBe(true);
      expect(isRed(pixel(12, 2))).toBe(true);
    });

    it("value 2 = math outside the window only", () => {
      w(0x2130, 0x20);
      snes.runFrame();
      expect(isRed(pixel(2, 2))).toBe(true);
      expect(isYellow(pixel(12, 2))).toBe(true);
    });

    it("value 3 = math never", () => {
      w(0x2130, 0x30);
      snes.runFrame();
      expect(isRed(pixel(2, 2))).toBe(true);
      expect(isRed(pixel(12, 2))).toBe(true);
    });
  });

  it("force-black feeds black into the math minuend (black + sub = sub)", () => {
    // BG2 solid green on the SUB screen; force-black always + add-subscreen:
    // the forced-black main pixel still runs math ⇒ output green. This is
    // how hardware cross-dissolves to a layer through a black wipe.
    for (let row = 0; row < 8; row++) {
      vramWrite(0x2000 + 2 * 16 + row, 0x00ff); // BG2 tile 2: color 1 solid
      vramWrite(0x2000 + 2 * 16 + 8 + row, 0x0000);
    }
    w(0x2108, 0x08); // BG2 map at word $0800
    vramWrite(0x0800, 0x0402); // tile 2, palette 1 → cgram 17
    cgramWrite(17, GREEN);
    w(0x212d, 0x02); // sub screen: BG2
    w(0x2131, 0x01); // add, BG1 participates
    w(0x2130, 0xc2); // force-black always + operand = sub screen
    snes.runFrame();
    expect(isGreen(pixel(2, 2)), String(rgb(pixel(2, 2)))).toBe(true);
  });
});
