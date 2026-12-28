/**
 * RDP — the Reality Display Processor, as a software rasterizer (LLE).
 *
 * The RDP consumes 64-bit commands from RDRAM (or the RSP's DMEM over
 * the XBUS) between DPC_START and DPC_END, and draws into the color
 * image in RDRAM — the same bytes the VI later scans out, so headless
 * tests hash exactly what a console would show.
 *
 * v1 scope (docs/N64-PLAN.md, "compatible, not certified"): all eight
 * triangle types with shade/texture/Z attributes, fill/texture
 * rectangles, TMEM with the common formats (RGBA16/32, CI4/8 + TLUT,
 * IA4/8/16, I4/8), the full color-combiner input mux, an
 * alpha-weighted blender, and a 16-bit Z buffer. Documented
 * approximations: no coverage/antialiasing (pixel centers only), no
 * dithering, no LOD, blender collapsed to its dominant
 * source-over-memory form. Each is a later-milestone refinement; krom
 * RDP ROMs + game bring-up define what gets tightened first.
 */

import { MI_DP, type N64Bus } from "./bus";
import { RDRAM_MASK, SPMEM_BASE } from "./memory";
import type { StateReader, StateWriter } from "../shared/serialize";

interface Tile {
  format: number;
  size: number;
  line: number; //   TMEM words (8 bytes) per row
  tmem: number; //   TMEM word address
  palette: number;
  maskS: number;
  maskT: number;
  shiftS: number;
  shiftT: number;
  mirrorS: number;
  mirrorT: number;
  clampS: number;
  clampT: number;
  sl: number; //     tile size (10.2)
  tl: number;
  sh: number;
  th: number;
}

/** Command length in 64-bit words, by opcode. */
function commandLength(op: number): number {
  if (op >= 0x08 && op <= 0x0f) {
    let len = 4; // edge coefficients
    if (op & 4) len += 8; // shade
    if (op & 2) len += 8; // texture
    if (op & 1) len += 2; // z-buffer
    return len;
  }
  if (op === 0x24 || op === 0x25) return 2; // texture rectangle
  return 1;
}

export class Rdp {
  // DPC registers.
  start = 0;
  current = 0;
  end = 0;
  xbus = false;

  // Pipeline state.
  otherHi = 0; // SET_OTHER_MODES bits 32-55
  otherLo = 0;
  combine0 = 0; // SET_COMBINE words
  combine1 = 0;
  fillColor = 0;
  blendColor = 0;
  primColor = 0;
  envColor = 0;
  fogColor = 0;
  primDepth = 0;
  scX0 = 0;
  scY0 = 0;
  scX1 = 0;
  scY1 = 0;
  ciFormat = 0;
  ciSize = 0;
  ciWidth = 0;
  ciAddr = 0;
  zAddr = 0;
  tiFormat = 0;
  tiSize = 0;
  tiWidth = 0;
  tiAddr = 0;

  readonly tmem = new Uint8Array(0x1000);
  readonly tiles: Tile[] = [];

  constructor(private readonly bus: N64Bus) {
    for (let i = 0; i < 8; i++) {
      this.tiles.push({
        format: 0, size: 0, line: 0, tmem: 0, palette: 0,
        maskS: 0, maskT: 0, shiftS: 0, shiftT: 0,
        mirrorS: 0, mirrorT: 0, clampS: 0, clampT: 0,
        sl: 0, tl: 0, sh: 0, th: 0,
      });
    }
  }

  /** Cycle type from other modes: 0 1cyc, 1 2cyc, 2 copy, 3 fill. */
  private cycleType(): number {
    return (this.otherHi >>> 20) & 3;
  }

  // ---- DPC register interface ---------------------------------------------------

  regRead(idx: number): number {
    switch (idx & 7) {
      case 0: return this.start >>> 0;
      case 1: return this.end >>> 0;
      case 2: return this.current >>> 0;
      case 3: {
        let s = 0x80; // cbuf ready
        if (this.xbus) s |= 1;
        return s;
      }
      default: return 0; // CLOCK/BUSY counters — timing outside scope
    }
  }

  regWrite(idx: number, v: number): void {
    switch (idx & 7) {
      case 0:
        this.start = v & 0xfffff8;
        this.current = this.start;
        return;
      case 1:
        this.end = v & 0xfffff8;
        this.process();
        return;
      case 3:
        if (v & 1) this.xbus = false;
        if (v & 2) this.xbus = true;
        return;
    }
  }

  private read64hi = 0;
  private read64lo = 0;

  private fetch(addr: number): void {
    if (this.xbus) {
      const o = (SPMEM_BASE | (addr & 0xff8)) >> 2;
      this.read64hi = this.bus.mem.u32[o];
      this.read64lo = this.bus.mem.u32[o + 1];
    } else {
      this.read64hi = this.bus.read32(addr);
      this.read64lo = this.bus.read32(addr + 4);
    }
  }

