/**
 * The PPU's timetable. (What it draws, and how: pipeline.ts. Its memory and
 * switches: registers.ts.)
 *
 * The LCD has 144 lines. The PPU goes through 154, the last ten without
 * drawing, so that programs have time to change things. A line always takes
 * 456 clocks. A picture takes 70,224, which makes 59.7 pictures per second.
 *
 *        0       80            252 to 369              456
 *   0    | mode 2 |    mode 3    |        mode 0         |
 *   :    |  look  |     draw     |         rest          |
 *   143  |        |              |                       |
 *   144  |---------------------- mode 1 ------------------|
 *   :    |                      VBlank                    |
 *   153  |                                                |
 *
 *   mode 2  Look through all 40 sprites for those in this line. The first ten
 *           are taken. OAM is closed to the CPU.
 *   mode 3  Draw. Takes longer with sprites, see pipeline.ts. OAM, video
 *           memory and the Color's palettes are closed.
 *   mode 0  HBlank. Everything is open.
 *   mode 1  VBlank. Everything is open, for a whole millisecond.
 *
 * "Closed" means that writes are lost and reads give $FF. On the NES, writing
 * at the wrong time garbles the picture; here nothing happens, which is a
 * nicer way to find out.
 *
 * == Registers ==
 *
 *   LCDC $FF40  the main switches (registers.ts)
 *   STAT $FF41  bits 0-1: mode; bit 2: LY = LYC; bits 3-6: what to interrupt for
 *   SCY SCX     $FF42 $FF43  scrolling
 *   LY   $FF44  the current line
 *   LYC  $FF45  a line to compare with
 *   BGP OBP0 OBP1  $FF47-$FF49  palettes of the first Game Boy
 *   WY WX       $FF4A $FF4B  position of the window
 *
 * == The STAT interrupt ==
 *
 * A program can be woken at the beginning of modes 0, 1 or 2, or when LY
 * reaches LYC. That is how a game changes the scrolling at a certain line. (On
 * the NES, it takes sprite 0 and patience, or a chip in the cartridge.)
 *
 * All four conditions are joined into one line, and the interrupt comes when
 * that line goes from 0 to 1. If one condition starts before another one has
 * ended, the line stays at 1 and nothing happens. The docs call this "STAT
 * blocking".
 *
 * == Tests ==
 *
 * mooneye acceptance/ppu, GBMicrotest, AGE, Gambatte, and pictures from the
 * acid tests and Mealybug Tearoom. The positions of events below, in clocks from the
 * beginning of a line, are chosen to pass those. A program can only look every
 * fourth clock, so many of them can't be seen directly.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { type Interrupts, Irq } from "../interrupts";
import { corruptOam, type OamAccess } from "./oam-bug";
import { ColorPalettes, SHADES, type Shades } from "./palette";
import { LINE_OBJECTS, Pipeline, SCREEN_H, SCREEN_W } from "./pipeline";
import { Lcdc, VideoRegisters } from "./registers";

const LINE_CLOCKS = 456;
const LINES = 154;
export const PICTURE_CLOCKS = LINE_CLOCKS * LINES;

/** Clock of a line at which mode 3 begins. */
const DRAW_START = 81;
/** After the LCD is switched on, the first line begins a little late, and
 *  without looking for sprites (mooneye: acceptance/ppu/lcdon_timing). */
const FIRST_LINE_START = 4;
/** And it takes a little longer until it is drawn (GBMicrotest: int_hblank_*
 *  measures this line, hblank_int_* the next one). */
const FIRST_DRAW_START = DRAW_START + 2;

/** What the fetcher needs to know of LCDC. */
const FETCHER_BITS = Lcdc.TallObjects | Lcdc.BackgroundMap | Lcdc.Tiles | Lcdc.WindowMap;

/** STAT's switches. */
const Enable = { HBlank: 0x08, VBlank: 0x10, Objects: 0x20, Lyc: 0x40 } as const;

/** No line to compare with LYC: LY is just changing. */
const NO_LINE = -1;

/** On the Color, OAM closes to writes shortly before the next line begins.
 *  In double speed, it is a little less early (AGE: oam-write). */
const OAM_CLOSES = LINE_CLOCKS - 3;
const OAM_CLOSES_FAST = LINE_CLOCKS - 1;

/** From this clock on, the Color doesn't compare LY with WY any more. */
const WINDOW_CHECK_ENDS = 450;

