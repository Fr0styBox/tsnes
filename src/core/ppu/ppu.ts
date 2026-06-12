/**
 * The Picture Processing Unit (Ricoh 2C02, NTSC).
 *
 * The PPU is a fixed-function tile-and-sprite renderer that runs three
 * times faster than the CPU: for every CPU cycle it advances 3 "dots".
 * One dot = one pixel-ish unit of work in a rigid 341-dot x 262-scanline
 * frame grid:
 *
 *   scanlines 0-239   visible  — pixels come out, one per dot 1-256
 *   scanline  240     post     — idle
 *   scanlines 241-260 vblank   — CPU may touch VRAM; NMI fires at 241,1
 *   scanline  261     pre      — dress rehearsal: same fetches as a
 *                                visible line but no pixels; clears the
 *                                status flags at dot 1 and (on odd frames,
 *                                if rendering) skips its last dot.
 *
 * The CPU talks to it through eight registers at $2000-$2007 (mirrored to
 * $3FFF). The infamous part is the shared scroll/address logic — Loopy's
 * v/t/x/w registers (named for the emudev who reverse-engineered them):
 *
 *   v (15 bits) — "current VRAM address": yyy NN YYYYY XXXXX
 *                 fine-Y, nametable, coarse-Y, coarse-X. Doubles as the
 *                 $2007 access pointer AND the live scroll position.
 *   t (15 bits) — "temporary" address: the latched scroll the program set;
 *                 copied into v at defined dots.
 *   x (3 bits)  — fine X scroll (sub-tile pixel offset).
 *   w (1 bit)   — first/second-write toggle shared by $2005/$2006.
 *
 * This milestone (M1) implements the full register interface, VRAM/palette
 * access and exact frame timing — enough for CPU accuracy work. The pixel
 * pipeline (background shifters, sprite evaluation) arrives with M2.
 */

import type { Mapper } from "../cart/mapper";
import type { StateReader, StateWriter, Serializable } from "../serialize";

export const SCREEN_W = 256;
export const SCREEN_H = 240;

const DOTS_PER_LINE = 341;
const LINES_PER_FRAME = 262; // NTSC
const VBLANK_LINE = 241;
const PRERENDER_LINE = 261;

export class Ppu implements Serializable {
  // ---- timing -------------------------------------------------------------
  /** Dot within the scanline, 0-340. */
  dot = 0;
  /** Scanline 0-261. */
  scanline = 0;
  frame = 0;
  private oddFrame = false;

  // ---- CPU-visible registers ----------------------------------------------
  /** $2000 PPUCTRL bits (kept pre-split for speed & clarity). */
  private nmiEnable = false; // bit 7
  private sprite8x16 = false; // bit 5
  private bgPatternHi = false; // bit 4: BG pattern table at $1000
  private sprPatternHi = false; // bit 3: sprite pattern table at $1000 (8x8)
  private vramIncrement32 = false; // bit 2: $2007 steps by 32 (down a row)

  /** $2001 PPUMASK. */
  private grayscale = false;
  private showBgLeft = false;
  private showSprLeft = false;
  private showBg = false;
  private showSpr = false;
  private emphasis = 0; // bits 7-5 (BGR on NTSC)

  /** $2002 PPUSTATUS flags. */
  private vblankFlag = false;
  private sprite0Hit = false;
  private spriteOverflow = false;

  // ---- Loopy scroll/address state -----------------------------------------
  private v = 0;
  private t = 0;
  private x = 0;
  private w = false; // false = next $2005/$2006 write is the first

  /** $2007 read buffer: non-palette reads return the *previous* fetch. */
  private readBuffer = 0;

  // ---- memories the PPU owns ----------------------------------------------
  /** Object Attribute Memory: 64 sprites x 4 bytes. */
  readonly oam = new Uint8Array(256);
  private oamAddr = 0;
  /**
   * Palette RAM: 32 bytes at $3F00-$3F1F. Entries $10/$14/$18/$1C mirror
   * $00/$04/$08/$0C (the sprite "transparent" colors share the backdrop's
   * storage) — games write $3F10 expecting it to BE the backdrop.
   */
  private palette = new Uint8Array(32);

