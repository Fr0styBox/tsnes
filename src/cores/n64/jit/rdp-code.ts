/**
 * RDP code generator: drawing modes → one WebAssembly function that draws
 * a whole primitive.
 *
 * The reference (../rdp/render.ts) asks at every pixel which of the RDP's
 * hundred settings are on. Those only change a few hundred times per
 * frame, so here they are asked once, while generating code, and only the
 * arithmetic that remains is compiled. Everything that differs between
 * primitives with the same settings is read from the setup slots.
 *
 * The code follows render.ts step by step and under the same names. The
 * differences are all about speed:
 *
 *  - R, G, B, A (and S, T, W, Z) are the four lanes of one vector.
 *  - Attributes are stepped from pixel to pixel instead of multiplied out.
 *    Both wrap at 32 bits, so the results are the same.
 *  - Pixels well inside a span skip everything about partial coverage.
 *  - Depth is tested before texturing if nothing in between can change
 *    the outcome.
 *  - The range each color can take is tracked, and clamping left out
 *    where it can't do anything.
 */

import { HIDDEN_BASE, RDRAM_MASK, RDP_TABLES, TMEM_BASE } from "../memory";
import * as S from "../rdp/setup";
import { DITHER, DIVIDER, PERSPECTIVE } from "../rdp/tables";
import {
  add, and, clz, Code, eq, ge, gt, type Int, int, type IntVar, lane, le, load16, load32, load8, loadSplat16, loadSplat8,
  loadVec, lt, max, min, mul, ne, not, or, popcount, select, shl, shr, shrU, splat, sub, vadd, vallTrue, vand, vandNot,
  vbinary, vdot, vec, type Vec, type VecVar, veq, vge, vgt, vlt, vmask, vmax, vmin, vmul, vne, vor, vpick, vshift, vshl, vshr,
  vshrU, vshuffle, vshuffle16, vsub, vswizzle, vunary, vxor, withLane, xor,
} from "./expr";
import { type Func, type Label, Simd } from "./wasm";

/**
 * Tile descriptors, prepared for vector code: pairs of 16-bit lanes, S and
 * T, repeated four times. Written by jit/rdp.ts whenever a tile changes.
 */
export const VIEWS = RDP_TABLES + 0x1000;
export const VIEW_LOG = 8;
export const V_LOW = 0; //      tile corner, subtracted from coordinates
export const V_BELOW = 16; //   clamp to 0 if less than this...
export const V_ABOVE = 32; //   ...and if more than this
export const V_LIMIT = 48; //   to this
export const V_MIRROR = 64; //  the bit that says a repeat is mirrored
export const V_MASK = 80;
export const V_STEP = 96; //    address step per texel
// These have 32-bit lanes.
export const V_SCALE = 112; //  S T S T: multiply, then >> 16, to apply the shift
export const V_ADDR = 128;
export const V_PALETTE = 144;

/** What code has to know about a tile when it is generated. The low five
 *  bits are format << 2 | size. */
export const TILE_SHIFTS = 32; //  has a shift
export const TILE_CLAMPS = 64;
export const TILE_MIRRORS = 128;
export const TILE_TALL = 256; //   coordinates can go beyond row 255

/** How the texture unit is used, besides the modes. */
export interface Tiles {
  /** Traits of the tiles TEXEL0 and TEXEL1 come from. */
  traits0: number;
  traits1: number;
  /** The tile is picked per pixel, by level of detail. */
  levels: boolean;
  /** TEXEL1 comes from the same tile as TEXEL0. */
  same: boolean;
}

/** A combiner input: where to find it and the values it can have. */
interface Color {
  /** Two inputs with the same name are the same. */
  name: string;
  /** Lanes 0-2: R, G, B. */
  v: Vec;
  /** Lane 3: A. Usually the same vector. */
  a: Vec;
  lo: number;
  hi: number;
}
/** Half of the combiner's result: color in lanes 0-2, or alpha in lane 3. */
interface Part {
  v: Vec;
  lo: number;
  hi: number;
}

const HALF_MASK = RDRAM_MASK >> 1;
const DEPTH_MAX = 0x3ffff;

/** Two 16-bit lanes as one 32-bit lane. */
const pair = (s: number, t: number): number => (s & 0xffff) | (t << 16);
/** Bytes for vswizzle; Z for zero. */
const Z = 0x80;
const bytes = (...b: number[]): number => b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24);

// 16-bit lanes.
const add16 = vbinary(Simd.i16x8_add);
const sub16 = vbinary(Simd.i16x8_sub);
const max16 = vbinary(Simd.i16x8_max_s);
const ne16 = vbinary(Simd.i16x8_ne);
const lt16 = vbinary(Simd.i16x8_lt_s);
const gt16 = vbinary(Simd.i16x8_gt_s);
const shr16 = vshift(Simd.i16x8_shr_s);
/** Eight 32-bit lanes to 16 bits, saturating. */
const narrow = vbinary(Simd.i16x8_narrow_i32x4_s);
const widen = vunary(Simd.i32x4_extend_low_s);

/** Generate the function that draws a primitive in 1- or 2-cycle mode. */
export function compilePixels(modes: S.Modes, tiles: Tiles): Func {
  return new PixelCompiler(modes, tiles).build();
}

/** The same for copy mode, to a 16-bit image, from left to right. */
export function compileCopy(modes: S.Modes, tiles: Tiles): Func {
  return new PixelCompiler(modes, tiles).buildCopy();
}

/** Where a tile's numbers come from: read once, or per pixel. */
type View = (offset: number) => Vec;

/** Edge walking, and access to the setup slots. */

/**
 * The names follow span.ts: H is the major edge (the one that spans the
 * triangle's full height), M and L the two minor ones, above and below the
 * middle corner. Which side the major edge is on is FLIP.
 */
class Lines {
  readonly c = new Code();
  private readonly slots = new Map<number, Int | Vec>();
  readonly x: IntVar;
  readonly y: IntVar;
  readonly end: IntVar;
  readonly start: IntVar;
  left!: VecVar;
  right!: VecVar;
  innerLeft!: IntVar;
  innerRight!: IntVar;

  constructor(readonly modes: S.Modes) {
    const { c } = this;
    this.x = c.let(0);
    this.y = c.let(0);
    this.start = c.let(0);
    this.end = c.let(0);
  }

  /** A setup slot, or four as a vector. Read once per primitive. */
  slot(n: number): Int {
    let v = this.slots.get(n) as Int | undefined;
    if (!v) this.slots.set(n, (v = this.c.once(load32(0, n * 4))));
    return v;
  }

  slots4(n: number): Vec {
    let v = this.slots.get(-n) as Vec | undefined;
    if (!v) this.slots.set(-n, (v = this.c.once(loadVec(0, n * 4))));
    return v;
  }

