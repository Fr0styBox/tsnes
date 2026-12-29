/**
 * RDP — the Reality Display Processor: the N64's rasterizer.
 *
 * It reads 64-bit commands from RDRAM (or, over the "XBUS", from the
 * RSP's DMEM) between DPC_START and DPC_END and draws into the color
 * image in RDRAM. That is the same memory the VI later scans out, so
 * what a test hashes is what a console would show.
 *
 * This file is the command processor: registers, state, and setting up
 * primitives. See setup.ts for the state map, tmem.ts for texture loads,
 * and render.ts for the drawing itself. Commands run the moment they
 * arrive; how long they would take is not modeled.
 */

import { MI_DP, type N64Bus } from "../bus";
import { HIDDEN_BASE, HIDDEN_SIZE, RDP_SETUP, SPMEM_BASE, TMEM_BASE } from "../memory";
import type { StateReader, StateWriter } from "../../shared/serialize";
import type { RdpJit } from "../jit/rdp";
import { Renderer } from "./render";
import * as S from "./setup";
import { VI_ORIGIN, VI_STATUS, VI_WIDTH } from "../vi";
import { writeTables } from "./tables";
import { loadBlock, loadTile, loadTlut, setTileSize } from "./tmem";

// A triangle arrives as numbers ready for drawing, not as three corners: the
// RSP's microcode has already worked out edges and slopes. With shade,
// texture and depth that is 176 bytes, and explains why "setup" takes so much
// of the RSP's time.
/** Command length in 32-bit words, by opcode. */
function commandWords(op: number): number {
  if (op >= 0x08 && op <= 0x0f) {
    // Edges, then shade, texture and depth coefficients as flagged.
    return 8 + (op & 4 ? 16 : 0) + (op & 2 ? 16 : 0) + (op & 1 ? 4 : 0);
  }
  return op === 0x24 || op === 0x25 ? 4 : 2; // texture rectangles
}

/** 14 bits, signed. */
const sext14 = (v: number): number => (v << 18) >> 18;

/** How much Z changes across a pixel, rounded up to a power of two. */
function depthSlope(dzdx: number, dzdy: number): number {
  const size = (d: number): number => (d < 0 ? ~d & 0x7fff : d);
  const sum = size(dzdx >> 16) + size(dzdy >> 16);
  if (sum >= 0x8000) return 0x8000;
  return sum === 0 ? 1 : 2 << (31 - Math.clz32(sum));
}

/** log2, as the chip's OR gates compute it: exact for powers of two. */
function slopeLog(dz: number): number {
  return (dz & 0xff00 ? 8 : 0) | (dz & 0xf0f0 ? 4 : 0) | (dz & 0xcccc ? 2 : 0) | (dz & 0xaaaa ? 1 : 0);
}

export class Rdp {
  // DPC registers.
  start = 0;
  current = 0;
  end = 0;
  /** START has been written, but END hasn't since. */
  private startPending = false;
  /** Commands come from the RSP's DMEM instead of RDRAM. */
  xbus = false;
  /** Told to stop taking commands. */
  private frozen = false;
  /** Not known to be finished: that takes a "full sync" (0x29), and until one
   *  comes the pipeline keeps waiting for more, however long ago it drew. */
  busy = false;

  /** The command being received. A list may end in the middle of one. */
  private readonly command = new Int32Array(44);
  private received = 0;

  // Modes as written; `modes` is what they mean.
  private otherHi = 0;
  private otherLo = 0;
  private combineHi = 0;
  private combineLo = 0;
  readonly modes = new S.Modes();
  private modesStale = true;

  // SET_COLOR_IMAGE, SET_MASK_IMAGE, SET_TEXTURE_IMAGE.
  private colorAddr = 0;
  private colorFormat = 0;
  private colorSize = 0;
  private depthAddr = 0;
  /**
   * Where the next texture is loaded from. TMEM holds 4KB, so games reload it
   * all the time, often for each few triangles.
   */
  private readonly textureImage = { addr: 0, width: 0, size: 0 };
  /** SET_PRIM_DEPTH: Z and its slope. */
  private primZ = 0;
  private primDz = 0;

