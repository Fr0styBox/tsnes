/**
 * From commands to a PICTURE: everything that is needed to draw one, in a few
 * big arrays, without any connection to the machine. It can be sent to
 * another worker, which only has to walk through it (web/gamecube/
 * renderer.ts).
 *
 * parser.ts calls cp(), xf() and bp() here when a register changes, and
 * primitive() for vertices. Nothing much happens with the registers until
 * vertices come: only then it's clear which settings matter. update() then
 * turns them into a DRAW, one record in a list. The other kinds of records are
 * a COPY of the screen to a texture, and SHOW, the end of the picture.
 *
 * == Joining ==
 *
 * Games draw in many small pieces, each a strip of a few triangles. Telling
 * today's graphics chips about each costs more than drawing it. So as long as
 * nothing that matters has changed, new triangles are added to the ones
 * before. What matters is in a few groups, each with a flag in `changed`:
 * PROGRAM, TRANSFORM and so on. Only what is flagged is looked at again.
 *
 * What changes most are matrices: a figure is made of bones, and each bone
 * has its own. They shouldn't separate what could be joined, so all matrices
 * of a picture go into one long table, and each vertex says which one it
 * uses.
 *
 * The same goes for the constants of the colour stages. Sparks and smoke are
 * squares of two triangles, and each has its own colour. In Melee, when Master
 * Hand explodes, this and leaving out what only seemed to change make 580
 * draws of 1319.
 *
 * == Blocks ==
 *
 * The numbers that a shader program needs besides vertices and textures
 * (WebGL calls that "uniform blocks"): three kinds, as they change at
 * different times. A new one is added only when something in it has changed.
 * How they look to a program is in shader.ts. Its rules for where things are
 * ("std140") say that nearly everything begins at a multiple of four words.
 *
 *   transform   projection, viewport, matrices for texture coordinates
 *   lights      8 lights and the colours of the material
 *   pixels      sizes of textures, fog, what alpha is compared with
 */

import { type GameCubeMemory, RAM_MASK } from "../memory";
import type { Drawing, Parser } from "./parser";
import { levelsBytes, paletteSize, textureBytes } from "./texture";
import { ARRAYS, Decoders, MOST_VERTICES, SLOTS, VERTEX_WORDS, VERTICES } from "./vertices";

// ---- what a picture consists of ------------------------------------------------------

/** Floats per entry in the table of matrices: 3 rows of 4 for positions, and
 *  the same for normals, where the fourth of each row isn't used. */
export const MATRIX_FLOATS = 24;

/** Words per entry in the table of colours: four registers to start from, with
 *  4 words each, and then the four constants, with 8 bits for each part. */
export const COLOUR_WORDS = 20;

/** Blocks start at multiples of this, in bytes. No graphics chip asks for more
 *  in WebGL, and many ask for exactly this. */
export const BLOCK = 256;

/** What to do, in RECORD words each. The first word is one of these. A list of
 *  numbers and not of objects, since it can be handed to another thread
 *  without copying, and used again without making garbage. */
export const DRAW = 0;
export const COPY = 1;
export const SHOW = 2;
export const RECORD = 32;
/**
 * Words of a DRAW:
 *
 *   program                    its id, from `programs`
 *   first, count               which of the indices
 *   transform, lights, pixels  where its blocks begin, in bytes
 *   depth, blend               the registers 40 and 41, see below
 *   cull                       leave out triangles that show us their back (1),
 *                              their front (2), or both (3)
 *   x, y, width, height        nothing is drawn outside of this ("scissor")
 *   points                     1 if it's points, 0 for triangles
 *   alpha                      write this alpha to the screen, plus 1, instead of
 *                              the pixel's own; 0: no, its own
 *   texture                    8 words: which texture for each of the 8 maps, or
 *                              -1 for none
 *   sampler                    8 words: how to read it. The lowest 8 bits are
 *                              those of the register (see findTextures), then
 *                              the lowest and highest level to use, in 16ths
 */
export const R = {
  program: 1, first: 2, count: 3, transform: 4, lights: 5, pixels: 6,
  depth: 7, blend: 8, cull: 9, x: 10, y: 11, width: 12, height: 13, points: 14, alpha: 15, texture: 16, sampler: 24,
} as const;
/** Words of a COPY from the screen to a texture, and of SHOW, the end. For
 *  `format`, see copy(). `half`: make it half as wide and high. `clear`: clear
 *  this part of the screen afterwards, to `colour` and `depthValue`; and
 *  `depth` and `blend` are registers 40 and 41 again, because their bits "write
 *  depth" and "write colour" count for clearing, too. */
export const C = {
  texture: 1, x: 2, y: 3, width: 4, height: 5, format: 6, half: 7, clear: 8, colour: 9, depthValue: 10, depth: 11, blend: 12,
} as const;

/** The settings that a shader program is made of (shader.ts, which explains
 *  their bits). Two draws with the same key can use the same program. */
export interface ProgramKey {
  /** How many colours to calculate with light, 0 to 2, and how: colour 0,
   *  colour 1, alpha 0, alpha 1 (XF registers 100e to 1011). */
  channels: number;
  control: number[];
  /** Per texture coordinate: how it's made (1040 to 1047). And the second step:
   *  1 or 0, whether to normalize before it, or -1 if there is none. */
  coordinates: number[];
  second: number[];
  /** Four words per stage: what it does with colour, with alpha (BP registers c0
   *  to df), its inputs (28 to 2f), and its constants (f6 to fd). */
  stages: number[];
  /** Four orders of red, green, blue, alpha (also f6 to fd). */
  swaps: number[];
  /** Which pixels to leave out, by alpha: two comparisons, and how to combine
   *  them (f3). */
  alphaTest: number;
  /** Bit 0: no perspective; then the kind of fog (f1). 0: none. */
  fog: number;
  /** Depth from a texture: bits 0-1 are its size (8, 16 or 24 bits), bits 2-3
   *  say whether it's added to the triangle's depth (1) or replaces it (2).
   *  Missing if there is none, so that lists from before this was built still
   *  fit (remember.ts). */
  depth?: number;
  /** 1 if the screen can get another alpha than the one that is used for blending
   *  (register 42). Missing if not. */
  constantAlpha?: number;
  /** Indirect textures, which move the coordinates of others: how many of them,
   *  which maps and coordinates they use (register 27), by how much their
   *  coordinates are made smaller (25 and 26), and then for each stage what it does
   *  with them (10 to 1f). Missing if no stage does anything. */
  indirect?: number[];
}

/** A texture as it is in RAM, with its palette, if it has one. Who draws decodes
 *  it (texture.ts), so that the game's thread doesn't have to. */
export interface TextureData {
  id: number;
  width: number;
  height: number;
  /** How many sizes of it there are, one after the other. */
  levels: number;
  format: number;
  bytes: Uint8Array<ArrayBuffer>;
  palette: Uint16Array<ArrayBuffer> | null;
  paletteFormat: number;
}

/** The arrays may be larger than what is in them, so each has a count. */
export interface Picture {
  vertices: ArrayBuffer;
  vertexCount: number;
  indices: ArrayBuffer;
  indexCount: number;
  matrices: ArrayBuffer;
  matrixCount: number;
  colours: ArrayBuffer;
  colourCount: number;
  blocks: ArrayBuffer;
  blockBytes: number;
  records: ArrayBuffer;
  recordCount: number;
  /** What is new, and what isn't needed any more after this picture. Everything
   *  that was new once is known from then on, by its id. */
  programs: { id: number; key: ProgramKey }[];
  textures: TextureData[];
  gone: number[];
}