  /**
   * Walk the edges (span.ts). Runs `begin` on each line with something to
   * draw, with `start` and `end` set, and `next` after every line. `begin`
   * gets a function that computes one group of attributes at the edge,
   * and the whole pixel that is for.
   */
  each(
    begin: (attributes: (group: number) => Vec, baseX: IntVar) => void,
    next: () => void,
    groups: readonly number[],
  ): void {
    const { c, y } = this;
    const slot = (n: number): Int => this.slot(n);
    const copy = this.modes.cycleType === S.COPY;
    const first = c.let(shr(max(slot(S.YH), slot(S.CLIP_Y0)), 2));
    const last = c.let(shr(sub(min(slot(S.YL), slot(S.CLIP_Y1)), 1), 2));
    c.block((done) => {
      c.leave(done, gt(first, last));
      c.set(y, first);

      // All four quarter lines at once, one per lane.
      const yh = c.once(and(slot(S.YH), ~3));
      const ym = c.once(select(lt(slot(S.YM), yh), 0x7fff, slot(S.YM)));
      const top = c.once(splat(max(slot(S.YH), slot(S.CLIP_Y0))));
      const bottom = c.once(splat(min(slot(S.YL), slot(S.CLIP_Y1))));
      const x0 = c.once(splat(shl(slot(S.CLIP_X0), 1)));
      const x1 = c.once(splat(shl(slot(S.CLIP_X1), 1)));
      const flip = c.once(splat(sub(0, slot(S.FLIP))));
      const quarter = c.let(vadd(splat(shl(y, 2)), vec(0, 1, 2, 3)));
      // Coverage is sampled on four lines per pixel, a quarter apart, and so
      // an edge has four x positions per line. They fit in a vector; stepping
      // to the next line adds four quarter steps to each.
      const edge = (x: number, slope: number, from: Int): { at: VecVar; step: Vec } => ({
        at: c.let(vadd(splat(slot(x)), vmul(splat(slot(slope)), vsub(quarter, splat(from))))),
        step: c.once(splat(shl(slot(slope), 2))),
      });
      const major = edge(S.XH, S.DXHDY, yh);
      const middle = edge(S.XM, S.DXMDY, yh);
      const lower = edge(S.XL, S.DXLDY, ym);

      // Attributes along the major edge.
      // Color, texture coordinates and depth are planes over the screen. The
      // setup gives their value at the major edge's top, how they change
      // along that edge per line (DE), per pixel to the right (DX) and
      // straight down (DY).
      const lines = c.let(sub(y, shr(slot(S.YH), 2)));
      const tail = c.once(slot(S.LAST_QUARTER));
      const edgeX = c.let(add(slot(S.XH), mul(slot(S.DXHDY), add(shl(lines, 2), mul(tail, 3)))));
      const along = groups.map((base) => {
        const de = this.slots4(base + 8);
        const e = c.once(vand(de, vec(~0x1ff)));
        const d = c.once(vand(this.slots4(base + 12), vec(~0x1ff)));
        const extra = vadd(vsub(vsub(e, vshr(e, 2)), d), vshr(d, 2));
        return {
          at: c.let(vadd(this.slots4(base), vmul(de, splat(lines)))),
          step: de,
          extra: c.once(vand(extra, splat(sub(0, tail)))),
          slope: c.once(vand(vshr(this.slots4(base + 4), 8), vec(~1))),
        };
      });
      const field = slot(S.FIELD);

      c.loop((again) => {
        c.block((skip) => {
          c.leave(skip, and(ge(field, 0), ne(and(y, 1), field)));
          // Positions in 1/8 pixel, the last bit set if inexact.
          const eighths = (v: Vec): Vec =>
            vor(vshr(vshl(v, 5), 17), vand(vne(vand(v, vec(0xfff)), vec(0)), vec(1)));
          const minor = vpick(vlt(quarter, splat(ym)), middle.at, lower.at);
          const h = c.let(eighths(major.at));
          const m = c.let(eighths(c.let(minor)));
          const l = c.let(vpick(flip, h, m));
          const r = c.let(vpick(flip, m, h));
          const crossed = vgt(vshr(l, 1), vshr(r, 1));
          c.leave(skip, vallTrue(vge(vmin(l, r), x1)));
          c.leave(skip, vallTrue(vlt(vmax(l, r), x0)));
          const out = c.let(vor(crossed, vor(vlt(quarter, top), vge(quarter, bottom))));
          c.leave(skip, vallTrue(out));
          this.left = c.let(vpick(out, vec(0xffff), vmin(vmax(l, x0), x1)));
          this.right = c.let(vpick(out, vec(0), vmin(vmax(r, x0), x1)));
          // Smallest or largest of four lanes: halve twice. SIMD is good at
          // working down a column of vectors and bad at working across one,
          // which takes a shuffle per step.
          const across = (v: Vec, op: (a: Vec, b: Vec) => Vec): Int => {
            const half = c.let(op(v, vshuffle(v, v, [2, 3, 2, 3])));
            return lane(op(half, vshuffle(half, half, [1, 1, 1, 1])), 0);
          };
          c.set(this.start, shr(across(this.left, vmin), 3));
          c.set(this.end, shr(across(this.right, vmax), 3));
          // Between these every quarter line covers the whole pixel.
          this.innerLeft = c.let(across(this.left, vmax));
          this.innerRight = c.let(across(this.right, vmin));

          const baseX = c.let(shr(edgeX, 15));
          const fraction = copy ? null : c.let(splat(and(shr(edgeX, 7), 0xff)));
          begin((group) => {
            const a = along[groups.indexOf(group)];
            const v = vadd(vand(a.at, vec(~0x1ff)), a.extra);
            return vand(fraction ? vsub(v, vmul(a.slope, fraction)) : v, vec(~0x3ff));
          }, baseX);
        });
        next();
        c.set(quarter, vadd(quarter, vec(4)));
        for (const e of [major, middle, lower]) c.set(e.at, vadd(e.at, e.step));
        c.set(edgeX, add(edgeX, shl(slot(S.DXHDY), 2)));
        for (const a of along) c.set(a.at, vadd(a.at, a.step));
        c.set(y, add(y, 1));
        c.leave(again, le(y, last));
      });
    });
  }
}

/**
 * Writes the loop over pixels.
 *
 * Its methods come in two kinds, which are easy to mix up. Those called
 * usesX() run now and answer questions about the settings. The others also
 * run now, but what they do is write code that will run later, once per
 * pixel. An `if (modes.x)` in them costs nothing per pixel; a `c.if(...)`
 * does.
 *
 * The fields hold variables of the GENERATED function: `coverage` isn't a
 * number but the place where the generated code keeps one.
 */
class PixelCompiler {
  private readonly lines: Lines;
  private readonly c: Code;
  private readonly two: boolean;

  // Per pixel.
  private skip!: Label;
  private x!: IntVar;
  private coverage!: IntVar;
  /** First covered sample point, in quarter pixels. */
  private right!: IntVar;
  private down!: IntVar;
  private partial!: IntVar;
  private noise!: IntVar;
  private lodFraction!: IntVar;
  private shade!: VecVar;
  private texel0!: Color;
  private texel1!: Color;
  private combined!: VecVar;
  private alpha!: Int;
  private shadeAlpha!: Int;
  private depth!: IntVar;
  private ditherAlpha!: Int;
  private ditherRgb!: Vec;
  private colorAt!: IntVar;
  private depthAt!: IntVar;
  private memory!: Vec;
  private memoryCoverage!: Int;
  private wraps!: IntVar;
  private blending!: Int;
  private shiftA!: Int;
  private shiftB!: Int;

  constructor(private readonly modes: S.Modes, private readonly tiles: Tiles) {
    this.lines = new Lines(modes);
    this.c = this.lines.c;
    this.two = modes.cycleType === S.TWO_CYCLE;
  }

  private slot(n: number): Int {
    return this.lines.slot(n);
  }

  /** A vector constant. */
  private k(...lanes: number[]): Vec {
    return this.c.constant(...lanes);
  }

  // ---- which parts of the pipeline are in use --------------------------------------

  /**
   * Does anything look at the shade color? The numbers are the combiner's
   * input codes: 4 is SHADE, and 11, for the factor of the color half only,
   * SHADE_ALPHA.
   */
  private usesShade(): boolean {
    const { modes, two } = this;
    const used = (c: S.CombinerCycle): boolean =>
      [c.a, c.b, c.c, c.d, c.alphaA, c.alphaB, c.alphaC, c.alphaD].includes(4) || c.c === 11;
    return used(modes.combiner[1]) || (two && used(modes.combiner[0])) || this.blenderUses((b) => b.a === 2);
  }

  private blenderUses(test: (b: S.BlenderCycle) => boolean): boolean {
    return test(this.modes.blender[0]) || (this.two && test(this.modes.blender[1]));
  }

  private usesNoise(): boolean {
    const { modes, two } = this;
    return modes.combiner[1].a === 7 || (two && modes.combiner[0].a === 7) || modes.rgbDither === 2 ||
      modes.alphaDither === 2 || (modes.alphaTest && modes.alphaTestNoise);
  }

  // ---- the primitive -------------------------------------------------------------------