  /** Consume the command buffer (DPC_END arrival). */
  private process(): void {
    let guard = 0x10000; // runaway protection: buffers are small
    while (this.current < this.end && guard-- > 0) {
      this.fetch(this.current);
      const op = (this.read64hi >>> 24) & 0x3f;
      const len = commandLength(op);
      // Gather multi-word commands.
      const words: number[] = [this.read64hi, this.read64lo];
      for (let i = 1; i < len; i++) {
        this.fetch(this.current + i * 8);
        words.push(this.read64hi, this.read64lo);
      }
      this.execute(op, words);
      this.current += len * 8;
    }
    this.current = this.end;
  }

  private execute(op: number, w: number[]): void {
    switch (op) {
      case 0x08: case 0x09: case 0x0a: case 0x0b:
      case 0x0c: case 0x0d: case 0x0e: case 0x0f:
        this.triangle(op, w);
        return;
      case 0x24: case 0x25: this.textureRectangle(w, op === 0x25); return;
      case 0x29: this.bus.raise(MI_DP); return; // full sync
      case 0x2d: // set scissor
        this.scX0 = ((w[0] >>> 12) & 0xfff) >> 2;
        this.scY0 = (w[0] & 0xfff) >> 2;
        this.scX1 = ((w[1] >>> 12) & 0xfff) >> 2;
        this.scY1 = (w[1] & 0xfff) >> 2;
        return;
      case 0x2e: this.primDepth = (w[1] >>> 16) & 0xffff; return;
      case 0x2f:
        this.otherHi = w[0] & 0xffffff;
        this.otherLo = w[1] >>> 0;
        return;
      case 0x30: this.loadTlut(w); return;
      case 0x32: this.setTileSize(w); return;
      case 0x33: this.loadBlock(w); return;
      case 0x34: this.loadTile(w); return;
      case 0x35: this.setTile(w); return;
      case 0x36: this.fillRectangle(w); return;
      case 0x37: this.fillColor = w[1] >>> 0; return;
      case 0x38: this.fogColor = w[1] >>> 0; return;
      case 0x39: this.blendColor = w[1] >>> 0; return;
      case 0x3a: this.primColor = w[1] >>> 0; return;
      case 0x3b: this.envColor = w[1] >>> 0; return;
      case 0x3c:
        this.combine0 = w[0] & 0xffffff;
        this.combine1 = w[1] >>> 0;
        return;
      case 0x3d:
        this.tiFormat = (w[0] >>> 21) & 7;
        this.tiSize = (w[0] >>> 19) & 3;
        this.tiWidth = (w[0] & 0x3ff) + 1;
        this.tiAddr = w[1] & 0xffffff;
        return;
      case 0x3e: this.zAddr = w[1] & 0xffffff; return;
      case 0x3f:
        this.ciFormat = (w[0] >>> 21) & 7;
        this.ciSize = (w[0] >>> 19) & 3;
        this.ciWidth = (w[0] & 0x3ff) + 1;
        this.ciAddr = w[1] & 0xffffff;
        return;
      default:
        return; // syncs and unimplemented commands
    }
  }

  // ---- tiles and TMEM --------------------------------------------------------------

  private setTile(w: number[]): void {
    const t = this.tiles[(w[1] >>> 24) & 7];
    t.format = (w[0] >>> 21) & 7;
    t.size = (w[0] >>> 19) & 3;
    t.line = (w[0] >>> 9) & 0x1ff;
    t.tmem = w[0] & 0x1ff;
    t.palette = (w[1] >>> 20) & 0xf;
    t.clampT = (w[1] >>> 19) & 1;
    t.mirrorT = (w[1] >>> 18) & 1;
    t.maskT = (w[1] >>> 14) & 0xf;
    t.shiftT = (w[1] >>> 10) & 0xf;
    t.clampS = (w[1] >>> 9) & 1;
    t.mirrorS = (w[1] >>> 8) & 1;
    t.maskS = (w[1] >>> 4) & 0xf;
    t.shiftS = w[1] & 0xf;
  }

  private setTileSize(w: number[]): void {
    const t = this.tiles[(w[1] >>> 24) & 7];
    t.sl = (w[0] >>> 12) & 0xfff;
    t.tl = w[0] & 0xfff;
    t.sh = (w[1] >>> 12) & 0xfff;
    t.th = w[1] & 0xfff;
  }

  /** Bytes per texel-pair helpers: size 0=4b,1=8b,2=16b,3=32b. */
  private loadTile(w: number[]): void {
    const t = this.tiles[(w[1] >>> 24) & 7];
    this.setTileSize(w);
    const sl = t.sl >> 2;
    const tl = t.tl >> 2;
    const sh = t.sh >> 2;
    const th = t.th >> 2;
    const bpp = this.tiSize; // texture image size
    const bytesPerRowSrc = (this.tiWidth << bpp) >> 1;
    for (let y = tl; y <= th; y++) {
      const srcRow = this.tiAddr + y * bytesPerRowSrc + ((sl << bpp) >> 1);
      const dstRow = (t.tmem + (y - tl) * t.line) << 3;
      const n = (((sh - sl + 1) << bpp) >> 1) || 1;
      for (let b = 0; b < n; b++) {
        this.tmem[(dstRow + b) & 0xfff] = this.bus.mem.u8[((srcRow + b) & RDRAM_MASK) ^ 3];
      }
    }
  }

