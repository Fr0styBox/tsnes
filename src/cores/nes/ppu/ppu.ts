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
 * Each fetch takes TWO dots, because the chip has too few pins: the low 8
 * address lines double as the data bus. On odd dots it puts the address out
 * and a latch chip on the board keeps the low half (the ALE signal, "address
 * latch enable"); on even dots those 8 pins carry the data back. The upper 6
 * lines are never latched, so changing v between the two dots reads from a
 * mix of the old and the new address.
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
 * == Turning rendering off and on mid-frame ==
 *
 * Nothing in the machinery above is reset by clearing $2001; it merely stops
 * where it is, except for the sprites' X counters, which run on. Switching
 * rendering back on continues from those leftovers: stale shift registers
 * reach the screen, sprites appear at the wrong place, and OAM rows can get
 * overwritten. The counters and latches are therefore modelled one by one
 * here rather than as one "render a sprite" step.
 *
 * Reference: https://www.nesdev.org/wiki/PPU_rendering and friends.
 */

import type { Mapper } from "../cart/mapper";
import type { StateReader, StateWriter, Serializable } from "../../shared/serialize";
import { PALETTE_ABGR } from "./palette";

export const SCREEN_W = 256;
export const SCREEN_H = 240;

export const DOTS_PER_LINE = 341;
const LINES_PER_FRAME = 262; // NTSC
const VBLANK_LINE = 241;
const PRERENDER_LINE = 261;

/**
 * How far the PPU is ahead of the CPU at power-on. The real chips start at a
 * random offset to each other; this one makes the dots on which registers are
 * read and written come out as documented.
 */
export const POWER_ON_DOT = 1;

// Dots from the end of a CPU cycle that touched a register until it has its
// effect. They vary by a dot with the CPU/PPU offset.
const MASK_DELAY = 2;
const V_COPY_DELAY = 2;
const DATA_DELAY = 4;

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
  /** The dot step() does next, 0-340. */
  dot = POWER_ON_DOT;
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

  // ---- register writes and reads in flight -----------------------------------
  // The CPU and PPU run on different clocks, so what a register access sets in
  // motion happens a few dots after it ends. Each counter holds the dots left,
  // 0 = nothing in flight; `inFlight` says whether to look at all.
  private inFlight = false;
  private maskDelay = 0; // $2001 → the rendering switches
  private maskNext = 0;
  private vCopyDelay = 0; // second $2006 write → v
  /** $2007 read → refill of the read buffer. A read in the very next CPU cycle
   *  starts before this one is through, so, like the chip's chain of latches,
   *  this is a shift register: bit n = refill in n dots. */
  private dataReads = 0;
  private dataWrites = 0; // the same for a $2007 write → memory
  /** $2002 bits 5-6 found this dot; they pass one more latch on their way to
   *  the register. */
  private flagsNext = 0;
  /** This dot's memory read (also) belongs to a $2007 refill. */
  private refilling = false;

  /** Rendering switched on AND on a line that renders (0-239, 261). */
  private rendering = false;
  /** The previous dot was not rendering. */
  private wasBlank = true;
  /** A $2002 read is on the bus right now, holding the VBL flag down. */
  private statusRead = false;
  /** The VBL flag as that read found it. */
  private statusVbl = 0;

  // ---- PPU memory bus --------------------------------------------------------
  /** The board's latch chip: the low 8 address bits of the current fetch. */
  private addrLatch = 0;
  /** The byte last seen on the shared address/data pins. */
  private adData = 0;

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

  /** Secondary OAM's own address counter, 0-31. */
  private oam2Addr = 0;
  /** Set when that counter wraps, and it won't move again until its reset at
   *  the end of the line phase. During evaluation this means "8 sprites". */
  private oam2Full = false;
  private oam2Reset = false; // that reset is due
  /** The byte passing between the OAMs: what $2004 shows while rendering. */
  private oamBuffer = 0;

  // Evaluation state machine (dots 65-256).
  private evalCopy = 0; // remaining bytes 1-3 of an in-range sprite
  private evalDone = false; // all of OAM seen, or overflow found
  private evalSprite0 = false; // the first sprite examined is in range

  /**
   * The eight sprite output units. Each has an X counter and two pattern
   * shifters, and is either COUNTING down to its X position or ACTIVE: its
   * shifters move and their top bits reach the screen. Dot 339 sets all of
   * them counting; at 0 they become active, and they stay so (long since
   * empty) for the rest of the line.
   *
   * Rather than decrementing eight counters per dot, `sprWait` counts down to
   * whichever unit is due next; `sprSpan` is where it started.
   */
  private sprLo = new Uint8Array(8);
  private sprHi = new Uint8Array(8);
  private sprAttr = new Uint8Array(8);
  private sprX = new Int32Array(8);
  private sprCounting = 0; // bit per unit
  private sprLive = 0; // bit per unit: active, with something left to show
  private sprWait = 0;
  private sprSpan = 0;
  private sprStartDelay = 0; // dot 339's signal on its way to the units
  private sprite0InLine = false; // unit 0 holds "sprite zero"

  // The sprite being fetched (dots 257-320).
  private fetchY = 0;
  private fetchTile = 0;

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

  constructor(private mapper: Mapper) {}

  // ==========================================================================
  // Per-dot step — called 3x per CPU cycle by the Bus. THE hot loop.
  // ==========================================================================

  step(): void {
    const line = this.scanline;
    const dot = this.dot;
    this.dotClock++;

    if (this.inFlight) this.landRegisterEffects();

    if (this.rendering) {
      this.renderDot(line, dot);
      if (this.refilling) {
        // A $2007 refill during rendering doesn't get a memory access of its
        // own: it copies whatever the picture was fetching.
        this.refilling = false;
        this.readBuffer = this.adData;
        this.incrementV();
      }
    } else {
      this.wasBlank = true;
      if (dot >= 1 && dot <= 256) {
        if (line < 240) {
          // Forced blank: the screen shows the backdrop — or, if v happens
          // to point into palette space, THAT color (the "background
          // palette hack" games use to draw raw colors).
          this.framebuffer[line * SCREEN_W + (dot - 1)] = this.blankPixel();
        }
        // The X counters don't care whether rendering is on.
        if (this.sprCounting !== 0) this.countSprites();
      }
    }
    if (this.sprStartDelay !== 0) this.startSpritesSoon(dot);

    if (dot === 1 && line >= VBLANK_LINE) {
      if (line === VBLANK_LINE) {
        // Vertical blank begins — unless a $2002 read is holding the flag
        // down at this very moment: then it is never set this frame, and
        // there is no NMI either.
        if (!this.statusRead) this.vblankFlag = true;
      } else if (line === PRERENDER_LINE) {
        // Pre-render line clears everything for the new frame.
        this.vblankFlag = false;
        this.sprite0Hit = false;
        this.spriteOverflow = false;
      }
    }

    // -- advance the dot clock --
    this.dot++;
    if (dot === 339 && line === PRERENDER_LINE && this.oddFrame) {
      // Odd frames are one dot shorter when rendering: the pre-render
      // line jumps from dot 339 straight to (0,0), keeping the picture
      // phase-aligned with the NTSC colorburst. This gate sees a $2001 write
      // at once, without the extra dot it takes to reach the counters
      // (tuned to blargg's 10-even_odd_timing).
      const on =
        this.maskDelay !== 0
          ? (this.maskNext & 0x18) !== 0
          : this.showBg || this.showSpr;
      if (on) this.dot = DOTS_PER_LINE;
    }
    if (this.dot === DOTS_PER_LINE) {
      this.dot = 0;
      this.scanline++;
      if (this.scanline === LINES_PER_FRAME) {
        this.scanline = 0;
        this.frame++;
        this.oddFrame = !this.oddFrame;
      }
    } else if (dot === 0) {
      this.updateRendering();
    }
  }

  /**
   * The blanking signal follows the line counter with a delay: it changes
   * after dot 0 of lines 240 and 261, so dot 0 still belongs to the line
   * before. (MMC3 would otherwise see that dot's pattern address and count a
   * scanline 5 dots early.)
   */
  private updateRendering(): void {
    const line = this.scanline;
    const blanked =
      this.dot === 0
        ? line > 240 && line <= PRERENDER_LINE
        : line >= 240 && line < PRERENDER_LINE;
    this.rendering = (this.showBg || this.showSpr) && !blanked;
  }

  /** Count down the register effects under way and apply what is due. */
  private landRegisterEffects(): void {
    if (this.flagsNext !== 0) {
      if ((this.flagsNext & 0x40) !== 0) this.sprite0Hit = true;
      if ((this.flagsNext & 0x20) !== 0) this.spriteOverflow = true;
      this.flagsNext = 0;
    }
    if (this.maskDelay !== 0 && --this.maskDelay === 0) {
      const m = this.maskNext;
      this.grayscale = (m & 0x01) !== 0;
      this.showBgLeft = (m & 0x02) !== 0;
      this.showSprLeft = (m & 0x04) !== 0;
      this.showBg = (m & 0x08) !== 0;
      this.showSpr = (m & 0x10) !== 0;
      this.emphasis = (m >> 5) & 7;
      this.updateRendering();
    }
    if (this.vCopyDelay !== 0 && --this.vCopyDelay === 0) {
      this.v = this.t;
      this.watchA12(this.v & 0x3fff); // the new address hits the bus
    }
    if (this.dataReads !== 0 && ((this.dataReads >>= 1) & 1) !== 0) {
      if (this.rendering) {
        this.refilling = true; // step() completes it after this dot's fetch
      } else {
        // Palette RAM sits inside the PPU, so for a palette address the
        // memory bus still reads the nametable byte "underneath".
        const addr = this.v & 0x3fff;
        this.watchA12(addr);
        this.readBuffer = this.busRead(addr >= 0x3f00 ? addr & 0x2fff : addr);
        this.incrementV();
        // After the access the idle PPU address bus follows the NEW v —
        // the increment itself can be the A12 rise (mmc3 3-A12_clocking
        // checks "$0FFF +1 → $1000" clocks the counter).
        this.watchA12(this.v & 0x3fff);
      }
    }
    if (this.dataWrites !== 0 && ((this.dataWrites >>= 1) & 1) !== 0) {
      // The byte comes from the I/O latch. If the CPU has written to a
      // register again by now (INC $2007 writes twice in a row), both writes
      // store the newer one.
      const addr = this.v & 0x3fff;
      this.watchA12(addr);
      if (addr >= 0x3f00) {
        this.writePalette(addr, this.ioBus);
      } else {
        this.busWrite(addr, this.ioBus);
      }
      this.incrementV();
      this.watchA12(this.v & 0x3fff); // bus follows the incremented v
    }
    this.inFlight =
      (this.maskDelay | this.vCopyDelay | this.dataReads | this.dataWrites) !== 0;
  }

  /** All per-dot work for a rendering-enabled visible/pre-render line. */
  private renderDot(line: number, dot: number): void {
    const visible = line < 240;
    if (this.wasBlank) this.resumeRendering(visible, dot);

    if (dot <= 256) {
      if (dot === 0) {
        this.latchAddress(this.bgPatternAddr());
        return;
      }
      if (visible) this.emitPixel(line, dot - 1);
      if (this.sprCounting !== 0) this.countSprites();
      this.backgroundDot(dot);
      if (dot === 256) this.incY();

      // ---- secondary OAM: clear, then evaluate ----
      if (dot <= 64) {
        // The clear is an ordinary copy whose source reads as $FF.
        this.oamBuffer = 0xff;
        if ((dot & 1) === 0) {
          this.secondaryOam[this.oam2Addr] = 0xff;
          this.stepOam2();
        }
        if (dot === 64) this.oam2Reset = true;
        if (dot === 1) {
          this.evalCopy = 0;
          this.evalDone = false;
        }
      } else if (visible) {
        this.evaluateSpritesDot(line, dot);
      } else {
        this.oamBuffer = this.secondaryOam[this.oam2Addr];
        if (dot === 66) this.evalSprite0 = false;
      }
      // Secondary OAM's counter restarts for each phase of the line — if
      // rendering was on one dot before the phase ends.
      if (dot === 255) this.oam2Reset = true;
      else if (this.oam2Reset && (dot === 64 || dot === 256)) this.resetOam2();
    } else if (dot <= 320) {
      this.spriteFetchDot(line, dot);
      if (dot === 257) {
        // Copy horizontal scroll bits t→v for the next line's fetches.
        this.v = (this.v & ~0x041f) | (this.t & 0x041f);
      } else if (!visible && dot >= 280 && dot <= 304) {
        // Copy vertical scroll bits t→v, over and over (idempotent).
        this.v = (this.v & ~0x7be0) | (this.t & 0x7be0);
      }
    } else {
      if (dot <= 336) {
        if (dot === 321) this.oamBuffer = this.secondaryOam[this.oam2Addr];
        this.backgroundDot(dot);
      } else if ((dot & 1) !== 0) {
        // Two throwaway nametable fetches close the line. (MMC3 hears
        // these on its A12 watcher; some carts count on the rhythm.)
        this.latchAddress(0x2000 | (this.v & 0x0fff));
        if (dot === 339) {
          this.sprStartDelay = 3;
          this.resetOam2();
        }
      } else {
        this.fetch(0x2000 | (this.v & 0x0fff));
      }
    }
  }

  /** One dot of the 8-dot background ritual: shift, then fetch. */
  private backgroundDot(dot: number): void {
    // The pixel was sampled before the shift. The low plane shifts in 0s and
    // the high plane 1s; that only shows if the reload below is skipped,
    // which takes switching rendering off at just the right dot.
    this.bgShiftLo = (this.bgShiftLo << 1) & 0xffff;
    this.bgShiftHi = ((this.bgShiftHi << 1) | 1) & 0xffff;
    this.atShiftLo = ((this.atShiftLo << 1) | this.atLatchLo) & 0xff;
    this.atShiftHi = ((this.atShiftHi << 1) | this.atLatchHi) & 0xff;

    switch (dot & 7) {
      case 1:
        this.latchAddress(0x2000 | (this.v & 0x0fff));
        break;
      case 2:
        this.ntByte = this.fetch(0x2000 | (this.v & 0x0fff));
        break;
      case 3:
        this.latchAddress(this.attributeAddr());
        break;
      case 4: {
        // Attribute byte: one byte covers a 32x32px area; pick the
        // 2-bit quadrant for the tile v points at.
        const at = this.fetch(this.attributeAddr());
        const quad = ((this.v >> 4) & 4) | (this.v & 2);
        this.atBits = (at >> quad) & 3;
        break;
      }
      case 5:
        this.latchAddress(this.bgPatternAddr());
        break;
      case 6:
        this.ptLowByte = this.fetch(this.bgPatternAddr());
        break;
      case 7:
        this.latchAddress(this.bgPatternAddr() + 8);
        break;
      case 0:
        this.ptHighByte = this.fetch(this.bgPatternAddr() + 8);
        // Tile boundary: reload shifter low halves & step coarse X.
        this.bgShiftLo = (this.bgShiftLo & 0xff00) | this.ptLowByte;
        this.bgShiftHi = (this.bgShiftHi & 0xff00) | this.ptHighByte;
        this.atLatchLo = this.atBits & 1;
        this.atLatchHi = (this.atBits >> 1) & 1;
        this.incCoarseX();
        break;
    }
  }

  // ==========================================================================
  // Secondary OAM's address counter
  // ==========================================================================

  private stepOam2(): void {
    if (this.oam2Full) return;
    this.oam2Addr = (this.oam2Addr + 1) & 31;
    if (this.oam2Addr === 0) this.oam2Full = true;
  }

  private resetOam2(): void {
    this.oam2Reset = false;
    this.oam2Addr = 0;
    this.oam2Full = false;
  }

  /**
   * First dot after a blank: OAM CORRUPTION.
   *
   * OAM is a grid of 32 rows with 9 bytes each: 8 of primary OAM and 1 of
   * secondary. An access puts the contents of a whole row on the column
   * wires. While blank, the chip keeps reading the row OAMADDR points at. If
   * rendering resumes on a dot that uses secondary OAM, the row changes in
   * the middle of an access, and the column wires, still charged with the old
   * row, overwrite the new one. Normally both addresses are 0 by then, and
   * row 0 is copied onto itself.
   */
  private resumeRendering(visible: boolean, dot: number): void {
    this.wasBlank = false;
    const readsPrimary = visible && dot >= 65 && dot <= 256 && (dot & 1) !== 0;
    if (readsPrimary) return;
    const from = this.oamAddr >> 3;
    const to = this.oam2Addr;
    if (from !== to) {
      this.oam.copyWithin(to << 3, from << 3, (from << 3) + 8);
      this.secondaryOam[to] = this.secondaryOam[from];
    }
    this.oamBuffer = this.secondaryOam[to];
  }

  // ==========================================================================
  // Sprite output units
  // ==========================================================================

  /**
   * Dot 339 tells the units to start counting, and the signal takes two more
   * dots to arrive: normally dot 0, just in time. After the odd-frame skip it
   * arrives a dot late, so a unit that was still active shows its first pixel
   * at x=0. (Lines before 0 have no sprites to show, except under the
   * circumstances in AccuracyCoin's "Sprites On Scanline 0".)
   */
  private startSpritesSoon(dot: number): void {
    if (--this.sprStartDelay !== 0) return;
    this.settleSprites();
    this.sprCounting = 0xff;
    this.scheduleSprites();
    // Arriving late, on dot 1, it still catches that dot's count.
    if (dot === 1 && this.sprCounting !== 0) this.countSprites();
  }

  /** One dot off every X counter that is counting. */
  private countSprites(): void {
    if (--this.sprWait === 0) {
      this.settleSprites();
      this.scheduleSprites();
    }
  }

  /** Bring sprX up to date with the dots counted since scheduleSprites(). */
  private settleSprites(): void {
    const passed = this.sprSpan - this.sprWait;
    if (passed === 0) return;
    for (let u = 0; u < 8; u++) {
      if ((this.sprCounting & (1 << u)) !== 0) this.sprX[u] -= passed;
    }
    this.sprSpan = this.sprWait;
  }

  /** Activate the units that reached 0 and find the next one due. */
  private scheduleSprites(): void {
    let next = 256;
    for (let u = 0; u < 8; u++) {
      const bit = 1 << u;
      if ((this.sprCounting & bit) === 0) continue;
      if (this.sprX[u] === 0) this.sprCounting &= ~bit;
      else if (this.sprX[u] < next) next = this.sprX[u];
    }
    this.sprWait = this.sprSpan = this.sprCounting === 0 ? 0 : next;
    this.updateLiveSprites();
  }

  private updateLiveSprites(): void {
    let live = 0;
    for (let u = 0; u < 8; u++) {
      if ((this.sprLo[u] | this.sprHi[u]) !== 0) live |= 1 << u;
    }
    this.sprLive = live & ~this.sprCounting;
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

    // First opaque sprite pixel wins (units are in OAM priority order), but
    // every active unit shifts.
    let sprPix = 0;
    let sprPal = 0;
    let sprBehind = false;
    let sprZero = false;
    if (this.sprLive !== 0) {
      const shown = this.showSpr && (x >= 8 || this.showSprLeft);
      for (let u = 0; u < 8; u++) {
        if ((this.sprLive & (1 << u)) === 0) continue;
        const lo = this.sprLo[u];
        const hi = this.sprHi[u];
        const p = (lo >> 7) | ((hi >> 7) << 1);
        this.sprLo[u] = lo << 1;
        this.sprHi[u] = hi << 1;
        if (((lo | hi) & 0x7f) === 0) this.sprLive &= ~(1 << u);
        if (p === 0 || sprPix !== 0 || !shown) continue;
        sprPix = p;
        sprPal = this.sprAttr[u] & 3;
        sprBehind = (this.sprAttr[u] & 0x20) !== 0;
        sprZero = u === 0 && this.sprite0InLine;
      }
    }

    // Sprite 0 hit: opaque sprite-0 pixel over opaque background. Never
    // at x=255 (pipeline quirk), never in a left-clipped column, and it
    // latches once per frame.
    if (sprZero && bgPix !== 0 && x !== 255 && !this.sprite0Hit) {
      this.flagsNext |= 0x40;
      this.inFlight = true;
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

  /** Is `y` a sprite's Y position that puts it on the line after this one? */
  private inRange(line: number, y: number): boolean {
    // The comparator only gets 8 bits of the line number, so the pre-render
    // line (261) counts as line 5.
    const row = (line & 0xff) - y;
    return row >= 0 && row < this.spriteHeight();
  }

  private readOam(): number {
    const v = this.oam[this.oamAddr];
    // The attribute byte's unimplemented bits (2-4) read back as 0.
    return (this.oamAddr & 3) === 2 ? v & 0xe3 : v;
  }

  private evaluateSpritesDot(line: number, dot: number): void {
    if ((dot & 1) === 1) {
      // Odd dots read from primary OAM at the current address.
      this.oamBuffer = this.readOam();
      return;
    }
    // Even dots write to secondary OAM — or, once that is full or the search
    // is over, turn into reads from it, so nothing is overwritten.
    const byte = this.oamBuffer;
    const inRange = this.inRange(line, byte);
    const wasFull = this.oam2Full;
    if (wasFull || this.evalDone) {
      this.oamBuffer = this.secondaryOam[this.oam2Addr];
    } else {
      this.secondaryOam[this.oam2Addr] = byte;
    }

    // Whichever sprite comes first counts as "sprite zero". That is OAM's
    // first one, unless the game moved OAMADDR since dot 320.
    if (dot === 66) this.evalSprite0 = inRange;

    const at = this.oamAddr;
    if (this.evalCopy > 0) {
      // Copying bytes 1-3 of a sprite that matched. (After an overflow only
      // the addresses advance.)
      if (!this.evalDone) this.stepOam2();
      this.oamAddr = (at + 1) & 0xff;
      if (at === 0xff) this.evalDone = true;
      // The comparator looks at the X byte too. If that is not "in range",
      // the address is rounded down to a whole sprite, which only makes a
      // difference if OAMADDR started out misaligned.
      if (--this.evalCopy === 0 && !inRange) this.oamAddr &= 0xfc;
    } else if (this.evalDone) {
      // Idling: OAM is still being walked, to no effect.
      this.oamAddr = (at + 4) & 0xfc;
    } else if (inRange) {
      if (wasFull) {
        this.flagsNext |= 0x20; // the 9th sprite on the line
        this.inFlight = true;
        this.evalDone = true;
      } else {
        this.stepOam2();
        if (at === 0xff) this.evalDone = true;
      }
      this.evalCopy = 3;
      this.oamAddr = (at + 1) & 0xff;
    } else {
      if (wasFull) {
        // The overflow scan. A correct chip would step sprite-by-sprite
        // testing Y bytes; the real one increments the byte index TOO when a
        // test fails, walking OAM diagonally and testing tile/attr/X bytes
        // as if they were Y coordinates.
        this.oamAddr = ((at + 4) & 0xfc) | ((at + 1) & 3);
      } else {
        this.oamAddr = (at + 4) & 0xfc;
      }
      if (at >= 0xfc) this.evalDone = true; // that was the last sprite
    }
  }

  // ==========================================================================
  // Sprite fetches (dots 257-320: 8 units x 8 dots)
  // ==========================================================================

  private spriteFetchDot(line: number, dot: number): void {
    const unit = (dot - 257) >> 3;
    const phase = (dot - 257) & 7;

    // OAMADDR is forced to 0 throughout sprite fetches — this is why
    // games must write $2003 before $4014, and why mid-frame OAMADDR
    // trickery glitches.
    this.oamAddr = 0;
    if (dot === 257) this.sprite0InLine = this.evalSprite0;

    // The sprite's four bytes leave secondary OAM one per dot, during the
    // first half of the slot.
    const byte = (this.oamBuffer = this.secondaryOam[this.oam2Addr]);
    if (phase < 3 || phase === 7) this.stepOam2();

    switch (phase) {
      // Garbage nametable fetches (the bus does them; MMC3 listens).
      case 0:
        this.fetchY = byte;
        this.latchAddress(0x2000 | (this.v & 0x0fff));
        break;
      case 1:
        this.fetchTile = byte;
        this.fetch(0x2000 | (this.v & 0x0fff));
        break;
      case 2:
        this.sprAttr[unit] = byte;
        this.latchAddress(0x2000 | (this.v & 0x0fff));
        break;
      case 3:
        this.settleSprites();
        this.sprX[unit] = byte;
        if (this.sprCounting !== 0) this.scheduleSprites();
        this.fetch(0x2000 | (this.v & 0x0fff));
        break;
      // The first unit's pattern address goes out on dot 261: the moment
      // an MMC3 counts its scanline if sprites use the $1000 table.
      case 4:
        this.latchAddress(this.spritePatternAddr(line, unit));
        break;
      case 5:
        this.sprLo[unit] = this.fetchSpritePattern(line, unit, 0);
        break;
      case 6:
        this.latchAddress(this.spritePatternAddr(line, unit) + 8);
        break;
      case 7:
        this.sprHi[unit] = this.fetchSpritePattern(line, unit, 8);
        this.updateLiveSprites();
        break;
    }
  }

  /**
   * Pattern address for a sprite row, honoring size/flips. The read ALWAYS
   * happens — even for empty units, which fetch tile $FF — because MMC3's
   * IRQ counter is driven by these address transitions.
   */
  private spritePatternAddr(line: number, unit: number): number {
    const tile = this.fetchTile;
    const h = this.spriteHeight();
    let row = ((line & 0xff) - this.fetchY) & (h - 1); // garbage if empty
    if ((this.sprAttr[unit] & 0x80) !== 0) row = h - 1 - row; // vertical flip
    if (this.sprite8x16) {
      // 8x16: bit 0 of the tile index selects the pattern table; the
      // index proper is the even pair, bottom half = index+1.
      return (
        ((tile & 1) << 12) | ((tile & 0xfe) << 4) | ((row & 8) << 1) | (row & 7)
      );
    }
    return (this.sprPatternHi ? 0x1000 : 0) | (tile << 4) | row;
  }

  private fetchSpritePattern(line: number, unit: number, plane: number): number {
    const pat = this.fetch(this.spritePatternAddr(line, unit) + plane);
    // Whether there is a sprite here at all is decided now, by comparing Y
    // once more: secondary OAM doesn't record how many it holds.
    if (!this.inRange(line, this.fetchY)) return 0;
    return (this.sprAttr[unit] & 0x40) !== 0 ? REVERSE[pat] : pat;
  }

  private attributeAddr(): number {
    return (
      0x23c0 |
      (this.v & 0x0c00) |
      ((this.v >> 4) & 0x38) |
      ((this.v >> 2) & 0x07)
    );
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
    this.inFlight = false;
    this.flagsNext = this.maskDelay = this.vCopyDelay = this.dataReads = this.dataWrites = 0;
    this.rendering = false;
    this.w = false;
    this.t = 0;
    this.x = 0;
    this.readBuffer = 0;
    this.oddFrame = false;
    this.dot = POWER_ON_DOT;
    this.scanline = 0;
  }

  /** Level of the NMI output pin: VBL flag AND enable; the CPU edge-
   *  detects it every cycle. */
  nmiLine(): boolean {
    return this.nmiEnable && this.vblankFlag;
  }

  // ==========================================================================
  // PPU bus with A12 watching
  // ==========================================================================

  /**
   * First dot of a fetch: the address goes out, and the latch keeps its low
   * half. The cart can watch address line A12 here (MMC3's scanline counter).
   */
  private latchAddress(addr: number): void {
    this.watchA12(addr);
    if (this.refilling) {
      // A $2007 refill wants to READ on this same dot, so the shared pins
      // carry data while the latch is open, and it keeps that instead. (On
      // the chip the two chase each other; this is the outcome when the data
      // settles.) The rest of this fetch then reads from the wrong address.
      this.addrLatch = this.adData;
      this.adData = this.busRead((addr & 0x3f00) | this.addrLatch);
    } else {
      this.addrLatch = addr & 0xff;
    }
  }

  /** Second dot: read. Only the upper address lines are still `addr`'s. */
  private fetch(addr: number): number {
    return (this.adData = this.busRead((addr & 0x3f00) | this.addrLatch));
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

  /**
   * A $2002 read starts. The VBL flag is sampled now and cleared; the other
   * bits are read when the cycle ends, a dot later (readRegister). In between
   * the flag can't be set, which is how a read just before v-blank makes the
   * game miss it.
   */
  beginStatusRead(): void {
    this.statusVbl = this.vblankFlag ? 0x80 : 0;
    this.vblankFlag = false;
    this.statusRead = true;
  }

  readRegister(reg: number): number {
    switch (reg) {
      case 2: {
        // PPUSTATUS. Besides clearing the VBL flag, reading resets the
        // $2005/$2006 write toggle.
        const flags =
          this.statusVbl |
          (this.sprite0Hit ? 0x40 : 0) |
          (this.spriteOverflow ? 0x20 : 0);
        this.statusRead = false;
        this.w = false;
        // Only bits 7-5 are driven; 4-0 ride the (decaying) open bus.
        this.ioBusDrive(0xe0, flags);
        return flags | (this.ioBusRead() & 0x1f);
      }
      case 4: {
        // OAMDATA. While rendering, OAM is busy, and the read shows whatever
        // byte is passing through.
        const v = this.rendering ? this.oamBuffer : this.readOam();
        this.ioBusDrive(0xff, v);
        return v;
      }
      case 7: {
        // PPUDATA. VRAM is too slow for same-cycle reads, so the PPU
        // returns a buffered copy of the *previous* access and refills
        // the buffer — except palette RAM, which sits inside the PPU and
        // answers immediately (the buffer still loads the nametable byte
        // that shares the bus address, the $2Fxx "underneath"). The refill
        // follows a few dots after the read: landRegisterEffects().
        const addr = this.v & 0x3fff;
        let value: number;
        if (addr >= 0x3f00 && !this.rendering) {
          // Palette entries are 6 bits: only 5-0 are driven, 7-6 float.
          value = this.readPalette(addr) | (this.ioBusRead() & 0xc0);
          this.ioBusDrive(0x3f, value);
        } else {
          value = this.readBuffer;
          this.ioBusDrive(0xff, value);
        }
        this.dataReads |= 1 << DATA_DELAY;
        this.inFlight = true;
        return value;
      }
      default:
        // Write-only registers: the CPU sees whatever charge remains.
        return this.ioBusRead();
    }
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
        this.maskNext = value;
        this.maskDelay = MASK_DELAY;
        this.inFlight = true;
        break;
      case 3:
        this.oamAddr = value;
        break;
      case 4:
        // OAMDATA write. While rendering, OAM is busy: the byte is lost and
        // OAMADDR moves on to the next sprite.
        if (this.rendering) {
          this.oamAddr = (this.oamAddr + 4) & 0xfc;
        } else {
          this.oam[this.oamAddr] = value;
          this.oamAddr = (this.oamAddr + 1) & 0xff;
        }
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
          this.vCopyDelay = V_COPY_DELAY;
          this.inFlight = true;
        }
        this.w = !this.w;
        break;
      case 7:
        this.dataWrites |= 1 << DATA_DELAY;
        this.inFlight = true;
        break;
    }
  }

  /**
   * $2007 access step: +1 (across) or +32 (down). With rendering active
   * this instead triggers BOTH loopy increments at once — a hardware
   * glitch (the access rides the rendering address logic) that a few
   * games exploit for raster effects.
   */
  private incrementV(): void {
    if (this.rendering) {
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
    w.u8(this.flagsNext);
    w.u8(this.maskDelay);
    w.u8(this.maskNext);
    w.u8(this.vCopyDelay);
    w.u8(this.dataReads);
    w.u8(this.dataWrites);
    w.bool(this.wasBlank);
    w.u8(this.addrLatch);
    w.u8(this.adData);
    w.u8(this.oam2Addr);
    w.bool(this.oam2Full);
    w.bool(this.oam2Reset);
    w.u8(this.oamBuffer);
    w.u8(this.evalCopy);
    w.bool(this.evalDone);
    w.bool(this.evalSprite0);
    w.bytes(this.sprLo);
    w.bytes(this.sprHi);
    w.bytes(this.sprAttr);
    w.i32s(this.sprX);
    w.u8(this.sprCounting);
    w.u8(this.sprLive);
    w.u16(this.sprWait);
    w.u16(this.sprSpan);
    w.u8(this.sprStartDelay);
    w.bool(this.sprite0InLine);
    w.u8(this.fetchY);
    w.u8(this.fetchTile);
    w.bytes(this.paletteRam);
    w.u8(this.ioBus);
    for (let b = 0; b < 8; b++) w.f64(this.ioBusStamp[b]);
    w.u8(this.prevA12);
    w.f64(this.a12FellAt);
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
    this.flagsNext = r.u8();
    this.maskDelay = r.u8();
    this.maskNext = r.u8();
    this.vCopyDelay = r.u8();
    this.dataReads = r.u8();
    this.dataWrites = r.u8();
    this.wasBlank = r.bool();
    this.addrLatch = r.u8();
    this.adData = r.u8();
    this.oam2Addr = r.u8();
    this.oam2Full = r.bool();
    this.oam2Reset = r.bool();
    this.oamBuffer = r.u8();
    this.evalCopy = r.u8();
    this.evalDone = r.bool();
    this.evalSprite0 = r.bool();
    r.bytes(this.sprLo);
    r.bytes(this.sprHi);
    r.bytes(this.sprAttr);
    r.i32s(this.sprX);
    this.sprCounting = r.u8();
    this.sprLive = r.u8();
    this.sprWait = r.u16();
    this.sprSpan = r.u16();
    this.sprStartDelay = r.u8();
    this.sprite0InLine = r.bool();
    this.fetchY = r.u8();
    this.fetchTile = r.u8();
    this.inFlight =
      (this.flagsNext |
        this.maskDelay |
        this.vCopyDelay |
        this.dataReads |
        this.dataWrites) !==
      0;
    this.updateRendering();
    r.bytes(this.paletteRam);
    this.ioBus = r.u8();
    for (let b = 0; b < 8; b++) this.ioBusStamp[b] = r.f64();
    this.prevA12 = r.u8();
    this.a12FellAt = r.f64();
  }
}