  private readonly i32: Int32Array;
  private readonly renderer: Renderer;
  /** Compiled drawing (jit/rdp.ts); null leaves everything to the
   *  reference renderer, which it has to match bit for bit. */
  jit: RdpJit | null = null;

  /**
   * Fast mode: how many pictures in a row may be left undrawn. 0 draws
   * everything, which is the only exact setting: the picture is part of RAM,
   * and a game could look at it. See beginPicture().
   */
  maySkip = 0;
  private skipping = false;
  private skipped = 0;
  /** The next thing drawn starts a new list of commands. */
  private listStart = true;
  private lists = 0;
  private shownOrigin = -1;
  /** Color images that are missing what should have been drawn there. */
  private readonly undrawn = new Set<number>();

  constructor(private readonly bus: N64Bus) {
    this.i32 = bus.mem.i32;
    writeTables(bus.mem);
    this.renderer = new Renderer(bus.mem, this.modes);
    this.i32[S.FIELD] = -1;
    for (let i = 0; i < 4; i++) this.i32[S.CONVERT + i] = 1;
    for (let t = S.TILES; t < S.SETUP_SLOTS; t += S.TILE_SLOTS) this.i32[t + S.T_CLAMP_S] = this.i32[t + S.T_CLAMP_T] = 1;
  }

  // ---- DPC register interface ---------------------------------------------------

  /**
   * DPC_*: a ring of commands. The CPU or the RSP writes them to memory and
   * then moves DPC_END forward; the RDP follows with DPC_CURRENT.
   *
   * To begin a new ring somewhere else, START is written and then END. START
   * alone changes nothing yet: the RDP may still be busy with the old one.
   */
  regRead(idx: number): number {
    switch (idx & 7) {
      case 0: return this.start >>> 0;
      case 1: return this.end >>> 0;
      case 2: return this.current >>> 0;
      case 3: // DPC_STATUS. Bit 7: ready for commands. 5 and 3: pipe busy, and its clock runs.
        return 0x80 | (this.xbus ? 1 : 0) | (this.frozen ? 2 : 0) | (this.busy ? 0x28 : 0) |
          (this.startPending ? 0x400 : 0);
      default: return 0; // CLOCK/BUSY counters — timing outside scope
    }
  }

  regWrite(idx: number, v: number): void {
    switch (idx & 7) {
      case 0:
        if (!this.startPending) this.start = v & 0xfffff8;
        this.startPending = true;
        return;
      case 1:
        this.end = v & 0xfffff8;
        if (this.startPending) this.current = this.start;
        this.startPending = false;
        this.busy = true;
        this.process();
        return;
      case 3:
        if (v & 1) this.xbus = false;
        if (v & 2) this.xbus = true;
        if (v & 4) this.frozen = false;
        if (v & 8) this.frozen = true;
        this.process();
        return;
    }
  }

  /**
   * Take in commands up to DPC_END, running each once it is complete.
   *
   * An END before CURRENT is no reason to go back. Zelda relies on it: when it
   * begins a ring, it writes START and then the same address to END, twice.
   */
  private process(): void {
    if (this.frozen) return;
    const { command } = this;
    const { u32 } = this.bus.mem;
    for (; this.current < this.end; this.current += 8) {
      if (this.xbus) {
        const at = (SPMEM_BASE | (this.current & 0xff8)) >> 2;
        command[this.received++] = u32[at];
        command[this.received++] = u32[at + 1];
      } else {
        command[this.received++] = this.bus.read32(this.current);
        command[this.received++] = this.bus.read32(this.current + 4);
      }
      const op = (command[0] >>> 24) & 0x3f;
      if (this.received === commandWords(op)) {
        this.received = 0;
        this.busy = op !== 0x29;
        this.execute(op, command);
      }
    }
  }