  private loadBlock(w: number[]): void {
    const t = this.tiles[(w[1] >>> 24) & 7];
    const sl = (w[0] >>> 12) & 0xfff;
    const sh = (w[1] >>> 12) & 0xfff;
    const bpp = this.tiSize;
    const texels = sh - sl + 1;
    const bytes = (texels << bpp) >> 1;
    const src = this.tiAddr + ((sl << bpp) >> 1);
    const dst = t.tmem << 3;
    for (let b = 0; b < bytes; b++) {
      this.tmem[(dst + b) & 0xfff] = this.bus.mem.u8[((src + b) & RDRAM_MASK) ^ 3];
    }
  }

  private loadTlut(w: number[]): void {
    const t = this.tiles[(w[1] >>> 24) & 7];
    const sl = ((w[0] >>> 12) & 0xfff) >> 2;
    const sh = ((w[1] >>> 12) & 0xfff) >> 2;
    // TLUT entries land in the high half of TMEM, quadricated on
    // hardware; we store one copy at the tile's TMEM address.
    for (let i = sl; i <= sh; i++) {
      const src = this.tiAddr + i * 2;
      const dst = ((t.tmem << 3) + (i - sl) * 8) & 0xfff;
      this.tmem[dst] = this.bus.mem.u8[(src & RDRAM_MASK) ^ 3];
      this.tmem[dst + 1] = this.bus.mem.u8[((src + 1) & RDRAM_MASK) ^ 3];
    }
  }

  /** Sample a tile at texel coordinates (s,t) → RGBA8888. */
  private texel(t: Tile, s: number, tc: number): number {
    // Shift, then clamp/mask/mirror per axis.
    s = this.wrapAxis(s, t.maskS, t.mirrorS, t.clampS, t.sl >> 2, t.sh >> 2);
    tc = this.wrapAxis(tc, t.maskT, t.mirrorT, t.clampT, t.tl >> 2, t.th >> 2);
    const row = (t.tmem + tc * t.line) << 3;
    const m = this.tmem;
    switch ((t.format << 2) | t.size) {
      case 0x02: { // RGBA16
        const o = (row + s * 2) & 0xfff;
        return this.rgba16(((m[o] << 8) | m[o + 1]) >>> 0);
      }
      case 0x03: { // RGBA32: color in low half, alpha bank in high half
        const o = (row + s * 2) & 0x7ff;
        const r = m[o];
        const g = m[o + 1];
        const b = m[(o + 0x800) & 0xfff];
        const a = m[(o + 0x801) & 0xfff];
        return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      }
      case 0x09: { // CI8 → TLUT
        const idx = m[(row + s) & 0xfff];
        return this.tlutLookup(idx);
      }
      case 0x08: { // CI4 → TLUT (palette selects the TLUT's upper bits)
        const b = m[(row + (s >> 1)) & 0xfff];
        const idx = ((s & 1 ? b & 0xf : b >> 4) | (t.palette << 4)) & 0xff;
        return this.tlutLookup(idx);
      }
      case 0x0e: { // IA16
        const o = (row + s * 2) & 0xfff;
        const i = m[o];
        return ((i << 24) | (i << 16) | (i << 8) | m[o + 1]) >>> 0;
      }
      case 0x0d: { // IA8: 4-bit intensity + 4-bit alpha
        const b = m[(row + s) & 0xfff];
        const i = (b & 0xf0) | (b >> 4);
        const a = ((b & 0xf) << 4) | (b & 0xf);
        return ((i << 24) | (i << 16) | (i << 8) | a) >>> 0;
      }
      case 0x0c: { // IA4
        const b = m[(row + (s >> 1)) & 0xfff];
        const nib = s & 1 ? b & 0xf : b >> 4;
        const i = ((nib >> 1) * 255 / 7) | 0;
        const a = nib & 1 ? 255 : 0;
        return ((i << 24) | (i << 16) | (i << 8) | a) >>> 0;
      }
      case 0x11: { // I8
        const i = m[(row + s) & 0xfff];
        return ((i << 24) | (i << 16) | (i << 8) | i) >>> 0;
      }
      case 0x10: { // I4
        const b = m[(row + (s >> 1)) & 0xfff];
        const nib = s & 1 ? b & 0xf : b >> 4;
        const i = (nib << 4) | nib;
        return ((i << 24) | (i << 16) | (i << 8) | i) >>> 0;
      }
      default: { // treat unknown as RGBA16
        const o = (row + s * 2) & 0xfff;
        return this.rgba16(((m[o] << 8) | m[o + 1]) >>> 0);
      }
    }
  }

  private tlutLookup(idx: number): number {
    // TLUT lives in TMEM's upper half (address 0x800), 16-bit entries.
    const o = (0x800 + idx * 8) & 0xfff; // quadricated: stride 8
    return this.rgba16(((this.tmem[o] << 8) | this.tmem[o + 1]) >>> 0);
  }

