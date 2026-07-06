/**
 * The S-PPU (5C77/5C78 pair) — the SNES picture processor.
 *
 * Compared to the NES PPU this is a different philosophy: not one
 * background and a sprite mux, but a COMPOSITOR. Up to four background
 * layers (depth 2/4/8 bpp by mode) plus a 128-sprite layer each produce
 * a pixel; per-mode priority tables interleave them; two WINDOWS can
 * mask any layer with boolean combinations; and the result is actually
 * TWO screens — "main" and "sub" — that COLOR MATH adds or subtracts
 * per pixel (that's every transparency, glow and shadow effect on the
 * console). Mode 7 swaps the tile engines for an affine-transformed
 * 1024x1024 map — the racing-game floor.
 *
 * == Rendering model ==
 *
 * Scanline-at-once: the bus calls renderLine(v) as each visible line
 * begins, after the previous line's HDMA writes landed — which is the
 * granularity games actually program against (HDMA gradients, raster
 * scrolls). Mid-LINE register beats (very rare on SNES; the CPU is too
 * slow for them) are out of scope for v1 and documented as such.
 *
 * Resolution: 256x224 progressive (the dominant configuration). The
 * hires modes 5/6 and interlace render their 256-wide approximation
 * for now — listed in SNES-PLAN.md as follow-ups.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

const W = 256;
const H = 224;

/** Per-mode BG bit depths (0 = layer absent). */
const MODE_BPP: readonly (readonly number[])[] = [
  [2, 2, 2, 2], // mode 0
  [4, 4, 2, 0], // mode 1
  [4, 4, 0, 0], // mode 2 (+opt)
  [8, 4, 0, 0], // mode 3
  [8, 2, 0, 0], // mode 4 (+opt)
  [4, 2, 0, 0], // mode 5 (hires)
  [4, 0, 0, 0], // mode 6 (hires+opt)
  [8, 0, 0, 0], // mode 7 (affine)
];

/** Sprite size pairs per OBSEL bits 5-7: [small, large] in pixels. */
const OBJ_SIZES: readonly (readonly [number, number])[] = [
  [8, 16], [8, 32], [8, 64], [16, 32],
  [16, 64], [32, 64], [16, 32], [16, 32],
];

export class SPpu {
  readonly vram = new Uint16Array(0x8000); // 32K words
  readonly oam = new Uint8Array(544);
  readonly cgram = new Uint16Array(256);

  readonly framebuffer: Uint32Array;

  // ---- registers -----------------------------------------------------------
  forceBlank = true;
  brightness = 0;
  private objSel = 0;
  private oamAddrReload = 0;
  private oamAddr = 0; // byte address 0-543
  private oamLatch = 0;
  private bgMode = 0;
  private bg3Priority = false;
  /** Last byte written to $211C — the live multiplier for $2134-6. */
  private m7bLatest = 0;
  private bigTiles = 0; // BGMODE bits 4-7
  private mosaic = 0;
  private bgSc = new Uint8Array(4); // tilemap base/size
  private bgNba = new Uint8Array(4); // chr base
  private hofs = new Int32Array(4);
  private vofs = new Int32Array(4);
  private scrollPrev = 0;
  private scrollPrev2 = 0;
  private vmain = 0;
  private vmaddr = 0;
  private vramPrefetch = 0;
  private m7sel = 0;
  private m7 = new Int32Array(4); // A,B,C,D (16-bit signed 8.8)
  private m7x = 0;
  private m7y = 0;
  private m7Prev = 0;
  private cgAdd = 0;
  private cgLatch = 0;
  private cgLow = 0;
  private w12sel = 0;
  private w34sel = 0;
  private wobjsel = 0;
  private wh = new Uint8Array(4);
  private wbglog = 0;
  private wobjlog = 0;
  private tm = 0;
  private ts = 0;
  private tmw = 0;
  private tsw = 0;
  private cgwsel = 0;
  private cgadsub = 0;
  private fixedColor = 0; // 15-bit BGR
  private setini = 0;
  /** Sprite range/time overflow flags (STAT77). */
  private rangeOver = false;
  private timeOver = false;
  /** H/V latches ($2137 → $213C/D). */
  private latchedH = 0;
  private latchedV = 0;
  private hvLatched = false;
  private ophctFlip = false;
  private opvctFlip = false;

  /** MDR for PPU open bus (PPU1). */
  private ppu1Mdr = 0;

  // Scanline work buffers (no per-frame allocation).
  private mainColor = new Uint16Array(W);
  private mainPrio = new Uint8Array(W);
  private mainLayer = new Uint8Array(W);
  private subColor = new Uint16Array(W);
  private subPrio = new Uint8Array(W);
  private subLayer = new Uint8Array(W);
  private objColor = new Uint16Array(W);
  private objPrio = new Int8Array(W);
  private objPal = new Uint8Array(W);
  private winBuf = new Uint8Array(W);
  /** Color window membership per pixel (copied out of winBuf each line;
   *  transient like the other scanline scratch — never serialized). */
  private colorWin = new Uint8Array(W);