export class Ppu {
  readonly regs = new VideoRegisters();
  readonly palettes = new ColorPalettes();
  readonly screen = new Uint32Array(SCREEN_W * SCREEN_H);
  readonly pipeline: Pipeline;

  /** Pictures since power-on, also while the LCD is off (see offClock()). */
  frame = 0;
  /** The LCD is on. */
  on = false;
  /** Position in the current line: the clock that comes next. */
  dot = 0;
  /** The line, as the PPU itself counts. */
  line = 0;
  /** The same for the CPU. Differs at the end of a picture. */
  private ly = 0;
  private lyc = 0;
  /** What LYC is compared with at the moment. */
  private compared = NO_LINE;
  private statEnable = 0;
  private mode = 0;
  private lycFlag = false;

  /** The mode as far as interrupts are concerned; -1 if none. Not quite the
   *  one that STAT shows. */
  private irqMode = -1;
  private lycIrq = false;
  /** The joined interrupt line. */
  private statLine = false;

  private drawing = false;
  /** 1 or 2 in the first two clocks of mode 0, otherwise 0. */
  private sinceDrawing = 0;
  private firstLine = false;
  private offClocks = 0;

  // What is closed to the CPU.
  private oamReadClosed = false;
  private oamWriteClosed = false;
  private vramReadClosed = false;
  private vramWriteClosed = false;
  private palettesClosed = false;

  /** HBlank, as the Color's DMA sees it. */
  hblank = false;
  /** The CPU runs in double speed. The bus keeps this up to date. */
  fast = false;

  constructor(
    private readonly irq: Interrupts,
    private readonly color: boolean,
  ) {
    this.pipeline = new Pipeline(this.regs, this.palettes, color, this.screen, SHADES.green);
    this.blank();
  }

  blankColor = SHADES.green[0] as number;

  /** Only changes how the picture looks. */
  setShades(shades: Shades): void {
    this.pipeline.setShades(SHADES[shades]);
    if (this.color) return;
    // Repaint what is there, for when the game is paused.
    const old = Object.values(SHADES).find((s) => s[0] === this.blankColor)!;
    for (let i = 0; i < this.screen.length; i++) {
      this.screen[i] = SHADES[shades][Math.max(0, (old as readonly number[]).indexOf(this.screen[i]))];
    }
    this.blankColor = SHADES[shades][0];
  }

  private blank(): void {
    this.screen.fill(this.color ? 0xffffffff : this.blankColor);
  }

  // ==========================================================================
  // The timetable
  // ==========================================================================

  /** One clock. */
  clock(): void {
    if (!this.on) {
      this.offClock();
      return;
    }
    const dot = this.dot++;
    if (this.drawing) {
      if (this.firstLine && dot === FIRST_DRAW_START + 2) this.vramReadClosed = this.vramWriteClosed = true;
      if (this.pipeline.clock()) this.endDrawing();
    } else if (this.sinceDrawing > 0) {
      this.afterDrawing();
    } else if (dot >= OAM_CLOSES) {
      this.endLine(dot);
    } else if (this.line >= SCREEN_H) {
      if (dot < 16) this.beginVBlankLine(dot);
    } else if (this.firstLine) {
      this.beginFirstLine(dot);
    } else if (dot <= DRAW_START) {
      this.beginLine(dot);
    }

    if (this.dot === LINE_CLOCKS) {
      this.dot = 0;
      this.firstLine = false;
      if (++this.line === LINES) {
        this.line = 0;
        this.pipeline.newPicture();
      }
    }
  }

  /**
   * With the LCD off, the PPU stands still at the beginning of a picture. For
   * the emulator, though, time has to be divided into pictures in some way, or
   * runFrame() would never return. So blank ones of the usual length go by.
   */
  private offClock(): void {
    if (++this.offClocks < PICTURE_CLOCKS) return;
    this.offClocks = 0;
    this.frame++;
  }

  /** One clock in which the console's clock is stopped, by the CPU's STOP. The
   *  LCD gets nothing and fades. */
  standStill(): void {
    if (this.offClocks === 0) this.blank();
    this.offClock();
  }

