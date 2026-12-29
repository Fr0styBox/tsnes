/**
 * RDP recompiler: keeps one compiled function per combination of drawing
 * modes and kinds of texture (see rdp-code.ts for the code itself), and
 * decides what is worth compiling.
 *
 * Whatever it can't or won't draw is left to the reference renderer, by
 * returning false. That covers settings hardly any game uses, and the
 * first few primitives drawn with new settings, which would take longer
 * to compile than to draw.
 */

import { HIDDEN_BASE, type N64Memory, PAGES, RDRAM_MASK } from "../memory";
import * as S from "../rdp/setup";
import { Span } from "../rdp/span";
import * as C from "./rdp-code";
import { buildModule, type Func } from "./wasm";

interface Variant {
  draw: (() => void) | null;
  /** Lines drawn by the reference so far. */
  heat: number;
}

/** Everything compiled for one combination of modes. */
interface Program {
  /** False if the modes include something rdp-code.ts doesn't do. */
  supported: boolean;
  /** By traits of the tiles in use. */
  variants: Map<number, Variant>;
}

/** Texture traits packed into one number, as Tiles in rdp-code.ts. */
const LEVELS = 1 << 18;
const SAME = 1 << 19;
/** The tiles used don't go together. */
const MIXED = -1;

export class RdpJit {
  /** Compile once the reference has drawn this many lines. */
  hot = 64;
  readonly stats = { compiled: 0, reference: 0, drawn: 0 };

  private readonly programs = new Map<string, Program>();
  private program: Program | null = null;
  private tilesStale = true;
  private readonly traits = new Int32Array(8);
  private readonly span: Span;
  private readonly imports: WebAssembly.Imports;

  constructor(private readonly mem: N64Memory, private readonly modes: S.Modes) {
    this.span = new Span(mem);
    this.imports = { env: { memory: mem.memory } };
  }

  /** `modes` has changed; `id` stands for everything that went into it. */
  selectModes(id: string): void {
    let p = this.programs.get(id);
    if (!p) {
      if (this.programs.size >= 1000) this.programs.clear();
      this.programs.set(id, (p = { supported: this.supported(), variants: new Map() }));
    }
    this.program = p;
  }

  /** A tile descriptor has changed. */
  tilesChanged(): void {
    this.tilesStale = true;
  }

  /** Draw the primitive in the setup slots, or return false. */
  draw(): boolean {
    const { modes, program } = this;
    const { i32 } = this.mem;
    if (!program?.supported) return this.leave();
    if (modes.cycleType === S.FILL) return this.fill() ? this.done() : this.leave();
    if (modes.cycleType === S.COPY && !i32[S.FLIP]) return this.leave();
    const kind = this.textures();
    if (kind === MIXED) return this.leave();
    let v = program.variants.get(kind);
    if (!v) program.variants.set(kind, (v = { draw: null, heat: 0 }));
    if (!v.draw) {
      v.heat += ((i32[S.YL] - i32[S.YH]) >> 2) + 1;
      if (v.heat < this.hot) return this.leave();
      this.compile(v, kind);
    }
    v.draw!();
    return this.done();
  }

  /** Counting, for tests and tuning. ("Leave" as in: to the reference.) */
  private done(): true {
    this.stats.drawn++;
    return true;
  }

  private leave(): false {
    this.stats.reference++;
    return false;
  }

  /**
   * Does rdp-code.ts do everything these modes need? What is missing here is
   * either never seen (4-bit images, chroma keying) or reaches beyond the
   * current line.
   */
  private supported(): boolean {
    const { modes } = this;
    if (modes.cycleType === S.FILL) return modes.colorSize >= 2;
    if (modes.cycleType === S.COPY) return modes.colorSize === 2 && !modes.lodEnable;
    if (modes.colorSize === 0 || modes.key || modes.nextTexel) return false;
    if (modes.convertOne && modes.texel1) return false;
    if (modes.cycleType === S.TWO_CYCLE) return true;
    // Level of detail in 1-cycle mode looks ahead to the next line.
    const { c, alphaC } = modes.combiner[1];
    return c !== 13 && alphaC !== 0;
  }