  /** Current H/V for the latch ($2137) — provided by the bus. */
  getCounters: () => { h: number; v: number } = () => ({ h: 0, v: 0 });

  constructor(framebuffer: Uint32Array) {
    this.framebuffer = framebuffer;
  }

  // ==========================================================================
  // Register interface ($2100-$213F)
  // ==========================================================================

  read(addr: number): number {
    switch (addr) {
      case 0x2134: case 0x2135: case 0x2136: {
        // Mode 7 multiply: M7A (16-bit signed) × the most recent BYTE
        // written to $211C (signed 8) — not the assembled 16-bit M7B!
        // After the usual "M7A lo, M7A hi, M7B once" sequence the
        // write-twice latch leaves M7B's low byte holding M7A's high
        // byte, so using m7[1] multiplies by garbage. Games (ALTTP
        // among them) use this as a free 16×8 multiplier for ordinary
        // game math, far from mode 7 rendering.
        const a = (this.m7[0] << 16) >> 16;
        const b = (this.m7bLatest << 24) >> 24;
        const r = (a * b) & 0xffffff;
        this.ppu1Mdr = (r >> ((addr - 0x2134) * 8)) & 0xff;
        return this.ppu1Mdr;
      }
      case 0x2137: { // SLHV — latch the counters
        const { h, v } = this.getCounters();
        this.latchedH = h;
        this.latchedV = v;
        this.hvLatched = true;
        return -1; // open bus
      }
      case 0x2138: { // OAMDATAREAD
        const v = this.oam[this.oamAddr < 544 ? this.oamAddr : this.oamAddr % 544];
        this.oamAddr = (this.oamAddr + 1) % 544;
        this.ppu1Mdr = v;
        return v;
      }
      case 0x2139: { // VMDATALREAD (prefetched)
        const v = this.vramPrefetch & 0xff;
        if ((this.vmain & 0x80) === 0) this.vramStep(true);
        this.ppu1Mdr = v;
        return v;
      }
      case 0x213a: {
        const v = (this.vramPrefetch >> 8) & 0xff;
        if ((this.vmain & 0x80) !== 0) this.vramStep(true);
        this.ppu1Mdr = v;
        return v;
      }
      case 0x213b: { // CGDATAREAD (15-bit, two reads)
        let v: number;
        if (this.cgLatch === 0) {
          v = this.cgram[this.cgAdd] & 0xff;
          this.cgLatch = 1;
        } else {
          v = (this.cgram[this.cgAdd] >> 8) & 0x7f;
          this.cgLatch = 0;
          this.cgAdd = (this.cgAdd + 1) & 0xff;
        }
        return v;
      }
      case 0x213c: { // OPHCT
        const v = this.ophctFlip ? (this.latchedH >> 8) & 1 : this.latchedH & 0xff;
        this.ophctFlip = !this.ophctFlip;
        return v;
      }
      case 0x213d: { // OPVCT
        const v = this.opvctFlip ? (this.latchedV >> 8) & 1 : this.latchedV & 0xff;
        this.opvctFlip = !this.opvctFlip;
        return v;
      }
      case 0x213e: // STAT77
        return (this.timeOver ? 0x80 : 0) | (this.rangeOver ? 0x40 : 0) | 0x01;
      case 0x213f: { // STAT78
        const v = (this.hvLatched ? 0x40 : 0) | 0x03;
        this.hvLatched = false;
        this.ophctFlip = false;
        this.opvctFlip = false;
        return v;
      }
      default:
        return -1; // open bus
    }
  }

