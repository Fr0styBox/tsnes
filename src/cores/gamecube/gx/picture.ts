/**
 * From commands to a PICTURE: everything that is needed to draw one, in a few
 * big arrays, without any connection to the machine. It can be sent to
 * another worker, which only has to walk through it (web/gamecube/
 * renderer.ts).
 *
 * == Joining ==
 *
 * Games draw in many small pieces, each a strip of a few triangles. Telling
 * today's graphics chips about each costs more than drawing it. So as long as
 * nothing that matters has changed, new triangles are added to the ones
 * before. What matters is in a few groups, each with a flag in `changed`.
 *
 * What changes most are matrices: a figure is made of bones, and each bone
 * has its own. They shouldn't separate what could be joined, so all matrices
 * of a picture go into one long table, and each vertex says which one it
 * uses.
 *
 * == Blocks ==
 *
 * The numbers that a shader program needs besides vertices and textures:
 * three kinds of blocks, as they change at different times. A new one is
 * added only when something in it has changed.
 *
 *   transform   projection, viewport, matrices for texture coordinates
 *   lights      8 lights and the colours of the material
 *   pixels      constants of the colour stages, sizes of textures, fog
 */

import { type GameCubeMemory, RAM, RAM_MASK } from "../memory";
import { COLOUR, type Drawing, NUMBER, type Parser } from "./parser";
import { paletteSize, textureBytes } from "./texture";

// ---- what a picture consists of ------------------------------------------------------

/**
 * A vertex has 12 words:
 *
 *   0..2   position, floats, before any matrix
 *   3, 4   normal, three numbers of 16 bits; only its direction counts
 *   5, 6   two colours, red in the lowest byte
 *   7      its matrix in the table; for points (see below) also the corner
 *   8..11  two pairs of texture coordinates
 *
 * A point is drawn as a square: four vertices that are the same but for bits
 * 16 and 17 of word 7. Bit 18 says that it is one.
 */
export const VERTEX_WORDS = 12;
export const POINT = 1 << 18;

/** Floats per entry in the table of matrices: 3 rows of 4 for positions, and
 *  the same for normals. */
export const MATRIX_FLOATS = 24;

/** Blocks start at multiples of this. */
export const BLOCK = 256;

/** What to do, in RECORD words each. The first word is one of these. */
export const DRAW = 0;
export const COPY = 1;
export const SHOW = 2;
export const RECORD = 32;
/** Words of a DRAW. From TEXTURE on: which texture for each of the 8 maps, -1
 *  for none, and from SAMPLER on, how it repeats and if it is smoothed. */
export const R = {
  program: 1, first: 2, count: 3, transform: 4, lights: 5, pixels: 6,
  depth: 7, blend: 8, cull: 9, x: 10, y: 11, width: 12, height: 13, texture: 16, sampler: 24,
} as const;
/** Words of a COPY from the screen to a texture, and of SHOW, the end. */
export const C = {
  texture: 1, x: 2, y: 3, width: 4, height: 5, format: 6, half: 7, clear: 8, colour: 9, depthValue: 10, depth: 11, blend: 12,
} as const;

/** The settings that a shader program is made of (shader.ts). */
export interface ProgramKey {
  /** Colours to calculate, and how: colour 0, colour 1, alpha 0, alpha 1. */
  channels: number;
  control: number[];
  /** Per texture coordinate: how it's made, and the second step, or -1. */
  coordinates: number[];
  second: number[];
  /** Four words per stage: colour, alpha, inputs, constants. */
  stages: number[];
  swaps: number[];
  alphaTest: number;
  fog: number;
}

export interface TextureData {
  id: number;
  width: number;
  height: number;
  format: number;
  bytes: Uint8Array<ArrayBuffer>;
  palette: Uint16Array<ArrayBuffer> | null;
  paletteFormat: number;
}

export interface Picture {
  vertices: ArrayBuffer;
  vertexCount: number;
  indices: ArrayBuffer;
  indexCount: number;
  matrices: ArrayBuffer;
  matrixCount: number;
  blocks: ArrayBuffer;
  blockBytes: number;
  records: ArrayBuffer;
  recordCount: number;
  /** What is new, and what isn't needed any more. */
  programs: { id: number; key: ProgramKey }[];
  textures: TextureData[];
  gone: number[];
}