  // ---- commands --------------------------------------------------------------------

  /**
   * One command, its words in `w`. Most of them only set state; five kinds
   * draw something. Names and field layouts are on the n64brew wiki ("Reality
   * Display Processor/Commands").
   */
  private execute(op: number, w: Int32Array): void {
    const { i32 } = this;
    switch (op) {
      case 0x08: case 0x09: case 0x0a: case 0x0b:
      case 0x0c: case 0x0d: case 0x0e: case 0x0f:
        this.triangle(op, w);
        return;
      case 0x24: case 0x25:
        this.textureRectangle(w, op === 0x25);
        return;
      // The last command of a frame: tells the CPU, by interrupt, that the
      // RDP is done with the image and it can be shown.
      case 0x29: // full sync
        this.listStart = true;
        this.bus.raise(MI_DP);
        return;
      case 0x2a: // chroma key, green and blue
        i32[S.KEY_WIDTH + 1] = (w[0] >>> 12) & 0xfff;
        i32[S.KEY_WIDTH + 2] = w[0] & 0xfff;
        i32[S.KEY_CENTER + 1] = (w[1] >>> 24) & 0xff;
        i32[S.KEY_SCALE + 1] = (w[1] >>> 16) & 0xff;
        i32[S.KEY_CENTER + 2] = (w[1] >>> 8) & 0xff;
        i32[S.KEY_SCALE + 2] = w[1] & 0xff;
        return;
      case 0x2b: // chroma key, red
        i32[S.KEY_WIDTH] = (w[1] >>> 16) & 0xfff;
        i32[S.KEY_CENTER] = (w[1] >>> 8) & 0xff;
        i32[S.KEY_SCALE] = w[1] & 0xff;
        return;
      case 0x2c: { // YUV conversion: six 9-bit values across both words
        const factor = (v: number): number => 2 * ((v << 23) >> 23) + 1;
        i32[S.CONVERT] = factor(w[0] >>> 13);
        i32[S.CONVERT + 1] = factor(w[0] >>> 4);
        i32[S.CONVERT + 2] = factor((w[0] << 5) | (w[1] >>> 27));
        i32[S.CONVERT + 3] = factor(w[1] >>> 18);
        i32[S.K4] = (w[1] >>> 9) & 0x1ff;
        i32[S.K5] = w[1] & 0x1ff;
        return;
      }
      case 0x2d: // scissor
        i32[S.CLIP_X0] = (w[0] >>> 12) & 0xfff;
        i32[S.CLIP_Y0] = w[0] & 0xfff;
        i32[S.CLIP_X1] = (w[1] >>> 12) & 0xfff;
        i32[S.CLIP_Y1] = w[1] & 0xfff;
        i32[S.FIELD] = (w[1] >>> 25) & 1 ? (w[1] >>> 24) & 1 : -1;
        return;
      case 0x2e:
        this.primZ = (w[1] >>> 16) & 0x7fff;
        this.primDz = w[1] & 0xffff;
        return;
      // SetOtherModes: one bit or a few for nearly every choice in the
      // pipeline. See setup.ts for what each one means.
      case 0x2f:
        this.otherHi = w[0];
        this.otherLo = w[1];
        this.modesStale = true;
        return;
      // Textures go through TMEM: SetTile describes a place in it, Load*
      // fills it from RDRAM. SetTileSize only changes the bounds, which games
      // use to scroll water and the like.
      case 0x30:
        loadTlut(this.bus.mem, this.textureImage, this.tileSlot(w[1]), w[0], w[1]);
        this.jit?.tilesChanged();
        return;
      case 0x32:
        setTileSize(this.bus.mem, this.tileSlot(w[1]), w[0], w[1]);
        this.jit?.tilesChanged();
        return;
      case 0x33:
        loadBlock(this.bus.mem, this.textureImage, this.tileSlot(w[1]), w[0], w[1]);
        this.jit?.tilesChanged();
        return;
      case 0x34:
        loadTile(this.bus.mem, this.textureImage, this.tileSlot(w[1]), w[0], w[1]);
        this.jit?.tilesChanged();
        return;
      case 0x35:
        this.setTile(w);
        this.jit?.tilesChanged();
        return;
      case 0x36:
        this.rectangle(w);
        this.draw();
        return;
      case 0x37:
        i32[S.FILL_COLOR] = w[1];
        return;
      case 0x38: this.setColor(S.FOG_COLOR, w[1]); return;
      case 0x39: this.setColor(S.BLEND_COLOR, w[1]); return;
      case 0x3a:
        this.setColor(S.PRIM_COLOR, w[1]);
        i32[S.MIN_LEVEL] = (w[0] >>> 8) & 31;
        i32[S.PRIM_LOD_FRAC] = w[0] & 0xff;
        return;
      case 0x3b: this.setColor(S.ENV_COLOR, w[1]); return;
      // SetCombine: where the color combiner takes its inputs from.
      case 0x3c:
        this.combineHi = w[0];
        this.combineLo = w[1];
        this.modesStale = true;
        return;
      case 0x3d:
        this.textureImage.size = (w[0] >>> 19) & 3;
        this.textureImage.width = (w[0] & 0x3ff) + 1;
        this.textureImage.addr = w[1] & 0xffffff;
        return;
      // Color and depth image can be anywhere in RDRAM. Games switch them to
      // draw shadows or a TV screen into a texture, and clear the depth image
      // by drawing a rectangle to it as if it were a color image.
      case 0x3e:
        this.depthAddr = w[1] & 0xffffff;
        i32[S.DEPTH_BASE] = this.depthAddr >> 1;
        return;
      case 0x3f:
        this.colorFormat = (w[0] >>> 21) & 7;
        this.colorSize = (w[0] >>> 19) & 3;
        this.colorAddr = w[1] & 0xffffff;
        i32[S.COLOR_WIDTH] = (w[0] & 0x3ff) + 1;
        this.modesStale = true;
        return;
      // The remaining syncs wait for parts of the pipeline to drain;
      // here every command has finished before the next begins.
    }
  }