  write(addr: number, v: number): void {
    switch (addr) {
      case 0x2100:
        this.forceBlank = (v & 0x80) !== 0;
        this.brightness = v & 0x0f;
        break;
      case 0x2101: this.objSel = v; break;
      case 0x2102:
        this.oamAddrReload = (this.oamAddrReload & 0x100) | v;
        this.oamAddr = (this.oamAddrReload << 1) % 544;
        break;
      case 0x2103:
        this.oamAddrReload = (this.oamAddrReload & 0xff) | ((v & 1) << 8);
        this.oamAddr = (this.oamAddrReload << 1) % 544;
        break;
      case 0x2104: // OAMDATA: low table writes are latched in pairs
        if (this.oamAddr >= 512) {
          this.oam[512 + (this.oamAddr % 32)] = v;
        } else if ((this.oamAddr & 1) === 0) {
          this.oamLatch = v;
        } else {
          this.oam[this.oamAddr - 1] = this.oamLatch;
          this.oam[this.oamAddr] = v;
        }
        this.oamAddr = (this.oamAddr + 1) % 544;
        break;
      case 0x2105:
        this.bgMode = v & 7;
        this.bg3Priority = (v & 0x08) !== 0;
        this.bigTiles = v >> 4;
        break;
      case 0x2106: this.mosaic = v; break;
      case 0x2107: case 0x2108: case 0x2109: case 0x210a:
        this.bgSc[addr - 0x2107] = v;
        break;
      case 0x210b:
        this.bgNba[0] = v & 0x0f;
        this.bgNba[1] = v >> 4;
        break;
      case 0x210c:
        this.bgNba[2] = v & 0x0f;
        this.bgNba[3] = v >> 4;
        break;
      case 0x210d: case 0x210f: case 0x2111: case 0x2113: {
        // BGnHOFS: 10-bit, write-twice with the infamous shared latch.
        const i = (addr - 0x210d) >> 1;
        this.hofs[i] = ((v << 8) | (this.scrollPrev & ~7) | (this.scrollPrev2 & 7)) & 0x3ff;
        this.scrollPrev = v;
        this.scrollPrev2 = v;
        if (addr === 0x210d) this.m7Write(0x210d, v); // also M7HOFS
        break;
      }
      case 0x210e: case 0x2110: case 0x2112: case 0x2114: {
        const i = (addr - 0x210e) >> 1;
        this.vofs[i] = ((v << 8) | this.scrollPrev) & 0x3ff;
        this.scrollPrev = v;
        if (addr === 0x210e) this.m7Write(0x210e, v);
        break;
      }
      case 0x2115: this.vmain = v; break;
      case 0x2116:
        this.vmaddr = (this.vmaddr & 0x7f00) | v;
        this.vramPrefetch = this.vram[this.vmaddr & 0x7fff];
        break;
      case 0x2117:
        this.vmaddr = (this.vmaddr & 0x00ff) | ((v & 0x7f) << 8);
        this.vramPrefetch = this.vram[this.vmaddr & 0x7fff];
        break;
      case 0x2118: { // VMDATAL
        const a = this.translateVram(this.vmaddr) & 0x7fff;
        this.vram[a] = (this.vram[a] & 0xff00) | v;
        if ((this.vmain & 0x80) === 0) this.vramStep(false);
        break;
      }
      case 0x2119: { // VMDATAH
        const a = this.translateVram(this.vmaddr) & 0x7fff;
        this.vram[a] = (this.vram[a] & 0x00ff) | (v << 8);
        if ((this.vmain & 0x80) !== 0) this.vramStep(false);
        break;
      }
      case 0x211a: this.m7sel = v; break;
      case 0x211b: case 0x211c: case 0x211d: case 0x211e: {
        const i = addr - 0x211b;
        this.m7[i] = ((v << 8) | this.m7Prev) << 16 >> 16;
        this.m7Prev = v;
        // $211C doubles as the multiplier port: every byte written is
        // the new 8-bit operand for $2134-$2136 (see the read side).
        if (addr === 0x211c) this.m7bLatest = v;
        break;
      }
      case 0x211f:
        this.m7x = (((v & 0x1f) << 8) | this.m7Prev) << 19 >> 19;
        this.m7Prev = v;
        break;
      case 0x2120:
        this.m7y = (((v & 0x1f) << 8) | this.m7Prev) << 19 >> 19;
        this.m7Prev = v;
        break;
      case 0x2121:
        this.cgAdd = v;
        this.cgLatch = 0;
        break;
      case 0x2122:
        if (this.cgLatch === 0) {
          this.cgLatch = 1;
          this.cgLow = v;
        } else {
          this.cgram[this.cgAdd] = ((v & 0x7f) << 8) | this.cgLow;
          this.cgLatch = 0;
          this.cgAdd = (this.cgAdd + 1) & 0xff;
        }
        break;
      case 0x2123: this.w12sel = v; break;
      case 0x2124: this.w34sel = v; break;
      case 0x2125: this.wobjsel = v; break;
      case 0x2126: case 0x2127: case 0x2128: case 0x2129:
        this.wh[addr - 0x2126] = v;
        break;
      case 0x212a: this.wbglog = v; break;
      case 0x212b: this.wobjlog = v; break;
      case 0x212c: this.tm = v; break;
      case 0x212d: this.ts = v; break;
      case 0x212e: this.tmw = v; break;
      case 0x212f: this.tsw = v; break;
      case 0x2130: this.cgwsel = v; break;
      case 0x2131: this.cgadsub = v; break;
      case 0x2132: { // COLDATA: intensity into selected channels
        const intensity = v & 0x1f;
        if (v & 0x20) this.fixedColor = (this.fixedColor & 0x7fe0) | intensity;
        if (v & 0x40) this.fixedColor = (this.fixedColor & 0x7c1f) | (intensity << 5);
        if (v & 0x80) this.fixedColor = (this.fixedColor & 0x03ff) | (intensity << 10);
        break;
      }
      case 0x2133: this.setini = v; break;
    }
  }

  /** M7HOFS/M7VOFS share $210D/$210E with BG1 scroll (13-bit signed). */
  private m7hofs = 0;
  private m7vofs = 0;
  private m7Write(addr: number, v: number): void {
    const val = (((v & 0x1f) << 8) | this.m7Prev) << 19 >> 19;
    if (addr === 0x210d) this.m7hofs = val;
    else this.m7vofs = val;
    this.m7Prev = v;
  }