  /**
   * PPU I/O bus latch ("open bus"): the 8-bit data bus between CPU and PPU
   * retains the last value driven over it. Reads of write-only registers
   * return it; even $2002 only drives bits 7-5. Real capacitance decays in
   * ~600ms; we model per-register-read refresh and frame-based decay (M5).
   */
  private ioBus = 0;

  /** Output: one ABGR32 pixel per dot 1-256 of visible lines (from M2). */
  readonly framebuffer = new Uint32Array(SCREEN_W * SCREEN_H);

  /**
   * Set when a $2002 read lands one dot before VBL would set — hardware
   * never raises the flag (or NMI) that frame.
   */
  private suppressVbl = false;

  /** Wired by Nes: lets the $2002-read race retract a just-latched NMI. */
  cancelNmi: () => void = () => {};

  constructor(private mapper: Mapper) {}

  // ==========================================================================
  // Per-dot step — called 3x per CPU cycle by the Bus.
  // ==========================================================================

  step(): void {
    const line = this.scanline;
    const dot = this.dot;

    if (line === VBLANK_LINE && dot === 1) {
      // Vertical blank begins. The flag + (enabled) NMI edge happen here;
      // a $2002 read racing us at dot 0 suppresses both (suppressVbl).
      if (!this.suppressVbl) this.vblankFlag = true;
      this.suppressVbl = false;
    } else if (line === PRERENDER_LINE && dot === 1) {
      // Pre-render line clears everything for the new frame.
      this.vblankFlag = false;
      this.sprite0Hit = false;
      this.spriteOverflow = false;
    }

    // M2 will hook background/sprite pipeline work here for visible and
    // pre-render lines when rendering is enabled.

    // -- advance the dot clock --
    this.dot++;
    if (
      this.dot === 340 &&
      line === PRERENDER_LINE &&
      this.oddFrame &&
      this.renderingEnabled()
    ) {
      // Odd frames are one dot shorter when rendering: the pre-render
      // line jumps from dot 339 straight to (0,0). This keeps the picture
      // phase-aligned with the NTSC colorburst (and test ROMs check it).
      this.dot = 0;
      this.scanline = 0;
      this.frame++;
      this.oddFrame = !this.oddFrame;
      return;
    }
    if (this.dot === DOTS_PER_LINE) {
      this.dot = 0;
      this.scanline++;
      if (this.scanline === LINES_PER_FRAME) {
        this.scanline = 0;
        this.frame++;
        this.oddFrame = !this.oddFrame;
      }
    }
  }

  renderingEnabled(): boolean {
    return this.showBg || this.showSpr;
  }

  /** Level of the NMI output pin: VBL flag AND enable. CPU edge-detects. */
  nmiLine(): boolean {
    return this.vblankFlag && this.nmiEnable;
  }

  // ==========================================================================
  // Register interface ($2000-$2007, index = addr & 7)
  // ==========================================================================