  /** What there is to know about the textures of this primitive. */
  private textures(): number {
    const { modes, traits } = this;
    const { i32 } = this.mem;
    if (this.tilesStale) this.updateViews();
    const copy = modes.cycleType === S.COPY;
    if (!modes.texel0 && !modes.texel1 && !copy) return 0;
    const tile = i32[S.TILE];
    // The code depends on how texels are stored and on whether coordinates
    // need shifting, clamping or mirroring. All of that goes in `kind`;
    // everything else about a tile is data, read when drawing. Drawing the
    // line there is a trade: more in `kind` makes for faster code, but more
    // of it.
    const maxLevel = i32[S.MAX_LEVEL];
    let kind: number;
    if (modes.lodEnable && (maxLevel > 0 || modes.detail)) {
      if (modes.cycleType === S.ONE_CYCLE) return MIXED;
      // Any of these tiles may be used, so handle whatever they need.
      let all = traits[tile];
      for (let n = 1; n <= maxLevel + (modes.detail ? 2 : 1); n++) {
        const next = traits[(tile + n) & 7];
        if ((next ^ all) & 31) return MIXED;
        all |= next;
      }
      kind = all | (all << 9) | LEVELS;
    } else {
      const other = modes.lodEnable ? tile : (tile + 1) & 7;
      kind = (modes.texel0 || copy ? traits[tile] : 0) | (modes.texel1 ? traits[other] << 9 : 0) |
        (modes.lodEnable ? SAME : 0);
    }
    const yuv = (t: number): boolean => ((t >> 2) & 7) === S.YUV_FORMAT;
    if (yuv(kind) || yuv(kind >> 9)) {
      if (!modes.tlut || copy) return MIXED;
    }
    // Copying from other sizes than the image's widens texels.
    if (copy && !modes.tlut && (kind & 3) !== 2) return MIXED;
    return kind;
  }

  /** Prepare all tiles for vector code. */
  private updateViews(): void {
    this.tilesStale = false;
    const { i32 } = this.mem;
    for (let n = 0; n < 8; n++) {
      const t = S.TILES + n * S.TILE_SLOTS;
      const view = (C.VIEWS + (n << C.VIEW_LOG)) >> 2;
      // S and T for each of the four texels that a filtered lookup needs, so
      // everything is repeated to fill a vector: once as 32-bit lanes, S T S
      // T, or as pairs of 16-bit lanes.
      const put = (at: number, s: number, t: number): void => {
        i32[view + (at >> 2)] = i32[view + (at >> 2) + 2] = s;
        i32[view + (at >> 2) + 1] = i32[view + (at >> 2) + 3] = t;
      };
      const pairs = (at: number, s: number, t: number): void => {
        const v = (s & 0xffff) | (t << 16);
        put(at, v, v);
      };
      const format = i32[t + S.T_FORMAT];
      let traits = format;
      const side = (n: number): number[] => {
        const shift = i32[t + S.T_SHIFT_S + n];
        const mask = i32[t + S.T_MASK_S + n];
        const mirror = i32[t + S.T_MIRROR_S + n];
        const clamp = i32[t + S.T_CLAMP_S + n];
        const low = i32[t + S.T_SL + n];
        const high = i32[t + S.T_SH + n];
        const limit = ((high >> 2) - (low >> 2)) & 0x3ff;
        if (shift) traits |= C.TILE_SHIFTS;
        if (clamp) traits |= C.TILE_CLAMPS;
        if (mask && mirror) traits |= C.TILE_MIRRORS;
        if (n && (mask ? mask > 8 : limit > 254)) traits |= C.TILE_TALL;
        return [
          low << 3,
          clamp ? low << 3 : -0x8000,
          clamp ? (high << 3) - 1 : 0x7fff,
          limit << 5,
          mask && mirror ? 1 << mask : 0,
          mask ? (1 << mask) - 1 : -1,
          // Right by 0-10, or left by 1-5 keeping 16 bits.
          1 << (shift < 11 ? 16 - shift : 32 - shift),
        ];
      };
      const s = side(0);
      const u = side(1);
      [C.V_LOW, C.V_BELOW, C.V_ABOVE, C.V_LIMIT, C.V_MIRROR, C.V_MASK].forEach((at, k) => pairs(at, s[k], u[k]));
      put(C.V_SCALE, s[6], u[6]);
      // Addresses count bytes, or half bytes for 4-bit texels.
      const size = format & 3;
      const half = size === 0 ? 1 : 0;
      pairs(C.V_STEP, size >= 2 ? 2 : 1, i32[t + S.T_STRIDE] << half);
      put(C.V_ADDR, i32[t + S.T_ADDR] << half, i32[t + S.T_ADDR] << half);
      put(C.V_PALETTE, i32[t + S.T_PALETTE], 0);
      this.traits[n] = traits;
    }
  }