  build(): Func {
    const { modes, c, lines } = this;
    const { x } = lines;
    const shaded = this.usesShade();
    const textured = modes.texel0 || modes.texel1;
    const usesDepth = modes.depthTest || modes.depthWrite;
    // Color and texture coordinates each cost a vector to compute at the edge
    // and to step along the line, so leave out what isn't used.
    const groups = [...(shaded ? [S.RGBA] : []), ...(textured || usesDepth || modes.lod ? [S.STWZ] : [])];

    const width = this.slot(S.COLOR_WIDTH);
    const colorRow = c.let(0);
    const depthRow = c.let(0);
    const first = shr(max(this.slot(S.YH), this.slot(S.CLIP_Y0)), 2);
    c.set(colorRow, add(this.slot(S.COLOR_BASE), mul(first, width)));
    c.set(depthRow, add(this.slot(S.DEPTH_BASE), mul(first, width)));
    // The last bits of color and texture steps are ignored; not of depth.
    const rgbaStep = shaded ? c.once(vand(lines.slots4(S.RGBA_DX), vec(~0x1f))) : vec(0);
    const stwzStep = groups.includes(S.STWZ)
      ? c.once(vand(lines.slots4(S.STWZ_DX), vec(~0x1f, ~0x1f, ~0x1f, ~0)))
      : vec(0);

    this.x = x;
    this.coverage = c.let(8);
    this.right = c.let(0);
    this.down = c.let(0);
    this.partial = c.let(0);
    this.noise = c.let(0);
    this.lodFraction = c.let(0);

    lines.each((attributes, baseX) => {
      const steps = c.let(splat(sub(lines.start, baseX)));
      const rgba = c.let(shaded ? vadd(attributes(S.RGBA), vmul(rgbaStep, steps)) : vec(0));
      const stwz = c.let(groups.includes(S.STWZ) ? vadd(attributes(S.STWZ), vmul(stwzStep, steps)) : vec(0));
      const patterns = this.ditherRows();
      c.set(x, lines.start);
      c.loop((again) => {
        c.block((skip) => {
          this.skip = skip;
          this.pixel(rgba, stwz, colorRow, depthRow, patterns);
        });
        if (shaded) c.set(rgba, vadd(rgba, rgbaStep));
        if (groups.includes(S.STWZ)) c.set(stwz, vadd(stwz, stwzStep));
        c.set(x, add(x, 1));
        c.leave(again, le(x, lines.end));
      });
    }, () => {
      c.set(colorRow, add(colorRow, width));
      c.set(depthRow, add(depthRow, width));
    }, groups);
    return c.finish();
  }

  /** Copy mode: groups of four pixels straight from TMEM. */
  buildCopy(): Func {
    const { modes, c, lines, tiles } = this;
    const { x, start, end } = lines;
    const width = this.slot(S.COLOR_WIDTH);
    const row = c.let(add(this.slot(S.COLOR_BASE), mul(shr(max(this.slot(S.YH), this.slot(S.CLIP_Y0)), 2), width)));
    const step = c.once(vand(lines.slots4(S.STWZ_DX), vec(~0x1f)));
    const view = this.fixedView(this.slot(S.TILE));
    lines.each((attributes) => {
      const stwz = c.let(attributes(S.STWZ));
      c.set(x, start);
      c.loop((again) => {
        const corner = shr16(sub16(this.scaled(this.divide(stwz), view, tiles.traits0), view(V_LOW)), 5);
        const along = add16(corner, this.k(pair(0, 0), pair(1, 0), pair(2, 0), pair(3, 0)));
        const texels = this.wrap(along, view, tiles.traits0);
        const { address, nibble, palette } = this.locate(texels, view, tiles.traits0);
        c.block((done) => {
          for (let n = 0; n < 4; n++) {
            const to = c.let(add(x, n));
            c.leave(done, gt(to, end));
            const v = c.let(modes.tlut
              ? this.paletteEntry(lane(address, n), lane(nibble, n), palette, tiles.traits0, (n ^ 1) * 2)
              : load16(lane(address, n), TMEM_BASE));
            // "Alpha compare" in copy mode looks at the one alpha bit of a
            // 16-bit texel: this is how 2D games draw sprites with holes.
            const put = (): void => {
              c.set(to, and(add(row, to), HALF_MASK));
              c.store16(xor(shl(to, 1), 2), 0, v);
              c.store8(to, HIDDEN_BASE, 0);
            };
            if (modes.alphaTest) c.if(and(v, 1), put);
            else put();
          }
        });
        c.set(stwz, vadd(stwz, step));
        c.set(x, add(x, 4));
        c.leave(again, le(x, end));
      });
    }, () => c.set(row, add(row, width)), [S.STWZ]);
    return c.finish();
  }

  /**
   * The RDP's pipeline, in order. `skip` is the end of this pixel's block:
   * any stage can drop the pixel by jumping there.
   */
  private pixel(rgba: VecVar, stwz: VecVar, colorRow: IntVar, depthRow: IntVar, patterns: Int[]): void {
    const { modes, c, x } = this;
    this.cover();
    if (this.usesNoise()) this.makeNoise();
    this.colorAt = c.let(add(colorRow, x));
    this.depthAt = c.let(and(add(depthRow, x), HALF_MASK));
    this.readColor();
    this.pickDither(patterns);
    if (modes.depthTest || modes.depthWrite) this.interpolateDepth(stwz);

    // Alpha can only change the depth test's outcome through coverage,
    // and coverage only through these two.
    // Hidden pixels are common, and texturing is the most expensive stage, so
    // it pays to test depth first. (GPUs do the same and call it "early Z".)
    const early = modes.depthTest && !modes.coverageTimesAlpha && modes.depthMode !== 1;
    if (early) this.testDepth();
    if (this.usesShade()) this.interpolateShade(rgba);
    this.sampleTextures(stwz);
    this.combine();
    if (!early) this.testDepth();
    if (modes.antialias && !early) c.leave(this.skip, not(this.coverage));
    this.write(this.blend());
  }

  // ---- coverage and interpolation ----------------------------------------------------------

  /** Count the sample points inside, or skip the pixel. */
  private cover(): void {
    const { c, lines, modes } = this;
    const at = c.let(shl(this.x, 3));
    c.set(this.coverage, 8);
    c.set(this.partial, 0);
    // Each pixel has eight sample points: two on each of the four quarter
    // lines, half a pixel apart, and shifted by a quarter pixel on every
    // other line. `lines` are in eighths of a pixel, hence offsets of 0 to 6.
    // Most pixels are nowhere near an edge, and the two comparisons here
    // settle those.
    const inside = and(ge(at, lines.innerLeft), lt(add(at, 6), lines.innerRight));
    c.if(not(inside), () => {
      const points = c.let(vadd(splat(at), this.k(0, 2, 0, 2)));
      const within = (p: Vec): Vec => vand(vge(p, lines.left), vlt(p, lines.right));
      const near = c.let(vmask(within(points)));
      const far = c.let(vmask(within(vadd(points, this.k(4)))));
      // Without antialiasing only the first sample point counts.
      c.leave(this.skip, not(modes.antialias ? or(near, far) : and(near, 1)));
      c.set(this.coverage, add(popcount(near), popcount(far)));
      if (!modes.antialias) return; // that point is the corner: nothing to correct
      c.set(this.partial, 1);
      // The lowest bit set. Wasm has an instruction for that, but where
      // the processor doesn't, it becomes a slow function call.
      const any = c.let(or(near, far));
      c.set(this.down, sub(31, clz(and(any, sub(0, any)))));
      c.set(this.right, add(select(and(shrU(near, this.down), 1), 0, 2), and(this.down, 1)));
    });
  }

  /**
   * The chip's noise is different every time. Ours must be reproducible, or
   * replays would diverge, so it is a hash of the pixel's position and a seed
   * that changes with each primitive.
   */
  private makeNoise(): void {
    const { c } = this;
    const h = c.let(xor(
      xor(mul(this.x, 0x9e3779b1 | 0), mul(this.lines.y, 0x85ebca6b | 0)),
      mul(this.slot(S.SEED), 0xc2b2ae35 | 0),
    ));
    c.set(h, mul(xor(h, shrU(h, 15)), 0x2c1b3c6d));
    c.set(h, mul(xor(h, shrU(h, 12)), 0x297a2d39));
    c.set(this.noise, shrU(h, 16));
  }

  /**
   * Attributes are computed for the pixel's corner. If that corner is outside
   * the triangle the color there may be too (brighter than white, say), so
   * partly covered pixels use the first sample point that is inside.
   */
  private interpolateShade(rgba: VecVar): void {
    const { c, modes, lines } = this;
    this.shade = c.let(vshr(rgba, 16));
    if (modes.antialias) {
      const dx = c.once(vshr(lines.slots4(S.RGBA_DX), 14));
      const dy = c.once(vshr(lines.slots4(S.RGBA_DY), 14));
      c.if(this.partial, () => {
        const correction = vadd(vmul(dx, splat(this.right)), vmul(dy, splat(this.down)));
        c.set(this.shade, vshr(vadd(vshl(vshr(rgba, 14), 2), correction), 4));
      });
    }
    c.set(this.shade, this.clamp9({ v: this.shade, lo: -0x8000, hi: 0x7fff }));
  }