/** The big arrays, for using them again. */
export type Buffers = Pick<Picture, "vertices" | "indices" | "matrices" | "colours" | "blocks" | "records">;
export const buffersOf = (p: Buffers): ArrayBuffer[] => [p.vertices, p.indices, p.matrices, p.colours, p.blocks, p.records];

/** The same picture in arrays that are just big enough: a third of the memory,
 *  but they have to be copied. */
export const trimmed = (p: Picture): Picture => ({
  ...p,
  vertices: p.vertices.slice(0, 4 * VERTEX_WORDS * p.vertexCount),
  indices: p.indices.slice(0, 4 * p.indexCount),
  matrices: p.matrices.slice(0, 4 * MATRIX_FLOATS * p.matrixCount),
  colours: p.colours.slice(0, 4 * COLOUR_WORDS * p.colourCount),
  blocks: p.blocks.slice(0, p.blockBytes),
  records: p.records.slice(0, 4 * RECORD * p.recordCount),
});

// ---- making one ----------------------------------------------------------------------

/** Groups of settings that have changed. STATE is what the graphics chip still
 *  has as switches today: depth, blending, the part of the screen. */
const PROGRAM = 1;
const TRANSFORM = 2;
const LIGHTS = 4;
const PIXELS = 8;
const TEXTURES = 16;
const STATE = 32;
const ALL = 63;

/**
 * What a write to each BP register changes. The registers, with the names that
 * documents about the GameCube use for them:
 *
 *   00       GEN_MODE     bits 0-3 how many texture coordinates, 4-6 colours,
 *                         10-13 stages - 1, 14-15 culling, 16-18 indirect stages
 *   06-0e    IND_MTX      three matrices for indirect textures, see pixelBlock()
 *   10-1f    IND_CMD      what each stage does with them, see indirect() in shader.ts
 *   20, 21   SU_SCIS      corners of the part of the screen to draw to
 *   22       SU_LPSIZE    width of lines and points, in 6ths of a pixel
 *   25, 26   RAS1_SS      indirect textures: divide their coordinates by 1, 2, 4 ...
 *            RAS1_IREF    and 27: which texture (3 bits), with which coordinate (3)
 *   28-2f    RAS1_TREF    two stages each: which texture (bits 0-2), with which
 *                         coordinate (3-5), whether at all (6), which light (7-9)
 *   30-3f    SU_SSIZE,    width and height - 1 that texture coordinates count in
 *            SU_TSIZE
 *   40       PE_ZMODE     bit 0 compare depths, 1-3 how, 4 write them
 *   41       PE_CMODE0    bit 0 blend, 1 logic operation, 3 write colour, 4 write
 *                         alpha, 5-7 and 8-10 factors, 11 subtract, 12-15 which
 *                         logic operation
 *   42       PE_CMODE1    constant alpha
 *   43       PE_CONTROL   bits 0-2 format of the screen, 6 compare depths early
 *   49-52                 copies of the screen, see copy()
 *   59                    where the corner of the screen is
 *   64, 65                load a palette, see loadPalette()
 *   80-bb    TX_...       textures, see findTextures()
 *   c0-df    TEV_..._ENV  for each stage one for colour and one for alpha
 *   e0-e7    TEV_REGISTER their constants, see constant()
 *   ee-f2    TEV_FOG_...  fog
 *   f3       TEV_ALPHAFUNC  bits 0-7 and 8-15 what alpha is compared with, 16-18
 *                         and 19-21 how, 22-23 and, or, different, the same
 *   f4, f5   TEV_Z_ENV    depth from a texture
 *   f6-fd    TEV_KSEL     which constants stages use, and orders of colours
 */
const BP_CHANGES = new Uint8Array(256);
const mark = (from: number, to: number, groups: number): void => void BP_CHANGES.fill(groups, from, to + 1);
mark(0x00, 0x00, PROGRAM | STATE | TRANSFORM); // how many of everything, culling
mark(0x06, 0x0e, PIXELS); //                      matrices for indirect textures
mark(0x10, 0x1f, PROGRAM); //                     what stages do with those
mark(0x20, 0x21, STATE); //                       the part of the screen to draw to
mark(0x22, 0x22, TRANSFORM); //                   size of points
mark(0x25, 0x27, PROGRAM); //                     which indirect textures
mark(0x28, 0x2f, PROGRAM | TEXTURES | PIXELS); // inputs of the stages
mark(0x30, 0x3f, PIXELS); //                      sizes of textures
mark(0x40, 0x41, STATE); //                       depth, blending
mark(0x42, 0x43, STATE | PROGRAM); //             constant alpha, what the screen consists of
mark(0x59, 0x59, STATE | TRANSFORM); //           where its corner is
mark(0x65, 0x65, TEXTURES); //                    a palette was loaded
mark(0x80, 0xbb, TEXTURES | PIXELS); //           which textures, and how to read them
mark(0xc0, 0xdf, PROGRAM); //                     what the stages do
mark(0xee, 0xf2, PROGRAM | PIXELS); //            fog
mark(0xf3, 0xf3, PROGRAM | PIXELS); //            transparent or not
mark(0xf4, 0xf4, PIXELS); //                      depth from a texture: what to add
mark(0xf5, 0xf5, PROGRAM); //                     and whether to
mark(0xf6, 0xfd, PROGRAM); //                     constants of the stages

/** Of the register that says how to read a texture: use more than one level. */
const LEVELS = 0x60;

/** Bytes of the block "Pixels", and with what indirect textures need. */
export const PIXELS_BYTES = 128;
export const PIXELS_BYTES_INDIRECT = 288;

/** A texture that was already handed on, and how to notice that it changed. */
interface Known {
  id: number;
  hash: number;
  /** The picture in which it was last looked at. */
  picture: number;
}
/** One that the graphics chip made from its screen. */
interface Copied extends Known {
  width: number;
  height: number;
  bytes: number;
}

export class PictureMaker implements Drawing {
  /** Takes a picture when it is complete. */
  onPicture: (p: Picture) => void = () => {};
  /** Things that a game asked for and that aren't drawn, or not right. */
  readonly missing = new Set<string>();

  /** The registers and matrices of XF as floats. */
  private readonly xff: Float32Array;
  private readonly decoders: Decoders;
  private changed = ALL;
  /** Number of this picture. */
  private n = 0;

  private vertices!: Float32Array;
  private vertexCount = 0;
  private indices!: Uint32Array;
  private indexCount = 0;
  private matrices!: Float32Array;
  private matrixCount = 0;
  private colours!: Int32Array;
  private colourCount = 0;
  /** The same memory twice, as blocks have floats and whole numbers. */
  private blocks!: Float32Array;
  private blockBits!: Int32Array;
  private blockBytes = 0;
  private records!: Int32Array;
  private recordCount = 0;
  private programs: Picture["programs"] = [];
  private textures: TextureData[] = [];
  private gone: number[] = [];
  /** Where the current DRAW is in `records`, or -1. */
  private current = -1;

  /** Arrays of earlier pictures that came back after drawing. They are used
   *  again: making new ones of several MB for each picture would be slow. */
  readonly spare: Buffers[] = [];