/** The big arrays, for using them again. */
export type Buffers = Pick<Picture, "vertices" | "indices" | "matrices" | "blocks" | "records">;
export const buffersOf = (p: Buffers): ArrayBuffer[] => [p.vertices, p.indices, p.matrices, p.blocks, p.records];

// ---- making one ----------------------------------------------------------------------

/** Groups of settings that have changed. */
const PROGRAM = 1;
const TRANSFORM = 2;
const LIGHTS = 4;
const PIXELS = 8;
const TEXTURES = 16;
const STATE = 32;
const ALL = 63;

/** What a write to each BP register changes. */
const BP_CHANGES = new Uint8Array(256);
const mark = (from: number, to: number, groups: number): void => void BP_CHANGES.fill(groups, from, to + 1);
mark(0x00, 0x00, PROGRAM | STATE | TRANSFORM); // how many of everything, culling
mark(0x20, 0x21, STATE); //                       the part of the screen to draw to
mark(0x22, 0x22, TRANSFORM); //                   size of points
mark(0x28, 0x2f, PROGRAM | TEXTURES | PIXELS); // inputs of the stages
mark(0x30, 0x3f, PIXELS); //                      sizes of textures
mark(0x40, 0x43, STATE); //                       depth, blending
mark(0x59, 0x59, STATE | TRANSFORM);
mark(0x65, 0x65, TEXTURES); //                    a palette was loaded
mark(0x80, 0xbb, TEXTURES | PIXELS);
mark(0xc0, 0xdf, PROGRAM); //                     what the stages do
mark(0xe0, 0xe7, PIXELS); //                      their constants
mark(0xee, 0xf2, PROGRAM | PIXELS); //            fog
mark(0xf3, 0xf3, PROGRAM | PIXELS); //            transparent or not
mark(0xf6, 0xfd, PROGRAM);