  private rgba16(p: number): number {
    const r5 = (p >>> 11) & 31;
    const g5 = (p >>> 6) & 31;
    const b5 = (p >>> 1) & 31;
    const r = (r5 << 3) | (r5 >> 2);
    const g = (g5 << 3) | (g5 >> 2);
    const b = (b5 << 3) | (b5 >> 2);
    return ((r << 24) | (g << 16) | (b << 8) | (p & 1 ? 255 : 0)) >>> 0;
  }

  private wrapAxis(v: number, mask: number, mirror: number, clamp: number, lo: number, hi: number): number {
    if (v < 0) v = 0;
    if ((clamp && mask === 0) || (clamp && v > hi - lo)) {
      v = Math.min(v, Math.max(hi - lo, 0));
    }
    if (mask) {
      const m = (1 << mask) - 1;
      if (mirror && v & (1 << mask)) v = ~v;
      v &= m;
    }
    return v;
  }

  // ---- framebuffer access ------------------------------------------------------------

  private writePixel(x: number, y: number, rgba: number): void {
    if (x < this.scX0 || x >= this.scX1 || y < this.scY0 || y >= this.scY1) return;
    const m = this.bus.mem.u8;
    if (this.ciSize === 3) {
      const o = (this.ciAddr + (y * this.ciWidth + x) * 4) & RDRAM_MASK;
      m[o ^ 3] = rgba >>> 24;
      m[(o + 1) ^ 3] = (rgba >>> 16) & 0xff;
      m[(o + 2) ^ 3] = (rgba >>> 8) & 0xff;
      m[(o + 3) ^ 3] = rgba & 0xff;
    } else {
      const o = (this.ciAddr + (y * this.ciWidth + x) * 2) & RDRAM_MASK;
      const p =
        (((rgba >>> 27) & 31) << 11) |
        (((rgba >>> 19) & 31) << 6) |
        (((rgba >>> 11) & 31) << 1) |
        ((rgba & 0xff) >= 128 ? 1 : 0);
      m[o ^ 3] = p >> 8;
      m[(o + 1) ^ 3] = p & 0xff;
    }
  }

  private readPixel(x: number, y: number): number {
    const m = this.bus.mem.u8;
    if (this.ciSize === 3) {
      const o = (this.ciAddr + (y * this.ciWidth + x) * 4) & RDRAM_MASK;
      return ((m[o ^ 3] << 24) | (m[(o + 1) ^ 3] << 16) | (m[(o + 2) ^ 3] << 8) | m[(o + 3) ^ 3]) >>> 0;
    }
    const o = (this.ciAddr + (y * this.ciWidth + x) * 2) & RDRAM_MASK;
    return this.rgba16(((m[o ^ 3] << 8) | m[(o + 1) ^ 3]) >>> 0);
  }

  private readZ(x: number, y: number): number {
    const m = this.bus.mem.u8;
    const o = (this.zAddr + (y * this.ciWidth + x) * 2) & RDRAM_MASK;
    return (m[o ^ 3] << 8) | m[(o + 1) ^ 3];
  }

  private writeZ(x: number, y: number, z: number): void {
    const m = this.bus.mem.u8;
    const o = (this.zAddr + (y * this.ciWidth + x) * 2) & RDRAM_MASK;
    m[o ^ 3] = (z >> 8) & 0xff;
    m[(o + 1) ^ 3] = z & 0xff;
  }

  // ---- rectangles ---------------------------------------------------------------------

  private fillRectangle(w: number[]): void {
    let xl = ((w[0] >>> 12) & 0xfff) >> 2;
    let yl = (w[0] & 0xfff) >> 2;
    const xh = ((w[1] >>> 12) & 0xfff) >> 2;
    const yh = (w[1] & 0xfff) >> 2;
    // Fill/copy modes cover XL/YL inclusive.
    const fill = this.cycleType() >= 2;
    const m = this.bus.mem.u8;
    for (let y = yh; y <= (fill ? yl : yl - 1); y++) {
      if (y < this.scY0 || y >= this.scY1) continue;
      for (let x = xh; x <= (fill ? xl : xl - 1); x++) {
        if (x < this.scX0 || x >= this.scX1) continue;
        if (this.cycleType() === 3) {
          // Fill mode: the 32-bit fill color is raw framebuffer bits.
          if (this.ciSize === 3) {
            const o = (this.ciAddr + (y * this.ciWidth + x) * 4) & RDRAM_MASK;
            m[o ^ 3] = this.fillColor >>> 24;
            m[(o + 1) ^ 3] = (this.fillColor >>> 16) & 0xff;
            m[(o + 2) ^ 3] = (this.fillColor >>> 8) & 0xff;
            m[(o + 3) ^ 3] = this.fillColor & 0xff;
          } else {
            const p = x & 1 ? this.fillColor & 0xffff : this.fillColor >>> 16;
            const o = (this.ciAddr + (y * this.ciWidth + x) * 2) & RDRAM_MASK;
            m[o ^ 3] = p >> 8;
            m[(o + 1) ^ 3] = p & 0xff;
          }
        } else {
          // 1/2-cycle rectangles: Z comes from PRIM_DEPTH when
          // Z_SOURCE_SEL is set (rectangles have no interpolated Z).
          if (!this.rectZPass(x, y)) continue;
          this.writePixel(x, y, this.blend(x, y, this.combinePixel(0, 0xff)));
        }
      }
    }
  }