  constructor(private readonly mem: GameCubeMemory, private readonly parser: Parser) {
    this.xff = new Float32Array(parser.xf.buffer);
    this.slots = mem.i32.subarray(SLOTS >> 2, (SLOTS >> 2) + 64);
    this.decoders = new Decoders(mem, (row) => this.addMatrix(row));
    for (let i = 0; i < 6; i++) this.array(i);
    this.begin();
  }

  /** Start a new picture. Sizes are for a busy one, and grow if needed. */
  private begin(): void {
    const b = this.spare.pop() ?? {
      vertices: new ArrayBuffer(100_000 * 4 * VERTEX_WORDS), indices: new ArrayBuffer(1 << 20),
      matrices: new ArrayBuffer(3000 * 4 * MATRIX_FLOATS), colours: new ArrayBuffer(1000 * 4 * COLOUR_WORDS), blocks: new ArrayBuffer(1 << 20), records: new ArrayBuffer(2000 * 4 * RECORD),
    };
    this.vertices = new Float32Array(b.vertices);
    this.indices = new Uint32Array(b.indices);
    this.matrices = new Float32Array(b.matrices);
    this.colours = new Int32Array(b.colours);
    this.setBlocks(b.blocks);
    this.records = new Int32Array(b.records);
    this.vertexCount = this.indexCount = this.matrixCount = this.colourCount = this.blockBytes = this.recordCount = 0;
    [this.programs, this.textures, this.gone] = [[], [], []];
    this.slots.fill(-1);
    this.changed = ALL;
    this.recoloured = true;
    this.current = -1;
    this.latest.fill(-1);
    this.n++;
  }
  private setBlocks(b: ArrayBuffer): void {
    this.blocks = new Float32Array(b);
    this.blockBits = new Int32Array(b);
  }

  // ---- what changes ------------------------------------------------------------------

  /** Registers a0 to a5: address of an array for a part of the vertices (position,
   *  normal, two colours, two texture coordinates), b0 to b5: bytes from one
   *  entry to the next. All others are read when they are needed. */
  cp(reg: number): void {
    if (reg >= 0xa0 && reg < 0xc0 && (reg & 15) < 6) this.array(reg & 15);
  }
  /** Tell the generated code where an array of vertex parts is. */
  private array(i: number): void {
    const { cp } = this.parser;
    this.mem.u32[(ARRAYS >> 2) + 2 * i] = cp[0xa0 + i] & RAM_MASK;
    this.mem.u32[(ARRAYS >> 2) + 2 * i + 1] = cp[0xb0 + i] & 0xff;
  }

  /**
   * XF: memory and registers of the unit that transforms vertices.
   *
   *   000-0ff     matrices for positions and texture coordinates, 64 rows of 4
   *   400-45f     for normals, 32 rows of 3
   *   500-5ff     for the second step of texture coordinates, 64 rows of 4
   *   600-67f     8 lights with 16 words each, see lightBlock()
   *   1009        how many colours to calculate
   *   100a-100d   colours of the surroundings (2) and of the material (2)
   *   100e-1011   how to calculate them: 2 for colour, 2 for alpha
   *   1012        whether texture coordinates have a second step
   *   1018, 1019  numbers of matrices, 6 bits each: the one for positions, then
   *               those of the 8 texture coordinates
   *   101a-101f   viewport: from the projection to pixels
   *   1020-1026   projection
   *   103f        how many texture coordinates
   *   1040-1047   how each is made; 1050-1057, the same for the second step
   *
   * Games write here all the time, mostly matrices. A new one doesn't have to
   * begin a new draw. It's enough to forget where the old one is in the
   * picture's table, in `slots`, and the next vertex that wants it adds it.
   */
  xf(from: number, count: number): void {
    const end = from + count;
    if (from < 0x100) {
      // Matrices for positions and textures. One is 3 rows of 4, and may
      // start at any row, so one that begins 2 rows before is changed as well.
      // Those for textures are in a block instead of the table (`rows`).
      for (let row = Math.max((from >> 2) - 2, 0); row < Math.min((end + 3) >> 2, 64); row++) this.slots[row] = -1;
      for (let row = from >> 2; row < Math.min((end + 3) >> 2, 64); row++) if (this.rows[row]) this.changed |= TRANSFORM;
    } else if (from < 0x500) {
      // Normals. Their 32 rows belong to rows 0 to 31, and to 32 to 63 again.
      const row = Math.floor((from - 0x400) / 3);
      for (let i = Math.max(row - 2, 0); i < Math.min((end - 0x400 + 2) / 3, 32); i++) this.slots[i] = this.slots[i + 32] = -1;
    } else if (from < 0x600) this.changed |= TRANSFORM;
    else if (from < 0x1000) this.changed |= LIGHTS;
    else {
      for (let r = from; r < end; r++) {
        if (r >= 0x100a && r <= 0x100d) this.changed |= LIGHTS;
        else if (r === 0x1009 || (r >= 0x100e && r <= 0x1011)) this.changed |= PROGRAM;
        else if (r === 0x1018) this.changed |= this.rowsMoved(0) ? TRANSFORM : 0;
        else if (r === 0x1019) this.changed |= this.rowsMoved(1) ? TRANSFORM : 0;
        else if (r === 0x1012 || (r >= 0x103f && r < 0x1058)) this.changed |= PROGRAM | TRANSFORM;
        else if (r >= 0x101a && r <= 0x1026) this.changed |= TRANSFORM;
      }
    }
  }
  /** Registers that say which matrices textures use, when last looked at. */
  private readonly rowsSeen = new Uint32Array(2);
  /** Would textures use other matrices now? Games also write these registers to
   *  choose the matrix for positions, which changes nothing here. */
  private rowsMoved(i: number): boolean { // the lowest 6 bits of the first are for positions
    return ((this.rowsSeen[i] ^ this.parser.xf[0x1018 + i]) & (i ? 0xffffff : 0x3fffffc0)) !== 0;
  }

  /** BP: everything after XF. Some registers do something at once. */
  bp(reg: number, before: number): void {
    const v = this.parser.bp[reg];
    if (reg === 0x52) this.copy(v);
    else if (reg === 0x65) this.loadPalette(v);
    else if (reg >= 0xe0 && reg < 0xe8) this.constant(reg - 0xe0, v);
    else if (v !== before) this.changed |= BP_CHANGES[reg];
  }

  /**
   * Constants of the colour stages. The same registers set two kinds: 11
   * bits with sign to start from, and 8 bits that never change. Each kind has
   * four colours, and a colour has two registers: e0 has red in bits 0-10 and
   * alpha in bits 12-22, e1 blue and green in the same places. Bit 23 says which
   * kind is meant. Here, there are four words per colour.
   */
  private readonly start = new Int32Array(16);
  private readonly constants = new Int32Array(16);
  private constant(reg: number, v: number): void {
    const at = (reg >> 1) * 4;
    const [low, high] = [v & 0x7ff, (v >> 12) & 0x7ff];
    const [i, j] = reg & 1 ? [2, 1] : [0, 3]; // blue and green, or red and alpha
    const to = v & 0x800000 ? this.constants : this.start;
    const [a, b] = v & 0x800000 ? [low & 255, high & 255] : [(low << 21) >> 21, (high << 21) >> 21];
    if (to[at + i] === a && to[at + j] === b) return;
    to[at + i] = a;
    to[at + j] = b;
    this.recoloured = true;
  }
  /** They aren't in the table yet. */
  private recoloured = true;