interface Known {
  id: number;
  hash: number;
  /** The picture in which it was last looked at. */
  picture: number;
}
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

  private readonly xff: Float32Array;
  private readonly i16: Int16Array;
  private changed = ALL;
  /** Number of this picture. */
  private n = 0;

  private f32!: Float32Array;
  private u32!: Uint32Array;
  private out16!: Int16Array;
  private vertexCount = 0;
  private indices!: Uint32Array;
  private indexCount = 0;
  private matrices!: Float32Array;
  private matrixCount = 0;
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

  /** Used arrays that came back. */
  readonly spare: Buffers[] = [];

  constructor(private readonly mem: GameCubeMemory, private readonly parser: Parser) {
    this.xff = new Float32Array(parser.xf.buffer);
    this.i16 = new Int16Array(mem.memory.buffer);
    this.begin();
  }

  private begin(): void {
    const b = this.spare.pop() ?? {
      vertices: new ArrayBuffer(100_000 * 4 * VERTEX_WORDS), indices: new ArrayBuffer(1 << 20),
      matrices: new ArrayBuffer(3000 * 4 * MATRIX_FLOATS), blocks: new ArrayBuffer(1 << 20), records: new ArrayBuffer(2000 * 4 * RECORD),
    };
    this.setVertices(b.vertices);
    this.indices = new Uint32Array(b.indices);
    this.matrices = new Float32Array(b.matrices);
    this.setBlocks(b.blocks);
    this.records = new Int32Array(b.records);
    this.vertexCount = this.indexCount = this.matrixCount = this.blockBytes = this.recordCount = 0;
    [this.programs, this.textures, this.gone] = [[], [], []];
    this.slots.fill(-1);
    this.changed = ALL;
    this.current = -1;
    this.n++;
  }
  private setVertices(b: ArrayBuffer): void {
    this.f32 = new Float32Array(b);
    this.u32 = new Uint32Array(b);
    this.out16 = new Int16Array(b);
  }
  private setBlocks(b: ArrayBuffer): void {
    this.blocks = new Float32Array(b);
    this.blockBits = new Int32Array(b);
  }

  // ---- what changes ------------------------------------------------------------------

  cp(_reg: number): void {}

  xf(from: number, count: number): void {
    const end = from + count;
    if (from < 0x100) {
      // Matrices for positions and textures. One is 3 rows of 4, and may
      // start at any row.
      for (let row = Math.max((from >> 2) - 2, 0); row < Math.min((end + 3) >> 2, 64); row++) this.slots[row] = -1;
      for (let row = from >> 2; row < Math.min((end + 3) >> 2, 64); row++) if (this.rows[row]) this.changed |= TRANSFORM;
    } else if (from < 0x500) {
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
  private rowsMoved(i: number): boolean { // the lowest 6 bits of the first are for positions
    return ((this.rowsSeen[i] ^ this.parser.xf[0x1018 + i]) & (i ? 0xffffff : 0x3fffffc0)) !== 0;
  }

  bp(reg: number, before: number): void {
    const v = this.parser.bp[reg];
    if (reg === 0x52) this.copy(v);
    else if (reg === 0x65) this.loadPalette(v);
    else if (reg >= 0xe0 && reg < 0xe8) this.constant(reg - 0xe0, v);
    else if (v !== before) this.changed |= BP_CHANGES[reg];
  }

  /** Constants of the colour stages. The same registers set two kinds: 11
   *  bits with sign to start from, and 8 bits that never change. */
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
    this.changed |= PIXELS;
  }

  // ---- a new DRAW --------------------------------------------------------------------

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
    if (changed & TRANSFORM) r[at + R.transform] = this.transformBlock();
    if (changed & LIGHTS) r[at + R.lights] = this.lightBlock();
    if (changed & (TEXTURES | PROGRAM)) this.findTextures(r, at);
    if (changed & (PIXELS | TEXTURES)) r[at + R.pixels] = this.pixelBlock();
    if (changed & STATE) {
      r[at + R.depth] = bp[0x40];
      r[at + R.blend] = bp[0x41];
      r[at + R.cull] = (bp[0] >> 14) & 3;
      // Coordinates on the screen have 342 added, so that they are never
      // negative. Register 59 says how much, in halves.
      const [left, top] = [2 * (bp[0x59] & 0x3ff), 2 * ((bp[0x59] >> 10) & 0x3ff)];
      const [x, y] = [((bp[0x20] >> 12) & 0x7ff) - left, (bp[0x20] & 0x7ff) - top];
      r[at + R.x] = x;
      r[at + R.y] = y;
      r[at + R.width] = ((bp[0x21] >> 12) & 0x7ff) - left - x + 1;
      r[at + R.height] = (bp[0x21] & 0x7ff) - top - y + 1;
    }
    this.current = at;
    this.changed = 0;
  }
  /** Words of the last DRAW before something else came in between. */
  private readonly kept = new Int32Array(RECORD - 1);
  private interrupt(): void {
    if (this.current >= 0) this.kept.set(this.records.subarray(this.current + 1, this.current + RECORD));
    this.current = -1;
    this.changed |= STATE; // so that there is a new one
  }

  private readonly known = new Map<string, number>();
  private program(): number {
    const { bp, xf } = this.parser;
    const stages = ((bp[0] >> 10) & 15) + 1;
    const channels = Math.min(xf[0x1009], 2);
    const coordinates = bp[0] & 15;
    const key: ProgramKey = {
      channels,
      control: [0, 1, 2, 3].map((i) => ((i & 1) < channels ? xf[0x100e + i] & 0x7fff : 0)),
      coordinates: Array.from({ length: coordinates }, (_, i) => xf[0x1040 + i] & 0x3ffff),
      second: Array.from({ length: coordinates }, (_, i) => (xf[0x1012] & 1 ? (xf[0x1050 + i] >> 8) & 1 : -1)),
      stages: [],
      swaps: Array.from({ length: 8 }, (_, i) => bp[0xf6 + i] & 15),
      alphaTest: bp[0xf3] >> 16,
      fog: (bp[0xf1] >> 20) & 15,
    };
    if (!(key.fog >> 1)) key.fog = 0;
    for (let i = 0; i < stages; i++) {
      const constants = bp[0xf6 + (i >> 1)] >> (i & 1 ? 14 : 4);
      key.stages.push(bp[0xc0 + 2 * i], bp[0xc1 + 2 * i], (bp[0x28 + (i >> 1)] >> (i & 1 ? 12 : 0)) & 0x3ff, constants & 0x3ff);
    }
    if ((bp[0] >> 16) & 7) this.missing.add("indirect textures");
    if ((bp[0xf5] >> 2) & 3) this.missing.add("depth from textures");
    if (bp[0x42] & 0x100) this.missing.add("constant alpha");
    if (bp[0x41] & 2 && ((bp[0x41] >> 12) & 15) !== 3) this.missing.add(`logic operation ${(bp[0x41] >> 12) & 15}`);
    const text = Object.values(key).join("|");
    let id = this.known.get(text);
    if (id === undefined) {
      this.known.set(text, (id = this.known.size));
      this.programs.push({ id, key });
    }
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
    return at;
  }

  /** Rows of matrix memory that hold matrices for texture coordinates. */
  private readonly rows = new Uint8Array(64);
  /** If a vertex brings the number of its first texture matrix, this is it. */
  private ownRow = -1;

  private transformBlock(): number {
    const { xf, bp } = this.parser;
    const { xff } = this;
    const count = Math.max(bp[0] & 15, 1);
    const byte = this.newBlock(64 + 96 * count);
    const f = this.blocks;
    let at = byte >> 2;
    f.set(xff.subarray(0x1020, 0x1026), at);
    f[at + 6] = xf[0x1026] & 1;
    f[at + 7] = ((bp[0x22] >> 8) & 255) / 12; // half of a point's size; the unit is a 6th of a pixel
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
      let row = i < 4 ? (xf[0x1018] >> (6 * i + 6)) & 63 : (xf[0x1019] >> (6 * (i - 4))) & 63;
      if (i === 0 && this.ownRow >= 0) row = this.ownRow;
      for (let k = row; k < Math.min(row + 3, 64); k++) this.rows[k] = 1;
      f.set(xff.subarray(4 * row, Math.min(4 * row + 12, 256)), at);
      const second = xf[0x1050 + i] & 63;
      f.set(xff.subarray(0x500 + 4 * second, Math.min(0x500 + 4 * second + 12, 0x600)), at + 12);
    }
    return byte;
  }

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
        at += 4;
      }
    }
    return byte;
  }

  private pixelBlock(): number {
    const { bp } = this.parser;
    const byte = this.newBlock(240);
    const at = byte >> 2;
    const [f, bits] = [this.blocks, this.blockBits];
    bits.set(this.start, at);
    bits.set(this.constants, at + 16);
    bits[at + 32] = bp[0xf3] & 255;
    bits[at + 33] = (bp[0xf3] >> 8) & 255;
    // Texture coordinates count in texels of a size of their own, which is
    // usually, but not always, that of the texture.
    const stages = ((bp[0] >> 10) & 15) + 1;
    for (let i = 0; i < stages; i++) {
      const order = bp[0x28 + (i >> 1)] >> (i & 1 ? 12 : 0);
      if (!(order & 64)) continue;
      const map = order & 7;
      const size = bp[(map < 4 ? 0x88 : 0xa4) + map];
      const coordinate = 0x30 + 2 * ((order >> 3) & 7);
      f[at + 36 + 2 * map] = ((bp[coordinate] & 0xffff) + 1) / ((size & 0x3ff) + 1);
      f[at + 37 + 2 * map] = ((bp[coordinate + 1] & 0xffff) + 1) / (((size >> 10) & 0x3ff) + 1);
    }
    const fog = bp[0xf2];
    f[at + 52] = ((fog >> 16) & 255) / 255;
    f[at + 53] = ((fog >> 8) & 255) / 255;
    f[at + 54] = (fog & 255) / 255;
    // Floats of 20 bits: sign, 8 for the exponent, 11.
    f[at + 56] = shortFloat(bp[0xee]);
    f[at + 57] = bp[0xef] / 0xffffff;
    f[at + 58] = shortFloat(bp[0xf1]);
    f[at + 59] = 2 ** -(bp[0xf0] & 31);
    return byte;
  }

  // ---- textures ----------------------------------------------------------------------

  /** Palettes are loaded into the graphics chip's own memory first. */
  private readonly paletteMemory = new Uint16Array(0x40000);
  private readonly paletteHashes = new Int32Array(0x400);
  private readonly found = new Map<string, Known>();
  /** By address: pictures that the graphics chip put there itself. */
  private readonly copies = new Map<number, Copied>();
  private nextId = 0;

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

  private findTextures(r: Int32Array, at: number): void {
    const { bp } = this.parser;
    r.fill(-1, at + R.texture, at + R.texture + 8);
    const stages = ((bp[0] >> 10) & 15) + 1;
    for (let i = 0; i < stages; i++) {
      const order = bp[0x28 + (i >> 1)] >> (i & 1 ? 12 : 0);
      if (!(order & 64)) continue;
      const map = order & 7;
      if (r[at + R.texture + map] >= 0) continue;
      const base = (map < 4 ? 0x80 : 0x9c) + map;
      r[at + R.texture + map] = this.texture(bp[base + 8], bp[base + 0x14], bp[base + 0x18]);
      r[at + R.sampler + map] = bp[base] & 0xff;
    }
  }

  private texture(size: number, where: number, palette: number): number {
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
    const name = colours ? `${size},${where},${palette},${this.paletteHashes[start]}` : `${size},${where}`;
    const known = this.found.get(name);
    if (known?.picture === this.n) return known.id;
    const bytes = textureBytes(format, width, height);
    const hash = this.hash(at, bytes);
    if (known) {
      known.picture = this.n;
      if (known.hash === hash) return known.id;
      this.gone.push(known.id);
    }
    const id = this.nextId++;
    this.found.set(name, { id, hash, picture: this.n });
    this.textures.push({
      id, width, height, format, bytes: this.mem.load(at, bytes) as Uint8Array<ArrayBuffer>,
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
   * We don't write textures to RAM, but remember that the graphics chip has
   * them. A game that looks at them with the processor would be disappointed.
   */
  private copy(v: number): void {
    const { bp } = this.parser;
    const show = (v & 0x4000) !== 0;
    this.interrupt();
    const [width, height] = [(bp[0x4a] & 0x3ff) + 1, ((bp[0x4a] >> 10) & 0x3ff) + 1];
    let id = -1;
    // Formats are like those of textures, but with more ways to choose which
    // colour goes in. Bit 15: brightness instead of red.
    const format = ((v >> 4) & 7) | (v & 8) | ((v >> 11) & 16);
    if (!show) {
      const at = (bp[0x4b] << 5) & RAM_MASK;
      const half = (v >> 9) & 1;
      const [w, h] = [width >> half, height >> half];
      const plain = format & 15;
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

  private finish(): void {
    if (this.n % 64 === 0) this.sweep();
    this.onPicture({
      vertices: this.f32.buffer as ArrayBuffer, vertexCount: this.vertexCount,
      indices: this.indices.buffer as ArrayBuffer, indexCount: this.indexCount,
      matrices: this.matrices.buffer as ArrayBuffer, matrixCount: this.matrixCount,
      blocks: this.blocks.buffer as ArrayBuffer, blockBytes: this.blockBytes,
      records: this.records.buffer as ArrayBuffer, recordCount: this.recordCount,
      programs: this.programs, textures: this.textures, gone: this.gone,
    });
    this.begin();
  }

  // ---- vertices ----------------------------------------------------------------------

  /** For each row of matrix memory: where the matrix that starts there is in
   *  the picture's table, or -1. */
  private readonly slots = new Int32Array(64);

  private matrix(row: number): number {
    const slot = this.slots[row];
    if (slot >= 0) return slot;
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
    return (this.slots[row] = n);
  }

  primitive(kind: number, format: number, count: number, b: Uint8Array, view: DataView, at: number, size: number): void {
    if (kind === 5 || kind === 6) {
      this.missing.add("lines");
      return;
    }
    const { cp } = this.parser;
    // A texture matrix per vertex. Only the first vertex is asked.
    if (cp[0x50] & 0x1fe || this.ownRow >= 0) {
      const row = cp[0x50] & 2 ? b[at + (cp[0x50] & 1)] & 63 : -1;
      if (row !== this.ownRow) this.changed |= TRANSFORM;
      this.ownRow = row;
      if (cp[0x50] & 0x1fc) this.missing.add("more than one texture matrix per vertex");
    }
    if (this.changed) this.update();

    const first = this.vertexCount;
    const step = kind === 7 ? 4 : 1; // points become squares
    this.vertexCount += count * step;
    if (this.vertexCount * VERTEX_WORDS > this.f32.length) {
      const bigger = new Float32Array(Math.max(this.f32.length * 2, this.vertexCount * VERTEX_WORDS));
      bigger.set(this.f32);
      this.setVertices(bigger.buffer);
    }
    this.decode(format, count, b, view, at, size, first * VERTEX_WORDS, step * VERTEX_WORDS);
    if (kind === 7) {
      for (let i = first; i < this.vertexCount; i += 4) {
        const w = i * VERTEX_WORDS;
        for (let k = 1; k < 4; k++) this.u32.copyWithin(w + k * VERTEX_WORDS, w, w + VERTEX_WORDS);
        for (let k = 0; k < 4; k++) this.u32[w + k * VERTEX_WORDS + 7] |= POINT | (k << 16);
      }
    }

    // Triangles.
    const most = 3 * count * (kind === 7 ? 2 : 1);
    if (this.indexCount + most > this.indices.length) {
      const bigger = new Uint32Array(this.indices.length * 2 + most);
      bigger.set(this.indices);
      this.indices = bigger;
    }
    const { indices } = this;
    let n = this.indexCount;
    const end = first + count * step;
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
        for (let i = first; i + 2 < end; i++) indices[n++] = i;
        while ((n - this.indexCount) % 3) indices[n++] = end - 1;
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
      case 7: // corners 0 1 / 2 3
        for (let i = first; i < end; i += 4, n += 6) {
          indices[n] = i;
          indices[n + 1] = indices[n + 3] = i + 1;
          indices[n + 2] = indices[n + 5] = i + 2;
          indices[n + 4] = i + 3;
        }
    }
    this.records[this.current + R.count] += n - this.indexCount;
    this.indexCount = n;
  }

  /** Take `count` vertices apart, one part at a time for all of them. */
  private decode(format: number, count: number, b: Uint8Array, view: DataView, at: number, size: number, to: number, step: number): void {
    const { cp, xf } = this.parser;
    const { u32, out16, mem } = this;
    const [parts, textures] = [cp[0x50], cp[0x60]];
    const [va, vb] = [cp[0x70 + format], cp[0x80 + format]];
    let o = at;

    if (parts & 1) {
      for (let i = 0; i < count; i++) u32[to + i * step + 7] = this.matrix(b[o + i * size] & 63);
      o++;
    } else {
      const m = this.matrix(xf[0x1018] & 63);
      for (let i = 0; i < count; i++) u32[to + i * step + 7] = m;
    }
    for (let i = 1; i < 9; i++) o += (parts >> i) & 1;

    // Position.
    let kind = (parts >> 9) & 3;
    let type = (va >> 1) & 7;
    let numbers = va & 1 ? 3 : 2;
    this.numbers(kind, 0xa0, type, (va >> 4) & 31, numbers, 3, count, b, view, o, size, to, step);
    o += kind === 1 ? numbers * NUMBER[type] : kind ? kind - 1 : 0;

    // Normal: only a direction, so its scale doesn't matter.
    kind = (parts >> 11) & 3;
    type = (va >> 10) & 7;
    const three = (va >> 9) & 1; // with two tangents, which aren't used
    if (kind) {
      const bytes = NUMBER[type];
      for (let i = 0; i < count; i++) {
        const p = this.pointer(kind, 0xa1, b, o + i * size);
        const w = 2 * (to + i * step + 3);
        for (let k = 0; k < 3; k++) {
          const q = p + k * bytes;
          let v: number;
          if (type === 1) v = (kind === 1 ? view.getInt8(q) : (mem.u8[q ^ 3] << 24) >> 24) * 256;
          else if (type === 3) v = kind === 1 ? view.getInt16(q) : this.i16[(q ^ 2) >> 1];
          else v = (kind === 1 ? view.getFloat32(q) : mem.f32[q >> 2]) * 16383;
          out16[w + k] = v;
        }
      }
      o += kind === 1 ? (three ? 9 : 3) * bytes : (kind - 1) * (three && va >>> 31 ? 3 : 1);
    } else for (let i = 0; i < count; i++) u32[to + i * step + 3] = u32[to + i * step + 4] = 0;

    // Colours. White if there are none.
    for (let c = 0; c < 2; c++) {
      kind = (parts >> (13 + 2 * c)) & 3;
      type = (va >> (14 + 4 * c)) & 7;
      if (kind) for (let i = 0; i < count; i++) u32[to + i * step + 5 + c] = this.colour(kind, type, this.pointer(kind, 0xa2 + c, b, o + i * size), b);
      else for (let i = 0; i < count; i++) u32[to + i * step + 5 + c] = 0xffffffff;
      o += kind === 1 ? COLOUR[type] : kind ? kind - 1 : 0;
    }

    // Texture coordinates.
    for (let t = 0; t < 2; t++) {
      kind = (textures >> (2 * t)) & 3;
      const f = t ? vb : va >>> 21;
      type = (f >> 1) & 7;
      numbers = f & 1 ? 2 : 1;
      this.numbers(kind, 0xa4 + t, type, (f >> 4) & 31, numbers, 2, count, b, view, o, size, to + 8 + 2 * t, step);
      o += kind === 1 ? numbers * NUMBER[type] : kind ? kind - 1 : 0;
    }
    if (textures >> 4) this.missing.add("more than two texture coordinates per vertex");
  }

  /** Where a part of a vertex is: in the commands, or in RAM, where the array
   *  is that CP register `array` points to. */
  private pointer(kind: number, array: number, b: Uint8Array, at: number): number {
    if (kind === 1) return at;
    const index = kind === 2 ? b[at] : (b[at] << 8) | b[at + 1];
    const { cp } = this.parser;
    return RAM + ((cp[array] + index * (cp[array + 16] & 0xff)) & RAM_MASK);
  }

  /** Read `have` numbers per vertex, write them as floats, and zeros up to
   *  `want`. Whole numbers have `shift` bits behind the point. */
  private numbers(
    kind: number, array: number, type: number, shift: number, have: number, want: number,
    count: number, b: Uint8Array, view: DataView, at: number, size: number, to: number, step: number,
  ): void {
    const { f32, i16 } = this;
    const { mem } = this;
    if (!kind) {
      for (let i = 0; i < count; i++) for (let k = 0; k < want; k++) f32[to + i * step + k] = 0;
      return;
    }
    const scale = type < 4 ? 2 ** -shift : 1;
    const bytes = NUMBER[type];
    for (let i = 0; i < count; i++) {
      let p = this.pointer(kind, array, b, at + i * size);
      const w = to + i * step;
      for (let k = 0; k < have; k++, p += bytes) {
        let v: number;
        if (kind === 1) {
          v = type === 3 ? view.getInt16(p) : type >= 4 ? view.getFloat32(p) : type === 2 ? view.getUint16(p) : type === 1 ? view.getInt8(p) : b[p];
        } else {
          v = type === 3 ? i16[(p ^ 2) >> 1] : type >= 4 ? mem.f32[p >> 2] : type === 2 ? mem.u16[(p ^ 2) >> 1] :
            type === 1 ? (mem.u8[p ^ 3] << 24) >> 24 : mem.u8[p ^ 3];
        }
        f32[w + k] = v * scale;
      }
      for (let k = have; k < want; k++) f32[w + k] = 0;
    }
  }

  private colour(kind: number, type: number, p: number, b: Uint8Array): number {
    const { u8 } = this.mem;
    const byte = (i: number): number => (kind === 1 ? b[p + i] : u8[(p + i) ^ 3]);
    const pack = (r: number, g: number, blue: number, a: number): number => r | (g << 8) | (blue << 16) | (a << 24);
    switch (type) {
      case 0: {
        const v = (byte(0) << 8) | byte(1);
        return pack(((v >> 11) * 527 + 23) >> 6, (((v >> 5) & 63) * 259 + 33) >> 6, ((v & 31) * 527 + 23) >> 6, 255);
      }
      case 1: case 2: return pack(byte(0), byte(1), byte(2), 255);
      case 3: return pack((byte(0) >> 4) * 17, (byte(0) & 15) * 17, (byte(1) >> 4) * 17, (byte(1) & 15) * 17);
      case 4: {
        const v = (byte(0) << 16) | (byte(1) << 8) | byte(2);
        const six = (shift: number): number => (((v >> shift) & 63) * 259 + 33) >> 6;
        return pack(six(18), six(12), six(6), six(0));
      }
      default: return pack(byte(0), byte(1), byte(2), byte(3));
    }
  }
}

const floatBits = new Uint32Array(1);
const floatValue = new Float32Array(floatBits.buffer);
function shortFloat(v: number): number {
  floatBits[0] = (v & 0xfffff) << 12;
  return floatValue[0];
}
