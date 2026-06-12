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
 * == Scrolling: Loopy v/t/x/w ==
 *
 * The CPU talks through eight registers at $2000-$2007 (mirrored to
 * $3FFF). The infamous part is the shared scroll/address logic, named
 * for the emudev ("loopy") who reverse-engineered it:
 *
 *   v (15 bits) — current VRAM address: yyy NN YYYYY XXXXX
 *                 (fine-Y, nametable, coarse-Y, coarse-X). Doubles as
 *                 the $2007 pointer AND the live scroll position.
 *   t (15 bits) — "temporary": the scroll the program staged via
 *                 $2000/$2005/$2006; copied into v at defined dots
 *                 (horizontal bits at dot 257, vertical during the
 *                 pre-render line's dots 280-304).
 *   x (3 bits)  — fine X scroll, the sub-tile pixel offset.
 *   w (1 bit)   — first/second-write toggle shared by $2005/$2006.
 *
 * == Background pipeline ==
 *
 * Rendering is a bucket brigade. During dots 1-256 (and the 321-336
 * prefetch for the next line) the PPU repeats an 8-dot ritual per tile:
 * fetch nametable byte, attribute byte, pattern low plane, pattern high
 * plane — then feeds them into 16-bit shift registers that slide one bit
 * per dot. The pixel at any dot is just bit (15 - fineX) of the shifters,
 * which is how mid-tile horizontal scrolling costs nothing.
 *
 * == Sprites ==
 *
 * Each scanline the PPU evaluates all 64 OAM entries (dots 65-256) into
 * an 8-entry "secondary OAM", fetches those sprites' patterns during
 * dots 257-320, and renders them on the NEXT scanline. Finding a 9th
 * in-range sprite should set the overflow flag — and does — but a famous
 * silicon bug makes the scan continue *diagonally* through OAM (it
 * increments the byte index along with the sprite index), yielding both
 * false positives and false negatives that sprite_overflow tests (and a
 * few games) depend on. Sprite 0's opaque-pixel-over-opaque-background
 * collision sets the $2002 "hit" flag games use as a raster timer.
 *
 * Reference: https://www.nesdev.org/wiki/PPU_rendering and friends.
 */

import type { Mapper } from "../cart/mapper";
import type { StateReader, StateWriter, Serializable } from "../../shared/serialize";
import { PALETTE_ABGR } from "./palette";

export const SCREEN_W = 256;
export const SCREEN_H = 240;

const DOTS_PER_LINE = 341;
const LINES_PER_FRAME = 262; // NTSC
const VBLANK_LINE = 241;
const PRERENDER_LINE = 261;

/**
 * MMC3's IRQ counter clocks on pattern-address line A12 rising — but
 * only after it has been low a while (the cart filters glitch pulses).
 * In PPU dots: the gaps inside a single tile's fetches (4 dots) must NOT
 * retrigger; the scanline-scale gaps (dozens of dots) must.
 */
const A12_FILTER_DOTS = 10;

/** Bit-reversal table for horizontally flipped sprite patterns. */
const REVERSE = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let v = i;
    v = ((v & 0xf0) >> 4) | ((v & 0x0f) << 4);
    v = ((v & 0xcc) >> 2) | ((v & 0x33) << 2);
    v = ((v & 0xaa) >> 1) | ((v & 0x55) << 1);
    t[i] = v;
  }
  return t;
})();

export class Ppu implements Serializable {
  // ---- timing -------------------------------------------------------------
  /** Dot within the scanline, 0-340. */
  dot = 0;
  /** Scanline 0-261. */
  scanline = 0;
  frame = 0;
  private oddFrame = false;
  /** Free-running dot counter (A12 filter timestamps). */
  private dotClock = 0;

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

  // ---- background pipeline -------------------------------------------------
  private ntByte = 0;
  private atBits = 0; // 2 attribute bits latched for the tile in flight
  private ptLowByte = 0;
  private ptHighByte = 0;
  private bgShiftLo = 0; // 16-bit pattern shifters
  private bgShiftHi = 0;
  private atShiftLo = 0; // 8-bit attribute shifters + refill latches
  private atShiftHi = 0;
  private atLatchLo = 0;
  private atLatchHi = 0;

  // ---- sprite pipeline -------------------------------------------------------
  /** Object Attribute Memory: 64 sprites x 4 bytes (Y, tile, attr, X). */
  readonly oam = new Uint8Array(256);
  private oamAddr = 0;
  /** The 8-sprite staging buffer refilled by evaluation every line. */
  private secondaryOam = new Uint8Array(32);