  /** Put them there, and let all vertices from now on use them: the upper 16
   *  bits of what `slots` say. */
  private addColours(): void {
    this.recoloured = false;
    let at = this.colourCount * COLOUR_WORDS;
    if (at + COLOUR_WORDS > this.colours.length) {
      const bigger = new Int32Array(this.colours.length * 2);
      bigger.set(this.colours);
      this.colours = bigger;
    }
    const { colours, start, constants: c, slots } = this;
    colours.set(start, at);
    // Those with 8 bits: a whole colour in one word.
    for (let i = 0; i < 4; i++) colours[at + 16 + i] = c[4 * i] | (c[4 * i + 1] << 8) | (c[4 * i + 2] << 16) | (c[4 * i + 3] << 24);
    // Many games set a colour and take it back.
    let same = at > 0;
    for (let i = 0; i < COLOUR_WORDS && same; i++) same = colours[at + i] === colours[at - COLOUR_WORDS + i];
    if (same) return;
    if (this.colourCount > 0x7fff) {
      this.missing.add("too many colours");
      return;
    }
    const n = this.colourCount++;
    for (let i = 0; i < slots.length; i++) if (slots[i] >= 0) slots[i] = (slots[i] & 0xffff) | (n << 16);
  }

  // ---- a new DRAW --------------------------------------------------------------------

  /** Room for a record. Returns its first word. */
  private newRecord(op: number): number {
    if ((this.recordCount + 1) * RECORD > this.records.length) {
      const bigger = new Int32Array(2 * this.records.length);
      bigger.set(this.records);
      this.records = bigger;
    }
    const at = this.recordCount++ * RECORD;
    this.records[at] = op;
    return at;
  }

  /**
   * Something has changed, and vertices are coming: begin a new DRAW. It starts
   * as a copy of the last one, and then gets what is flagged in `changed`. If it
   * turns out to be the same as the last one after all, that one goes on.
   */
  private update(): void {
    const { changed } = this;
    const { bp } = this.parser;
    const last = this.current;
    const at = this.newRecord(DRAW);
    const r = this.records; // may be a new array
    if (last >= 0) r.copyWithin(at + 1, last + 1, last + RECORD);
    else r.set(this.kept, at + 1);
    r[at + R.first] = this.indexCount;
    r[at + R.count] = 0;
    if (changed & PROGRAM) r[at + R.program] = this.program();
    if (changed & TRANSFORM) r[at + R.transform] = this.unlessSame(0, this.transformBlock());
    if (changed & LIGHTS) r[at + R.lights] = this.unlessSame(1, this.lightBlock());
    if (changed & (TEXTURES | PROGRAM)) this.findTextures(r, at);
    if (changed & (PIXELS | TEXTURES) || (changed & PROGRAM && this.indirect)) r[at + R.pixels] = this.unlessSame(2, this.pixelBlock());
    if (changed & STATE) {
      r[at + R.depth] = bp[0x40];
      r[at + R.blend] = this.blending();
      // Only if alpha is written at all, and the screen has it: see blending().
      r[at + R.alpha] = this.constantAlpha && bp[0x41] & 16 ? (bp[0x42] & 255) + 1 : 0;
      // 3 is the operation that only copies, as if there were none.
      if (bp[0x41] & 2 && ((bp[0x41] >> 12) & 15) !== 3) this.missing.add("logic operations");
      r[at + R.cull] = (bp[0] >> 14) & 3;
      r[at + R.points] = this.points ? 1 : 0;
      // Coordinates on the screen have 342 added, so that they are never
      // negative. Register 59 says how much, in halves: 10 bits for each
      // direction. Registers 20 and 21 have the first and the last pixel, each
      // with the vertical one in the lower bits.
      const [left, top] = [2 * (bp[0x59] & 0x3ff), 2 * ((bp[0x59] >> 10) & 0x3ff)];
      const [x, y] = [((bp[0x20] >> 12) & 0x7ff) - left, (bp[0x20] & 0x7ff) - top];
      r[at + R.x] = x;
      r[at + R.y] = y;
      r[at + R.width] = ((bp[0x21] >> 12) & 0x7ff) - left - x + 1;
      r[at + R.height] = (bp[0x21] & 0x7ff) - top - y + 1;
    }
    this.changed = 0;
    this.current = at;
    if (last < 0) return;
    // Perhaps in the end, nothing is different.
    for (let i = 1; i < RECORD; i++) if (i !== R.first && i !== R.count && r[at + i] !== r[last + i]) return;
    this.recordCount--;
    this.current = last;
  }

  /** The last block of each kind: where it begins, and its length in words. */
  private readonly latest = new Int32Array(3); // -1: none in this picture
  private readonly latestWords = new Int32Array(3);
  /** Keep a new block only if it isn't the same as the last of its kind, or as the
   *  beginning of it: programs with fewer textures need shorter ones. */
  private unlessSame(kind: number, block: number): number {
    const { blockBits: b, latest, latestWords } = this;
    const before = latest[kind];
    const words = (this.blockBytes - block) >> 2;
    let same = before >= 0 && latestWords[kind] >= words;
    for (let i = 0; same && i < words; i++) same = b[(block >> 2) + i] === b[(before >> 2) + i];
    if (same) {
      this.blockBytes = block;
      return before;
    }
    latest[kind] = block;
    latestWords[kind] = words;
    return block;
  }

  /**
   * How to blend, from register 41. Bits 8-10 say what the new colour is
   * multiplied by, and bits 5-7 the same for the old one; then both are added:
   *
   *   0   0      2   the other colour     4   new alpha        6   old alpha
   *   1   1      3   1 minus that         5   1 minus that     7   1 minus that
   *
   * The usual transparency is 4 for the new colour and 5 for the old one. 6 and 7
   * are about the alpha that the screen has there. But it has alpha only in one
   * of its formats (register 43, bits 0-2):
   *
   *   0   red, green, blue with 8 bits each        1   6 bits each, and alpha
   *   2   5, 6 and 5 bits, for smooth edges        3   nothing but depth
   *
   * All others behave as if it were 1 everywhere. We always have alpha, with
   * whatever was written there, and so have to avoid it.
   */
  private blending(): number {
    const { bp } = this.parser;
    let blend = bp[0x41];
    if ((bp[0x43] & 7) === 1) return blend;
    for (const shift of [5, 8]) {
      const factor = (blend >> shift) & 7;
      if (factor >= 6) blend = (blend & ~(7 << shift)) | ((7 - factor) << shift); // 1 or 0
    }
    return blend;
  }

  /** Does the screen get another alpha than the one that was calculated? Register
   *  42: bit 8 yes, bits 0-7 which. Games prepare the screen's alpha with it for
   *  what they draw later. */
  private get constantAlpha(): boolean {
    const { bp } = this.parser;
    return (bp[0x42] & 0x100) !== 0 && (bp[0x43] & 7) === 1;
  }

  /** Words of the last DRAW before something else came in between. */
  private readonly kept = new Int32Array(RECORD - 1);
  /** A record of another kind follows. Triangles after it can't be added to the
   *  ones before it. */
  private interrupt(): void {
    if (this.current >= 0) this.kept.set(this.records.subarray(this.current + 1, this.current + RECORD));
    this.current = -1;
    this.changed |= STATE; // so that there is a new one
  }

  /** Some stage of the current program uses indirect textures. */
  private indirect = false;