  /** Primitive-depth Z test/update for rectangle paths. */
  private rectZPass(x: number, y: number): boolean {
    if (!(this.otherLo & (1 << 2))) return true; // Z source = pixel: rects skip Z
    const z = this.primDepth & 0xffff;
    if (this.otherLo & (1 << 4) && z > this.readZ(x, y)) return false;
    if (this.otherLo & (1 << 5)) this.writeZ(x, y, z);
    return true;
  }

  private textureRectangle(w: number[], flip: boolean): void {
    const xl = ((w[0] >>> 12) & 0xfff) >> 2;
    const yl = (w[0] & 0xfff) >> 2;
    const tileIdx = (w[1] >>> 24) & 7;
    const xh = ((w[1] >>> 12) & 0xfff) >> 2;
    const yh = (w[1] & 0xfff) >> 2;
    const s0 = (w[2] >> 16 << 16) >> 16; // 10.5 signed
    const t0 = (w[2] << 16) >> 16;
    let dsdx = (w[3] >> 16 << 16) >> 16; // 5.10
    const dtdy = (w[3] << 16) >> 16;
    const tile = this.tiles[tileIdx];
    const copy = this.cycleType() === 2;
    if (copy) dsdx >>= 2; // copy mode steps 4 texels per pair of pixels
    const yEnd = copy || this.cycleType() === 3 ? yl : yl - 1;
    const xEnd = copy || this.cycleType() === 3 ? xl : xl - 1;
    for (let y = yh; y <= yEnd; y++) {
      // s/t start as 10.5, deltas are 5.10 — accumulate in 10.10.
      const t = ((t0 << 5) + (y - yh) * dtdy) >> 10;
      for (let x = xh; x <= xEnd; x++) {
        const s = ((s0 << 5) + (x - xh) * dsdx) >> 10;
        const texel = flip ? this.texel(tile, t, s) : this.texel(tile, s, t);
        if (copy) {
          if ((texel & 0xff) !== 0) this.writePixel(x, y, texel);
        } else {
          if (!this.rectZPass(x, y)) continue;
          const out = this.combinePixel(texel, 0xff);
          if (this.alphaPass(out & 0xff)) this.writePixel(x, y, this.blend(x, y, out));
        }
      }
    }
  }

  // ---- triangles ----------------------------------------------------------------------

  /** Parse a signed 16.16 from two halves. */
  private s1616(hi16: number, lo16: number): number {
    return (((hi16 << 16) >> 16) * 65536 + lo16) | 0;
  }