  private setColor(at: number, rgba: number): void {
    for (let i = 0; i < 4; i++) this.i32[at + i] = (rgba >>> (24 - 8 * i)) & 0xff;
  }

  private tileSlot(w1: number): number {
    return S.TILES + ((w1 >>> 24) & 7) * S.TILE_SLOTS;
  }

  /**
   * A tile descriptor: format, position in TMEM, and per axis what happens
   * beyond the edge. "Mask" is the log2 of the size at which it repeats,
   * "shift" scales coordinates, for mipmaps and for two textures of different
   * size on one triangle.
   */
  private setTile(w: Int32Array): void {
    const { i32 } = this;
    const t = this.tileSlot(w[1]);
    i32[t + S.T_FORMAT] = (w[0] >>> 19) & 31;
    i32[t + S.T_STRIDE] = ((w[0] >>> 9) & 0x1ff) << 3;
    i32[t + S.T_ADDR] = (w[0] & 0x1ff) << 3;
    i32[t + S.T_PALETTE] = ((w[1] >>> 20) & 15) << 4;
    i32[t + S.T_CLAMP_T] = (w[1] >>> 19) & 1;
    i32[t + S.T_MIRROR_T] = (w[1] >>> 18) & 1;
    i32[t + S.T_MASK_T] = Math.min((w[1] >>> 14) & 15, 10);
    i32[t + S.T_SHIFT_T] = (w[1] >>> 10) & 15;
    i32[t + S.T_CLAMP_S] = (w[1] >>> 9) & 1;
    i32[t + S.T_MIRROR_S] = (w[1] >>> 8) & 1;
    i32[t + S.T_MASK_S] = Math.min((w[1] >>> 4) & 15, 10);
    i32[t + S.T_SHIFT_S] = w[1] & 15;
    // A texture that doesn't repeat always clamps.
    if (i32[t + S.T_MASK_S] === 0) i32[t + S.T_CLAMP_S] = 1;
    if (i32[t + S.T_MASK_T] === 0) i32[t + S.T_CLAMP_T] = 1;
  }

