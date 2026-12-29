/**
 * Taking vertices apart: from the many formats that the GameCube has for them
 * to a single one (VERTEX_WORDS), which web/gamecube/renderer.ts gives to WebGL.
 * picture.ts calls this for each command that draws.
 *
 * A game chooses for each part of a vertex, position, normal, colours and
 * texture coordinates, how it's written: directly, or as a number of 8 or 16
 * bits that says where in an array in RAM it is; as floats, or as whole
 * numbers with so many bits behind the point. Both save memory. A corner of a
 * model belongs to several triangles, and with an index, its position is there
 * only once. The registers for all this are at vertexSize() in parser.ts.
 *
 * == Generated code ==
 *
 * There are too many combinations to write a loop for each, and one loop for
 * all would ask the same questions again for each of 70,000 vertices per
 * picture. So the loop is generated when a combination appears for the first
 * time, in WebAssembly, with all questions already answered: the N64's
 * drawing processor does the same with pixels (n64/rdp). decodeSlowly() is
 * the version in TypeScript that says what the result has to be. Tests let
 * both do the same. docs/WEBASSEMBLY.md explains how such code is written.
 */

import { buildModule, I32, type ImportedFunc, Mem, Op, Simd } from "../../n64/jit/wasm";
import { Code } from "../jit/ops";
import { type GameCubeMemory, GRAPHICS, RAM, RAM_MASK } from "../memory";
import { COLOUR, NUMBER } from "./parser";

/**
 * A vertex has 12 words:
 *
 *   0..2   position, floats, before any matrix
 *   3, 4   normal, three numbers of 16 bits with 14 behind the point
 *   5, 6   two colours, red in the lowest byte; white if there is none
 *   7      number of its matrix (lower 16 bits) and of its colours (upper 16)
 *          in the picture's tables
 *   8..11  two pairs of texture coordinates
 *
 * Matrices and light aren't applied here. The graphics chip does that, in the
 * vertex program (shader.ts).
 */
export const VERTEX_WORDS = 12;
const VERTEX_BYTES = 4 * VERTEX_WORDS;

// Where things are in the part of memory that is ours (GRAPHICS in memory.ts).
// Generated code can only reach what is in that one block of memory.

/** For each row of matrix memory: where the matrix that starts there is in
 *  the picture's table, or -1 if it isn't yet. 64 words. The upper halves
 *  are numbers of colours: see `slots` in picture.ts. */
export const SLOTS = GRAPHICS;
/** Arrays of vertex parts: address (from the start of RAM) and distance of
 *  the entries. Position, normal, two colours, two texture coordinates. */
export const ARRAYS = GRAPHICS + 0x100;
/** Commands from the ring buffer that still have to be executed, and the
 *  current display list, see feed() and list() in parser.ts. In the GameCube's
 *  byte order, unlike RAM. */
export const COMMANDS = GRAPHICS + 0x1000;
export const COMMANDS_SIZE = 0x80000;
export const LIST = COMMANDS + COMMANDS_SIZE;
/** The vertices of the picture, in our format. */
export const VERTICES = LIST + COMMANDS_SIZE;
export const MOST_VERTICES = 200_000;

/** What the format of a vertex depends on: CP registers 50, 60, 70 + n and
 *  80 + n. */
export interface VertexFormat {
  parts: number;
  textures: number;
  a: number;
  b: number;
}

/** One part of a vertex: how to read it. */
interface Part {
  /** 1: it's here; 2, 3: a number with 1 or 2 bytes is here. */
  kind: number;
  /** Kind of numbers (NUMBER in parser.ts; for colours COLOUR), and how many
   *  bits are behind the point. */
  type: number;
  shift: number;
  /** How many numbers. */
  count: number;
  /** Where in the vertex, in bytes. */
  at: number;
}

/** Where everything is in a vertex of this format, from its registers: the parts
 *  follow each other without gaps, in a fixed order. Those that aren't there
 *  have kind 0. The same walk as Parser.vertexSize(), but it remembers. */