  /** Which map is read with which coordinate, as bits 0-2 and 3-5: first for the
   *  stages, then for the indirect textures. */
  private readonly orders = new Int32Array(20);
  /** Fill it. Returns how many there are. */
  private findOrders(): number {
    const { orders } = this;
    const { bp } = this.parser;
    let n = 0;
    for (let i = 0; i <= ((bp[0] >> 10) & 15); i++) {
      const order = bp[0x28 + (i >> 1)] >> (i & 1 ? 12 : 0);
      if (order & 64) orders[n++] = order & 63;
    }
    if (this.indirect) for (let i = 0; i < Math.min((bp[0] >> 16) & 7, 4); i++) orders[n++] = (bp[0x27] >> (6 * i)) & 63;
    return n;
  }

  /** Programs by a check number of their settings, and the settings, to be
   *  sure. */
  private readonly known = new Map<number, { id: number; settings: Int32Array }[]>();
  private programCount = 0;
  private readonly settings = new Int32Array(128);

  /**
   * The id of the program for the current settings. All that matters for it is
   * collected in `settings`, as numbers, in the order of ProgramKey. Bits that
   * mean nothing at the moment are left out or made 0, or the same program would
   * be made twice. This happens hundreds of times per picture, so looking it up
   * must be quick: with a check number (a "hash") of all the settings.
   */
  private program(): number {
    const { bp, xf } = this.parser;
    const s = this.settings;
    const stages = ((bp[0] >> 10) & 15) + 1;
    const channels = Math.min(xf[0x1009], 2);
    const coordinates = Math.min(bp[0] & 15, 8);
    let n = 0;
    s[n++] = channels | (coordinates << 4) | (stages << 8);
    for (let i = 0; i < 4; i++) s[n++] = (i & 1) < channels ? xf[0x100e + i] & 0x7fff : 0;
    for (let i = 0; i < coordinates; i++) s[n++] = xf[0x1040 + i] & 0x3ffff;
    for (let i = 0; i < coordinates; i++) s[n++] = xf[0x1012] & 1 ? (xf[0x1050 + i] >> 8) & 1 : -1;
    // Registers 28 and f6 have two stages each, the second one higher up.
    for (let i = 0; i < stages; i++) {
      s[n++] = bp[0xc0 + 2 * i];
      s[n++] = bp[0xc1 + 2 * i];
      s[n++] = (bp[0x28 + (i >> 1)] >> (i & 1 ? 12 : 0)) & 0x3ff;
      s[n++] = (bp[0xf6 + (i >> 1)] >> (i & 1 ? 14 : 4)) & 0x3ff;
    }
    for (let i = 0; i < 8; i++) s[n++] = bp[0xf6 + i] & 15;
    s[n++] = bp[0xf3] >> 16;
    const fog = (bp[0xf1] >> 20) & 15;
    s[n++] = fog >> 1 ? fog : 0;
    // Bit 6 of register 43: compare depths before there is a texture. Then its
    // depth comes too late, and changes nothing (except fog; not built).
    const depth = bp[0xf5] & 15;
    s[n++] = depth >> 2 && !(bp[0x43] & 64) ? depth : 0;
    s[n++] = this.constantAlpha ? 1 : 0;
    let moving = 0;
    for (let i = 0; i < stages; i++) moving |= bp[0x10 + i] & 0x1fffff;
    this.indirect = moving !== 0;
    s[n++] = moving ? 4 + stages : 0; // how many numbers follow
    if (moving) {
      const count = Math.min((bp[0] >> 16) & 7, 4);
      s[n++] = count;
      s[n++] = bp[0x27] & ((1 << (6 * count)) - 1); // 6 bits each
      s[n++] = bp[0x25] & (count > 1 ? 0xffff : 0xff); // 8 bits each
      s[n++] = count < 3 ? 0 : bp[0x26] & (count > 3 ? 0xffff : 0xff);
      for (let i = 0; i < stages; i++) s[n++] = bp[0x10 + i] & 0x1fffff;
    }

    // 0x01000193 is a prime number from a well-known hash, FNV. It spreads each
    // bit over many others.
    let hash = n;
    for (let i = 0; i < n; i++) hash = Math.imul(hash ^ s[i], 0x01000193) ^ (hash >>> 15);
    let same = this.known.get(hash);
    if (!same) this.known.set(hash, (same = []));
    next: for (const { id, settings } of same) {
      for (let i = 0; i < n; i++) if (settings[i] !== s[i]) continue next;
      return id;
    }

    // A new one. In a form that is easier to read:
    const settings = s.slice(0, n);
    const id = this.programCount++;
    same.push({ id, settings });
    let at = 1;
    const take = (count: number): number[] => Array.from(settings.subarray(at, (at += count)));
    const key: ProgramKey = {
      channels, control: take(4), coordinates: take(coordinates), second: take(coordinates), stages: take(4 * stages),
      swaps: take(8), alphaTest: settings[at], fog: settings[at + 1],
    };
    if (settings[at + 2]) key.depth = settings[at + 2];
    if (settings[at + 3]) key.constantAlpha = 1;
    if (settings[at + 4]) key.indirect = Array.from(settings.subarray(at + 5, at + 5 + settings[at + 4]));
    this.programs.push({ id, key });
    return id;
  }

  // ---- blocks ------------------------------------------------------------------------

  /** Room for a block. Returns its first byte. */
  private newBlock(bytes: number): number {
    const at = this.blockBytes;
    this.blockBytes = at + Math.ceil(bytes / BLOCK) * BLOCK;
    if (this.blockBytes > this.blocks.byteLength) {
      const bigger = new Float32Array(this.blocks.length * 2);
      bigger.set(this.blocks);
      this.setBlocks(bigger.buffer);
    }
    // The buffer has been used before, and not every word of a block gets a value.
    // What is left in the others would make equal blocks look different.
    this.blockBits.fill(0, at >> 2, this.blockBytes >> 2);
    return at;
  }

  /** Rows of matrix memory that hold matrices for texture coordinates: if they
   *  change, a new block is needed. */
  private readonly rows = new Uint8Array(64);
  /** If a vertex brings the number of its first texture matrix, this is it. */
  private ownRow = -1;

  /**
   * Block "Transform" in shader.ts. 16 words, then for each texture coordinate a
   * matrix of 3 rows for the first step and one for the second.
   *
   * The projection isn't a matrix here, but only the six numbers of it that are
   * ever anything else than 0 or 1. The viewport has, for each direction, a size
   * and where the middle is: a projected point is multiplied by one, and the
   * other is added. For the depth, both are in units of the farthest depth that
   * 24 bits can express.
   */
  private transformBlock(): number {
    const { xf, bp } = this.parser;
    const { xff } = this;
    const count = Math.max(bp[0] & 15, 1);
    const byte = this.newBlock(64 + 96 * count);
    const f = this.blocks;
    let at = byte >> 2;
    f.set(xff.subarray(0x1020, 0x1026), at);
    f[at + 6] = xf[0x1026] & 1; //                 1: without perspective
    f[at + 7] = ((bp[0x22] >> 8) & 255) / 6; // size of points
    f[at + 8] = xff[0x101a];
    f[at + 9] = xff[0x101b];
    f[at + 10] = xff[0x101d] - 2 * (bp[0x59] & 0x3ff);
    f[at + 11] = xff[0x101e] - 2 * ((bp[0x59] >> 10) & 0x3ff);
    f[at + 12] = xff[0x101c] / 0xffffff;
    f[at + 13] = xff[0x101f] / 0xffffff;
    at += 16;
    this.rows.fill(0);
    this.rowsSeen[0] = xf[0x1018];
    this.rowsSeen[1] = xf[0x1019];
    for (let i = 0; i < (bp[0] & 15); i++, at += 24) {
      // Four numbers of matrices in the first register, after that for positions,
      // and four in the second. A "number" is the row where the matrix begins.
      let row = i < 4 ? (xf[0x1018] >> (6 * i + 6)) & 63 : (xf[0x1019] >> (6 * (i - 4))) & 63;
      if (i === 0 && this.ownRow >= 0) row = this.ownRow;
      for (let k = row; k < Math.min(row + 3, 64); k++) this.rows[k] = 1;
      f.set(xff.subarray(4 * row, Math.min(4 * row + 12, 256)), at);
      const second = xf[0x1050 + i] & 63;
      f.set(xff.subarray(0x500 + 4 * second, Math.min(0x500 + 4 * second + 12, 0x600)), at + 12);
    }
    return byte;
  }