  // ---- primitives --------------------------------------------------------------------

  /** Bring everything that depends on several commands up to date. */
  private prepare(): void {
    const { i32, modes } = this;
    if (this.modesStale) {
      this.modesStale = false;
      modes.decode(this.otherHi, this.otherLo, this.combineHi, this.combineLo);
      modes.colorFormat = this.colorFormat;
      modes.colorSize = this.colorSize;
      i32[S.COLOR_BASE] = this.colorSize === 0 ? this.colorAddr : this.colorAddr >> (this.colorSize - 1);
      this.jit?.selectModes(
        `${this.otherHi},${this.otherLo},${this.combineHi},${this.combineLo},${this.colorFormat},${this.colorSize}`,
      );
    }
    i32[S.SEED]++;
  }

  private draw(): void {
    if (this.listStart) this.beginPicture();
    if (this.skipping) {
      this.undrawn.add(this.colorAddr);
      return;
    }
    if (this.undrawn.size) this.undrawn.delete(this.colorAddr);
    if (!this.jit?.draw()) this.renderer.draw();
  }

  /**
   * Fast mode decides here whether to draw what comes next. Only the pixels
   * are left out: textures still get loaded and the interrupt still comes,
   * so the game carries on as if the picture had been drawn.
   *
   * It must be all of a picture or nothing, but a game may send one in
   * several lists. Games draw into one image while the VI shows another, so
   * as long as the VI hasn't moved on, this is still the same picture. (Some
   * draw into the image being shown. For those, start over now and then.)
   */
  private beginPicture(): void {
    this.listStart = false;
    if (this.maySkip === 0) {
      this.skipping = false;
      this.skipped = 0;
      return;
    }
    const origin = this.bus.vi[VI_ORIGIN];
    if (origin === this.shownOrigin && ++this.lists < 8) return;
    this.shownOrigin = origin;
    this.lists = 0;
    this.skipping = this.skipped < this.maySkip;
    this.skipped = this.skipping ? this.skipped + 1 : 0;
  }

  /** True if the image the VI is showing was left undrawn. */
  shownIsUndrawn(): boolean {
    if (this.undrawn.size === 0) return false;
    const { vi } = this.bus;
    const origin = vi[VI_ORIGIN] & 0xffffff;
    // The VI usually starts a line or two into the image.
    const lines = 4 * (vi[VI_WIDTH] & 0xfff) * ((vi[VI_STATUS] & 3) === 3 ? 4 : 2);
    for (const image of this.undrawn) if (origin >= image && origin < image + lines) return true;
    return false;
  }