  private vramStep(prefetch: boolean): void {
    const steps = [1, 32, 128, 128];
    this.vmaddr = (this.vmaddr + steps[this.vmain & 3]) & 0xffff;
    if (prefetch) {
      this.vramPrefetch = this.vram[this.translateVram(this.vmaddr) & 0x7fff];
    }
  }

  /** VMAIN bits 2-3: address remapping (bitmap-friendly layouts). */
  private translateVram(a: number): number {
    switch ((this.vmain >> 2) & 3) {
      case 1: return (a & 0xff00) | ((a & 0xe0) >> 5) | ((a & 0x1f) << 3);
      case 2: return (a & 0xfe00) | ((a & 0x1c0) >> 6) | ((a & 0x3f) << 3);
      case 3: return (a & 0xfc00) | ((a & 0x380) >> 7) | ((a & 0x7f) << 3);
      default: return a;
    }
  }

  /** Called at the start of each frame (V=0). */
  frameStart(): void {
    this.rangeOver = false;
    this.timeOver = false;
    if (!this.forceBlank) this.oamAddr = (this.oamAddrReload << 1) % 544;
  }

  // ==========================================================================
  // Scanline rendering
  // ==========================================================================

  renderLine(line: number): void {
    if (line < 1 || line > H) return;
    const y = line - 1; // display line 0 = V counter 1
    const fbBase = y * W;

    if (this.forceBlank) {
      this.framebuffer.fill(0xff000000, fbBase, fbBase + W);
      return;
    }

    // Backdrop fills both screens.
    const backdrop = this.cgram[0];
    this.mainColor.fill(backdrop);
    this.mainPrio.fill(0);
    this.mainLayer.fill(5); // 5 = backdrop
    // Sub-screen backdrop is the fixed color (colorMath() falls back
    // to it for empty sub pixels in add-subscreen mode anyway).
    this.subColor.fill(this.fixedColor);
    this.subPrio.fill(0);
    this.subLayer.fill(5);

    // Layer compositing, lowest priority first so later wins.
    this.composeBackgrounds(y);
    this.composeSprites(y);

    // The color window ($2130 bits 4-7 consult it per pixel). buildWindow
    // returns the SHARED winBuf scratch, so copy it out.
    this.colorWin.set(this.buildWindow(5));

    // Color math + brightness → RGBA out.
    const bright = this.brightness;
    for (let x = 0; x < W; x++) {
      const color = this.colorMath(x);
      this.framebuffer[fbBase + x] = this.bgr15ToAbgr(color, bright);
    }
  }

  private bgr15ToAbgr(c: number, bright: number): number {
    // Brightness 0 is fully black on hardware; 15 is unattenuated.
    const scale = bright / 15;
    const r = Math.round((c & 0x1f) * 8.225 * scale);
    const g = Math.round(((c >> 5) & 0x1f) * 8.225 * scale);
    const b = Math.round(((c >> 10) & 0x1f) * 8.225 * scale);
    return 0xff000000 | (b << 16) | (g << 8) | r;
  }

  // ---- windows --------------------------------------------------------------

  /** Build the window mask for a layer (1 = inside the masking region). */
  private buildWindow(layer: number): Uint8Array {
    let sel: number;
    let logShift: number;
    if (layer < 4) {
      sel = layer < 2 ? this.w12sel : this.w34sel;
      if (layer & 1) sel >>= 4;
      logShift = layer * 2;
    } else {
      sel = layer === 4 ? this.wobjsel : this.wobjsel >> 4; // OBJ / color
      logShift = layer === 4 ? 0 : 2;
    }
    const w1On = (sel & 0x02) !== 0;
    const w1Inv = (sel & 0x01) !== 0;
    const w2On = (sel & 0x08) !== 0;
    const w2Inv = (sel & 0x04) !== 0;
    const log = ((layer < 4 ? this.wbglog : this.wobjlog) >> logShift) & 3;

    const buf = this.winBuf;
    if (!w1On && !w2On) {
      buf.fill(0);
      return buf;
    }
    for (let x = 0; x < W; x++) {
      let a = w1On ? (x >= this.wh[0] && x <= this.wh[1] ? 1 : 0) ^ (w1Inv ? 1 : 0) : -1;
      let b = w2On ? (x >= this.wh[2] && x <= this.wh[3] ? 1 : 0) ^ (w2Inv ? 1 : 0) : -1;
      let r: number;
      if (a < 0) r = b < 0 ? 0 : b;
      else if (b < 0) r = a;
      else {
        switch (log) {
          case 0: r = a | b; break;
          case 1: r = a & b; break;
          case 2: r = a ^ b; break;
          default: r = (a ^ b) ^ 1; break;
        }
      }
      buf[x] = r;
    }
    return buf;
  }

  // ---- background layers ---------------------------------------------------------

  private composeBackgrounds(y: number): void {
    if (this.bgMode === 7) {
      this.composeMode7(y);
      return;
    }
    const bpps = MODE_BPP[this.bgMode];
    for (let bg = 3; bg >= 0; bg--) {
      if (bpps[bg] === 0) continue;
      this.composeBgLayer(bg, bpps[bg], y);
    }
  }