  private triangle(op: number, w: number[]): void {
    const shade = !!(op & 4);
    const texture = !!(op & 2);
    const zbuf = !!(op & 1);
    const lft = (w[0] >>> 23) & 1;
    const tileIdx = (w[0] >>> 16) & 7;
    const yl = ((w[0] << 18) >> 18) / 4; //   11.2 signed
    const ym = ((w[1] << 2) >> 18) / 4;
    const yh = ((w[1] << 18) >> 18) / 4;
    const xl = this.s1616(w[2] >>> 16, w[2] & 0xffff) / 65536;
    const dxldy = this.s1616(w[3] >>> 16, w[3] & 0xffff) / 65536;
    const xh = this.s1616(w[4] >>> 16, w[4] & 0xffff) / 65536;
    const dxhdy = this.s1616(w[5] >>> 16, w[5] & 0xffff) / 65536;
    const xm = this.s1616(w[6] >>> 16, w[6] & 0xffff) / 65536;
    const dxmdy = this.s1616(w[7] >>> 16, w[7] & 0xffff) / 65536;

    let o = 8;
    // Shade and texture blocks share one layout, 16 words each. Integer
    // and fraction halves live in SEPARATE groups of four values:
    //   +0  base int    +2  d/dx int    +4  base frac   +6  d/dx frac
    //   +8  d/de int    +10 d/dy int    +12 d/de frac   +14 d/dy frac
    // (d/dy only matters for coverage/LOD, which we don't model yet).
    let r = 0, g = 0, b = 0, a = 0, drdx = 0, dgdx = 0, dbdx = 0, dadx = 0;
    let drde = 0, dgde = 0, dbde = 0, dade = 0;
    if (shade) {
      r = this.s1616(w[o] >>> 16, w[o + 4] >>> 16);
      g = this.s1616(w[o] & 0xffff, w[o + 4] & 0xffff);
      b = this.s1616(w[o + 1] >>> 16, w[o + 5] >>> 16);
      a = this.s1616(w[o + 1] & 0xffff, w[o + 5] & 0xffff);
      drdx = this.s1616(w[o + 2] >>> 16, w[o + 6] >>> 16);
      dgdx = this.s1616(w[o + 2] & 0xffff, w[o + 6] & 0xffff);
      dbdx = this.s1616(w[o + 3] >>> 16, w[o + 7] >>> 16);
      dadx = this.s1616(w[o + 3] & 0xffff, w[o + 7] & 0xffff);
      drde = this.s1616(w[o + 8] >>> 16, w[o + 12] >>> 16);
      dgde = this.s1616(w[o + 8] & 0xffff, w[o + 12] & 0xffff);
      dbde = this.s1616(w[o + 9] >>> 16, w[o + 13] >>> 16);
      dade = this.s1616(w[o + 9] & 0xffff, w[o + 13] & 0xffff);
      o += 16;
    }
    let s = 0, t = 0, wq = 0, dsdx = 0, dtdx = 0, dwdx = 0, dsde = 0, dtde = 0, dwde = 0;
    if (texture) {
      s = this.s1616(w[o] >>> 16, w[o + 4] >>> 16);
      t = this.s1616(w[o] & 0xffff, w[o + 4] & 0xffff);
      wq = this.s1616(w[o + 1] >>> 16, w[o + 5] >>> 16);
      dsdx = this.s1616(w[o + 2] >>> 16, w[o + 6] >>> 16);
      dtdx = this.s1616(w[o + 2] & 0xffff, w[o + 6] & 0xffff);
      dwdx = this.s1616(w[o + 3] >>> 16, w[o + 7] >>> 16);
      dsde = this.s1616(w[o + 8] >>> 16, w[o + 12] >>> 16);
      dtde = this.s1616(w[o + 8] & 0xffff, w[o + 12] & 0xffff);
      dwde = this.s1616(w[o + 9] >>> 16, w[o + 13] >>> 16);
      o += 16;
    }
    let z = 0, dzdx = 0, dzde = 0;
    if (zbuf) {
      z = w[o] | 0;
      dzdx = w[o + 1] | 0;
      dzde = w[o + 2] | 0;
    }

    const tile = this.tiles[tileIdx];
    const perspective = !!(this.otherHi & (1 << 19));

    // Edge walk: major edge xh from yh, minor xm (yh..ym) then xl (ym..yl).
    let majorX = xh;
    let minorX = xm;
    const yStart = Math.max(Math.ceil(yh), this.scY0);
    const yEnd = Math.min(Math.ceil(yl) - 1, this.scY1 - 1);
    for (let y = Math.ceil(yh); y <= yEnd; y++) {
      // XH/XM and every attribute are given at the top of the scanline
      // containing YH, not at YH itself (which has quarter-line precision).
      const dy = y - Math.floor(yh);
      majorX = xh + dxhdy * dy;
      minorX = y < ym ? xm + dxmdy * dy : xl + dxldy * (y - ym);
      if (y < yStart) continue;
      let x0 = lft ? majorX : minorX;
      let x1 = lft ? minorX : majorX;
      const xBase = Math.ceil(majorX);
      const spanStart = Math.ceil(x0);
      const spanEnd = Math.ceil(x1) - 1;
      // Attributes step along the major edge (de) and across the span (dx).
      const eSteps = dy;
      for (let x = Math.max(spanStart, this.scX0); x <= Math.min(spanEnd, this.scX1 - 1); x++) {
        const xSteps = x - xBase;
        if (zbuf) {
          // Z_SOURCE_SEL substitutes the primitive depth for the
          // interpolated per-pixel Z (decals, particles).
          const zRaw = z + dzde * eSteps + dzdx * xSteps;
          const z16 = this.otherLo & (1 << 2) ? this.primDepth & 0xffff : (zRaw >> 16) & 0xffff;
          const zTest = !(this.otherLo & (1 << 4)) || z16 <= this.readZ(x, y);
          if (!zTest) continue;
          if (this.otherLo & (1 << 5)) this.writeZ(x, y, z16);
        }
        let texel = 0;
        if (texture) {
          let sPix = s + dsde * eSteps + dsdx * xSteps;
          let tPix = t + dtde * eSteps + dtdx * xSteps;
          if (perspective) {
            const wPix = wq + dwde * eSteps + dwdx * xSteps;
            if (wPix !== 0) {
              sPix = (sPix / wPix) * 32768 * 65536;
              tPix = (tPix / wPix) * 32768 * 65536;
            }
          }
          texel = this.texel(tile, (sPix / 65536 / 32) | 0, (tPix / 65536 / 32) | 0);
        }
        let shadeColor = 0;
        let shadeAlpha = 0xff;
        if (shade) {
          const cr = this.clamp8((r + drde * eSteps + drdx * xSteps) / 65536);
          const cg = this.clamp8((g + dgde * eSteps + dgdx * xSteps) / 65536);
          const cb = this.clamp8((b + dbde * eSteps + dbdx * xSteps) / 65536);
          shadeAlpha = this.clamp8((a + dade * eSteps + dadx * xSteps) / 65536);
          shadeColor = ((cr << 24) | (cg << 16) | (cb << 8) | shadeAlpha) >>> 0;
        }
        const out = this.combineFull(texel, shadeColor, shadeAlpha);
        if (this.alphaPass(out & 0xff)) this.writePixel(x, y, this.blend(x, y, out));
      }
    }
  }

  private clamp8(v: number): number {
    return v < 0 ? 0 : v > 255 ? 255 : v | 0;
  }