  /**
   * Unpack a triangle. It is given as one "major" edge from top (YH) to
   * bottom (YL) and two minor ones that meet at YM:
   *
   *         YH  *
   *            / \
   *       H   /   \  M
   *          /     \
   *         /       * YM
   *        /     .
   *       /   .   L
   *   YL * .
   *
   * FLIP says that the major edge is on the left, as here.
   */
  private triangle(op: number, w: Int32Array): void {
    const { i32 } = this;
    this.prepare();
    const flip = (w[0] >>> 23) & 1;
    i32[S.FLIP] = flip;
    i32[S.LAST_QUARTER] = flip === w[5] >>> 31 ? 1 : 0;
    i32[S.MAX_LEVEL] = (w[0] >>> 19) & 7;
    i32[S.TILE] = (w[0] >>> 16) & 7;
    i32[S.YL] = sext14(w[0]);
    i32[S.YM] = sext14(w[1] >>> 16);
    i32[S.YH] = sext14(w[1]);
    // X is s11.16 and slopes are per scanline. Dropping X's last bit and
    // two of the slopes' gives 1/32768 pixel, per quarter line.
    i32[S.XL] = (w[2] << 4) >> 5;
    i32[S.DXLDY] = (w[3] << 2) >> 5;
    i32[S.XH] = (w[4] << 4) >> 5;
    i32[S.DXHDY] = (w[5] << 2) >> 5;
    i32[S.XM] = (w[6] << 4) >> 5;
    i32[S.DXMDY] = (w[7] << 2) >> 5;
    let from = 8;
    if (op & 4) {
      this.attributes(S.RGBA, w, from);
      from += 16;
    } else {
      i32.fill(0, S.RGBA, S.RGBA + 16);
    }
    if (op & 2) this.attributes(S.STWZ, w, from);
    else i32.fill(0, S.STWZ, S.STWZ + 16);
    if (op & 2) from += 16;
    for (let i = 0; i < 4; i++) i32[S.STWZ + 4 * i + 3] = op & 1 ? w[from + i] : 0;
    this.setDepth(op & 1 ? depthSlope(w[from + 1], w[from + 3]) : 1);
    this.draw();
  }

  /**
   * Shade and texture coefficients share a layout: four values at a
   * time, integer parts apart from fraction parts, for the base, d/dx,
   * d/de and d/dy.
   */
  private attributes(to: number, w: Int32Array, from: number): void {
    const { i32 } = this;
    for (let group = 0; group < 4; group++) {
      const at = from + ((group & 2) << 2) + ((group & 1) << 1);
      for (let i = 0; i < 4; i++) {
        const whole = w[at + (i >> 1)];
        const fraction = w[at + 4 + (i >> 1)];
        i32[to + group * 4 + i] = i & 1
          ? (whole << 16) | (fraction & 0xffff)
          : (whole & ~0xffff) | (fraction >>> 16);
      }
    }
  }

  /**
   * Depth and its slope: from the triangle, or the same for all of the
   * primitive (SetPrimDepth), as for rectangles and decals.
   */
  private setDepth(slope: number): void {
    const { i32 } = this;
    if (this.modes.primDepth) {
      i32[S.STWZ + 3] = this.primZ << 16;
      i32[S.STWZ_DX + 3] = i32[S.STWZ_DE + 3] = i32[S.STWZ_DY + 3] = 0;
      slope = this.primDz;
    }
    i32[S.DZ] = slope;
    i32[S.DZ_LOG] = slopeLog(slope);
  }

  /** A rectangle is a triangle command with vertical edges. */
  private rectangle(w: Int32Array): void {
    const { i32 } = this;
    this.prepare();
    let yl = w[0] & 0xfff;
    // Fill and copy modes work in whole pixels, bottom row included.
    if (this.modes.cycleType >= S.COPY) yl |= 3;
    i32.fill(0, S.YH, S.SEED);
    i32.fill(0, S.RGBA, S.STWZ + 16);
    i32[S.FLIP] = 1;
    i32[S.YH] = w[1] & 0xfff;
    i32[S.YM] = i32[S.YL] = yl;
    i32[S.XH] = ((w[1] >>> 12) & 0xfff) << 13;
    i32[S.XM] = i32[S.XL] = ((w[0] >>> 12) & 0xfff) << 13;
    this.setDepth(1);
  }