  /**
   * Priority score for a BG pixel. Sprites score 3/6/9/12 (OBJ0-3);
   * these tables interleave the BGs to reproduce the hardware layering
   * exactly (fullsnes "Priority" table, front to back):
   *
   *   modes 0/1: OBJ3 BG1h BG2h OBJ2 BG1l BG2l OBJ1 BG3h BG4h OBJ0 BG3l BG4l
   *   modes 2-6: OBJ3 BG1h OBJ2 BG2h OBJ1 BG1l OBJ0 BG2l
   *
   * Mode 1's BG3-priority bit ($2105.3) hoists BG3 high-priority tiles
   * to the very FRONT — above OBJ3 too. That's the standard "HUD on
   * BG3" trick (ALTTP's hearts/rupees, Secret of Mana's menus): the
   * status bar must beat every sprite that wanders under it.
   */
  private bgPriority(bg: number, tilePrio: boolean): number {
    if (this.bgMode === 1 && bg === 2 && this.bg3Priority && tilePrio) {
      return 13; // in front of OBJ3's 12
    }
    if (this.bgMode <= 1) {
      return [8, 7, 2, 1][bg] + (tilePrio ? 3 : 0);
    }
    return (bg === 0 ? 5 : 2) + (tilePrio ? 6 : 0);
  }

  private composeBgLayer(bg: number, bpp: number, y: number): void {
    const onMain = (this.tm & (1 << bg)) !== 0;
    const onSub = (this.ts & (1 << bg)) !== 0;
    if (!onMain && !onSub) return;

    const win = this.buildWindow(bg);
    const maskMain = (this.tmw & (1 << bg)) !== 0;
    const maskSub = (this.tsw & (1 << bg)) !== 0;

    const mosaicOn = (this.mosaic & (1 << bg)) !== 0;
    const mosaicSize = (this.mosaic >> 4) + 1;
    const effY = mosaicOn ? y - (y % mosaicSize) : y;

    const tile16 = (this.bigTiles & (1 << bg)) !== 0;
    const tileSize = tile16 ? 16 : 8;
    const scBase = (this.bgSc[bg] & 0xfc) << 8; // word address
    const scSize = this.bgSc[bg] & 3;
    const chrBase = this.bgNba[bg] << 12;

    const hoff = this.hofs[bg];
    const voff = this.vofs[bg];
    const vpix = effY + voff;

    for (let x = 0; x < W; x++) {
      const hpix = x + hoff;
      let tx = (hpix / tileSize) | 0;
      let ty = (vpix / tileSize) | 0;

      // Tilemap screen selection (32x32 quadrants).
      let mapAddr = scBase;
      const sx = (tx >> 5) & 1;
      const sy = (ty >> 5) & 1;
      if (scSize === 1) mapAddr += sx * 0x400;
      else if (scSize === 2) mapAddr += sy * 0x400;
      else if (scSize === 3) mapAddr += sx * 0x400 + sy * 0x800;
      const entry = this.vram[(mapAddr + ((ty & 31) << 5) + (tx & 31)) & 0x7fff];

      const tilePrio = (entry & 0x2000) !== 0;
      const pal = (entry >> 10) & 7;
      const hflip = (entry & 0x4000) !== 0;
      const vflip = (entry & 0x8000) !== 0;
      let charNum = entry & 0x3ff;

      let px = hpix % tileSize;
      let py = vpix % tileSize;
      if (hflip) px = tileSize - 1 - px;
      if (vflip) py = tileSize - 1 - py;
      if (tile16) {
        if (px >= 8) { charNum += 1; px -= 8; }
        if (py >= 8) { charNum += 16; py -= 8; }
        charNum &= 0x3ff;
      }

      const colorIdx = this.fetchBgPixel(chrBase, charNum, bpp, px, py);
      if (colorIdx === 0) continue;

      // Palette index → CGRAM. Mode 0 gives each BG its own 32-color
      // region; direct color (mode 3/4 bit) skipped in v1.
      let cgIndex: number;
      if (bpp === 2) {
        cgIndex = (this.bgMode === 0 ? bg * 32 : 0) + pal * 4 + colorIdx;
      } else if (bpp === 4) {
        cgIndex = pal * 16 + colorIdx;
      } else {
        cgIndex = colorIdx;
      }
      const color = this.cgram[cgIndex & 0xff];
      const prio = this.bgPriority(bg, tilePrio);

      if (onMain && !(maskMain && win[x]) && prio > this.mainPrio[x]) {
        this.mainColor[x] = color;
        this.mainPrio[x] = prio;
        this.mainLayer[x] = bg;
      }
      if (onSub && !(maskSub && win[x]) && prio > this.subPrio[x]) {
        this.subColor[x] = color;
        this.subPrio[x] = prio;
        this.subLayer[x] = bg;
      }
    }
  }