  // Evaluation state machine (dots 65-256).
  private evalTmp = 0; // byte latched on odd dots
  private evalSecIdx = 0; // write cursor into secondary OAM (bytes)
  private evalCopy = 0; // remaining bytes 1-3 of an in-range sprite
  private evalDone = false;
  private evalFull = false; // 8 sprites found → overflow scan mode
  private evalOverflowCopy = 0; // bogus trailing reads after the flag sets
  private evalSprite0Next = false; // secondary slot 0 holds OAM sprite #0

  // Display units for the CURRENT line (loaded during prev line 257-320).
  private sprPatLo = new Uint8Array(8);
  private sprPatHi = new Uint8Array(8);
  private sprAttr = new Uint8Array(8);
  private sprX = new Int32Array(8);
  private sprCountLine = 0;
  private sprite0InLine = false;
  // ...and the handoff values latched at dot 257.
  private spriteCountNext = 0;
  private sprite0Next = false;

  /**
   * Palette RAM: 32 bytes at $3F00-$3F1F. Entries $10/$14/$18/$1C mirror
   * $00/$04/$08/$0C (the sprite "transparent" colors share the backdrop's
   * storage) — games write $3F10 expecting it to BE the backdrop.
   * Initialized to the values a real 2C02 powers up with (blargg's
   * power_up_palette test reads them back).
   */
  // prettier-ignore
  private paletteRam = new Uint8Array([
    0x09, 0x01, 0x00, 0x01, 0x00, 0x02, 0x02, 0x0d,
    0x08, 0x10, 0x08, 0x24, 0x00, 0x00, 0x04, 0x2c,
    0x09, 0x01, 0x34, 0x03, 0x00, 0x04, 0x00, 0x14,
    0x08, 0x3a, 0x00, 0x02, 0x00, 0x20, 0x2c, 0x08,
  ]);

  /**
   * PPU I/O bus latch ("open bus"): the 8-bit data bus between CPU and
   * PPU retains the last value driven over it — reads of write-only
   * registers return it, and even $2002 only drives bits 7-5. The
   * charge leaks away in roughly 600 ms, bit by bit: a bit only stays
   * fresh if something drives it again. We keep a per-bit timestamp (in
   * dots) and zero stale bits on read; ppu_open_bus measures both the
   * refresh patterns and the decay-to-zero.
   */
  private ioBus = 0;
  private ioBusStamp = new Float64Array(8);

  /** ~600 ms of PPU dots. */
  private static readonly IO_DECAY_DOTS = 0.6 * 5369318;

  /** Drive the masked bits of the I/O bus with fresh charge. */
  private ioBusDrive(mask: number, value: number): void {
    this.ioBus = (this.ioBus & ~mask) | (value & mask);
    for (let b = 0; b < 8; b++) {
      if (mask & (1 << b)) this.ioBusStamp[b] = this.dotClock;
    }
  }

  /** Read the latch, decaying bits nothing has driven lately. */
  private ioBusRead(): number {
    let v = this.ioBus;
    for (let b = 0; b < 8; b++) {
      if (this.dotClock - this.ioBusStamp[b] > Ppu.IO_DECAY_DOTS) {
        v &= ~(1 << b);
      }
    }
    this.ioBus = v;
    return v;
  }

  // ---- A12 watcher (MMC3 IRQ clocking) ---------------------------------------
  private prevA12 = 0;
  private a12FellAt = 0;

  /** Output: one ABGR32 pixel per dot 1-256 of visible lines. */
  readonly framebuffer = new Uint32Array(SCREEN_W * SCREEN_H);

  /**
   * Set when a $2002 read lands one dot before VBL would set — hardware
   * never raises the flag (or NMI) that frame.
   */
  private suppressVbl = false;

  /**
   * The odd-frame dot skip is decided slightly before the line ends:
   * $2001 writes take a few dots to affect rendering, so a BG enable
   * landing in the last dots of the pre-render line misses the skip.
   * Latched while processing dot 337 (tuned to 10-even_odd_timing).
   */
  private skipDotArmed = false;

  /** Wired by Nes: lets the $2002-read race retract a just-latched NMI. */
  cancelNmi: () => void = () => {};

  constructor(private mapper: Mapper) {}

  // ==========================================================================
  // Per-dot step — called 3x per CPU cycle by the Bus. THE hot loop.
  // ==========================================================================