  /** Block "Lights". In XF, a light has 16 words: 3 unused, its colour, and four
   *  groups of 3. The numbers for the angle and the distance are those of a
   *  curve: a + b * x + c * x * x (see channel() in shader.ts). */
  private lightBlock(): number {
    const { xf } = this.parser;
    const byte = this.newBlock(704);
    let at = byte >> 2;
    const colour = (v: number): void => {
      for (let i = 0; i < 4; i++) this.blocks[at++] = ((v >>> (24 - 8 * i)) & 255) / 255;
    };
    for (let i = 0; i < 4; i++) colour(xf[0x100a + i]); // two of the surroundings, two of the material
    for (let light = 0x600; light < 0x680; light += 16) {
      colour(xf[light + 3]);
      for (let i = 4; i < 16; i += 3) { // by angle, by distance, position, direction
        this.blocks.set(this.xff.subarray(light + i, light + i + 3), at);
        at += 4; // the fourth isn't used
      }
    }
    return byte;
  }

  /**
   * Block "Pixels": 32 words, or 72 if there are indirect textures.
   *
   *   0, 1    what alpha is compared with
   *   2, 3    what to add to the level of each texture, 8 bits each
   *   4-19    per texture: what to multiply its coordinates with
   *   20-22   colour of the fog
   *   24-27   and its numbers, see the end of pixelShader()
   *   28      what to add to the depth from a texture
   *   32-55   three matrices of 2 rows, for indirect textures. A row has three whole
   *           numbers. Behind the first row is by how much to shift the results to
   *           the right.
   *   56-71   for each texture coordinate: the size that it counts in
   */
  private pixelBlock(): number {
    const { bp } = this.parser;
    const byte = this.newBlock(this.indirect ? PIXELS_BYTES_INDIRECT : PIXELS_BYTES);
    const at = byte >> 2;
    const [f, bits] = [this.blocks, this.blockBits];
    bits[at] = bp[0xf3] & 255;
    bits[at + 1] = (bp[0xf3] >> 8) & 255;
    // Texture coordinates count in texels of a size of their own, which is
    // usually, but not always, that of the texture. For WebGL, 1 is the whole
    // texture, so what remains is one size divided by the other.
    const count = this.findOrders();
    for (let i = 0; i < count; i++) {
      const map = this.orders[i] & 7;
      const base = (map < 4 ? 0x80 : 0x9c) + map;
      const size = bp[base + 8];
      const coordinate = 0x30 + 2 * (this.orders[i] >> 3);
      f[at + 4 + 2 * map] = ((bp[coordinate] & 0xffff) + 1) / ((size & 0x3ff) + 1);
      f[at + 5 + 2 * map] = ((bp[coordinate + 1] & 0xffff) + 1) / (((size >> 10) & 0x3ff) + 1);
      // Which level to use, plus this many, in 32nds and signed: to have it
      // sharper or softer. 8 bits for each map.
      if (bp[base] & LEVELS) bits[at + 2 + (map >> 2)] |= ((bp[base] >> 9) & 255) << (8 * (map & 3));
    }
    const fog = bp[0xf2];
    f[at + 20] = ((fog >> 16) & 255) / 255;
    f[at + 21] = ((fog >> 8) & 255) / 255;
    f[at + 22] = (fog & 255) / 255;
    // Floats of 20 bits: sign, 8 for the exponent, 11.
    f[at + 24] = shortFloat(bp[0xee]);
    f[at + 25] = bp[0xef] / 0xffffff;
    f[at + 26] = shortFloat(bp[0xf1]);
    f[at + 27] = 2 ** -(bp[0xf0] & 31);
    bits[at + 28] = bp[0xf4]; // 24 bits
    if (this.indirect) this.indirectBlock(at + 32);
    return byte;
  }

  /**
   * The second part of block "Pixels". Three registers have a matrix, a column each:
   * two numbers of 11 bits, of which 10 are behind the point, and 2 bits of a common
   * exponent. Coordinates are calculated in 128ths of a texel (7 bits), so 3 bits
   * are too many in the end. And an exponent of 17 stands for 1.
   */
  private indirectBlock(at: number): void {
    const { bp } = this.parser;
    const { blocks: f, blockBits: bits } = this;
    for (let m = 0; m < 3; m++) {
      let exponent = 0;
      for (let column = 0; column < 3; column++) {
        const v = bp[6 + 3 * m + column];
        bits[at + 8 * m + column] = (v << 21) >> 21;
        bits[at + 8 * m + 4 + column] = (v << 10) >> 21;
        exponent |= ((v >> 22) & 3) << (2 * column);
      }
      bits[at + 8 * m + 3] = 17 - exponent;
    }
    for (let i = 0; i < 16; i++) f[at + 24 + i] = (bp[0x30 + i] & 0xffff) + 1;
  }

  // ---- textures ----------------------------------------------------------------------

  /** Palettes are loaded into the graphics chip's own memory first. It has 1 MB
   *  for textures (TMEM), and palettes are in the upper half. The rest is a cache
   *  for textures, which we don't need. */
  private readonly paletteMemory = new Uint16Array(0x40000);
  /** Check numbers of what was loaded, by place. */
  private readonly paletteHashes = new Int32Array(0x400);
  /** Textures from RAM, by address, format, size and palette. */
  private readonly found = new Map<string, Known>();
  /** By address: pictures that the graphics chip put there itself. */
  private readonly copies = new Map<number, Copied>();
  private nextId = 0;

  /** Register 65: load one. Bits 0-9 say where to, in units of 256 colours, bits
   *  10-20 how much, in units of 16. Where from is in register 64. */
  private loadPalette(v: number): void {
    const to = v & 0x3ff;
    const from = this.parser.bp[0x64] << 5;
    const count = ((v >> 10) & 0x7ff) * 16;
    let hash = 0;
    for (let i = 0; i < count; i += 2) {
      const word = this.mem.readPhysical(from + 2 * i);
      this.paletteMemory[(to << 8) + i] = word >>> 16;
      this.paletteMemory[(to << 8) + i + 1] = word;
      hash = Math.imul(hash ^ word, 0x01000193) ^ (word >>> 15);
    }
    if (hash === this.paletteHashes[to]) return;
    this.paletteHashes[to] = hash;
    this.changed |= TEXTURES;
  }

  /** Has it changed? Looks at 64 words, evenly spread: reading every texture
   *  in full for every picture would take too long. */
  private hash(at: number, bytes: number): number {
    const step = Math.max(bytes >> 8, 1) * 4;
    let hash = bytes;
    for (let i = 0; i < bytes; i += step) hash = Math.imul(hash ^ this.mem.readPhysical(at + i), 0x01000193) ^ (hash >>> 15);
    return hash;
  }