  private beginLine(dot: number): void {
    if (dot === 0) {
      if (this.color) this.checkWindowLine();
      this.ly = this.line;
      this.oamReadClosed = true;
      // On the Color, the comparison lasts until the next one.
      if (this.line === 0) this.compared = 0;
      else if (!this.color) this.compared = NO_LINE;
      // On the Color, STAT goes from mode 1 to 2 directly (AGE: stat-mode).
      if (!this.color || this.line !== 0) this.mode = 0;
      // The interrupt for mode 2 comes a clock before the mode, except in the
      // first line.
      if (this.line !== 0) this.irqMode = 2;
      this.updateStat();
    } else if (dot === 1) {
      this.hblank = false;
      this.mode = 2;
      this.irqMode = 2;
      this.compared = this.line;
      this.oamWriteClosed = true;
      this.updateStat();
      this.irqMode = -1; // it's over at once, so it can't block others
      this.updateStat();
      this.pipeline.objectCount = 0;
      if (!this.color) this.checkWindowLine();
    }
    if (dot >= 2 && !(dot & 1)) this.lookAtObject((dot >> 1) - 1);
    if (dot === DRAW_START - 4 && !this.color) {
      // Between two modes, the first Game Boy is a little inexact: video
      // memory already gives $FF, and OAM can be written for a moment (mooneye:
      // acceptance/ppu/lcdon_timing and lcdon_write_timing).
      this.vramReadClosed = true;
      this.oamWriteClosed = false;
    }
    if (dot === DRAW_START) this.beginDrawing();
  }

  private beginFirstLine(dot: number): void {
    if (dot === DRAW_START) this.oamWriteClosed = true;
    if (dot !== FIRST_DRAW_START) return;
    this.beginDrawing();
    // On the Color, video memory stays open for two more clocks (AGE:
    // vram-read), but not for a CPU in double speed.
    if (this.color && !this.fast) this.vramReadClosed = this.vramWriteClosed = false;
  }

  private endLine(dot: number): void {
    if (!this.color || dot !== (this.fast ? OAM_CLOSES_FAST : OAM_CLOSES)) return;
    if (this.line < SCREEN_H - 1 || this.line === LINES - 1) this.oamWriteClosed = true;
  }

  /**
   * Is this sprite in the current line? Two clocks for each of the 40.
   *
   * Those that are get sorted by X, for the pipeline to meet them in that
   * order. The real chip compares the current X with all ten at once.
   *
   * While OAM DMA runs, nothing arrives from OAM, and the PPU goes on with the
   * last two bytes it got. So it may find the same sprite ten times. No game
   * wants that, but Strikethrough draws a line with it (and Gambatte:
   * oamdma/late_sp39y).
   */
  private lookAtObject(number: number): void {
    const { pipeline, regs } = this;
    if (regs.dmaAddress < 0) {
      regs.oamLow = regs.oam[number * 4];
      regs.oamHigh = regs.oam[number * 4 + 1];
    }
    if (pipeline.objectCount === LINE_OBJECTS) return;
    const row = this.line + 16 - regs.oamLow;
    if (row < 0 || row >= (regs.lcdc & Lcdc.TallObjects ? 16 : 8)) return;
    const x = regs.oamHigh;
    let at = pipeline.objectCount++;
    for (; at > 0 && pipeline.objectX[at - 1] > x; at--) {
      pipeline.objectX[at] = pipeline.objectX[at - 1];
      pipeline.objectRow[at] = pipeline.objectRow[at - 1];
      pipeline.objects[at] = pipeline.objects[at - 1];
    }
    pipeline.objectX[at] = x;
    pipeline.objectRow[at] = row;
    pipeline.objects[at] = number;
  }

  /** The CPU has put an address of OAM on its lines (oam-bug.ts). */
  oamBug(access: OamAccess): void {
    if (this.color || !this.on || this.line >= SCREEN_H || this.firstLine) return;
    corruptOam(this.regs.oam, this.dot >> 2, access);
  }

  private beginDrawing(): void {
    this.mode = 3;
    this.irqMode = 3; // there is no interrupt for mode 3
    this.oamReadClosed = this.oamWriteClosed = true;
    this.vramReadClosed = this.vramWriteClosed = true;
    this.palettesClosed = true;
    this.updateStat();
    this.drawing = true;
    this.pipeline.start(this.line);
  }

  private endDrawing(): void {
    this.drawing = false;
    this.sinceDrawing = 1;
    // A CPU in double speed sees it together with the interrupt (AGE:
    // stat-mode-ds).
    if (!this.fast) this.beginHBlank();
  }

  private beginHBlank(): void {
    this.mode = 0;
    if (!this.color) this.oamReadClosed = false;
    this.oamWriteClosed = this.vramReadClosed = this.vramWriteClosed = false;
  }