  step(): void {
    const line = this.scanline;
    const dot = this.dot;
    this.dotClock++;

    if (line < 240) {
      if (this.renderingEnabled()) {
        this.renderDot(line, dot);
      } else if (dot >= 1 && dot <= 256) {
        // Forced blank: the screen shows the backdrop — or, if v happens
        // to point into palette space, THAT color (the "background
        // palette hack" games use to draw raw colors).
        this.framebuffer[line * SCREEN_W + (dot - 1)] = this.blankPixel();
      }
    } else if (line === VBLANK_LINE && dot === 1) {
      // Vertical blank begins. The flag + (enabled) NMI edge happen here;
      // a $2002 read racing us at dot 0 suppresses both (suppressVbl).
      if (!this.suppressVbl) this.vblankFlag = true;
      this.suppressVbl = false;
    } else if (line === PRERENDER_LINE) {
      if (dot === 1) {
        // Pre-render line clears everything for the new frame.
        this.vblankFlag = false;
        this.sprite0Hit = false;
        this.spriteOverflow = false;
      }
      if (this.renderingEnabled()) {
        this.renderDot(line, dot); // fetch pipeline only; no pixels
        if (dot >= 280 && dot <= 304) {
          // Copy vertical scroll bits t→v, over and over (idempotent).
          this.v = (this.v & ~0x7be0) | (this.t & 0x7be0);
        }
      }
    }

    if (line === PRERENDER_LINE && dot === 337) {
      this.skipDotArmed = this.oddFrame && this.renderingEnabled();
    }

    // -- advance the dot clock --
    this.dot++;
    if (this.dot === 340 && line === PRERENDER_LINE && this.skipDotArmed) {
      // Odd frames are one dot shorter when rendering: the pre-render
      // line jumps from dot 339 straight to (0,0), keeping the picture
      // phase-aligned with the NTSC colorburst. Test ROMs check this.
      this.skipDotArmed = false;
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

  /** All per-dot work for a rendering-enabled visible/pre-render line. */
  private renderDot(line: number, dot: number): void {
    const visible = line < 240;
    const inFetchRegion = (dot >= 1 && dot <= 256) || (dot >= 321 && dot <= 336);

    // ---- pixel output (visible lines only) ----
    if (visible && dot >= 1 && dot <= 256) {
      this.emitPixel(line, dot - 1);
    }

    // ---- background fetch pipeline ----
    if (inFetchRegion) {
      // Shift AFTER the pixel was sampled.
      this.bgShiftLo = (this.bgShiftLo << 1) & 0xffff;
      this.bgShiftHi = (this.bgShiftHi << 1) & 0xffff;
      this.atShiftLo = ((this.atShiftLo << 1) | this.atLatchLo) & 0xff;
      this.atShiftHi = ((this.atShiftHi << 1) | this.atLatchHi) & 0xff;

      switch (dot & 7) {
        case 1:
          this.ntByte = this.fetch(0x2000 | (this.v & 0x0fff));
          break;
        case 3: {
          // Attribute byte: one byte covers a 32x32px area; pick the
          // 2-bit quadrant for the tile v points at.
          const at = this.fetch(
            0x23c0 |
              (this.v & 0x0c00) |
              ((this.v >> 4) & 0x38) |
              ((this.v >> 2) & 0x07),
          );
          const quad = ((this.v >> 4) & 4) | (this.v & 2);
          this.atBits = (at >> quad) & 3;
          break;
        }
        // Pattern reads happen here on the dot the ADDRESS first hits
        // the bus (the tail of the previous fetch slot) — one dot ahead
        // of the documented 2-dot data windows (5-6 and 7-8). The data
        // is identical; what moves is the A12 edge MMC3 listens to, and
        // blargg's 4-scanline_timing measures it to the cycle for both
        // $2000=$08 and $2000=$10 configurations.
        case 4:
          this.ptLowByte = this.fetch(this.bgPatternAddr());
          break;
        case 6:
          this.ptHighByte = this.fetch(this.bgPatternAddr() + 8);
          break;
        case 0:
          // Tile boundary: reload shifter low halves & step coarse X.
          this.bgShiftLo = (this.bgShiftLo & 0xff00) | this.ptLowByte;
          this.bgShiftHi = (this.bgShiftHi & 0xff00) | this.ptHighByte;
          this.atLatchLo = this.atBits & 1;
          this.atLatchHi = (this.atBits >> 1) & 1;
          this.incCoarseX();
          if (dot === 256) this.incY();
          break;
      }
    } else if (dot === 337 || dot === 339) {
      // Two throwaway nametable fetches close the line. (MMC3 hears
      // these on its A12 watcher; some carts count on the rhythm.)
      this.fetch(0x2000 | (this.v & 0x0fff));
    }

    if (dot === 257) {
      // Copy horizontal scroll bits t→v for the next line's fetches.
      this.v = (this.v & ~0x041f) | (this.t & 0x041f);
    }

    // ---- sprite pipeline ----
    if (visible) {
      if (dot === 1) {
        // Dots 1-64 clear secondary OAM to $FF. We do it in one go; the
        // observable side (reading $2004 returns $FF) is handled in
        // oamDataRead().
        this.secondaryOam.fill(0xff);
        this.evalSecIdx = 0;
        this.evalCopy = 0;
        this.evalDone = false;
        this.evalFull = false;
        this.evalOverflowCopy = 0;
        this.evalSprite0Next = false;
      } else if (dot >= 65 && dot <= 256) {
        this.evaluateSpritesDot(line, dot);
      }
    }
    if (dot >= 257 && dot <= 320) {
      // OAMADDR is forced to 0 throughout sprite fetches — this is why
      // games must write $2003 before $4014, and why mid-frame OAMADDR
      // trickery glitches.
      this.oamAddr = 0;
      if (dot === 257) {
        // Hand evaluation results to the fetch/display stage. The
        // pre-render line runs the fetches (the bus traffic matters for
        // MMC3) but evaluation never ran, so it hands line 0 an EMPTY
        // sprite set — this is why the first scanline never shows
        // sprites on real hardware, and why a stale ghost from line
        // 239 must not produce a sprite-0 hit (screen_bottom test #4).
        this.sprCountLine = visible ? this.spriteCountNext : 0;
        this.sprite0InLine = visible ? this.sprite0Next : false;
      }
      this.spriteFetchDot(line, dot);
    }
    if (visible && dot === 256) {
      // Evaluation finished: hand the results to the fetch stage.
      this.spriteCountNext = this.evalSecIdx >> 2;
      this.sprite0Next = this.evalSprite0Next;
    }
  }

  // ==========================================================================
  // Pixel composition
  // ==========================================================================

  private emitPixel(line: number, x: number): void {
    // Background pixel from the shifters (bit 15-fineX after shifts).
    let bgPix = 0;
    let bgPal = 0;
    if (this.showBg && (x >= 8 || this.showBgLeft)) {
      const shift = 15 - this.x;
      bgPix =
        ((this.bgShiftLo >> shift) & 1) | (((this.bgShiftHi >> shift) & 1) << 1);
      if (bgPix !== 0) {
        const aShift = 7 - this.x;
        bgPal =
          ((this.atShiftLo >> aShift) & 1) |
          (((this.atShiftHi >> aShift) & 1) << 1);
      }
    }

    // First opaque sprite pixel wins (units are in OAM priority order).
    let sprPix = 0;
    let sprPal = 0;
    let sprBehind = false;
    let sprZero = false;
    if (this.showSpr && (x >= 8 || this.showSprLeft)) {
      for (let u = 0; u < this.sprCountLine; u++) {
        const off = x - this.sprX[u];
        if (off < 0 || off > 7) continue;
        const p =
          ((this.sprPatLo[u] >> (7 - off)) & 1) |
          (((this.sprPatHi[u] >> (7 - off)) & 1) << 1);
        if (p === 0) continue;
        sprPix = p;
        sprPal = this.sprAttr[u] & 3;
        sprBehind = (this.sprAttr[u] & 0x20) !== 0;
        sprZero = u === 0 && this.sprite0InLine;
        break;
      }
    }

    // Sprite 0 hit: opaque sprite-0 pixel over opaque background. Never
    // at x=255 (pipeline quirk), never in a left-clipped column, and it
    // latches once per frame.
    if (sprZero && sprPix !== 0 && bgPix !== 0 && x !== 255) {
      this.sprite0Hit = true;
    }

    let palAddr: number;
    if (bgPix === 0 && sprPix === 0) palAddr = 0;
    else if (bgPix === 0) palAddr = 0x10 | (sprPal << 2) | sprPix;
    else if (sprPix === 0) palAddr = (bgPal << 2) | bgPix;
    else if (sprBehind) palAddr = (bgPal << 2) | bgPix;
    else palAddr = 0x10 | (sprPal << 2) | sprPix;

    const color = this.paletteRam[palAddr] & (this.grayscale ? 0x30 : 0x3f);
    this.framebuffer[line * SCREEN_W + x] =
      PALETTE_ABGR[(this.emphasis << 6) | color];
  }

  private blankPixel(): number {
    // Background palette hack: with rendering off and v parked in
    // $3F00-$3FFF, the backdrop shows the color v points at.
    const addr = this.v & 0x3fff;
    let idx = 0;
    if (addr >= 0x3f00) {
      idx = addr & 0x1f;
      if ((idx & 0x13) === 0x10) idx &= ~0x10;
    }
    const color = this.paletteRam[idx] & (this.grayscale ? 0x30 : 0x3f);
    return PALETTE_ABGR[(this.emphasis << 6) | color];
  }

  // ==========================================================================
  // Sprite evaluation (dots 65-256) — the state machine, bug included.
  // ==========================================================================

  private spriteHeight(): number {
    return this.sprite8x16 ? 16 : 8;
  }

  private evaluateSpritesDot(line: number, dot: number): void {
    if ((dot & 1) === 1) {
      // Odd dots read from primary OAM at the current address.
      this.evalTmp = this.oam[this.oamAddr];
      return;
    }
    if (this.evalDone) return;

    if (this.evalCopy > 0) {
      // Copying bytes 1-3 of a sprite that matched.
      this.secondaryOam[this.evalSecIdx++] = this.evalTmp;
      this.evalCopy--;
      this.oamAddr = (this.oamAddr + 1) & 0xff;
      if (this.evalCopy === 0) {
        if (this.oamAddr === 0) this.evalDone = true; // wrapped all of OAM
        if (this.evalSecIdx >= 32) this.evalFull = true;
      }
      return;
    }

    if (this.evalOverflowCopy > 0) {
      // The bogus reads after the overflow flag set; addresses advance
      // byte-by-byte, nothing is stored.
      this.evalOverflowCopy--;
      this.oamAddr = (this.oamAddr + 1) & 0xff;
      if (this.evalOverflowCopy === 0) this.evalDone = true;
      return;
    }

    const inRange = line - this.evalTmp >= 0 && line - this.evalTmp < this.spriteHeight();

    if (!this.evalFull) {
      // Examining a Y byte with room left in secondary OAM. Y is copied
      // unconditionally; the rest follows only if it's in range.
      this.secondaryOam[this.evalSecIdx] = this.evalTmp;
      if (inRange) {
        if (this.oamAddr === 0) this.evalSprite0Next = true;
        this.evalSecIdx++;
        this.evalCopy = 3;
        this.oamAddr = (this.oamAddr + 1) & 0xff;
      } else {
        // Skip to the next sprite's Y byte.
        this.oamAddr = (this.oamAddr + 4) & 0xff;
        if (this.oamAddr === 0) this.evalDone = true;
      }
    } else {
      // Secondary OAM is full — the overflow scan. A correct chip would
      // step sprite-by-sprite testing Y bytes; the real one increments
      // the byte index TOO when a test fails, walking OAM diagonally and
      // testing tile/attr/X bytes as if they were Y coordinates.
      if (inRange) {
        this.spriteOverflow = true;
        this.evalOverflowCopy = 3;
        this.oamAddr = (this.oamAddr + 1) & 0xff;
      } else {
        const lowBits = (this.oamAddr + 1) & 3; // the bug: m++
        const next = ((this.oamAddr + 4) & 0xfc) | lowBits; // and n++
        if ((next & 0xfc) === 0) this.evalDone = true; // n wrapped: stop
        this.oamAddr = next;
      }
    }
  }

  // ==========================================================================
  // Sprite pattern fetches (dots 257-320: 8 units x 8 dots)
  // ==========================================================================

  private spriteFetchDot(line: number, dot: number): void {
    const idx = dot - 257;
    const unit = idx >> 3;
    const phase = idx & 7;

    switch (phase) {
      case 0:
      case 2:
        // Garbage nametable fetches (the bus does them; MMC3 listens).
        this.fetch(0x2000 | (this.v & 0x0fff));
        break;
      // The pattern ADDRESS hits the bus at the tail of the garbage AT
      // fetch — one dot before the data transfer — which is where the
      // MMC3's A12 watcher sees it. First unit's low fetch lands on dot
      // 260, the classic "MMC3 clocks at 260" constant; blargg's
      // 4-scanline_timing brackets it to the cycle.
      case 3:
        this.sprPatLo[unit] = this.fetchSpritePattern(line, unit, 0);
        // Latch attributes & X while the fetches grind on.
        this.sprAttr[unit] = this.secondaryOam[unit * 4 + 2];
        this.sprX[unit] = this.secondaryOam[unit * 4 + 3];
        break;
      case 5:
        this.sprPatHi[unit] = this.fetchSpritePattern(line, unit, 8);
        break;
    }
  }

  /**
   * Pattern address for a sprite row, honoring size/flips. Note the
   * read ALWAYS happens — even for empty units, which fetch tile $FF —
   * because MMC3's IRQ counter is driven by these address transitions.
   */
  private fetchSpritePattern(line: number, unit: number, plane: number): number {
    const y = this.secondaryOam[unit * 4];
    const tile = this.secondaryOam[unit * 4 + 1];
    const attr = this.secondaryOam[unit * 4 + 2];
    const h = this.spriteHeight();

    let row = (line - y) & (h - 1); // garbage for empty units; harmless
    if ((attr & 0x80) !== 0) row = h - 1 - row; // vertical flip

    let addr: number;
    if (this.sprite8x16) {
      // 8x16: bit 0 of the tile index selects the pattern table; the
      // index proper is the even pair, bottom half = index+1.
      let tileIdx = tile & 0xfe;
      if (row >= 8) {
        tileIdx++;
        row -= 8;
      }
      addr = ((tile & 1) << 12) | (tileIdx << 4) | row;
    } else {
      addr = (this.sprPatternHi ? 0x1000 : 0) | (tile << 4) | row;
    }

    let pat = this.fetch(addr + plane);
    if (unit >= this.sprCountLine) return 0; // empty unit: transparent
    if ((attr & 0x40) !== 0) pat = REVERSE[pat]; // horizontal flip
    return pat;
  }

  private bgPatternAddr(): number {
    return (
      (this.bgPatternHi ? 0x1000 : 0) | (this.ntByte << 4) | ((this.v >> 12) & 7)
    );
  }

  // ==========================================================================
  // Loopy increments
  // ==========================================================================

  /** Step coarse X, wrapping into the neighboring nametable. */
  private incCoarseX(): void {
    if ((this.v & 0x001f) === 31) {
      this.v = (this.v & ~0x001f) ^ 0x0400; // wrap + flip horizontal NT
    } else {
      this.v++;
    }
  }

  /**
   * Step fine Y, carrying into coarse Y. Row 29 is the last real tile
   * row (30 rows x 8 = 240 lines); wrapping there flips the vertical
   * nametable. Rows 30/31 (the attribute area, reachable by writing v
   * directly) wrap WITHOUT the flip — exactly like hardware.
   */
  private incY(): void {
    if ((this.v & 0x7000) !== 0x7000) {
      this.v += 0x1000;
    } else {
      this.v &= ~0x7000;
      let y = (this.v >> 5) & 0x1f;
      if (y === 29) {
        y = 0;
        this.v ^= 0x0800;
      } else if (y === 31) {
        y = 0;
      } else {
        y++;
      }
      this.v = (this.v & ~0x03e0) | (y << 5);
    }
  }

  /** Soft reset (RESET button): control/mask/scroll latches clear, but
   *  VRAM, OAM, palettes and even v survive — warm-boot screens rely
   *  on leftover video memory. */
  reset(): void {
    this.nmiEnable = false;
    this.sprite8x16 = false;
    this.bgPatternHi = false;
    this.sprPatternHi = false;
    this.vramIncrement32 = false;
    this.grayscale = false;
    this.showBgLeft = false;
    this.showSprLeft = false;
    this.showBg = false;
    this.showSpr = false;
    this.emphasis = 0;
    this.w = false;
    this.t = 0;
    this.x = 0;
    this.readBuffer = 0;
    this.oddFrame = false;
    this.dot = 0;
    this.scanline = 0;
  }

  renderingEnabled(): boolean {
    return this.showBg || this.showSpr;
  }

  /**
   * Level of the NMI output pin: VBL flag AND enable; the CPU edge-
   * detects it every cycle.
   *
   * Timing subtlety: the pin tracks the flag *one dot ahead* of what a
   * $2002 read returns. `this.dot` is the next dot to be processed, so
   * when it reads 1 on line 241 the set is imminent — and on real
   * hardware the NMI line has already moved by the time the CPU's
   * end-of-cycle interrupt poll looks at it. Modeling the pin as
   * "imminent flag state" reproduces blargg's measured NMI timing
   * (05/07/08 of ppu_vbl_nmi) without disturbing read timing.
   */
  nmiLine(): boolean {
    if (!this.nmiEnable) return false;
    if (this.vblankFlag) {
      // The pre-render clear is one dot away: the pin already dropped.
      return !(this.scanline === PRERENDER_LINE && this.dot === 1);
    }
    // The VBL set is one dot away: the pin already rose (unless a
    // racing $2002 read suppressed this frame's flag).
    return (
      this.scanline === VBLANK_LINE && this.dot === 1 && !this.suppressVbl
    );
  }

  // ==========================================================================
  // PPU bus with A12 watching
  // ==========================================================================

  /** All rendering-path reads funnel through here so the cart can watch
   *  address line A12 (MMC3's scanline counter). */
  private fetch(addr: number): number {
    this.watchA12(addr);
    return this.busRead(addr);
  }

  private watchA12(addr: number): void {
    const a12 = (addr >> 12) & 1;
    if (a12 === 1 && this.prevA12 === 0) {
      if (this.dotClock - this.a12FellAt >= A12_FILTER_DOTS) {
        this.mapper.notifyA12Rise();
      }
    } else if (a12 === 0 && this.prevA12 === 1) {
      this.a12FellAt = this.dotClock;
    }
    this.prevA12 = a12;
  }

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
    const vRaw = this.paletteRam[i];
    return this.grayscale ? vRaw & 0x30 : vRaw;
  }

  private writePalette(addr: number, value: number): void {
    let i = addr & 0x1f;
    if ((i & 0x13) === 0x10) i &= ~0x10;
    this.paletteRam[i] = value & 0x3f;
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

        if (this.scanline === PRERENDER_LINE && this.dot === 1) {
          // Reading on the exact clear dot already sees the flag down
          // (the clear lands in this cycle's final PPU tick).
          flags &= 0x7f;
        }

        if (this.scanline === VBLANK_LINE) {
          // `this.dot` is the next dot to be processed; the flag-setting
          // dot 1 runs in the post-access PPU tick when this.dot === 1.
          if (this.dot === 0) {
            // Read one dot before VBL sets: hardware returns 0 and the
            // flag never sets this frame — no NMI either.
            this.suppressVbl = true;
          } else if (this.dot === 1) {
            // Read on the exact set dot: returns 1, but the flag is
            // dead on arrival — suppress the imminent set and any NMI.
            flags |= 0x80;
            this.suppressVbl = true;
            this.cancelNmi();
          } else if (this.dot === 2) {
            // One dot after the set: reads 1 (normal clear below kills
            // it) and still suppresses the NMI the CPU just latched.
            this.cancelNmi();
          }
        }

        this.vblankFlag = false;
        this.w = false;
        // Only bits 7-5 are driven; 4-0 ride the (decaying) open bus.
        this.ioBusDrive(0xe0, flags);
        return flags | (this.ioBusRead() & 0x1f);
      }
      case 4: {
        const v = this.oamDataRead();
        this.ioBusDrive(0xff, v);
        return v;
      }
      case 7: {
        // PPUDATA. VRAM is too slow for same-cycle reads, so the PPU
        // returns a buffered copy of the *previous* access and refills
        // the buffer — except palette RAM, which sits inside the PPU and
        // answers immediately (the buffer still loads the nametable byte
        // that shares the bus address, the $2Fxx "underneath").
        const addr = this.v & 0x3fff;
        this.watchA12(addr);
        let value: number;
        if (addr >= 0x3f00) {
          // Palette entries are 6 bits: only 5-0 are driven, 7-6 float.
          value = this.readPalette(addr) | (this.ioBusRead() & 0xc0);
          this.readBuffer = this.busRead(addr & 0x2fff);
          this.ioBusDrive(0x3f, value);
        } else {
          value = this.readBuffer;
          this.readBuffer = this.busRead(addr);
          this.ioBusDrive(0xff, value);
        }
        this.incrementV();
        // After the access the idle PPU address bus follows the NEW v —
        // the increment itself can be the A12 rise (mmc3 3-A12_clocking
        // checks "$0FFF +1 → $1000" clocks the counter).
        this.watchA12(this.v & 0x3fff);
        return value;
      }
      default:
        // Write-only registers: the CPU sees whatever charge remains.
        return this.ioBusRead();
    }
  }

  private oamDataRead(): number {
    if (this.renderingEnabled() && (this.scanline < 240 || this.scanline === PRERENDER_LINE)) {
      const dot = this.dot;
      // While secondary OAM is being cleared, reads see the $FF being
      // written; during evaluation they see the byte in flight.
      if (dot >= 1 && dot <= 64) return 0xff;
      if (dot >= 65 && dot <= 256) return this.evalTmp;
      if (dot >= 257 && dot <= 320) {
        const idx = dot - 257;
        const byte = (idx & 7) < 4 ? idx & 7 : 3;
        return this.secondaryOam[(idx >> 3) * 4 + byte];
      }
    }
    let v = this.oam[this.oamAddr];
    // The attribute byte's unimplemented bits (2-4) read back as 0.
    if ((this.oamAddr & 3) === 2) v &= 0xe3;
    return v;
  }

  writeRegister(reg: number, value: number): void {
    this.ioBusDrive(0xff, value);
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
        // hardware; games don't rely on it, so we model the sane path.)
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
          this.watchA12(this.v & 0x3fff); // the new address hits the bus
        }
        this.w = !this.w;
        break;
      case 7: {
        const addr = this.v & 0x3fff;
        this.watchA12(addr);
        if (addr >= 0x3f00) {
          this.writePalette(addr, value);
        } else {
          this.busWrite(addr, value);
        }
        this.incrementV();
        this.watchA12(this.v & 0x3fff); // bus follows the incremented v
        break;
      }
    }
  }

  /**
   * $2007 access step: +1 (across) or +32 (down). With rendering active
   * this instead triggers BOTH loopy increments at once — a hardware
   * glitch (the access rides the rendering address logic) that a few
   * games exploit for raster effects.
   */
  private incrementV(): void {
    if (
      this.renderingEnabled() &&
      (this.scanline < 240 || this.scanline === PRERENDER_LINE)
    ) {
      this.incCoarseX();
      this.incY();
    } else {
      this.v = (this.v + (this.vramIncrement32 ? 32 : 1)) & 0x7fff;
    }
  }

  // ==========================================================================
  // Savestate
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.u16(this.dot);
    w.u16(this.scanline);
    w.u32(this.frame);
    w.bool(this.oddFrame);
    w.f64(this.dotClock);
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
    w.u8(this.ntByte);
    w.u8(this.atBits);
    w.u8(this.ptLowByte);
    w.u8(this.ptHighByte);
    w.u16(this.bgShiftLo);
    w.u16(this.bgShiftHi);
    w.u8(this.atShiftLo);
    w.u8(this.atShiftHi);
    w.u8(this.atLatchLo);
    w.u8(this.atLatchHi);
    w.bytes(this.oam);
    w.u8(this.oamAddr);
    w.bytes(this.secondaryOam);
    w.u8(this.evalTmp);
    w.u8(this.evalSecIdx);
    w.u8(this.evalCopy);
    w.bool(this.evalDone);
    w.bool(this.evalFull);
    w.u8(this.evalOverflowCopy);
    w.bool(this.evalSprite0Next);
    w.bytes(this.sprPatLo);
    w.bytes(this.sprPatHi);
    w.bytes(this.sprAttr);
    w.i32s(this.sprX);
    w.u8(this.sprCountLine);
    w.bool(this.sprite0InLine);
    w.u8(this.spriteCountNext);
    w.bool(this.sprite0Next);
    w.bytes(this.paletteRam);
    w.u8(this.ioBus);
    for (let b = 0; b < 8; b++) w.f64(this.ioBusStamp[b]);
    w.u8(this.prevA12);
    w.f64(this.a12FellAt);
    w.bool(this.suppressVbl);
    w.bool(this.skipDotArmed);
  }

  loadState(r: StateReader): void {
    this.dot = r.u16();
    this.scanline = r.u16();
    this.frame = r.u32();
    this.oddFrame = r.bool();
    this.dotClock = r.f64();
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
    this.ntByte = r.u8();
    this.atBits = r.u8();
    this.ptLowByte = r.u8();
    this.ptHighByte = r.u8();
    this.bgShiftLo = r.u16();
    this.bgShiftHi = r.u16();
    this.atShiftLo = r.u8();
    this.atShiftHi = r.u8();
    this.atLatchLo = r.u8();
    this.atLatchHi = r.u8();
    r.bytes(this.oam);
    this.oamAddr = r.u8();
    r.bytes(this.secondaryOam);
    this.evalTmp = r.u8();
    this.evalSecIdx = r.u8();
    this.evalCopy = r.u8();
    this.evalDone = r.bool();
    this.evalFull = r.bool();
    this.evalOverflowCopy = r.u8();
    this.evalSprite0Next = r.bool();
    r.bytes(this.sprPatLo);
    r.bytes(this.sprPatHi);
    r.bytes(this.sprAttr);
    r.i32s(this.sprX);
    this.sprCountLine = r.u8();
    this.sprite0InLine = r.bool();
    this.spriteCountNext = r.u8();
    this.sprite0Next = r.bool();
    r.bytes(this.paletteRam);
    this.ioBus = r.u8();
    for (let b = 0; b < 8; b++) this.ioBusStamp[b] = r.f64();
    this.prevA12 = r.u8();
    this.a12FellAt = r.f64();
    this.suppressVbl = r.bool();
    this.skipDotArmed = r.bool();
  }
}