  private interpolateDepth(stwz: VecVar): void {
    const { c, modes } = this;
    const at = c.let(lane(stwz, 3));
    this.depth = c.let(shr(at, 13));
    if (modes.antialias) {
      const dx = c.once(shr(this.slot(S.STWZ_DX + 3), 10));
      const dy = c.once(shr(this.slot(S.STWZ_DY + 3), 10));
      c.if(this.partial, () => {
        c.set(this.depth, shr(add(shl(shr(at, 10), 2), add(mul(this.right, dx), mul(this.down, dy))), 5));
      });
    }
    // Depth has 18 bits, and one more here to notice overflow: 19 bits, read
    // as -0x20000 to 0x5ffff, and then clamped.
    const v = c.let(add(shr(shl(sub(this.depth, 0x20000), 13), 13), 0x20000));
    c.set(this.depth, max(v, 0));
    c.set(this.depth, min(this.depth, DEPTH_MAX));
  }

  // ---- texturing -------------------------------------------------------------------------------

  /** Find S and T for this pixel, choose the tiles, and look the texels up. */
  private sampleTextures(stwz: VecVar): void {
    const { modes, c, tiles } = this;
    const none: Color = { name: "none", v: vec(0), a: vec(0), lo: 0, hi: 0 };
    this.texel0 = this.texel1 = none;
    const usesFraction = this.usesLodFraction();
    if (!modes.texel0 && !modes.texel1 && !usesFraction) return;

    const tile = this.slot(S.TILE);
    const views = [this.fixedView(tile), this.fixedView(tiles.same ? tile : and(add(tile, 1), 7))];
    let at: VecVar;
    if (tiles.levels || usesFraction) {
      // Distances to the next pixel, in drawing order, and to the one
      // below decide the level.
      const overflow = c.let(0);
      const exact = c.let(this.divideExactly(stwz, overflow));
      const right = vand(this.lines.slots4(S.STWZ_DX), this.k(~0x1f));
      const step = c.once(select(this.slot(S.FLIP), right, vsub(vec(0), right)));
      const down = c.once(vand(this.lines.slots4(S.STWZ_DY), this.k(~0x7fff)));
      const beside = c.let(this.divideExactly(c.let(vadd(stwz, step)), overflow));
      const below = c.let(this.divideExactly(c.let(vadd(stwz, down)), overflow));
      const chosen = this.selectLevel(exact, beside, below, overflow);
      if (tiles.levels) {
        chosen.forEach((tile, n) => {
          const base = c.let(add(shl(tile, VIEW_LOG), VIEWS));
          views[n] = (offset) => loadVec(base, offset);
        });
      }
      at = c.let(vswizzle(narrow(exact, exact), this.k(bytes(0, 1, 2, 3))));
    } else {
      at = c.let(this.divide(stwz));
    }
    if (modes.texel0) this.texel0 = this.sample("texel0", at, views[0], tiles.traits0, modes.bilerp0);
    if (modes.texel1) this.texel1 = this.sample("texel1", at, views[1], tiles.traits1, modes.bilerp1);
  }

  /**
   * A tile that is the same for the whole primitive: what is read from its
   * view is read once, before the loop.
   */
  private fixedView(tile: Int): View {
    const { c } = this;
    const base = c.once(add(shl(tile, VIEW_LOG), VIEWS));
    return (offset) => c.once(loadVec(base, offset));
  }

  /**
   * Is the level-of-detail fraction an input of the combiner? That is what
   * blends two mipmap levels, and is needed even if there is only one level.
   */
  private usesLodFraction(): boolean {
    const uses = (c: S.CombinerCycle): boolean => c.c === 13 || c.alphaC === 0;
    return uses(this.modes.combiner[1]) || (this.two && uses(this.modes.combiner[0]));
  }

  /**
   * Perspective: S, T, W to S/W and T/W, before saturation. In range, the
   * result is just the scaled product; the tests the reference makes on
   * the bits shifted out come down to "does it fit in 17 bits".
   */
  private project(whole: VecVar): { scaled: VecVar; w: IntVar } {
    const { c } = this;
    const w = c.let(lane(whole, 2));
    const magnitude = c.let(and(w, 0x7fff));
    const shift = c.let(sub(clz(magnitude), 17));
    c.set(shift, min(shift, 14));
    const normalized = c.let(and(shl(magnitude, shift), 0x3fff));
    const entry = c.let(shl(shrU(normalized, 8), 3));
    // 1/W from a table of 64 entries, with linear interpolation in between:
    // base and slope lie next to each other.
    const reciprocal = add(
      shr(mul(load32(entry, PERSPECTIVE + 4), and(normalized, 0xff)), 10),
      load32(entry, PERSPECTIVE),
    );
    return { scaled: c.let(vshr(vshl(vmul(whole, splat(reciprocal)), 1), sub(14, shift))), w };
  }

  /** Texture coordinates, clamped to 16 bits as tiles want them: S and T
   *  in 16-bit lanes, four times over. */
  private divide(stwz: VecVar): Vec {
    if (!this.modes.perspective) return vswizzle(stwz, this.k(bytes(2, 3, 6, 7)));
    const { scaled, w } = this.project(this.c.let(vshr(stwz, 16)));
    return select(gt(w, 0), vswizzle(narrow(scaled, scaled), this.k(bytes(0, 1, 2, 3))), this.k(0x7fff7fff));
  }

  /** The same with all the bits, in 32-bit lanes 0 and 1. Sets `overflow`
   *  if a result had to be cut off. */
  private divideExactly(stwz: VecVar, overflow: IntVar): Vec {
    const { c, modes } = this;
    const whole = c.let(vshr(stwz, 16));
    if (!modes.perspective) return whole;
    const { scaled, w } = this.project(whole);
    const fits = c.let(vand(vge(scaled, this.k(-0x10000)), vlt(scaled, this.k(0x10000))));
    // Lanes 2 and 3 hold nothing of interest, so ask about 0 and 1 only.
    c.set(overflow, or(overflow, or(ne(and(vmask(fits), 3), 3), le(w, 0))));
    const cut = vxor(vshr(scaled, 31), this.k(0x7fff));
    return select(gt(w, 0), vpick(fits, scaled, cut), this.k(0x7fff));
  }

  /**
   * Mipmapping. When a texture is drawn smaller than it is, neighbouring
   * pixels are several texels apart, and picking one at random shimmers. So
   * games supply versions at half the size, a quarter and so on, in
   * consecutive tiles, and the RDP picks one by how far apart the texels are:
   * `step`, in 1/32 texel. Its log2 is the level, and what is left over the
   * fraction to blend the next level with.
   */
  private selectLevel(at: VecVar, beside: VecVar, below: VecVar, overflow: IntVar): [Int, Int] {
    const { c, modes } = this;
    const maxLevel = this.slot(S.MAX_LEVEL);
    const deltas = c.let(vsub(vshuffle(beside, below, [0, 1, 4, 5]), vshuffle(at, at, [0, 1, 0, 1])));
    c.set(deltas, vxor(deltas, vshr(deltas, 31)));
    c.set(deltas, vmax(deltas, vshuffle(deltas, deltas, [2, 3, 2, 3])));
    const a = c.let(lane(deltas, 0));
    const b = c.let(lane(deltas, 1));
    const step = c.let(max(a, b));
    const extrapolate = modes.sharpen || modes.detail;
    const magnified = c.let(0);
    const distant = c.let(1);
    const level = c.let(0);
    c.set(this.lodFraction, 0xff);
    c.if(not(overflow), () => {
      c.if(ge(step, 0x4000), () => c.set(level, maxLevel), () => {
        c.if(lt(step, 32), () => {
          c.set(magnified, 1);
          c.set(distant, not(maxLevel));
          if (extrapolate) {
            const least = c.let(max(this.slot(S.MIN_LEVEL), step));
            c.set(this.lodFraction, sub(shl(least, 3), modes.sharpen ? 0x100 : 0));
          } else {
            c.set(this.lodFraction, select(distant, 0xff, 0));
          }
        }, () => {
          const log = c.let(sub(31, clz(shrU(step, 5))));
          c.set(distant, ge(log, maxLevel));
          c.if(extrapolate ? 1 : not(distant), () => {
            c.set(level, log);
            c.set(this.lodFraction, and(shr(shl(step, 3), log), 0xff));
          });
        });
      });
    });
    const tile = this.slot(S.TILE);
    const chosen = c.let(add(tile, select(distant, maxLevel, level)));
    if (modes.detail) {
      return [
        and(add(chosen, not(magnified)), 7),
        and(add(chosen, select(or(distant, magnified), 1, 2)), 7),
      ];
    }
    const stay = modes.sharpen ? distant : or(distant, magnified);
    return [and(chosen, 7), and(add(chosen, not(stay)), 7)];
  }