function layout({ parts, textures, a, b }: VertexFormat): { position: Part; normal: Part; colours: Part[]; coordinates: Part[] } {
  let at = 0;
  for (let i = 0; i < 9; i++) at += (parts >> i) & 1; // numbers of matrices come first
  const part = (kind: number, type: number, shift: number, count: number, bytes: number, indices = 1): Part => {
    const p = { kind, type, shift, count, at };
    at += kind === 1 ? bytes : kind ? (kind - 1) * indices : 0;
    return p;
  };
  const numbers = (kind: number, type: number, shift: number, count: number): Part => part(kind, type, shift, count, count * NUMBER[type]);
  const position = numbers((parts >> 9) & 3, (a >> 1) & 7, (a >> 4) & 31, a & 1 ? 3 : 2);
  const three = (a >> 9) & 1; // with two tangents, which aren't used
  const type = (a >> 10) & 7;
  const normal = part((parts >> 11) & 3, type, 0, 3, (three ? 9 : 3) * NUMBER[type], three && a >>> 31 ? 3 : 1);
  const colours = [0, 1].map((i) => {
    const kind = (a >> (14 + 4 * i)) & 7;
    return part((parts >> (13 + 2 * i)) & 3, kind, 0, 1, COLOUR[kind]);
  });
  const coordinates = [a >>> 21, b].map((f, i) => numbers((textures >> (2 * i)) & 3, (f >> 1) & 7, (f >> 4) & 31, f & 1 ? 2 : 1));
  return { position, normal, colours, coordinates };
}

/** `count` vertices of `size` bytes at `from`, both in the memory's own
 *  addresses. `matrix`: number of the matrix for those that don't say;
 *  `find`: get the number of the matrix at a row of matrix memory. */
export function decodeSlowly(
  mem: GameCubeMemory, format: VertexFormat, from: number, to: number, count: number, size: number, matrix: number,
  find: (row: number) => number,
): void {
  const { position, normal, colours, coordinates } = layout(format);
  const { u8, u32, f32 } = mem;
  const view = new DataView(mem.memory.buffer);
  const out16 = new Int16Array(mem.memory.buffer);
  for (let i = 0; i < count; i++, from += size, to += VERTEX_BYTES) {
    /** Byte number `n` of a part, wherever it is. */
    const byte = (p: Part, array: number, n: number): number => {
      const at = from + p.at;
      if (p.kind === 1) return u8[at + n];
      const index = p.kind === 2 ? u8[at] : view.getUint16(at);
      // In RAM, a byte is at its address ^ 3 (see memory.ts).
      const [base, step] = [u32[(ARRAYS >> 2) + 2 * array], u32[(ARRAYS >> 2) + 2 * array + 1]];
      return u8[(RAM + ((base + index * step) & RAM_MASK) + n) ^ 3];
    };
    /** Number `n` of a part, before the point is moved. 0 if it isn't there. */
    const number = (p: Part, array: number, n: number): number => {
      if (!p.kind || n >= p.count) return 0;
      const bytes = NUMBER[p.type];
      let v = 0;
      for (let k = 0; k < bytes; k++) v = (v << 8) | byte(p, array, n * bytes + k);
      switch (p.type) {
        case 0: case 2: return v;
        case 1: return (v << 24) >> 24;
        case 3: return (v << 16) >> 16;
      }
      return new Float32Array(new Int32Array([v]).buffer)[0];
    };
    const w = to >> 2;
    for (let k = 0; k < 3; k++) f32[w + k] = number(position, 0, k) * (position.type < 4 ? 2 ** -position.shift : 1);
    // Normals have no setting for the point: s8 has 6 bits behind it, s16 14. All
    // become the latter. The fourth is always 0; it fills up the word.
    for (let k = 0; k < 4; k++) {
      const v = number(normal, 1, k);
      out16[2 * w + 6 + k] = normal.type === 1 ? v * 256 : normal.type === 3 ? v : normal.type >= 4 ? whole(Math.fround(v * 16383)) : 0;
    }
    colours.forEach((p, k) => {
      let v = 0;
      if (p.kind) for (let n = 0; n < COLOUR[p.type]; n++) v = (v << 8) | byte(p, 2 + k, n);
      u32[w + 5 + k] = p.kind ? colour(p.type, v) : 0xffffffff;
    });
    const row = format.parts & 1 ? u8[from] & 63 : -1;
    u32[w + 7] = row < 0 ? matrix : mem.i32[(SLOTS >> 2) + row] < 0 ? find(row) : mem.i32[(SLOTS >> 2) + row];
    coordinates.forEach((p, k) => {
      for (let n = 0; n < 2; n++) f32[w + 8 + 2 * k + n] = number(p, 4 + k, n) * (p.type < 4 ? 2 ** -p.shift : 1);
    });
  }
}