  /**
   * The first register of each map says how to read its texture:
   *
   *   bits 0-1, 2-3   beyond the edges: stay at the edge, repeat, or mirror
   *   bit 4           smooth if it's enlarged
   *   bits 5-6        levels: use only the first, the nearest, or mix two
   *   bit 7           smooth if it's made smaller
   *   bits 9-16       added to the level (see pixelBlock)
   *
   * The second one has the lowest and the highest level, 8 bits each. There are
   * seven registers for each map, with those of maps 0 to 3 next to each other:
   *
   *   maps 0-3   4-7
   *   80         a0    TX_SETMODE0    how to read it, as above
   *   84         a4    TX_SETMODE1    levels
   *   88         a8    TX_SETIMAGE0   width and height - 1, 10 bits each, format
   *   94         b4    TX_SETIMAGE3   address in RAM, divided by 32
   *   98         b8    TX_SETTLUT     palette: where it is (10 bits), its format
   *
   * The others (8c, 90) say where in the chip's memory it's cached.
   */
  private findTextures(r: Int32Array, at: number): void {
    const { bp } = this.parser;
    r.fill(-1, at + R.texture, at + R.texture + 8);
    r.fill(0, at + R.sampler, at + R.sampler + 8);
    const count = this.findOrders();
    for (let i = 0; i < count; i++) {
      const map = this.orders[i] & 7;
      if (r[at + R.texture + map] >= 0) continue;
      const base = (map < 4 ? 0x80 : 0x9c) + map;
      const highest = bp[base] & LEVELS ? (bp[base + 4] >> 8) & 255 : 0;
      r[at + R.texture + map] = this.texture(bp[base + 8], bp[base + 0x14], bp[base + 0x18], highest);
      r[at + R.sampler + map] = (bp[base] & 0xff) | (highest && (bp[base + 4] & 0xffff) << 8);
    }
  }

  /**
   * The id of a texture, from its registers. Three cases: it's a copy of the
   * screen; it's known and hasn't changed; or it has to be sent. The first two
   * need a check of what is in RAM, but only once per picture.
   */
  private texture(size: number, where: number, palette: number, highest: number): number {
    const at = (where << 5) & RAM_MASK;
    const [width, height, format] = [(size & 0x3ff) + 1, ((size >> 10) & 0x3ff) + 1, (size >> 20) & 15];
    const copy = this.copies.get(at);
    if (copy) {
      if (copy.picture === this.n) return copy.id;
      copy.picture = this.n;
      if (this.hash(at, copy.bytes) === copy.hash) return copy.id;
      this.copies.delete(at); // the processor has written something else there
      this.gone.push(copy.id);
    }
    const colours = paletteSize(format);
    const start = palette & 0x3ff;
    // `highest` is in 16ths. Below 1 x 1, there is nothing.
    const levels = 1 + Math.min(Math.ceil(highest / 16), 31 - Math.clz32(Math.max(width, height)));
    const name = colours ? `${size},${where},${levels},${palette},${this.paletteHashes[start]}` : `${size},${where},${levels}`;
    const known = this.found.get(name);
    if (known?.picture === this.n) return known.id;
    const bytes = levelsBytes(format, width, height, levels);
    const hash = this.hash(at, bytes);
    if (known) {
      known.picture = this.n;
      if (known.hash === hash) return known.id;
      this.gone.push(known.id);
    }
    const id = this.nextId++;
    this.found.set(name, { id, hash, picture: this.n });
    this.textures.push({
      id, width, height, levels, format, bytes: this.mem.load(at, bytes) as Uint8Array<ArrayBuffer>,
      palette: colours ? this.paletteMemory.slice(start << 8, (start << 8) + colours) : null, paletteFormat: (palette >> 10) & 3,
    });
    return id;
  }

  /** Forget what hasn't been used for ten seconds. */
  private sweep(): void {
    for (const [name, t] of this.found) {
      if (this.n - t.picture < 600) continue;
      this.found.delete(name);
      this.gone.push(t.id);
    }
  }

  // ---- copies ------------------------------------------------------------------------

  /**
   * The graphics chip draws into memory of its own (EFB). From there, it
   * copies to RAM: to the picture that the video hardware shows (XFB), or to
   * a texture, for shadows and reflections. Then it may clear what it copied.
   *
   * It can also copy the depth. Both together are a picture of a figure that can
   * be put into a scene later, as often as needed, and stands in it properly:
   * in front of some things and behind others (see `depth` in shader.ts). In
   * Melee's Classic mode, that's how five Marios are shown before the fight
   * against "Team Mario".
   *
   * We don't write textures to RAM, but remember that the graphics chip has
   * them. A game that looks at them with the processor would be disappointed.
   *
   * The registers: 49 the upper left corner, 4a width and height - 1, both with 10
   * bits for each; 4b where to, divided by 32; 4f and 50 the colour to clear with,
   * 51 the depth. Writing to 52 starts it, and has, in `v`:
   *
   *   bits 3-6   format of the texture, with its highest bit in bit 3
   *   bit 9      half as wide and high
   *   bit 11     clear afterwards
   *   bit 14     it goes to the screen, and isn't a texture
   *   bit 15     brightness instead of colours
   *
   * Formats 0 to 6 are those of texture.ts, with the first four taking red as
   * brightness if bit 15 isn't set. 7 is alpha alone, 8, 9 and 10 red, green or
   * blue alone, 11 red and green, 12 green and blue. The game then uses such a
   * texture with a normal format of the same size, I8 or IA8.
   */
  private copy(v: number): void {
    const { bp } = this.parser;
    const show = (v & 0x4000) !== 0;
    this.interrupt();
    const [width, height] = [(bp[0x4a] & 0x3ff) + 1, ((bp[0x4a] >> 10) & 0x3ff) + 1];
    let id = -1;
    // Formats are like those of textures, but with more ways to choose which
    // colour goes in. Bit 15: brightness instead of red. To that, we add 32
    // if it's about depth, and 64 if the screen has alpha (see blending()).
    const screen = bp[0x43] & 7;
    const format = ((v >> 4) & 7) | (v & 8) | ((v >> 11) & 16) | (screen === 3 ? 32 : 0) | (screen === 1 ? 64 : 0);
    if (!show) {
      const at = (bp[0x4b] << 5) & RAM_MASK;
      const half = (v >> 9) & 1;
      const [w, h] = [width >> half, height >> half];
      const plain = format & 15;
      // What it takes in RAM, to notice if something else is written there.
      const bytes = textureBytes(plain < 7 ? plain : plain === 11 || plain === 12 ? 3 : 1, w, h);
      const old = this.copies.get(at);
      id = old && old.width === w && old.height === h ? old.id : this.nextId++;
      if (old && old.id !== id) this.gone.push(old.id);
      this.copies.set(at, { id, width: w, height: h, bytes, hash: this.hash(at, bytes), picture: this.n });
    }
    const at = this.newRecord(show ? SHOW : COPY);
    const r = this.records;
    r[at + C.texture] = id;
    r[at + C.x] = bp[0x49] & 0x3ff;
    r[at + C.y] = (bp[0x49] >> 10) & 0x3ff;
    r[at + C.width] = width;
    r[at + C.height] = height;
    r[at + C.format] = format;
    r[at + C.half] = (v >> 9) & 1;
    r[at + C.clear] = (v >> 11) & 1;
    r[at + C.colour] = ((bp[0x4f] & 0xffff) << 16) | (bp[0x50] & 0xffff); // alpha, red, green, blue
    r[at + C.depthValue] = bp[0x51];
    r[at + C.depth] = bp[0x40];
    r[at + C.blend] = bp[0x41];
    this.changed |= TEXTURES;
    if (show) this.finish();
  }