  private compile(v: Variant, kind: number): void {
    const { modes } = this;
    const tiles: C.Tiles = {
      traits0: kind & 0x1ff,
      traits1: (kind >> 9) & 0x1ff,
      levels: (kind & LEVELS) !== 0,
      same: (kind & SAME) !== 0,
    };
    // A module per variant, with no imports but memory: these functions never
    // call anything. On the phone we measured, 16 of them took 31 ms to
    // compile.
    const draw: Func = modes.cycleType === S.COPY ? C.compileCopy(modes, tiles) : C.compilePixels(modes, tiles);
    const instance = new WebAssembly.Instance(new WebAssembly.Module(buildModule([], { draw }, PAGES)), this.imports);
    v.draw = instance.exports.draw as () => void;
    this.stats.compiled++;
  }

  /**
   * Fill mode ignores coverage, so a rectangle is the same few pixels on
   * every line: a job for the browser's own fill().
   */
  private fill(): boolean {
    const { i32, u8, u16, u32 } = this.mem;
    const { span, modes } = this;
    if (i32[S.FIELD] >= 0 || !i32[S.FLIP] || i32[S.DXHDY] | i32[S.DXMDY] | i32[S.DXLDY] || i32[S.XM] !== i32[S.XL]) return false;
    // Edges are in quarter lines. There is no reason to generate code for
    // this: TypedArray.fill() is a memset, as fast as memory allows.
    const first = Math.max(i32[S.YH], i32[S.CLIP_Y0]) >> 2;
    const last = Math.min(i32[S.YL] - 1, i32[S.CLIP_Y1] - 1) >> 2;
    if (first > last) return true;
    const width = i32[S.COLOR_WIDTH];
    const base = i32[S.COLOR_BASE];
    const size = modes.colorSize;
    if ((base + (last + 1) * width + 1024) << (size - 1) > RDRAM_MASK) return false;
    span.compute(first, false);
    if (!span.valid) return true; // its edges cross, or it is off screen
    const color = i32[S.FILL_COLOR];
    for (let y = first; y <= last; y++) {
      let from = base + y * width + span.start;
      let to = base + y * width + span.end + 1;
      if (size === 3) {
        u32.fill(color, from, to);
        u8.fill(0, HIDDEN_BASE + from * 2, HIDDEN_BASE + to * 2);
        continue;
      }
      u8.fill(0, HIDDEN_BASE + from, HIDDEN_BASE + to);
      // Two pixels per word; a loose one at either end.
      if (from & 1) u16[from++ ^ 1] = color;
      if (to & 1 && to > from) u16[--to ^ 1] = color >> 16;
      if (to > from) u32.fill(color, from >> 1, to >> 1);
    }
    return true;
  }
}