/** As WebAssembly does it: what is too large becomes the largest there is. */
const whole = (v: number): number => (v >= 2 ** 31 ? 0x7fffffff : v < -(2 ** 31) ? -(2 ** 31) : Math.trunc(v) || 0);

/** From one of the formats for colours to 8 bits each, red lowest. */
function colour(type: number, v: number): number {
  const four = (shift: number): number => ((v >> shift) & 15) * 17;
  const five = (shift: number): number => { const x = (v >> shift) & 31; return (x << 3) | (x >> 2); };
  const six = (shift: number): number => { const x = (v >> shift) & 63; return (x << 2) | (x >> 4); };
  const pack = (r: number, g: number, b: number, a: number): number => (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
  switch (type) {
    case 0: return pack(five(11), six(5), five(0), 255);
    case 1: return pack((v >> 16) & 255, (v >> 8) & 255, v & 255, 255);
    case 2: return pack(v >>> 24, (v >> 16) & 255, (v >> 8) & 255, 255);
    case 3: return pack(four(12), four(8), four(4), four(0));
    case 4: return pack(six(18), six(12), six(6), six(0));
    default: return pack(v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255);
  }
}

/** (from, to, count, matrix), like the parameters of decodeSlowly(). */
export type Decoder = (from: number, to: number, count: number, matrix: number) => void;

// Numbers of these parameters, which are the first local variables.
const FROM = 0;
const TO = 1;
const COUNT = 2;
const MATRIX = 3;

/**
 * The loop for one format. It has the same steps as decodeSlowly(), in the same
 * order, but every `if` about the format is one in TypeScript, here: it decides
 * which instructions are written, and isn't in the result.
 *
 * WebAssembly is a stack machine: `f.get(a).get(b).op(Op.i32_add)` puts a and b
 * on the stack, and the addition replaces them by the sum. A store takes the
 * address first and then the value, which is why so many lines begin with
 * f.get(TO), long before the value is there.
 */
function compile(format: VertexFormat, size: number): Code {
  const { position, normal, colours, coordinates } = layout(format);
  const f = new Code([I32, I32, I32, I32], []);
  const x = f.local(I32); // for something in between
  const p = f.local(I32); // where in RAM the current part is

  // Addresses of arrays stay the same for the whole loop: get them once.
  const arrays = new Map<number, { base: number; step: number }>();
  [position, normal, ...colours, ...coordinates].forEach((part, i) => {
    if (part.kind < 2) return;
    const array = { base: f.local(I32), step: f.local(I32) };
    f.i32(0).mem(Mem.i32_load, ARRAYS + 8 * i).set(array.base);
    f.i32(0).mem(Mem.i32_load, ARRAYS + 8 * i + 4).set(array.step);
    arrays.set(i, array);
  });

  /** 16 bits at FROM + at. There, the high byte is first: exchange them. (The
   *  0 beside the instruction says that the address may be an odd one.) */
  const half = (at: number): void => {
    f.get(FROM).mem([Mem.i32_load16_u[0], 0], at).tee(x).i32(8).op(Op.i32_shl).i32(0xff00).op(Op.i32_and);
    f.get(x).i32(8).op(Op.i32_shr_u).op(Op.i32_or);
  };
  /** All four bytes the other way around: turn by 8 for two of them, and by
   *  24 for the others. */
  const word = (at: number): void => {
    f.get(FROM).mem([Mem.i32_load[0], 0], at).tee(x).i32(8).op(Op.i32_rotl).i32(0x00ff00ff).op(Op.i32_and);
    f.get(x).i32(24).op(Op.i32_rotl).i32(0xff00ff00).op(Op.i32_and).op(Op.i32_or);
  };
  /** Set `p` to where the part is in RAM. */
  const find = (part: Part, i: number): void => {
    const { base, step } = arrays.get(i)!;
    if (part.kind === 2) f.get(FROM).mem(Mem.i32_load8_u, part.at);
    else half(part.at);
    f.get(step).op(Op.i32_mul).get(base).op(Op.i32_add).i32(RAM_MASK).op(Op.i32_and).set(p);
  };
  /** Push number `n` of a part: bits of a float, or a whole number. RAM is in
   *  the order of this computer, word by word, see memory.ts: a byte is at
   *  its address ^ 3, a half at ^ 2. */
  const push = (part: Part, n: number): void => {
    const bytes = NUMBER[part.type];
    const at = part.at + n * bytes;
    const ram = (flip: number): void => {
      f.get(p);
      if (n) f.i32(n * bytes).op(Op.i32_add);
      if (flip) f.i32(flip).op(Op.i32_xor);
    };
    const direct = part.kind === 1;
    if (part.type >= 4) {
      if (direct) word(at);
      else {
        ram(0);
        f.mem(Mem.i32_load, RAM);
      }
    } else if (part.type >= 2) {
      if (direct) {
        half(at);
        if (part.type === 3) f.i32(16).op(Op.i32_shl).i32(16).op(Op.i32_shr_s);
      } else {
        ram(2);
        f.mem(part.type === 3 ? Mem.i32_load16_s : Mem.i32_load16_u, RAM);
      }
    } else {
      const load = part.type === 1 ? Mem.i32_load8_s : Mem.i32_load8_u;
      if (direct) f.get(FROM).mem(load, at);
      else {
        ram(3);
        f.mem(load, RAM);
      }
    }
  };
  /** Numbers to floats at TO + to, and zeros up to `want`. */
  const numbers = (part: Part, i: number, want: number, to: number): void => {
    if (part.kind > 1) find(part, i);
    for (let n = 0; n < want; n++) {
      f.get(TO);
      if (!part.kind || n >= part.count) f.i32(0).mem(Mem.i32_store, to + 4 * n);
      else {
        push(part, n);
        if (part.type >= 4) f.mem(Mem.i32_store, to + 4 * n);
        else {
          f.op(Op.f32_convert_i32_s);
          if (part.shift) f.float(2 ** -part.shift).op(Op.f32_mul);
          f.mem(Mem.f32_store, to + 4 * n);
        }
      }
    }
  };

  const loop = f.loop();
  numbers(position, 0, 3, 0);

  if (normal.kind > 1) find(normal, 1);
  for (let n = 0; n < 3; n++) {
    f.get(TO);
    if (!normal.kind || (normal.type !== 1 && normal.type < 3)) f.i32(0);
    else {
      push(normal, n);
      if (normal.type === 1) f.i32(8).op(Op.i32_shl);
      else if (normal.type >= 4) f.op(Op.f32_reinterpret_i32).float(16383).op(Op.f32_mul).truncToI32(false);
    }
    // The last one with zeros after it: a store of 32 bits.
    if (n < 2) f.mem(Mem.i32_store16, 12 + 2 * n);
    else f.i32(0xffff).op(Op.i32_and).mem(Mem.i32_store, 16);
  }

  colours.forEach((part, k) => {
    if (part.kind > 1) find(part, 2 + k);
    f.get(TO);
    if (part.kind) {
      const bytes = COLOUR[part.type];
      const byte = (n: number): void => {
        if (part.kind === 1) f.get(FROM).mem(Mem.i32_load8_u, part.at + n);
        else {
          f.get(p);
          if (n) f.i32(n).op(Op.i32_add);
          f.i32(3).op(Op.i32_xor).mem(Mem.i32_load8_u, RAM);
        }
      };
      if (part.type === 5 || part.type === 1 || part.type === 2 || part.type > 5) { // already bytes, in the right order
        for (let n = 0; n < 3; n++) {
          byte(n);
          if (n) f.i32(8 * n).op(Op.i32_shl).op(Op.i32_or);
        }
        if (part.type >= 5) {
          byte(3);
          f.i32(24).op(Op.i32_shl);
        } else f.i32(0xff000000);
        f.op(Op.i32_or);
      } else {
        // Colours of 4 to 6 bits per part: all bytes into x, then one part after
        // the other out of it.
        byte(0);
        for (let n = 1; n < bytes; n++) {
          f.i32(8).op(Op.i32_shl);
          byte(n);
          f.op(Op.i32_or);
        }
        f.set(x);
        // [where it is, how many bits] for red, green, blue, alpha
        const fields = part.type === 0 ? [[11, 5], [5, 6], [0, 5]] : part.type === 3 ? [[12, 4], [8, 4], [4, 4], [0, 4]] : [[18, 6], [12, 6], [6, 6], [0, 6]];
        fields.forEach(([shift, bits], n) => {
          // To 8 bits: the bits, and behind them the first of them again.
          const field = (move: number): void => {
            f.get(x);
            if (shift) f.i32(shift).op(Op.i32_shr_u);
            f.i32((1 << bits) - 1).op(Op.i32_and).i32(Math.abs(move)).op(move > 0 ? Op.i32_shl : Op.i32_shr_u);
          };
          field(8 - bits);
          if (bits === 4) f.get(x).i32(shift).op(Op.i32_shr_u).i32(15).op(Op.i32_and);
          else field(bits === 5 ? -2 : -4);
          f.op(Op.i32_or);
          if (n) f.i32(8 * n).op(Op.i32_shl).op(Op.i32_or);
        });
        if (fields.length === 3) f.i32(0xff000000).op(Op.i32_or);
      }
    } else f.i32(-1); // white
    f.mem(Mem.i32_store, 20 + 4 * k);
  });

  // The matrix. Its place in the table is looked up; if there is none yet,
  // which is rare, TypeScript puts it there.
  f.get(TO);
  if (format.parts & 1) {
    f.get(FROM).mem(Mem.i32_load8_u, 0).i32(63).op(Op.i32_and).tee(p).i32(2).op(Op.i32_shl).mem(Mem.i32_load, SLOTS).tee(x);
    f.i32(0).op(Op.i32_lt_s).if_(I32);
    f.get(p).call(0).else_().get(x).end();
  } else f.get(MATRIX);
  f.mem(Mem.i32_store, 28);

  coordinates.forEach((part, k) => numbers(part, 4 + k, 2, 32 + 8 * k));

  // On to the next vertex, and back to the top if there is one.
  f.get(FROM).i32(size).op(Op.i32_add).set(FROM);
  f.get(TO).i32(VERTEX_BYTES).op(Op.i32_add).set(TO);
  f.get(COUNT).i32(1).op(Op.i32_sub).tee(COUNT).brIf(loop).end();
  return f;
}

/** Commands from RAM into the order in which the GameCube sees them: (from,
 *  to, bytes). In RAM, the four bytes of each word are the other way around.
 *  This is a vector instruction's work: it loads 16 bytes at a time, and
 *  "shuffle" puts them into the order of its list. `bytes` is a multiple of 32. */
function copier(): Code {
  const f = new Code([I32, I32, I32], []);
  const loop = f.loop();
  f.get(1).get(0).vmem(Simd.v128_load, 2, RAM).get(0).vmem(Simd.v128_load, 2, RAM);
  f.shuffle([3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12]).vmem(Simd.v128_store, 2, 0);
  f.get(0).i32(16).op(Op.i32_add).set(0).get(1).i32(16).op(Op.i32_add).set(1);
  f.get(2).i32(16).op(Op.i32_sub).tee(2).i32(0).op(Op.i32_gt_s).brIf(loop).end();
  return f;
}

/** copier() as something that can be called. */
export function makeCopier(mem: GameCubeMemory): (from: number, to: number, bytes: number) => void {
  const bytes = buildModule([], { copy: copier() }, mem);
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { memory: mem.memory } }).exports.copy as never;
}

/** A generated decoder for each format. `find` is called for a matrix that isn't
 *  in the picture's table yet. It's the only thing that the generated code can't
 *  do itself. */
export class Decoders {
  private readonly known = new Map<string, Decoder>();
  private static readonly IMPORTS: readonly ImportedFunc[] = [{ name: "find", params: [I32], results: [I32] }];

  constructor(private readonly mem: GameCubeMemory, private readonly find: (row: number) => number) {}

  /** `size`: bytes per vertex in this format, see Parser.vertexSize(). */
  get(format: VertexFormat, size: number): Decoder {
    const { parts, textures, a, b } = format;
    const name = `${parts},${textures},${a},${b}`;
    let decoder = this.known.get(name);
    if (!decoder) {
      const bytes = buildModule(Decoders.IMPORTS, { decode: compile(format, size) }, this.mem);
      const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { memory: this.mem.memory, find: this.find } });
      this.known.set(name, (decoder = exports.decode as Decoder));
    }
    return decoder;
  }
}