  /** A copy: vertices are in the machine's memory, where generated code has put
   *  them, and that can't be given away. */
  private takeVertices(): ArrayBuffer {
    const words = this.vertexCount * VERTEX_WORDS;
    if (words > this.vertices.length) this.vertices = new Float32Array(Math.ceil(words * 1.2));
    this.vertices.set(this.mem.f32.subarray(VERTICES >> 2, (VERTICES >> 2) + words));
    return this.vertices.buffer as ArrayBuffer;
  }

  /** The picture is complete: hand it on. */
  private finish(): void {
    if (this.n % 64 === 0) this.sweep();
    this.onPicture({
      vertices: this.takeVertices(), vertexCount: this.vertexCount,
      indices: this.indices.buffer as ArrayBuffer, indexCount: this.indexCount,
      matrices: this.matrices.buffer as ArrayBuffer, matrixCount: this.matrixCount,
      colours: this.colours.buffer as ArrayBuffer, colourCount: this.colourCount,
      blocks: this.blocks.buffer as ArrayBuffer, blockBytes: this.blockBytes,
      records: this.records.buffer as ArrayBuffer, recordCount: this.recordCount,
      programs: this.programs, textures: this.textures, gone: this.gone,
    });
    this.begin();
  }

  // ---- vertices ----------------------------------------------------------------------

  /** For each row of matrix memory: where the matrix that starts there is in
   *  the picture's table, or -1. In memory, for the generated code, which
   *  writes it into each vertex. The upper 16 bits are the current colours. */
  private readonly slots: Int32Array;

  /** Put the matrix that starts at `row` into the table. Returns what vertices
   *  have to say to use it: its number, and that of the current colours. */
  private addMatrix(row: number): number {
    const n = this.matrixCount++;
    if (this.matrixCount * MATRIX_FLOATS > this.matrices.length) {
      const bigger = new Float32Array(this.matrices.length * 2);
      bigger.set(this.matrices);
      this.matrices = bigger;
    }
    const { matrices, xff } = this;
    const at = n * MATRIX_FLOATS;
    for (let i = 0; i < 12; i++) matrices[at + i] = xff[(4 * row + i) & 0xff];
    // Normals have their own matrices, 3 x 3, with the same numbers. If a
    // figure is stretched, its normals have to be turned differently.
    const normal = 0x400 + 3 * (row & 31);
    for (let i = 0; i < 9; i++) matrices[at + 12 + i + Math.floor(i / 3)] = normal + i < 0x460 ? xff[normal + i] : 0;
    if (n > 0xffff) this.missing.add("too many matrices");
    return (this.slots[row] = (n & 0xffff) | ((this.colourCount - 1) << 16));
  }

  /** The last DRAW is of points, not of triangles. */
  private points = false;

  /** Vertices: see Drawing in parser.ts. They are added to the current DRAW, or
   *  begin a new one. WebGL has strips and fans as well, but one can't be added
   *  to another. So everything becomes single triangles, by indices: numbers of
   *  vertices, three for each. */
  primitive(kind: number, format: number, count: number, at: number, size: number): void {
    if (kind === 5 || kind === 6) {
      this.missing.add("lines");
      return;
    }
    if (this.vertexCount + count > MOST_VERTICES) {
      this.missing.add("too many vertices");
      return;
    }
    const { cp, xf } = this.parser;
    const parts = cp[0x50];
    // A texture matrix per vertex. Only the first vertex is asked.
    if (parts & 0x1fe || this.ownRow >= 0) {
      const row = parts & 2 ? this.mem.u8[at + (parts & 1)] & 63 : -1;
      if (row !== this.ownRow) this.changed |= TRANSFORM;
      this.ownRow = row;
      if (parts & 0x1fc) this.missing.add("more than one texture matrix per vertex");
    }
    if (cp[0x60] >> 4) this.missing.add("more than two texture coordinates per vertex");
    if (this.points !== (kind === 7)) {
      this.points = !this.points;
      this.changed |= STATE;
    }
    if (this.changed) this.update();
    if (this.recoloured) this.addColours();

    const first = this.vertexCount;
    this.vertexCount += count;
    // All vertices use the same matrix, unless each brings the number of its own.
    const row = xf[0x1018] & 63;
    const matrix = parts & 1 ? 0 : this.slots[row] >= 0 ? this.slots[row] : this.addMatrix(row);
    this.decoder(format, size)(at, VERTICES + 4 * VERTEX_WORDS * first, count, matrix);

    // Triangles.
    if (this.indexCount + 3 * count > this.indices.length) {
      const bigger = new Uint32Array(this.indices.length * 2 + 3 * count);
      bigger.set(this.indices);
      this.indices = bigger;
    }
    const { indices } = this;
    let n = this.indexCount;
    const end = first + count;
    switch (kind) {
      case 0: case 1: // quadrangles
        for (let i = first; i + 3 < end; i += 4, n += 6) {
          indices[n] = indices[n + 3] = i;
          indices[n + 1] = i + 1;
          indices[n + 2] = indices[n + 4] = i + 2;
          indices[n + 5] = i + 3;
        }
        break;
      case 2:
        for (let i = first, whole = end - (count % 3); i < whole; i++) indices[n++] = i;
        break;
      case 3: // a strip: each vertex makes one with the two before. Every
        // second one would show its back, so two are exchanged.
        for (let i = first; i + 2 < end; i++, n += 3) {
          const odd = (i - first) & 1;
          indices[n] = i + odd;
          indices[n + 1] = i + 1 - odd;
          indices[n + 2] = i + 2;
        }
        break;
      case 4: // a fan: all with the first
        for (let i = first + 1; i + 1 < end; i++, n += 3) {
          indices[n] = first;
          indices[n + 1] = i;
          indices[n + 2] = i + 1;
        }
        break;
      case 7:
        for (let i = first; i < end; i++) indices[n++] = i;
    }
    this.records[this.current + R.count] += n - this.indexCount;
    this.indexCount = n;
  }

  /** The last decoder used for each of the 8 formats, and for which registers.
   *  Most of the time it still fits, and nothing has to be looked up. */
  private readonly recent = Array.from({ length: 8 }, () => ({ parts: -1, textures: 0, a: 0, b: 0, decode: null as ReturnType<Decoders["get"]> | null }));
  private decoder(format: number, size: number): ReturnType<Decoders["get"]> {
    const { cp } = this.parser;
    const r = this.recent[format];
    if (r.parts !== cp[0x50] || r.textures !== cp[0x60] || r.a !== cp[0x70 + format] || r.b !== cp[0x80 + format]) {
      [r.parts, r.textures, r.a, r.b] = [cp[0x50], cp[0x60], cp[0x70 + format], cp[0x80 + format]];
      r.decode = this.decoders.get(r, size);
    }
    return r.decode!;
  }
}

const floatBits = new Uint32Array(1);
const floatValue = new Float32Array(floatBits.buffer);
/** A float of which there are only the upper 20 bits. The others are 0. */
function shortFloat(v: number): number {
  floatBits[0] = (v & 0xfffff) << 12;
  return floatValue[0];
}