  readRegister(reg: number): number {
    switch (reg) {
      case 2: {
        // PPUSTATUS. Reading has three side effects: clears the VBL flag,
        // resets the $2005/$2006 write toggle, and participates in the
        // notorious NMI race (see below).
        let flags =
          (this.vblankFlag ? 0x80 : 0) |
          (this.sprite0Hit ? 0x40 : 0) |
          (this.spriteOverflow ? 0x20 : 0);

        if (this.scanline === VBLANK_LINE) {
          if (this.dot === 0) {
            // Read one dot before VBL sets: hardware returns 0 and the
            // flag never sets this frame — no NMI either.
            this.suppressVbl = true;
          } else if (this.dot === 1 || this.dot === 2) {
            // Read at/just after the set: returns 1 but kills the NMI
            // (the CPU may have already latched the edge — retract it).
            flags |= 0x80;
            this.cancelNmi();
          }
        }

        this.vblankFlag = false;
        this.w = false;
        // Only bits 7-5 are driven; 4-0 ride the open bus.
        this.ioBus = (this.ioBus & 0x1f) | flags;
        return this.ioBus;
      }
      case 4: {
        // OAMDATA read: no increment. The attribute byte's unimplemented
        // bits (2-4) read back as 0.
        let v = this.oam[this.oamAddr];
        if ((this.oamAddr & 3) === 2) v &= 0xe3;
        this.ioBus = v;
        return v;
      }
      case 7: {
        // PPUDATA. VRAM is too slow for same-cycle reads, so the PPU
        // returns a buffered copy of the *previous* access and refills
        // the buffer — except palette RAM, which sits inside the PPU and
        // answers immediately (the buffer still loads the nametable byte
        // that shares the bus address, $xF00-$xFFF below the palettes).
        const addr = this.v & 0x3fff;
        let value: number;
        if (addr >= 0x3f00) {
          value = this.readPalette(addr) | (this.ioBus & 0xc0);
          this.readBuffer = this.busRead(addr & 0x2fff);
        } else {
          value = this.readBuffer;
          this.readBuffer = this.busRead(addr);
        }
        this.incrementV();
        this.ioBus = value;
        return value;
      }
      default:
        // Write-only registers: the CPU sees whatever the bus last held.
        return this.ioBus;
    }
  }

  writeRegister(reg: number, value: number): void {
    this.ioBus = value;
    switch (reg) {
      case 0: {
        // PPUCTRL. Bits 0-1 select the nametable — they land in t, the
        // scroll staging register, NOT directly in v.
        //
        // NMI note: enabling bit 7 while the VBL flag is already set
        // raises the NMI line immediately (and disabling near the flag
        // set suppresses it). No special code needed — the CPU samples
        // nmiLine() every cycle and edge-detects.
        this.nmiEnable = (value & 0x80) !== 0;
        this.sprite8x16 = (value & 0x20) !== 0;
        this.bgPatternHi = (value & 0x10) !== 0;
        this.sprPatternHi = (value & 0x08) !== 0;
        this.vramIncrement32 = (value & 0x04) !== 0;
        this.t = (this.t & ~0x0c00) | ((value & 3) << 10);
        break;
      }
      case 1:
        this.grayscale = (value & 0x01) !== 0;
        this.showBgLeft = (value & 0x02) !== 0;
        this.showSprLeft = (value & 0x04) !== 0;
        this.showBg = (value & 0x08) !== 0;
        this.showSpr = (value & 0x10) !== 0;
        this.emphasis = (value >> 5) & 7;
        break;
      case 3:
        this.oamAddr = value;
        break;
      case 4:
        // OAMDATA write. (Writes during rendering glitch OAMADDR on real
        // hardware; games don't do it, so we model the sane path.)
        this.oam[this.oamAddr] = value;
        this.oamAddr = (this.oamAddr + 1) & 0xff;
        break;
      case 5:
        // PPUSCROLL — two writes via the shared w toggle.
        if (!this.w) {
          // First: coarse X into t, fine X into x.
          this.t = (this.t & ~0x001f) | (value >> 3);
          this.x = value & 7;
        } else {
          // Second: fine Y (bits 12-14) and coarse Y (bits 5-9).
          this.t =
            (this.t & ~0x73e0) | ((value & 7) << 12) | ((value & 0xf8) << 2);
        }
        this.w = !this.w;
        break;
      case 6:
        // PPUADDR — high byte then low. High write clears bit 14 (the
        // address is 14 bits on the bus); low write copies t into v,
        // which is also why writing $2006 mid-frame moves the scroll.
        if (!this.w) {
          this.t = (this.t & 0x00ff) | ((value & 0x3f) << 8);
        } else {
          this.t = (this.t & 0x7f00) | value;
          this.v = this.t;
        }
        this.w = !this.w;
        break;
      case 7: {
        const addr = this.v & 0x3fff;
        if (addr >= 0x3f00) {
          this.writePalette(addr, value);
        } else {
          this.busWrite(addr, value);
        }
        this.incrementV();
        break;
      }
    }
  }