  // ---- combiner / blender -----------------------------------------------------------

  /** Color-combiner input mux (cycle 0 selects). */
  private ccInput(sel: number, texel: number, shade: number): number {
    switch (sel) {
      case 1: return texel; //             TEXEL0 (TEXEL1 approximated as 0 below)
      case 2: return texel; //             TEXEL1
      case 3: return this.primColor;
      case 4: return shade;
      case 5: return this.envColor;
      case 6: return 0xffffffff; //        1.0
      default: return 0; //                COMBINED (cycle0: 0) / 0
    }
  }

  private ccAlphaInput(sel: number, texelA: number, shadeA: number): number {
    switch (sel) {
      case 1: return texelA;
      case 2: return texelA;
      case 3: return (this.primColor >>> 0) & 0xff;
      case 4: return shadeA;
      case 5: return this.envColor & 0xff;
      case 6: return 0xff;
      default: return 0;
    }
  }

  /**
   * (A-B)*C+D per channel. Hardware quirk honored: 1-CYCLE mode uses
   * the CYCLE-1 mux fields; 2-CYCLE runs cycle 0 into cycle 1 with
   * COMBINED feeding forward.
   */
  private combineCycle(
    cycle: number,
    texel: number,
    shade: number,
    shadeAlpha: number,
    combined: number,
  ): number {
    const c0 = this.combine0;
    const c1 = this.combine1;
    let aSel: number, bSel: number, cSel: number, dSel: number;
    let aaSel: number, abSel: number, acSel: number, adSel: number;
    if (cycle === 0) {
      aSel = (c0 >>> 20) & 15;
      cSel = (c0 >>> 15) & 31;
      bSel = (c1 >>> 28) & 15;
      dSel = (c1 >>> 15) & 7;
      aaSel = (c0 >>> 12) & 7;
      acSel = (c0 >>> 9) & 7;
      abSel = (c1 >>> 12) & 7;
      adSel = (c1 >>> 9) & 7;
    } else {
      aSel = (c0 >>> 5) & 15;
      cSel = c0 & 31;
      bSel = (c1 >>> 24) & 15;
      dSel = (c1 >>> 6) & 7;
      aaSel = (c1 >>> 21) & 7;
      acSel = (c1 >>> 18) & 7;
      abSel = (c1 >>> 3) & 7;
      adSel = c1 & 7;
    }
    const texelA = texel & 0xff;
    const combinedA = combined & 0xff;

    const rgbIn = (sel: number): number =>
      sel === 0 ? combined : this.ccInput(sel > 6 ? 7 : sel, texel, shade);
    // The 5-bit multiplier mux adds alpha-broadcast sources.
    const cIn = (sel: number): number => {
      if (sel === 0) return combined;
      if (sel <= 6) return this.ccInput(sel, texel, shade);
      switch (sel) {
        case 7: return (combinedA * 0x01010101) >>> 0;
        case 8: case 9: return (texelA * 0x01010101) >>> 0;
        case 10: return (((this.primColor & 0xff) * 0x01010101)) >>> 0;
        case 11: return ((shadeAlpha * 0x01010101)) >>> 0;
        case 12: return (((this.envColor & 0xff) * 0x01010101)) >>> 0;
        default: return 0;
      }
    };
    const alphaIn = (sel: number): number =>
      sel === 0 ? combinedA : this.ccAlphaInput(sel, texelA, shadeAlpha);
    // The alpha MULTIPLIER mux differs: 0 = LOD_FRACTION and
    // 6 = PRIM_LOD_FRAC. LOD isn't modeled (documented approximation) —
    // treat both as full detail so texture alpha passes through.
    const alphaMulIn = (sel: number): number =>
      sel === 0 || sel === 6 ? 0xff : this.ccAlphaInput(sel, texelA, shadeAlpha);

    const A = rgbIn(aSel);
    const B = rgbIn(bSel);
    const C = cIn(cSel);
    const D = rgbIn(dSel);
    const Aa = alphaIn(aaSel);
    const Ab = alphaIn(abSel);
    const Ac = alphaMulIn(acSel);
    const Ad = alphaIn(adSel);

    const mix = (a: number, b: number, c: number, d: number): number =>
      this.clamp8(((a - b) * c) / 255 + d);
    const r = mix((A >>> 24) & 0xff, (B >>> 24) & 0xff, (C >>> 24) & 0xff, (D >>> 24) & 0xff);
    const g = mix((A >>> 16) & 0xff, (B >>> 16) & 0xff, (C >>> 16) & 0xff, (D >>> 16) & 0xff);
    const b = mix((A >>> 8) & 0xff, (B >>> 8) & 0xff, (C >>> 8) & 0xff, (D >>> 8) & 0xff);
    const al = this.clamp8(((Aa - Ab) * Ac) / 255 + Ad);
    return ((r << 24) | (g << 16) | (b << 8) | al) >>> 0;
  }

  private combineFull(texel: number, shade: number, shadeAlpha: number): number {
    if (this.cycleType() === 1) {
      const c0 = this.combineCycle(0, texel, shade, shadeAlpha, 0);
      return this.combineCycle(1, texel, shade, shadeAlpha, c0);
    }
    return this.combineCycle(1, texel, shade, shadeAlpha, 0);
  }