  private fetchBgPixel(
    chrBase: number,
    charNum: number,
    bpp: number,
    px: number,
    py: number,
  ): number {
    const wordsPerTile = bpp * 4;
    const tileAddr = (chrBase + charNum * wordsPerTile) & 0x7fff;
    const shift = 7 - px;
    let color = 0;
    // Planes come in pairs per word row.
    const row0 = this.vram[(tileAddr + py) & 0x7fff];
    color |= (row0 >> shift) & 1;
    color |= ((row0 >> (8 + shift)) & 1) << 1;
    if (bpp >= 4) {
      const row1 = this.vram[(tileAddr + 8 + py) & 0x7fff];
      color |= ((row1 >> shift) & 1) << 2;
      color |= ((row1 >> (8 + shift)) & 1) << 3;
    }
    if (bpp === 8) {
      const row2 = this.vram[(tileAddr + 16 + py) & 0x7fff];
      const row3 = this.vram[(tileAddr + 24 + py) & 0x7fff];
      color |= ((row2 >> shift) & 1) << 4;
      color |= ((row2 >> (8 + shift)) & 1) << 5;
      color |= ((row3 >> shift) & 1) << 6;
      color |= ((row3 >> (8 + shift)) & 1) << 7;
    }
    return color;
  }

  // ---- mode 7 ----------------------------------------------------------------------

  private composeMode7(y: number): void {
    const onMain = (this.tm & 1) !== 0;
    const onSub = (this.ts & 1) !== 0;
    if (!onMain && !onSub) return;
    const win = this.buildWindow(0);
    const maskMain = (this.tmw & 1) !== 0;
    const maskSub = (this.tsw & 1) !== 0;

    const xflip = (this.m7sel & 1) !== 0;
    const yflip = (this.m7sel & 2) !== 0;
    const wrap = (this.m7sel & 0x80) === 0;
    const fillZero = (this.m7sel & 0x40) === 0;

    const clip = (v: number) => ((v & 0x2000) !== 0 ? v | ~0x3ff : v & 0x3ff);
    const hofs = this.m7hofs;
    const vofs = this.m7vofs;
    const cx = this.m7x;
    const cy = this.m7y;

    const sy = yflip ? 255 - (y + 1) : y + 1; // V counter line
    const dy = clip(vofs - cy) + sy - 0; // hardware adds line later

    for (let x = 0; x < W; x++) {
      const sx = xflip ? 255 - x : x;
      const dx = clip(hofs - cx) + sx;

      let mx = ((this.m7[0] * dx) + (this.m7[1] * dy) >> 8) + cx;
      let my = ((this.m7[2] * dx) + (this.m7[3] * dy) >> 8) + cy;

      let colorIdx = 0;
      const tx = mx >> 3;
      const ty = my >> 3;
      if (wrap || (mx >= 0 && mx < 1024 && my >= 0 && my < 1024)) {
        const tile = this.vram[(((ty & 127) << 7) | (tx & 127)) & 0x7fff] & 0xff;
        colorIdx = this.vram[((tile << 6) | ((my & 7) << 3) | (mx & 7)) & 0x7fff] >> 8;
      } else if (!fillZero) {
        const tile = 0;
        colorIdx = this.vram[((tile << 6) | ((my & 7) << 3) | (mx & 7)) & 0x7fff] >> 8;
      }
      if (colorIdx === 0) continue;
      const color = this.cgram[colorIdx];
      // Mode 7's single BG sits between OBJ1 and OBJ0 — only
      // priority-0 sprites go behind the plane.
      const prio = 5;
      if (onMain && !(maskMain && win[x]) && prio > this.mainPrio[x]) {
        this.mainColor[x] = color;
        this.mainPrio[x] = prio;
        this.mainLayer[x] = 0;
      }
      if (onSub && !(maskSub && win[x]) && prio > this.subPrio[x]) {
        this.subColor[x] = color;
        this.subPrio[x] = prio;
        this.subLayer[x] = 0;
      }
    }
  }

  // ---- sprites ----------------------------------------------------------------------