  /** $2007 access step: +1 (across a row) or +32 (down a column).
   *  During rendering this instead triggers the renderer's coarse-X and
   *  Y increments simultaneously — a glitch some games exploit (M2). */
  private incrementV(): void {
    this.v = (this.v + (this.vramIncrement32 ? 32 : 1)) & 0x7fff;
  }

  // ==========================================================================
  // PPU bus ($0000-$3EFF through the cart, palettes internal)
  // ==========================================================================

  private busRead(addr: number): number {
    // $3000-$3EFF mirrors $2000-$2EFF.
    return this.mapper.ppuRead(addr < 0x3000 ? addr : addr & 0x2fff);
  }

  private busWrite(addr: number, value: number): void {
    this.mapper.ppuWrite(addr < 0x3000 ? addr : addr & 0x2fff, value);
  }

  private readPalette(addr: number): number {
    let i = addr & 0x1f;
    if ((i & 0x13) === 0x10) i &= ~0x10; // $3F10/14/18/1C → $3F00/04/08/0C
    const v = this.palette[i];
    return this.grayscale ? v & 0x30 : v;
  }

  private writePalette(addr: number, value: number): void {
    let i = addr & 0x1f;
    if ((i & 0x13) === 0x10) i &= ~0x10;
    this.palette[i] = value & 0x3f;
  }

  // ==========================================================================
  // Savestate
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.u16(this.dot);
    w.u16(this.scanline);
    w.u32(this.frame);
    w.bool(this.oddFrame);
    w.u8(
      (this.nmiEnable ? 0x80 : 0) |
        (this.sprite8x16 ? 0x20 : 0) |
        (this.bgPatternHi ? 0x10 : 0) |
        (this.sprPatternHi ? 0x08 : 0) |
        (this.vramIncrement32 ? 0x04 : 0),
    );
    w.u8(
      (this.emphasis << 5) |
        (this.showSpr ? 0x10 : 0) |
        (this.showBg ? 0x08 : 0) |
        (this.showSprLeft ? 0x04 : 0) |
        (this.showBgLeft ? 0x02 : 0) |
        (this.grayscale ? 0x01 : 0),
    );
    w.u8(
      (this.vblankFlag ? 0x80 : 0) |
        (this.sprite0Hit ? 0x40 : 0) |
        (this.spriteOverflow ? 0x20 : 0),
    );
    w.u16(this.v);
    w.u16(this.t);
    w.u8(this.x);
    w.bool(this.w);
    w.u8(this.readBuffer);
    w.bytes(this.oam);
    w.u8(this.oamAddr);
    w.bytes(this.palette);
    w.u8(this.ioBus);
    w.bool(this.suppressVbl);
  }

  loadState(r: StateReader): void {
    this.dot = r.u16();
    this.scanline = r.u16();
    this.frame = r.u32();
    this.oddFrame = r.bool();
    const ctrl = r.u8();
    this.nmiEnable = (ctrl & 0x80) !== 0;
    this.sprite8x16 = (ctrl & 0x20) !== 0;
    this.bgPatternHi = (ctrl & 0x10) !== 0;
    this.sprPatternHi = (ctrl & 0x08) !== 0;
    this.vramIncrement32 = (ctrl & 0x04) !== 0;
    const mask = r.u8();
    this.emphasis = mask >> 5;
    this.showSpr = (mask & 0x10) !== 0;
    this.showBg = (mask & 0x08) !== 0;
    this.showSprLeft = (mask & 0x04) !== 0;
    this.showBgLeft = (mask & 0x02) !== 0;
    this.grayscale = (mask & 0x01) !== 0;
    const status = r.u8();
    this.vblankFlag = (status & 0x80) !== 0;
    this.sprite0Hit = (status & 0x40) !== 0;
    this.spriteOverflow = (status & 0x20) !== 0;
    this.v = r.u16();
    this.t = r.u16();
    this.x = r.u8();
    this.w = r.bool();
    this.readBuffer = r.u8();
    r.bytes(this.oam);
    this.oamAddr = r.u8();
    r.bytes(this.palette);
    this.ioBus = r.u8();
    this.suppressVbl = r.bool();
  }
}