  /** Apply a tile's shift. */
  private scaled(st: Vec, view: View, traits: number): Vec {
    if (!(traits & TILE_SHIFTS)) return st;
    const v = this.c.let(vshr(vmul(widen(st), view(V_SCALE)), 16));
    return narrow(v, v);
  }

  /** Repeat and mirror. */
  private wrap(texels: Vec, view: View, traits: number): Vec {
    if (traits & TILE_MIRRORS) {
      const v = this.c.let(texels);
      texels = vxor(v, ne16(vand(v, view(V_MIRROR)), vec(0)));
    }
    return vand(texels, view(V_MASK));
  }

  /**
   * One texture lookup, filtered or converted. Coordinates stay in 16-bit
   * lanes: where they overflow, either clamping has already dealt with
   * it, or only the low bits matter because the texture repeats.
   */
  private sample(name: string, st: VecVar, view: View, traits: number, bilerp: boolean): Color {
    const { c, modes } = this;
    const filtering = modes.quad || modes.tlut;

    // Position within the tile.
    // Coordinates are in 1/32 texel: 5 bits of fraction, which become the
    // weights for filtering.
    const v = c.let(this.scaled(st, view, traits));
    const at = c.let(sub16(v, view(V_LOW)));
    if (traits & TILE_CLAMPS) {
      const inside = vandNot(at, lt16(v, view(V_BELOW)));
      c.set(at, vpick(gt16(v, view(V_ABOVE)), view(V_LIMIT), inside));
    }

    // Three texels are enough: the ones on this side of the diagonal
    // between right and down. `far`: the other side from here.
    const fraction = c.let(filtering ? vand(at, this.k(pair(31, 31))) : vec(0));
    const swapped = c.let(filtering ? vswizzle(fraction, this.k(0x01000302, 0x05040706, 0x09080b0a, 0x0d0c0f0e)) : vec(0));
    const far = c.let(filtering ? gt16(add16(fraction, swapped), this.k(pair(31, 31))) : vec(0));
    const averages = modes.midTexel && bilerp && filtering;
    const middle = averages ? c.let(veq(fraction, this.k(pair(16, 16)))) : vec(0);
    const upper = averages ? c.let(vandNot(far, middle)) : far;
    // Lane 0 is this texel or the diagonal one, 1 right, 2 down.
    let texels: Vec = shr16(at, 5);
    if (modes.quad) {
      // The RDP doesn't do ordinary bilinear filtering, with four texels, but
      // uses the three on whose triangle the point lies. That is cheaper, and
      // the cause of the N64's typical look: a slight crease along the
      // diagonal of each texel.
      const diagonal = vand(upper, this.k(pair(1, 1), 0, 0, 0));
      texels = add16(texels, vor(diagonal, this.k(0, pair(1, 0), pair(0, 1), pair(1, 1))));
    }
    const around = c.let(this.wrap(texels, view, traits));
    if (traits & TILE_TALL) {
      // Rows are addressed with 8 bits; the next row is relative to that.
      const row = c.let(vand(vshuffle(around, around, [1, 1, 1, 1]), this.k(pair(0, -1))));
      c.set(around, add16(max16(sub16(around, row), this.k(pair(-255, -255))), vand(row, this.k(pair(0, 0xff)))));
    }
    const { address, nibble, palette } = this.locate(around, view, traits);
    // Of the palette's four copies, each corner reads its own; which one
    // depends on the side of the diagonal.
    const side = modes.tlut ? c.let(and(lane(far, 0), 6)) : int(0);
    const fetch = (corner: number, copy: Arg): Vec =>
      this.texel(lane(address, corner), lane(nibble, corner), palette, traits, copy);
    const base = c.let(fetch(0, averages ? select(lane(middle, 0), 4, 2) : 2));
    if (!bilerp) return this.convert(name, base);
    if (!filtering) return { name, v: base, a: base, lo: 0, hi: 0xff };

    // base + (right - base) * x + (down - base) * y; beyond the diagonal,
    // measured from the opposite corner.
    const right = c.let(fetch(1, side));
    const down = c.let(fetch(2, xor(side, 6)));
    const weights = vpick(upper, sub16(this.k(pair(32, 32)), swapped), fraction);
    const differences = vshuffle16(vsub(right, base), vsub(down, base), [0, 8, 2, 10, 4, 12, 6, 14]);
    const result = c.let(vadd(base, vshr(vadd(vdot(differences, weights), this.k(16)), 5)));
    if (averages) {
      c.if(lane(middle, 0), () => {
        const sum = vadd(vadd(base, right), vadd(down, fetch(3, 2)));
        c.set(result, vshr(vadd(sum, this.k(2)), 2));
      });
    }
    return { name, v: result, a: result, lo: 0, hi: 0xff };
  }

  /** TMEM addresses of four texels, from 16-bit pairs of S and T. For
   *  4-bit texels also how far to shift the byte found there. */
  private locate(st: Vec, view: View, traits: number): { address: VecVar; nibble: Vec; palette: Int } {
    const { c, modes } = this;
    const size = traits & 3;
    // Address = base + row * stride + column * size: a dot product, for four
    // texels at once. (`vdot` multiplies eight 16-bit lanes and adds
    // neighbours.)
    const pairs = c.let(st);
    let offset = vadd(vdot(pairs, view(V_STEP)), view(V_ADDR));
    if (size === 0) offset = vshr(offset, 1); // was in half bytes
    // Odd rows have the two halves of each 64-bit word exchanged. The
    // rest is host byte order.
    const swap = vor(vand(vshrU(pairs, 14), this.k(4)), this.k(size < 2 ? 3 : 2));
    const mask = modes.tlut || size === 3 ? 0x7ff : 0xfff;
    const address = c.let(vxor(vand(offset, this.k(mask)), swap));
    if (size !== 0) return { address, nibble: vec(0), palette: int(0) };
    return {
      address,
      nibble: c.let(vxor(vand(vshl(pairs, 2), this.k(4)), this.k(4))),
      palette: c.let(lane(view(V_PALETTE), 0)),
    };
  }

  /** Look a texel's color up in the palette, in the upper half of TMEM.
   *  `copy` picks one of the four copies each color has there. */
  private paletteEntry(address: Int, nibbleShift: Int, palette: Int, traits: number, copy: Arg): Int {
    return load16(this.paletteAddress(address, nibbleShift, palette, traits, copy), TMEM_BASE + 0x800);
  }

  private paletteAddress(address: Int, nibbleShift: Int, palette: Int, traits: number, copy: Arg): Int {
    const size = traits & 3;
    const index = size === 0
      ? or(palette, and(shrU(load8(address, TMEM_BASE), nibbleShift), 15))
      : size === 1 ? load8(address, TMEM_BASE) : shrU(load16(address, TMEM_BASE), 8);
    return add(shl(index, 3), copy);
  }