  private combinePixel(texel: number, alpha: number): number {
    return this.combineFull(texel, 0xffffffff, alpha);
  }

  private alphaPass(alpha: number): boolean {
    // Alpha compare (other modes bit 0): reject below blend-color alpha.
    if (!(this.otherLo & 1)) return true;
    return alpha >= (this.blendColor & 0xff);
  }

  /** Simplified blender. The cycle-0 M1A mux picks the source color
   *  (combined / memory / blend color / fog); alpha-over-memory only
   *  when image-read is enabled and the source is translucent. */
  private blend(x: number, y: number, rgba: number): number {
    const m1a = (this.otherLo >>> 30) & 3;
    if (m1a === 1) return this.readPixel(x, y);
    if (m1a === 2) rgba = ((this.blendColor & 0xffffff00) | (rgba & 0xff)) >>> 0;
    else if (m1a === 3) rgba = ((this.fogColor & 0xffffff00) | (rgba & 0xff)) >>> 0;
    // Without FORCE_BLEND the blender only mixes at partial-coverage
    // edges (AA), which we don't model — treat as an opaque write.
    // IMAGE_READ alone therefore doesn't trigger blending.
    if (!(this.otherLo & (1 << 14))) return rgba;
    const imRd = !!(this.otherLo & (1 << 6));
    const alpha = rgba & 0xff;
    if (alpha === 0xff || !imRd) return rgba;
    const dst = this.readPixel(x, y);
    const inv = 255 - alpha;
    const r = ((((rgba >>> 24) & 0xff) * alpha + ((dst >>> 24) & 0xff) * inv) / 255) | 0;
    const g = ((((rgba >>> 16) & 0xff) * alpha + ((dst >>> 16) & 0xff) * inv) / 255) | 0;
    const b = ((((rgba >>> 8) & 0xff) * alpha + ((dst >>> 8) & 0xff) * inv) / 255) | 0;
    return ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
  }

  // ---- savestates ------------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.u32(this.start);
    w.u32(this.current);
    w.u32(this.end);
    w.bool(this.xbus);
    w.u32(this.otherHi);
    w.u32(this.otherLo);
    w.u32(this.combine0);
    w.u32(this.combine1);
    w.u32(this.fillColor);
    w.u32(this.blendColor);
    w.u32(this.primColor);
    w.u32(this.envColor);
    w.u32(this.fogColor);
    w.u32(this.primDepth);
    w.u32(this.scX0); w.u32(this.scY0); w.u32(this.scX1); w.u32(this.scY1);
    w.u32(this.ciFormat); w.u32(this.ciSize); w.u32(this.ciWidth); w.u32(this.ciAddr);
    w.u32(this.zAddr);
    w.u32(this.tiFormat); w.u32(this.tiSize); w.u32(this.tiWidth); w.u32(this.tiAddr);
    w.bytes(this.tmem);
    for (const t of this.tiles) {
      w.u16(t.format); w.u16(t.size); w.u16(t.line); w.u16(t.tmem); w.u16(t.palette);
      w.u16(t.maskS); w.u16(t.maskT); w.u16(t.shiftS); w.u16(t.shiftT);
      w.u16(t.mirrorS); w.u16(t.mirrorT); w.u16(t.clampS); w.u16(t.clampT);
      w.u16(t.sl); w.u16(t.tl); w.u16(t.sh); w.u16(t.th);
    }
  }

  loadState(r: StateReader): void {
    this.start = r.u32();
    this.current = r.u32();
    this.end = r.u32();
    this.xbus = r.bool();
    this.otherHi = r.u32();
    this.otherLo = r.u32();
    this.combine0 = r.u32();
    this.combine1 = r.u32();
    this.fillColor = r.u32();
    this.blendColor = r.u32();
    this.primColor = r.u32();
    this.envColor = r.u32();
    this.fogColor = r.u32();
    this.primDepth = r.u32();
    this.scX0 = r.u32(); this.scY0 = r.u32(); this.scX1 = r.u32(); this.scY1 = r.u32();
    this.ciFormat = r.u32(); this.ciSize = r.u32(); this.ciWidth = r.u32(); this.ciAddr = r.u32();
    this.zAddr = r.u32();
    this.tiFormat = r.u32(); this.tiSize = r.u32(); this.tiWidth = r.u32(); this.tiAddr = r.u32();
    r.bytes(this.tmem);
    for (const t of this.tiles) {
      t.format = r.u16(); t.size = r.u16(); t.line = r.u16(); t.tmem = r.u16(); t.palette = r.u16();
      t.maskS = r.u16(); t.maskT = r.u16(); t.shiftS = r.u16(); t.shiftT = r.u16();
      t.mirrorS = r.u16(); t.mirrorT = r.u16(); t.clampS = r.u16(); t.clampT = r.u16();
      t.sl = r.u16(); t.tl = r.u16(); t.sh = r.u16(); t.th = r.u16();
    }
  }
}