  /** The interrupt for mode 0 comes a clock after the mode, and one more clock
   *  later the Color's DMA is told (Mealybug: dma/hdma_timing). */
  private afterDrawing(): void {
    if (this.sinceDrawing === 2) {
      this.sinceDrawing = 0;
      this.hblank = true;
      return;
    }
    this.sinceDrawing = 2;
    if (this.fast) this.beginHBlank();
    this.irqMode = 0;
    this.oamReadClosed = false;
    this.palettesClosed = false;
    this.updateStat();
  }

  private beginVBlankLine(dot: number): void {
    if (this.line === LINES - 1) {
      this.lastLine(dot);
      return;
    }
    if (dot === 0) {
      this.ly = this.line;
      if (!this.color) this.compared = NO_LINE;
      // Line 144 has an interrupt for mode 2, like any other, though there is
      // no such mode in it (mooneye: acceptance/ppu/vblank_stat_intr).
      if (this.line === SCREEN_H) this.irqMode = 2;
      this.updateStat();
    } else if (dot === 1) {
      this.compared = this.line;
      if (this.line === SCREEN_H) {
        this.hblank = false;
        this.updateStat();
        this.irq.request(Irq.VBlank);
        this.mode = 1;
        this.irqMode = 1;
        this.endPicture();
      }
      this.updateStat();
    }
  }

  /** LY says 153 only for a moment and then 0 already, a whole line early. On
   *  the Color, the moment is twice as long (AGE: ly). */
  private lastLine(dot: number): void {
    switch (dot) {
      case 0:
        this.ly = LINES - 1;
        this.compared = NO_LINE;
        break;
      case 1:
        if (!this.color) this.ly = 0;
        this.compared = LINES - 1;
        break;
      case 5:
        this.ly = 0;
        if (!this.color) this.compared = NO_LINE;
        break;
      case 9:
        this.compared = 0;
        break;
      default:
        return;
    }
    this.updateStat();
  }

  private endPicture(): void {
    this.frame++;
    if (this.pipeline.hidden) {
      this.pipeline.hidden = false;
      this.blank();
    }
  }

  /** Work out the interrupt line, and what STAT says about LYC. */
  private updateStat(): void {
    if (this.compared !== NO_LINE) {
      this.lycFlag = this.lycIrq = this.compared === this.lyc;
    } else {
      this.lycFlag = false;
    }
    const { statEnable, irqMode } = this;
    const line =
      (irqMode === 0 && (statEnable & Enable.HBlank) !== 0) ||
      (irqMode === 1 && (statEnable & Enable.VBlank) !== 0) ||
      (irqMode === 2 && (statEnable & Enable.Objects) !== 0) ||
      (this.lycIrq && (statEnable & Enable.Lyc) !== 0);
    if (line && !this.statLine) this.irq.request(Irq.Stat);
    this.statLine = line;
  }

  /**
   * The window begins in the first line that is equal to WY, while it is
   * switched on. From then on WY doesn't matter in this picture.
   *
   * It is compared at the beginning of each line and after each change, but on
   * the Color not in a line's last few clocks (Gambatte: window/arg/late_wy_*).
   */
  private checkWindowLine(): void {
    if (this.color && this.dot > WINDOW_CHECK_ENDS) return;
    if (this.line === this.regs.wy && this.regs.lcdc & Lcdc.Window) this.pipeline.windowReached = true;
  }

  // ==========================================================================
  // What the CPU sees
  // ==========================================================================

  readVram(addr: number): number {
    return this.vramReadClosed ? 0xff : this.regs.vram[addr];
  }

  writeVram(addr: number, value: number): void {
    if (!this.vramWriteClosed) this.regs.vram[addr] = value;
  }

  readOam(addr: number): number {
    return this.oamReadClosed ? 0xff : this.regs.oam[addr];
  }

  writeOam(addr: number, value: number): void {
    if (!this.oamWriteClosed) this.regs.oam[addr] = value;
  }

  /** $FF40-$FF4B, without $FF46. */
  read(addr: number): number {
    const { regs } = this;
    switch (addr) {
      case 0xff40: return regs.lcdc;
      case 0xff41: return 0x80 | this.statEnable | (this.lycFlag ? 4 : 0) | this.mode;
      case 0xff42: return regs.scy;
      case 0xff43: return regs.scx;
      case 0xff44: return this.ly;
      case 0xff45: return this.lyc;
      case 0xff47: return regs.bgp;
      case 0xff48: return regs.obp0;
      case 0xff49: return regs.obp1;
      case 0xff4a: return regs.wy;
      default: return regs.wx;
    }
  }