  /**
   * Fetch the texel at an address and expand it to four 8-bit channels.
   * The small formats all go the same way: spread the texel over all
   * lanes, isolate one field in each, then line them up with a
   * multiplication that also repeats their top bits at the bottom.
   */
  private texel(address: Int, nibbleShift: Int, palette: Int, traits: number, copy: Arg): Vec {
    const { c, modes } = this;
    const size = traits & 3;
    const format = (traits >> 2) & 7;
    const expand = (v: Vec, color: [number, number], alpha: [number, number], shift: number): Vec =>
      vshrU(vmul(vand(v, this.k(color[0], color[0], color[0], alpha[0])), this.k(color[1], color[1], color[1], alpha[1])), shift);
    // 5 bits to 8 by repeating the top three at the bottom, so that 31
    // becomes 255: x * 33 >> 2. Each channel starts at a different bit, and
    // the factor moves all of them to the same place, as a single shift has
    // to do for all.
    const rgba16 = (v: Vec): Vec =>
      vshrU(vmul(vand(v, this.k(0xf800, 0x7c0, 0x3e, 1)), this.k(33, 33 << 5, 33 << 10, 0xff << 13)), 13);
    const ia16 = (v: Vec): Vec => vswizzle(v, this.k(bytes(1, Z, Z, Z), bytes(1, Z, Z, Z), bytes(1, Z, Z, Z), bytes(0, Z, Z, Z)));
    if (modes.tlut) {
      const color = loadSplat16(this.paletteAddress(address, nibbleShift, palette, traits, copy), TMEM_BASE + 0x800);
      return modes.tlutIA ? ia16(color) : rgba16(color);
    }
    // 32-bit texels are split: red and green in the lower half of TMEM, blue
    // and alpha at the same address in the upper.
    if (size === 3 && format === S.RGBA_FORMAT) {
      const at = c.let(address);
      const both = splat(or(load16(at, TMEM_BASE), shl(load16(at, TMEM_BASE + 0x800), 16)));
      return vswizzle(both, this.k(bytes(1, Z, Z, Z), bytes(0, Z, Z, Z), bytes(3, Z, Z, Z), bytes(2, Z, Z, Z)));
    }
    if (size >= 2) {
      const v = loadSplat16(address, TMEM_BASE);
      if (size === 2 && format === S.RGBA_FORMAT) return rgba16(v);
      if (size === 2 && format === S.IA_FORMAT) return ia16(v);
      return vswizzle(v, this.k(bytes(1, Z, Z, Z), bytes(0, Z, Z, Z), bytes(1, Z, Z, Z), bytes(0, Z, Z, Z)));
    }
    if (size === 1) {
      const v = loadSplat8(address, TMEM_BASE);
      return format === S.IA_FORMAT ? expand(v, [0xf0, 17], [0x0f, 17 << 4], 4) : vand(v, this.k(0xff));
    }
    const nibble = and(shrU(load8(address, TMEM_BASE), nibbleShift), 15);
    if (format === S.CI_FORMAT) return splat(or(palette, nibble));
    if (format !== S.IA_FORMAT) return splat(mul(nibble, 17));
    return expand(splat(nibble), [14, 73], [1, 0xff << 2], 2); // three bits of intensity, one of alpha
  }

  /**
   * YUV to RGB, for video: brightness plus two color differences, each times
   * a factor from SetConvert.
   */
  private convert(name: string, yuv: VecVar): Color {
    const { c } = this;
    const factors = this.lines.slots4(S.CONVERT);
    const forV = c.once(vshuffle(factors, vec(0), [0, 2, 4, 4]));
    const forU = c.once(vshuffle(factors, vec(0), [4, 1, 3, 4]));
    const same = (n: number): Vec => vshuffle(yuv, yuv, [n, n, n, n]);
    const chroma = vadd(vmul(same(1), forV), vmul(same(0), forU));
    // Texels are 0-255 here, so nothing needs its sign extended.
    const v = c.let(vadd(same(2), vshr(vadd(chroma, this.k(0x80)), 8)));
    return { name, v, a: v, lo: -0x800, hi: 0x800 };
  }

  // ---- color combiner ------------------------------------------------------------------------------

  /**
   * The color combiner: the N64's version of a pixel shader. It computes (A -
   * B) * C + D once or twice per pixel, separately for color and alpha, with
   * each input chosen from a list. "Texture times shade" is A = TEXEL0, B =
   * 0, C = SHADE, D = 0.
   */
  private combine(): void {
    const { c, modes, two, coverage } = this;
    const zero: Color = { name: "zero", v: vec(0), a: vec(0), lo: 0, hi: 0 };
    let result: [Part, Part];
    let tested: Int | null = null;
    if (two) {
      const [rgb, alpha] = this.combineCycle(modes.combiner[0], zero, this.texel0, this.texel1, 0);
      const first: Color = {
        name: "combined", v: c.let(rgb.v), a: c.let(alpha.v), lo: Math.min(rgb.lo, alpha.lo), hi: Math.max(rgb.hi, alpha.hi),
      };
      if (modes.alphaTest) {
        tested = c.let(this.finishAlpha(c.let(lane(this.clamp9({ ...alpha, v: first.a }), 3)), false));
      }
      result = this.combineCycle(modes.combiner[1], first, this.texel1, this.texel0, 1);
    } else {
      result = this.combineCycle(modes.combiner[1], zero, this.texel0, this.texel1, 0);
    }
    this.combined = c.let(this.clamp9(result[0]));
    this.alpha = c.let(this.finishAlpha(c.let(lane(this.clamp9(result[1]), 3)), true));
    tested ??= this.alpha;
    if (this.blenderUses((b) => b.a === 2)) {
      const sum = c.let(add(lane(this.shade, 3), this.ditherAlpha));
      this.shadeAlpha = c.let(min(sum, 0xff));
    }
    if (modes.antialias && modes.coverageTimesAlpha) c.leave(this.skip, not(coverage));
    if (modes.alphaTest) {
      const threshold = modes.alphaTestNoise ? and(this.noise, 0xff) : this.slot(S.BLEND_COLOR + 3);
      c.leave(this.skip, lt(tested, threshold));
    }
  }

  /** (A - B) * C + D, for color and for alpha. */
  private combineCycle(s: S.CombinerCycle, combined: Color, texel0: Color, texel1: Color, cycle: number): [Part, Part] {
    const { c } = this;
    const all = (name: string, v: Vec, lo: number, hi: number): Color => ({ name, v, a: v, lo, hi });
    const zero = all("zero", vec(0), 0, 0);
    const one = all("one", this.k(0x100), 0x100, 0x100);
    const number = (name: string, at: number, hi: number): Color => all(name, c.once(splat(this.slot(at))), 0, hi);
    const color = (name: string, at: number): Color => all(name, this.lines.slots4(at), 0, 0xff);
    const lod = (): Color => all("lod", splat(this.lodFraction), -0x100, 0xff);
    const common = (n: number): Color => {
      switch (n) {
        case 0: return combined;
        case 1: return texel0;
        case 2: return texel1;
        case 3: return color("prim", S.PRIM_COLOR);
        case 4: return all("shade", this.shade, 0, 0xff);
        default: return color("env", S.ENV_COLOR);
      }
    };
    const inputA = (n: number): Color => {
      if (n < 6) return common(n);
      if (n === 6) return one;
      if (n !== 7) return zero;
      return all("noise", splat(or(shl(and(shrU(this.noise, cycle * 3), 7), 6), 0x20)), 0x20, 0x1e0);
    };
    const inputB = (n: number): Color => {
      if (n < 6) return common(n);
      if (n === 6) return color("center", S.KEY_CENTER);
      return n === 7 ? number("k4", S.K4, 0x1ff) : zero;
    };
    const inputC = (n: number): Color => {
      if (n < 6) return common(n);
      if (n === 6) return color("scale", S.KEY_SCALE);
      if (n < 13) {
        const from = common(n - 7);
        if (from.name === "zero") return zero;
        const v = vshuffle(from.a, from.a, [3, 3, 3, 3]);
        return { ...from, name: from.name + ".alpha", v: n === 10 || n === 12 ? c.once(v) : v };
      }
      if (n === 13) return lod();
      if (n === 14) return number("primlod", S.PRIM_LOD_FRAC, 0xff);
      return n === 15 ? number("k5", S.K5, 0x1ff) : zero;
    };
    const inputD = (n: number): Color => (n < 6 ? common(n) : n === 6 ? one : zero);
    const alphaC = (n: number): Color => {
      if (n === 0) return lod();
      if (n === 6) return number("primlod", S.PRIM_LOD_FRAC, 0xff);
      return n === 7 ? zero : common(n);
    };

    // The range each result can have follows from the ranges of the inputs.
    // If it is certain to stay within 0-255, the clamp behind it isn't
    // generated.
    const equation = ([a, b, f, d]: Color[], channel: "v" | "a"): Part => {
      if (f.name === "zero" || a.name === b.name) return this.fit(d, channel, false);
      const x = this.fit(a, channel, false);
      const y = this.fit(b, channel, false);
      const g = this.fit(f, channel, true);
      const z = this.fit(d, channel, false);
      const difference = b.name === "zero" ? x.v : vsub(x.v, y.v);
      let v = vshr(vadd(vmul(difference, g.v), this.k(0x80)), 8);
      if (d.name !== "zero") v = vadd(v, z.v);
      // A blend of two colors is somewhere in between.
      if (b.name === d.name && g.lo >= 0) return { v, lo: Math.min(x.lo, y.lo), hi: Math.max(x.hi, y.hi) };
      const products = [x.lo - y.hi, x.hi - y.lo].flatMap((n) => [n * g.lo, n * g.hi]);
      return {
        v,
        lo: ((Math.min(...products) + 0x80) >> 8) + z.lo,
        hi: ((Math.max(...products) + 0x80) >> 8) + z.hi,
      };
    };
    const rgb = [inputA(s.a), inputB(s.b), inputC(s.c), inputD(s.d)];
    const alpha = [inputD(s.alphaA), inputD(s.alphaB), alphaC(s.alphaC), inputD(s.alphaD)];
    const result = equation(rgb, "v");
    // Often alpha is computed just like color: then it's already there.
    const shared = rgb.every((x, n) => (x.name === alpha[n].name && x.v === alpha[n].a) || x.name === alpha[n].name + ".alpha");
    if (!shared) return [result, equation(alpha, "a")];
    result.v = c.let(result.v);
    return [result, result];
  }