  private composeSprites(y: number): void {
    const onMain = (this.tm & 0x10) !== 0;
    const onSub = (this.ts & 0x10) !== 0;
    if (!onMain && !onSub) return;

    this.objColor.fill(0);
    this.objPrio.fill(-1);

    const sizes = OBJ_SIZES[(this.objSel >> 5) & 7];
    const nameBase = (this.objSel & 7) << 13;
    const nameSelect = ((this.objSel >> 3) & 3) + 1;

    let found = 0;
    for (let i = 0; i < 128; i++) {
      const o = i << 2;
      const yPos = this.oam[o + 1];
      const high = (this.oam[512 + (i >> 2)] >> ((i & 3) * 2)) & 3;
      const large = (high & 2) !== 0;
      const size = sizes[large ? 1 : 0];

      // Y wraps through 256; sprites appear one line below their Y.
      const row = (y - yPos) & 0xff;
      if (row >= size) continue;
      if (++found > 32) {
        this.rangeOver = true;
        break;
      }

      let xPos = this.oam[o];
      if (high & 1) xPos -= 256; // 9-bit signed X
      const tile = this.oam[o + 2];
      const attr = this.oam[o + 3];
      const pal = (attr >> 1) & 7;
      const prio = (attr >> 4) & 3;
      const hflip = (attr & 0x40) !== 0;
      const vflip = (attr & 0x80) !== 0;

      let py = vflip ? size - 1 - row : row;
      const tileBase =
        nameBase + ((attr & 1) !== 0 ? nameSelect << 12 : 0);

      for (let px = 0; px < size; px++) {
        const x = xPos + px;
        if (x < 0 || x >= W) continue;
        if (this.objPrio[x] >= 0) continue; // first sprite wins per pixel

        const ex = hflip ? size - 1 - px : px;
        const tileX = (tile + (ex >> 3)) & 0x0f;
        const tileY = ((tile >> 4) + (py >> 3)) & 0x0f;
        const charAddr = (tileBase + ((tileY << 4) | tileX) * 16) & 0x7fff;

        const shift = 7 - (ex & 7);
        const row0 = this.vram[(charAddr + (py & 7)) & 0x7fff];
        const row1 = this.vram[(charAddr + 8 + (py & 7)) & 0x7fff];
        const color =
          ((row0 >> shift) & 1) |
          (((row0 >> (8 + shift)) & 1) << 1) |
          (((row1 >> shift) & 1) << 2) |
          (((row1 >> (8 + shift)) & 1) << 3);
        if (color === 0) continue;

        this.objColor[x] = this.cgram[128 + pal * 16 + color];
        this.objPrio[x] = prio;
        this.objPal[x] = pal;
      }
    }

    // Merge the sprite line over the BG buffers. OBJ priorities 0-3
    // interleave with BG priorities; this monotone mapping reproduces
    // the documented order for the modes in scope.
    const win = this.buildWindow(4);
    const maskMain = (this.tmw & 0x10) !== 0;
    const maskSub = (this.tsw & 0x10) !== 0;
    for (let x = 0; x < W; x++) {
      const p = this.objPrio[x];
      if (p < 0) continue;
      const prio = 3 + p * 3; // 3,6,9,12 vs BG 1..12
      const color = this.objColor[x];
      if (onMain && !(maskMain && win[x]) && prio > this.mainPrio[x]) {
        this.mainColor[x] = color;
        this.mainPrio[x] = prio;
        this.mainLayer[x] = 4;
      }
      if (onSub && !(maskSub && win[x]) && prio > this.subPrio[x]) {
        this.subColor[x] = color;
        this.subPrio[x] = prio;
        this.subLayer[x] = 4;
      }
    }
  }

  // ---- color math ------------------------------------------------------------------------

  private colorMath(x: number): number {
    // CGWSEL $2130 bits 4-7 gate everything on the COLOR WINDOW. Note the
    // two fields' value orderings run in opposite directions (the classic
    // trap — ALTTP's spotlight wipe pinned the polarity empirically: it
    // plays with $2130=$82, so force-black value 2 must mean "inside"):
    //   bits 7-6 force main black: 0=never 1=outside 2=inside 3=always
    //   bits 5-4 math enable:      0=always 1=inside 2=outside 3=never
    const win = this.colorWin[x];
    const fb = (this.cgwsel >> 6) & 3;
    const forceBlack =
      fb === 3 || (fb === 2 && win !== 0) || (fb === 1 && win === 0);
    // Force-black replaces the main pixel BEFORE math, so an enabled math
    // layer still adds the sub screen onto black (the spotlight/fade path:
    // black outside the circle, cross-dissolves still work).
    const main = forceBlack ? 0 : this.mainColor[x];
    const me = (this.cgwsel >> 4) & 3;
    const mathAllowed =
      me === 0 || (me === 1 && win !== 0) || (me === 2 && win === 0);
    if (!mathAllowed) return main;

    const layer = this.mainLayer[x];
    // Which layers participate ($2131 bits; bit5 = backdrop).
    const enableBit =
      layer === 5 ? 0x20 : layer === 4 ? 0x10 : 1 << layer;
    if ((this.cgadsub & enableBit) === 0) return main;
    // Sprites with palettes 0-3 never participate.
    if (layer === 4 && this.objPal[x] < 4) return main;

    // "Add subscreen" vs fixed color:
    const useSub = (this.cgwsel & 0x02) !== 0;
    const operand =
      useSub && this.subLayer[x] !== 5 ? this.subColor[x] : this.fixedColor;
    const halve =
      (this.cgadsub & 0x40) !== 0 && !(useSub && this.subLayer[x] === 5);

    let r = main & 0x1f;
    let g = (main >> 5) & 0x1f;
    let b = (main >> 10) & 0x1f;
    const or = operand & 0x1f;
    const og = (operand >> 5) & 0x1f;
    const ob = (operand >> 10) & 0x1f;

    if ((this.cgadsub & 0x80) !== 0) {
      r -= or; g -= og; b -= ob;
      if (halve) { r >>= 1; g >>= 1; b >>= 1; }
      r = Math.max(0, r); g = Math.max(0, g); b = Math.max(0, b);
    } else {
      r += or; g += og; b += ob;
      if (halve) { r >>= 1; g >>= 1; b >>= 1; }
      r = Math.min(31, r); g = Math.min(31, g); b = Math.min(31, b);
    }
    return r | (g << 5) | (b << 10);
  }

