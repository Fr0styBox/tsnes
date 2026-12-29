/**
 * What a picture consists of: picture.ts makes it, and web/gamecube/renderer.ts
 * draws it. In between, it may be sent to another thread. So it's nothing but numbers
 * in a few big arrays, and this file says which number means what.
 */

import { VERTEX_WORDS } from "./vertices";

/** Floats per entry in the table of matrices: 3 rows of 4 for positions, and
 *  the same for normals, where the fourth of each row isn't used. */
export const MATRIX_FLOATS = 24;

/** Words per entry in the table of colours: four registers to start from, with
 *  4 words each, and then the four constants, with 8 bits for each part. */
export const COLOUR_WORDS = 20;

/** Blocks start at multiples of this, in bytes. No graphics chip asks for more
 *  in WebGL, and many ask for exactly this. */
export const BLOCK = 256;
/** Bytes of the block "Pixels", and with what indirect textures need. */
export const PIXELS_BYTES = 128;
export const PIXELS_BYTES_INDIRECT = 288;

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
 *   depth, blend               the registers 40 and 41, see BP_CHANGES in picture.ts
 *   cull                       leave out triangles that show us their back (1),
 *                              their front (2), or both (3)
 *   x, y, width, height        nothing is drawn outside of this ("scissor")
 *   points                     1 if it's points, 0 for triangles
 *   alpha                      write this alpha to the screen, plus 1, instead of
 *                              the pixel's own; 0: no, its own
 *   texture                    8 words: which texture for each of the 8 maps, or
 *                              -1 for none
 *   sampler                    8 words: how to read it. The lowest 8 bits are
 *                              those of the register (see findTextures() there), then
 *                              the lowest and highest level to use, in 16ths
 */
export const R = {
  program: 1, first: 2, count: 3, transform: 4, lights: 5, pixels: 6,
  depth: 7, blend: 8, cull: 9, x: 10, y: 11, width: 12, height: 13, points: 14, alpha: 15, texture: 16, sampler: 24,
} as const;
/** Words of a COPY from the screen to a texture, and of SHOW, the end. For
 *  `format`, see copy() in picture.ts. `half`: make it half as wide and high.
 *  `clear`: clear this part of the screen afterwards, to `colour` and
 *  `depthValue`; and `depth` and `blend` are registers 40 and 41 again, because
 *  their bits "write depth" and "write colour" count for clearing, too. */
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