  /** Only used within a single write. */
  private beforeFirstDot = false;
  /** The address of a write that isn't finished, or 0. */
  late = 0;
  private lateValue = 0;

  /**
   * A write to one of the same registers. The value is on the wires for the
   * second half of the M-cycle, and the parts of the PPU take it over at
   * different moments. While a line is being drawn, that makes a visible
   * difference. So the bus calls this three times, with 2, 1 and 0 clocks left
   * (`left`), and finishWrite() a clock after that (-1).
   *
   *                          first Game Boy   Color   Color, double speed
   *   what the fetcher uses        2            0             1
   *   what the mixer uses          1            0             1
   *   palettes                   2 and 1        2             2
   *   STAT, LYC                    0           -1             0
   *   WY                           0           -1            -1
   *   WX                           0            0             0
   *
   * The first three come from the pictures of Mealybug Tearoom and AGE. For the
   * Color that is revision D and E of the chip; C takes the palettes later. The
   * others are from Gambatte (lycEnable, m1, window).
   */
  write(addr: number, value: number, left: number): void {
    const { regs, color } = this;
    const fetcher = !color ? 2 : this.fast ? 1 : 0;
    const mixer = !color || this.fast ? 1 : 0;
    const stat = color && !this.fast ? -1 : 0;
    const wy = color ? -1 : 0;
    if (left === 2) this.beforeFirstDot = this.pipeline.lx === 0;
    if (left === 0 && color) {
      this.late = addr;
      this.lateValue = value;
    }
    switch (addr) {
      case 0xff40:
        if (left === fetcher && !color) {
          regs.lcdc = (regs.lcdc & ~FETCHER_BITS) | (value & FETCHER_BITS);
          if (!(value & Lcdc.Objects)) this.pipeline.dropObject();
        }
        if (left === mixer) this.writeLcdc(value);
        break;
      case 0xff41:
        if (left === stat) this.writeStat(value);
        break;
      case 0xff42:
        if (left === fetcher) regs.scy = value;
        break;
      case 0xff43:
        if (left === fetcher) regs.scx = value;
        break;
      case 0xff45:
        if (left !== stat) break;
        this.lyc = value;
        if (this.on) this.updateStat();
        break;
      case 0xff47:
        regs.bgp = this.newPalette(regs.bgp, value, left);
        break;
      case 0xff48:
        regs.obp0 = this.newPalette(regs.obp0, value, left);
        break;
      case 0xff49:
        regs.obp1 = this.newPalette(regs.obp1, value, left);
        break;
      case 0xff4a:
        if (left !== wy) break;
        regs.wy = value;
        if (this.on) this.checkWindowLine();
        break;
      case 0xff4b:
        if (left === 0) regs.wx = value;
        break;
    }
    if (left === 1 && !color && this.beforeFirstDot && this.pipeline.lx === 1) this.pipeline.redrawFirstDot();
  }

  /** The first clock after the M-cycle with the write has passed. */
  finishWrite(): void {
    const addr = this.late;
    this.late = 0;
    this.write(addr, this.lateValue, -1);
  }

  /** On the first Game Boy, old and new value are both there for a clock, and
   *  the bits are joined with OR (m3_bgp_change). */
  private newPalette(old: number, value: number, left: number): number {
    if (this.color) return left === 2 ? value : old;
    return left === 2 ? old | value : left === 1 ? value : old;
  }

  private writeStat(value: number): void {
    if (!this.color && this.on) {
      // A bug of the first Game Boy: for a clock, all four interrupts are
      // switched on, whatever is being written. If one of the conditions is
      // true just then, that causes an interrupt. Road Rash and Xerd no
      // Densetsu rely on it by accident, and so don't run on a Color.
      this.statEnable = 0x78;
      this.updateStat();
    }
    this.statEnable = value & 0x78;
    if (this.on) this.updateStat();
  }

  private writeLcdc(value: number): void {
    this.regs.lcdc = value;
    const on = (value & Lcdc.On) !== 0;
    if (on !== this.on) {
      if (on) this.switchOn();
      else this.switchOff();
    } else if (on) {
      this.checkWindowLine();
    }
  }