  // ==========================================================================
  // Savestate
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.bytes(new Uint8Array(this.vram.buffer, 0, this.vram.byteLength));
    w.bytes(this.oam);
    w.bytes(new Uint8Array(this.cgram.buffer, 0, this.cgram.byteLength));
    w.bool(this.forceBlank);
    w.u8(this.brightness);
    w.u8(this.objSel);
    w.u16(this.oamAddrReload);
    w.u16(this.oamAddr);
    w.u8(this.oamLatch);
    w.u8(this.bgMode);
    w.bool(this.bg3Priority);
    w.u8(this.bigTiles);
    w.u8(this.mosaic);
    w.bytes(this.bgSc);
    w.bytes(this.bgNba);
    this.hofs.forEach((v) => w.i32(v));
    this.vofs.forEach((v) => w.i32(v));
    w.u8(this.scrollPrev);
    w.u8(this.scrollPrev2);
    w.u8(this.vmain);
    w.u16(this.vmaddr);
    w.u16(this.vramPrefetch);
    w.u8(this.m7sel);
    this.m7.forEach((v) => w.i32(v));
    w.i32(this.m7x);
    w.i32(this.m7y);
    w.u8(this.m7Prev);
    w.u8(this.m7bLatest);
    w.i32(this.m7hofs);
    w.i32(this.m7vofs);
    w.u8(this.cgAdd);
    w.u8(this.cgLatch);
    w.u8(this.cgLow);
    w.u8(this.w12sel);
    w.u8(this.w34sel);
    w.u8(this.wobjsel);
    w.bytes(this.wh);
    w.u8(this.wbglog);
    w.u8(this.wobjlog);
    w.u8(this.tm);
    w.u8(this.ts);
    w.u8(this.tmw);
    w.u8(this.tsw);
    w.u8(this.cgwsel);
    w.u8(this.cgadsub);
    w.u16(this.fixedColor);
    w.u8(this.setini);
    w.bool(this.rangeOver);
    w.bool(this.timeOver);
    w.u16(this.latchedH);
    w.u16(this.latchedV);
    w.bool(this.hvLatched);
    w.bool(this.ophctFlip);
    w.bool(this.opvctFlip);
    w.u8(this.ppu1Mdr);
  }

  loadState(r: StateReader): void {
    r.bytes(new Uint8Array(this.vram.buffer, 0, this.vram.byteLength));
    r.bytes(this.oam);
    r.bytes(new Uint8Array(this.cgram.buffer, 0, this.cgram.byteLength));
    this.forceBlank = r.bool();
    this.brightness = r.u8();
    this.objSel = r.u8();
    this.oamAddrReload = r.u16();
    this.oamAddr = r.u16();
    this.oamLatch = r.u8();
    this.bgMode = r.u8();
    this.bg3Priority = r.bool();
    this.bigTiles = r.u8();
    this.mosaic = r.u8();
    r.bytes(this.bgSc);
    r.bytes(this.bgNba);
    for (let i = 0; i < 4; i++) this.hofs[i] = r.i32();
    for (let i = 0; i < 4; i++) this.vofs[i] = r.i32();
    this.scrollPrev = r.u8();
    this.scrollPrev2 = r.u8();
    this.vmain = r.u8();
    this.vmaddr = r.u16();
    this.vramPrefetch = r.u16();
    this.m7sel = r.u8();
    for (let i = 0; i < 4; i++) this.m7[i] = r.i32();
    this.m7x = r.i32();
    this.m7y = r.i32();
    this.m7Prev = r.u8();
    this.m7bLatest = r.u8();
    this.m7hofs = r.i32();
    this.m7vofs = r.i32();
    this.cgAdd = r.u8();
    this.cgLatch = r.u8();
    this.cgLow = r.u8();
    this.w12sel = r.u8();
    this.w34sel = r.u8();
    this.wobjsel = r.u8();
    r.bytes(this.wh);
    this.wbglog = r.u8();
    this.wobjlog = r.u8();
    this.tm = r.u8();
    this.ts = r.u8();
    this.tmw = r.u8();
    this.tsw = r.u8();
    this.cgwsel = r.u8();
    this.cgadsub = r.u8();
    this.fixedColor = r.u16();
    this.setini = r.u8();
    this.rangeOver = r.bool();
    this.timeOver = r.bool();
    this.latchedH = r.u16();
    this.latchedV = r.u16();
    this.hvLatched = r.bool();
    this.ophctFlip = r.bool();
    this.opvctFlip = r.bool();
    this.ppu1Mdr = r.u8();
  }
}