  /** Bring an input into the range the combiner sees: 9 bits, for the
   *  factor signed, for the others starting at -128. */
  private fit(x: Color, channel: "v" | "a", factor: boolean): Part {
    const v = x[channel];
    const [lo, hi] = factor ? [-0x100, 0xff] : [-0x80, 0x17f];
    if (x.lo >= lo && x.hi <= hi) return { v, lo: x.lo, hi: x.hi };
    return { v: factor ? vshr(vshl(v, 23), 23) : this.expand9(v), lo, hi };
  }

  /** See render.ts: 9-bit values wrap around -128. */
  private expand9(v: Vec): Vec {
    return vadd(vshr(vshl(vsub(v, this.k(0x80)), 23), 23), this.k(0x80));
  }

  /** Expand and clamp to 0-255, as far as the range makes it necessary. */
  private clamp9({ v, lo, hi }: Part): Vec {
    if (lo < -0x80 || hi > 0x17f) {
      v = this.expand9(v);
      lo = -0x80;
      hi = 0x17f;
    }
    if (lo < 0) v = vmax(v, vec(0));
    return hi > 0xff ? vmin(v, this.k(0xff)) : v;
  }

  /**
   * Alpha after the combiner: optionally multiplied with coverage or replaced
   * by it, which is how the edges of leaves and fences get antialiased; then
   * dithered.
   */
  private finishAlpha(alpha: IntVar, final: boolean): Int {
    const { modes, c, coverage } = this;
    if (!modes.alphaCoverage && !modes.coverageTimesAlpha && modes.alphaDither === 3) return alpha;
    const full = c.let(add(alpha, shr(add(alpha, 1), 8)));
    const covered = c.let(shl(coverage, 5));
    if (modes.coverageTimesAlpha) {
      c.set(covered, shr(add(mul(full, coverage), 4), 3));
      if (final) c.set(coverage, shr(covered, 5));
    }
    const result = c.let(modes.alphaCoverage ? covered : add(full, this.ditherAlpha));
    return min(result, 0xff);
  }

  /** Four dither thresholds per line, one byte each: for color, alpha. */
  private ditherRows(): Int[] {
    const { modes, c } = this;
    const interlaced = c.once(ge(this.slot(S.FIELD), 0));
    const row = (which: number): IntVar =>
      c.let(load32(shl(and(shr(this.lines.y, interlaced), 3), 2), DITHER + which * 16));
    const color = modes.rgbDither < 2 ? row(modes.rgbDither) : int(0);
    if (modes.alphaDither >= 2) return [color, int(0)];
    return [color, modes.rgbDither < 2 ? color : row(modes.rgbDither & 1)];
  }

  private pickDither([color, alpha]: Int[]): void {
    const { modes, c, noise } = this;
    const pick = (row: Int): IntVar => c.let(and(shrU(row, shl(and(this.x, 3), 3)), 7));
    if (modes.rgbDither < 2) {
      const v = pick(color);
      this.ditherRgb = splat(v);
      this.ditherAlpha = v;
    } else if (modes.rgbDither === 2) {
      this.ditherRgb = c.let(withLane(withLane(splat(and(noise, 7)), 1, and(shrU(noise, 3), 7)), 2, and(shrU(noise, 6), 7)));
    }
    if (modes.alphaDither === 3) {
      this.ditherAlpha = int(0);
    } else if (modes.alphaDither === 2) {
      this.ditherAlpha = c.let(and(noise, 7));
    } else {
      const v = modes.rgbDither < 2 ? this.ditherAlpha : pick(alpha);
      this.ditherAlpha = modes.alphaDither === 1 ? c.let(xor(v, 7)) : v;
    }
  }

  // ---- memory -------------------------------------------------------------------------------------

  /**
   * What is in the image at this pixel: the color, for blending, and the
   * coverage stored with it. Coverage has three bits, and a 16-bit pixel only
   * one to spare. The other two are in RDRAM's ninth bits, which only the RDP
   * and VI can see: our `hidden` memory.
   */
  private readColor(): void {
    const { modes, c } = this;
    const usesColor = this.blenderUses((b) => b.p === 1 || b.m === 1);
    const full = int(7);
    const memory = (v: Vec): Vec => (usesColor ? c.let(v) : vec(0));
    this.memoryCoverage = full;
    const at = this.colorAt;
    switch (modes.colorSize) {
      case 1:
        c.set(at, and(at, RDRAM_MASK));
        this.memory = memory(splat(load8(xor(at, 3))));
        return;
      case 2: {
        c.set(at, and(at, HALF_MASK));
        if (!usesColor && !modes.imageRead) return;
        const v = c.let(load16(xor(shl(at, 1), 2)));
        if (modes.colorFormat === S.RGBA_FORMAT) {
          this.memory = memory(vshrU(vmul(vand(splat(v), this.k(0xf800, 0x7c0, 0x3e, 0)), this.k(1, 32, 1024, 0)), 8));
          if (modes.imageRead) this.memoryCoverage = c.let(xor(mul(and(v, 1), 7), load8(at, HIDDEN_BASE)));
        } else {
          this.memory = memory(splat(shrU(v, 8)));
          if (modes.imageRead) this.memoryCoverage = c.let(and(shrU(v, 5), 7));
        }
        return;
      }
      case 3: {
        c.set(at, and(at, RDRAM_MASK >> 2));
        if (!usesColor && !modes.imageRead) return;
        const v = c.let(load32(shl(at, 2)));
        this.memory = memory(vswizzle(splat(v), this.k(bytes(3, Z, Z, Z), bytes(2, Z, Z, Z), bytes(1, Z, Z, Z), bytes(Z, Z, Z, Z))));
        if (modes.imageRead) this.memoryCoverage = c.let(and(shrU(v, 5), 7));
        return;
      }
    }
  }

  /** Store the pixel: dithered, in the image's format, with its coverage. */
  private write(color: Vec): void {
    const { modes, c, colorAt: at } = this;
    const cover = c.let(this.mergeCoverage());
    const rgba16 = modes.colorSize === 2 && modes.colorFormat === S.RGBA_FORMAT;
    let v = color;
    if (modes.rgbDither !== 3 && !rgba16) {
      const was = c.let(v);
      const up = vgt(vand(was, this.k(7)), this.ditherRgb);
      v = vpick(up, vmin(vadd(vand(was, this.k(0xf8)), this.k(8)), this.k(0xff)), was);
    }
    if (rgba16) {
      // Rounding up when the lost bits exceed the threshold is adding
      // 7 minus the threshold before they get lost.
      v = vshr(modes.rgbDither === 3 ? v : vadd(v, vsub(this.k(7), this.ditherRgb)), 3);
      if (modes.rgbDither !== 3) v = vmin(v, this.k(31));
    }
    const out = c.let(v);
    const [r, g, b] = [0, 1, 2].map((n) => lane(out, n));
    switch (modes.colorSize) {
      case 1: {
        const odd = c.let(and(at, 1));
        c.store8(xor(at, 3), 0, select(odd, g, r));
        c.if(odd, () => c.store8(shrU(at, 1), HIDDEN_BASE, 0));
        break;
      }
      case 2:
        if (rgba16) {
          c.store16(xor(shl(at, 1), 2), 0, or(or(or(shl(r, 11), shl(g, 6)), shl(b, 1)), shrU(cover, 2)));
          c.store8(at, HIDDEN_BASE, xor(and(cover, 3), mul(shrU(cover, 2), 3)));
        } else {
          c.store16(xor(shl(at, 1), 2), 0, or(shl(r, 8), shl(cover, 5)));
          c.store8(at, HIDDEN_BASE, 0);
        }
        break;
      case 3:
        c.store32(shl(at, 2), 0, or(or(or(shl(r, 24), shl(g, 16)), shl(b, 8)), shl(cover, 5)));
        c.store16(shl(at, 1), HIDDEN_BASE, 0);
        break;
    }
    if (modes.depthWrite) this.writeDepth();
  }