  /**
   * A rectangle with a texture: menus, text, 2D games. S and T are given for
   * the top left corner, with a step per pixel and per line.
   */
  private textureRectangle(w: Int32Array, flip: boolean): void {
    const { i32 } = this;
    this.rectangle(w);
    i32[S.TILE] = (w[1] >>> 24) & 7;
    i32[S.STWZ] = w[2] & ~0xffff;
    i32[S.STWZ + 1] = w[2] << 16;
    // 5.10 steps, to s15.16 like everything else.
    const dsdx = (w[3] >> 16) << 11;
    const dtdy = ((w[3] << 16) >> 16) << 11;
    if (flip) { // S runs down the screen, T across
      i32[S.STWZ_DX + 1] = dtdy;
      i32[S.STWZ_DE] = i32[S.STWZ_DY] = dsdx;
    } else {
      i32[S.STWZ_DX] = dsdx;
      i32[S.STWZ_DE + 1] = i32[S.STWZ_DY + 1] = dtdy;
    }
    this.draw();
  }

  // ---- savestates ------------------------------------------------------------------

  saveState(w: StateWriter): void {
    const { mem } = this.bus;
    w.u32(this.start);
    w.u32(this.current);
    w.u32(this.end);
    w.bool(this.startPending);
    w.bool(this.xbus);
    w.u8((this.frozen ? 1 : 0) | (this.busy ? 2 : 0));
    w.i32s(this.command);
    w.u8(this.received);
    for (const v of [
      this.otherHi, this.otherLo, this.combineHi, this.combineLo,
      this.colorAddr, this.colorFormat, this.colorSize, this.depthAddr,
      this.textureImage.addr, this.textureImage.width, this.textureImage.size,
      this.primZ, this.primDz,
    ]) w.u32(v);
    w.bytes(mem.u8.subarray(RDP_SETUP, RDP_SETUP + S.SETUP_SLOTS * 4));
    w.bytes(mem.u8.subarray(TMEM_BASE, TMEM_BASE + 0x1000));
    // Hidden bits: two per byte in memory, four pairs per byte here.
    const packed = new Uint8Array(HIDDEN_SIZE / 4);
    const hidden = mem.u32.subarray(HIDDEN_BASE >> 2, (HIDDEN_BASE + HIDDEN_SIZE) >> 2);
    for (let i = 0; i < packed.length; i++) {
      const v = hidden[i];
      packed[i] = v | (v >> 6) | (v >> 12) | (v >> 18);
    }
    w.bytes(packed);
  }

  loadState(r: StateReader): void {
    const { mem } = this.bus;
    this.undrawn.clear();
    this.skipping = false;
    this.listStart = true;
    this.start = r.u32();
    this.current = r.u32();
    this.end = r.u32();
    this.startPending = r.bool();
    this.xbus = r.bool();
    const flags = r.u8();
    this.frozen = (flags & 1) !== 0;
    this.busy = (flags & 2) !== 0;
    r.i32s(this.command);
    this.received = r.u8();
    this.otherHi = r.u32();
    this.otherLo = r.u32();
    this.combineHi = r.u32();
    this.combineLo = r.u32();
    this.colorAddr = r.u32();
    this.colorFormat = r.u32();
    this.colorSize = r.u32();
    this.depthAddr = r.u32();
    this.textureImage.addr = r.u32();
    this.textureImage.width = r.u32();
    this.textureImage.size = r.u32();
    this.primZ = r.u32();
    this.primDz = r.u32();
    this.modesStale = true;
    this.jit?.tilesChanged();
    r.bytes(mem.u8.subarray(RDP_SETUP, RDP_SETUP + S.SETUP_SLOTS * 4));
    r.bytes(mem.u8.subarray(TMEM_BASE, TMEM_BASE + 0x1000));
    const packed = new Uint8Array(HIDDEN_SIZE / 4);
    r.bytes(packed);
    const hidden = mem.u32.subarray(HIDDEN_BASE >> 2, (HIDDEN_BASE + HIDDEN_SIZE) >> 2);
    for (let i = 0; i < packed.length; i++) {
      const v = packed[i];
      hidden[i] = (v & 3) | ((v & 0xc) << 6) | ((v & 0x30) << 12) | ((v & 0xc0) << 18);
    }
  }
}