  private switchOn(): void {
    this.on = true;
    this.line = this.ly = 0;
    // The Color usually notices a clock later, and starts one further on.
    this.dot = this.color && !this.fast ? FIRST_LINE_START + 1 : FIRST_LINE_START;
    this.firstLine = true;
    this.compared = 0;
    this.irqMode = -1;
    this.pipeline.objectCount = 0;
    this.pipeline.hidden = true;
    this.pipeline.newPicture();
    this.checkWindowLine();
    this.updateStat();
  }

  /** Stops at once, wherever the PPU is. Nintendo forbade it outside VBlank:
   *  a line that keeps its voltage damages the crystals. */
  private switchOff(): void {
    this.on = false;
    this.line = this.ly = this.dot = 0;
    this.mode = 0;
    this.irqMode = -1;
    this.drawing = false;
    this.sinceDrawing = 0;
    this.hblank = false;
    this.offClocks = 0;
    // The comparison with LYC freezes as it is. If it was equal, and is again
    // when the LCD comes back on, that isn't a new event (mooneye:
    // acceptance/ppu/stat_lyc_onoff).
    this.compared = NO_LINE;
    this.statLine = this.lycIrq && (this.statEnable & Enable.Lyc) !== 0;
    this.oamReadClosed = this.oamWriteClosed = false;
    this.vramReadClosed = this.vramWriteClosed = false;
    this.palettesClosed = false;
    this.blank();
  }

  // ---- the Color's palette registers, $FF68-$FF6B -----------------------------------

  readPalette(addr: number): number {
    const half = (addr >> 1) & 1;
    if (!(addr & 1)) return this.palettes.readSelect(half);
    return this.palettesClosed ? 0xff : this.palettes.readData(half);
  }

  writePalette(addr: number, value: number): void {
    const half = (addr >> 1) & 1;
    if (addr & 1) this.palettes.writeData(half, value, this.palettesClosed);
    else this.palettes.writeSelect(half, value);
  }

  // ---- after the boot ROM --------------------------------------------------------------

  /** The state in which the boot ROM leaves the PPU: running, at this point of
   *  VBlank. */
  startAt(line: number, dot: number): void {
    this.regs.lcdc = 0x91;
    this.on = true;
    this.line = line;
    this.dot = dot;
    this.ly = this.compared = line === LINES - 1 ? 0 : line; // see lastLine()
    this.mode = this.irqMode = 1;
    this.updateStat();
  }

  // ---- savestate -----------------------------------------------------------------------

  saveState(w: StateWriter): void {
    this.regs.saveState(w);
    this.palettes.saveState(w);
    this.pipeline.saveState(w);
    w.f64(this.frame);
    w.u32(this.offClocks);
    w.u16(this.dot);
    w.u16(this.late);
    w.u8(this.lateValue);
    for (const v of [this.line, this.ly, this.lyc, this.statEnable, this.mode, this.sinceDrawing]) w.u8(v);
    w.i32(this.compared);
    w.i32(this.irqMode);
    for (const v of [
      this.on, this.lycFlag, this.lycIrq, this.statLine, this.drawing, this.firstLine, this.oamReadClosed,
      this.oamWriteClosed, this.vramReadClosed, this.vramWriteClosed, this.palettesClosed, this.hblank,
    ]) w.bool(v);
    // The picture too: it is what a paused game shows after loading.
    w.bytes(new Uint8Array(this.screen.buffer));
  }

  loadState(r: StateReader): void {
    this.regs.loadState(r);
    this.palettes.loadState(r);
    this.pipeline.loadState(r);
    this.frame = r.f64();
    this.offClocks = r.u32();
    this.dot = r.u16();
    this.late = r.u16();
    this.lateValue = r.u8();
    this.line = r.u8();
    this.ly = r.u8();
    this.lyc = r.u8();
    this.statEnable = r.u8();
    this.mode = r.u8();
    this.sinceDrawing = r.u8();
    this.compared = r.i32();
    this.irqMode = r.i32();
    this.on = r.bool();
    this.lycFlag = r.bool();
    this.lycIrq = r.bool();
    this.statLine = r.bool();
    this.drawing = r.bool();
    this.firstLine = r.bool();
    this.oamReadClosed = r.bool();
    this.oamWriteClosed = r.bool();
    this.vramReadClosed = r.bool();
    this.vramWriteClosed = r.bool();
    this.palettesClosed = r.bool();
    this.hblank = r.bool();
    r.bytes(new Uint8Array(this.screen.buffer));
  }
}