  /**
   * The coverage to store, by CVG_DEST: clamp, wrap, full, or leave as it
   * was.
   */
  private mergeCoverage(): Int {
    const { modes, coverage, memoryCoverage: old, c } = this;
    switch (modes.coverageMode) {
      case 0: {
        const sum = c.let(add(old, coverage));
        return select(this.blending, min(sum, 7), and(sub(coverage, 1), 7));
      }
      case 1: return and(add(old, coverage), 7);
      case 2: return int(7);
      default: return old;
    }
  }

  /**
   * 18 bits of depth in 14, as a small floating-point number: 3 bits of
   * exponent, which count the leading ones, and 11 of mantissa. That gives
   * far away surfaces the most precision, where perspective needs it. The
   * remaining 4 bits (two of them hidden ones) hold the slope, as a power of
   * two.
   */
  private writeDepth(): void {
    const { c, depth: z, depthAt: at } = this;
    const slope = this.slot(S.DZ_LOG);
    const room = c.let(sub(DEPTH_MAX, z));
    const exponent = c.let(sub(clz(or(room, 1)), 14));
    c.set(exponent, min(exponent, 7));
    const shift = c.let(sub(6, exponent));
    const mantissa = and(shr(z, max(shift, 0)), 0x7ff);
    const low = c.once(shr(slope, 2));
    const hidden = c.once(xor(and(slope, 3), mul(and(shr(slope, 2), 1), 3)));
    c.store16(xor(shl(at, 1), 2), 0, or(shl(or(shl(exponent, 11), mantissa), 2), low));
    c.store8(at, HIDDEN_BASE, hidden);
  }

  // ---- depth ----------------------------------------------------------------------------------------

  /**
   * Is this pixel in front of what's there? And if not clearly, does it
   * belong to the same surface?
   *
   * The second question is for antialiasing. Two triangles that share an edge
   * each cover part of the pixels along it, and those parts have to add up,
   * not hide each other. So depth is compared with a margin that comes from
   * the slopes of both surfaces, new and old.
   */
  private testDepth(): void {
    const { modes, c, coverage } = this;
    const dzLog = this.slot(S.DZ_LOG);
    const weighted = this.blenderUses((b) => b.b === 1);
    this.wraps = c.let(ge(add(coverage, this.memoryCoverage), 8));
    if (!modes.depthTest) {
      this.shiftA = int(0);
      const steep = c.once(sub(15, dzLog));
      this.shiftB = weighted ? c.once(min(steep, 4)) : int(0);
      this.blending = modes.forceBlend ? int(1) : modes.antialias ? c.let(not(this.wraps)) : int(0);
      return;
    }
    const z = this.depth;
    const at = this.depthAt;
    const word = c.let(load16(xor(shl(at, 1), 2)));
    const exponent = c.let(shrU(word, 13));
    const shift = c.let(sub(6, exponent));
    const mantissa = and(shrU(word, 2), 0x7ff);
    const old = c.let(add(shl(mantissa, max(shift, 0)), sub(0x40000, shrU(0x40000, exponent))));
    const oldDzLog = c.let(or(shl(and(word, 3), 2), xor(mul(and(word, 1), 3), load8(at, HIDDEN_BASE))));
    if (weighted) {
      const steeper = c.let(sub(dzLog, oldDzLog));
      const clamped = (v: Int): Int => {
        const least = c.let(v);
        c.set(least, max(least, 0));
        return c.let(min(least, 4));
      };
      this.shiftA = clamped(steeper);
      this.shiftB = clamped(sub(0, steeper));
    }
    const oldDz = c.let(shl(1, oldDzLog));
    const coplanar = c.let(0);
    c.if(lt(exponent, 3), () => {
      c.if(eq(oldDz, 0x8000), () => {
        c.set(coplanar, 1);
        c.set(oldDz, 0xffff);
      }, () => {
        const least = c.let(shrU(16, exponent));
        c.set(oldDz, shl(oldDz, 1));
        c.set(oldDz, max(oldDz, least));
      });
    });
    const slack = c.let(sub(31, clz(or(this.slot(S.DZ), oldDz))));
    const margin = c.let(shl(8, slack));
    const farther = c.let(or(coplanar, ge(add(z, margin), old)));
    const nearer = or(coplanar, le(sub(z, margin), old));
    const front = lt(z, old);
    const empty = eq(old, DEPTH_MAX);
    this.blending = modes.forceBlend ? int(1) : modes.antialias ? c.let(and(not(this.wraps), farther)) : int(0);
    const reject = (pass: Int): void => c.leave(this.skip, not(pass));
    const opaque = or(empty, select(this.wraps, front, nearer));
    // Opaque, interpenetrating, transparent, decal. Where two opaque surfaces
    // intersect, "interpenetrating" softens the line between them; decals are
    // drawn onto a surface, so only where depth is about equal.
    switch (modes.depthMode) {
      case 0: reject(opaque); return;
      case 1:
        c.if(and(and(front, farther), this.wraps), () => {
          const distance = and(sub(shr(old, slack), shr(z, slack)), 15);
          c.set(coverage, shr(mul(distance, coverage), 3));
          c.set(coverage, min(coverage, 8));
        }, () => reject(opaque));
        return;
      case 2: reject(or(front, empty)); return;
      default: reject(and(and(farther, nearer), not(empty)));
    }
  }

  // ---- blender ----------------------------------------------------------------------------------------

  /**
   * The blender: (P * A + M * B) / (A + B), once or twice, where M is usually
   * what is in memory. It does transparency, fog and antialiasing.
   */
  private blend(): Vec {
    const { modes, two } = this;
    if (!two) return this.blendCycle(modes.blender[0], this.combined, true);
    const first = this.c.let(this.blendCycle(modes.blender[0], this.combined, false));
    return this.blendCycle(modes.blender[1], first, true);
  }

  private blendCycle(s: S.BlenderCycle, pixel: VecVar, final: boolean): Vec {
    const { modes, c } = this;
    const color = (n: number): Vec =>
      n === 0 ? pixel : n === 1 ? this.memory : this.lines.slots4(n === 2 ? S.BLEND_COLOR : S.FOG_COLOR);
    const p = color(s.p);
    const m = color(s.m);

    const weigh = (): Vec => {
      const alpha = s.a === 0 ? this.alpha : s.a === 1 ? this.slot(S.FOG_COLOR + 3) : s.a === 2 ? this.shadeAlpha : int(0);
      let a: Int = c.let(alpha);
      let b: Int =
        s.b === 0 ? and(xor(a, -1), 0xff) : s.b === 1 ? shl(this.memoryCoverage, 5) : int(s.b === 2 ? 0xff : 0);
      b = c.let(shrU(b, 3));
      a = c.let(shrU(a, 3));
      if (s.b === 1) {
        a = c.let(and(shrU(a, this.shiftA), 0x3c));
        b = c.let(or(shrU(b, this.shiftB), 3));
      }
      const sum = vadd(vmul(p, splat(a)), vmul(m, splat(add(b, 1))));
      if (!final || modes.forceBlend) return vand(vshrU(sum, 5), this.k(0xff));
      // The chip divides with a table lookup, not exactly, so we need its
      // table: the divisor and the sum's upper bits make up the index. Wasm
      // SIMD can't look up lanes in memory ("gather"), so it's one at a time.
      const divisor = c.let(shl(add(add(shrU(a, 2), shrU(b, 2)), 1), 11));
      const at = c.let(vor(vand(vshrU(sum, 2), this.k(0x7ff)), splat(divisor)));
      const quotient = (n: number): Int => load8(lane(at, n), DIVIDER);
      return withLane(withLane(splat(quotient(0)), 1, quotient(1)), 2, quotient(2));
    };
    if (!final) return weigh();
    // Color-on-coverage: until a pixel is full, only coverage changes.
    const keep = modes.colorOnCoverage ? not(this.wraps) : int(0);
    const solid = s.a === 0 && s.b === 0 ? eq(this.alpha, 0xff) : int(0);
    const opaque = or(not(this.blending), solid);
    const plain = select(keep, m, p);
    if (this.blending.constant === 0) return plain;
    const result = c.let(plain);
    const asIs = or(opaque, keep);
    c.if(not(asIs), () => c.set(result, weigh()));
    return result;
  }
}

type Arg = Int | number;
