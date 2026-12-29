/**
 * Understanding graphics commands: the first part of the GameCube's graphics
 * chip, "GX".
 *
 * == The way of a triangle ==
 *
 * A game writes commands into a ring buffer in RAM, the FIFO, and the chip
 * reads them there on its own (hw/cp.ts). In the chip, they go through units
 * that work one after the other:
 *
 *   CP    reads the commands, and collects the parts of each vertex
 *   XF    moves vertices with matrices, and calculates light
 *   ...   finds the pixels inside of a triangle, and reads textures
 *   TEV   mixes textures, light and constants to a colour, in up to 16 stages
 *   PE    compares depths, blends, and writes into the chip's own memory
 *
 * CP, XF and "BP" (all that comes after XF) have registers of their own, and
 * drawing means: set registers, send vertices, set some others, send more.
 * What we make of that:
 *
 *   parser.ts     (here) takes the commands apart and keeps the registers
 *   vertices.ts   brings vertices into one format
 *   picture.ts    makes a list of draws out of it, for another thread
 *   records.ts    says what is where in that list
 *   depth.ts      answers when the processor asks how far away something is
 *   texture.ts    reads the texture formats
 *   shader.ts     turns the settings of XF and TEV into programs
 *   log.ts        records all of it, to compare with Dolphin
 *
 * and web/gamecube/renderer.ts draws. This file is the best to start with, and
 * then picture.ts.
 *
 * == Commands ==
 *
 * A byte that says what it is, and then:
 *
 *   00       nothing
 *   08       a register of CP: 1 byte number, 4 bytes value
 *   10       registers or memory of XF, many at once
 *   20..38   the same, but the values are in RAM, by index
 *   40       go through a list of commands in RAM ("display list")
 *   48       forget cached vertices
 *   61       a register of BP: number and value in 4 bytes
 *   80..bf   vertices: what kind of triangles, format 0 to 7, how many
 *
 * How long a vertex is isn't written anywhere: it follows from CP registers
 * that say for each part (position, normal, colours, texture coordinates)
 * if it's there or in RAM by index, and which kind of numbers it has. So
 * even who doesn't draw has to follow all of them, just to find the next
 * command.
 *
 * Commands may arrive in any number of pieces. What isn't complete yet
 * waits until the rest is there.
 */

import { type GameCubeMemory, RAM_MASK } from "../memory";
import { COMMANDS, COMMANDS_SIZE, LIST, makeCopier } from "./vertices";

/** What the rest of the console has to know: some BP registers cause
 *  interrupts, or show a picture (hw/cp.ts, PixelEngine). */
export interface Listener {
  /** A BP register was written: 24 bits. */
  pixel(reg: number, value: number): void;
}

/** Whoever draws: is told what changes, and what to draw. See picture.ts. */
export interface Drawing {
  /** Something in CP, XF or BP has a new value; `count` words of XF. For BP,
   *  also what it was before: many writes change nothing. */
  cp(reg: number): void;
  xf(from: number, count: number): void;
  bp(reg: number, before: number): void;
  /** Vertices: `count` of them, `size` bytes each, in memory from `at` on.
   *  `kind`: 0 quadrangles, 2 triangles, 3 a strip, 4 a fan, 5 lines, 6 a strip
   *  of lines, 7 points. `format`: which of the 8 vertex formats. */
  primitive(kind: number, format: number, count: number, at: number, size: number): void;
  /** The processor reads the depth of a pixel, 24 bits. */
  depthAt(x: number, y: number): number;
}

/** Bytes of one coordinate: u8, s8, u16, s16, float. (The numbers 5 to 7 mean
 *  nothing; they are here so that every value of the 3 bits has an entry.) */
export const NUMBER = [1, 1, 2, 2, 4, 4, 4, 4];
/** Bytes of a colour: 565, 888, 888x, 4444, 6666, 8888, as bits for red, green,
 *  blue and alpha. x is a byte that nobody uses. */
export const COLOUR = [2, 3, 4, 2, 3, 4, 4, 4];

export class Parser {
  readonly cp = new Uint32Array(256);
  /** XF has memory for matrices and lights below 0x1000, in words, and its
   *  registers after that. Most of both are floats, kept here as their bits.
   *  picture.ts says what is where. */
  readonly xf = new Uint32Array(0x1100);
  readonly bp = new Uint32Array(256);

  /** The commands, where `length` bytes from COMMANDS on are waiting. */
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private length = 0;
  private readonly copy: (from: number, to: number, bytes: number) => void;
  /** Sizes of vertices per format, or 0 if they have to be calculated. */
  private readonly sizes = new Uint16Array(8);

  /** Null: commands are only followed, not drawn. */
  drawing: Drawing | null = null;
  /** Which bits the next write to BP changes: register fe, for once only. With
   *  it, games change one setting without knowing the others in a register. */
  private mask = 0xffffff;

  /** For statistics: commands that draw, their vertices, and display lists. */
  draws = 0;
  vertices = 0;
  lists = 0;

  constructor(private readonly mem: GameCubeMemory, private readonly listener: Listener) {
    this.bytes = mem.u8;
    this.view = new DataView(mem.memory.buffer);
    this.copy = makeCopier(mem);
  }

  /**
   * More commands: `count` bytes from RAM, both multiples of 32.
   *
   * They are copied to a place of our own first, for two reasons. RAM is in
   * this computer's byte order (see memory.ts), and reading bytes that don't
   * begin at a multiple of 4 would be cumbersome there. And a command that began
   * in the last piece can be put in front of its rest, which in the ring buffer
   * may be somewhere else.
   */
  feed(at: number, count: number): void {
    if (this.length + count > COMMANDS_SIZE) throw new Error("gx: a command is too long");
    this.copy(at & RAM_MASK, COMMANDS + this.length, count);
    this.length += count;
    const used = this.parse(COMMANDS, COMMANDS + this.length) - COMMANDS;
    if (used && used < this.length) this.bytes.copyWithin(COMMANDS, COMMANDS + used, COMMANDS + this.length);
    this.length -= used;
  }

  /** Execute what is complete between two places in memory. Returns where the
   *  rest begins. `left` is how many bytes there are, and each command first asks
   *  if that is enough for all of it. */
  private parse(from: number, end: number): number {
    const { bytes: b, view } = this;
    let at = from;
    while (at < end) {
      const op = b[at];
      const left = end - at;
      if (op === 0 || op === 0x48) { // our vertices aren't cached
        at++;
      } else if (op === 0x08) {
        if (left < 6) break;
        this.setCp(b[at + 1], view.getUint32(at + 2));
        at += 6;
      } else if (op === 0x10) { // 16 bits how many, minus 1; 16 bits where to; the values
        if (left < 5) break;
        const count = view.getUint16(at + 1) + 1;
        if (left < 5 + 4 * count) break;
        const to = view.getUint16(at + 3);
        for (let i = 0; i < count; i++) if (to + i < this.xf.length) this.xf[to + i] = view.getUint32(at + 5 + 4 * i);
        this.drawing?.xf(to, count);
        at += 5 + 4 * count;
      } else if (op >= 0x20 && op < 0x40 && (op & 7) === 0) {
        if (left < 5) break;
        this.indexed((op >> 3) & 3, view.getUint32(at + 1));
        at += 5;
      } else if (op === 0x40) { // address and size
        if (left < 9) break;
        this.list(view.getUint32(at + 1), view.getUint32(at + 5));
        at += 9;
      } else if (op === 0x61) { // 8 bits which register, 24 bits its value
        if (left < 5) break;
        const v = view.getUint32(at + 1);
        const reg = v >>> 24;
        const before = this.bp[reg];
        this.bp[reg] = (before & ~this.mask) | (v & this.mask);
        this.mask = reg === 0xfe ? v & 0xffffff : 0xffffff;
        this.listener.pixel(reg, this.bp[reg]);
        this.drawing?.bp(reg, before);
        at += 5;
      } else if (op >= 0x80 && op < 0xc0) { // 10kkkfff: kind, format; 16 bits how many
        if (left < 3) break;
        const count = view.getUint16(at + 1);
        const size = count * this.vertexSize(op & 7);
        if (left < 3 + size) break;
        this.draws++;
        this.vertices += count;
        if (this.drawing && count) this.drawing.primitive((op >> 3) & 7, op & 7, count, at + 3, size / count);
        at += 3 + size;
      } else throw new Error(`gx: unknown command ${op.toString(16)}`);
    }
    return at;
  }

  /** A display list: commands that a game has prepared, often long before, such
   *  as the triangles of a model. It has a place of its own in our memory, since
   *  the commands after this one are still waiting at COMMANDS. A list never calls
   *  another one, so one place is enough. */
  private list(at: number, size: number): void {
    this.lists++;
    if (size > COMMANDS_SIZE) throw new Error("gx: a display list is too long");
    if (!size) return;
    this.copy(at & RAM_MASK, LIST, size);
    this.parse(LIST, LIST + size);
  }

  private setCp(reg: number, v: number): void {
    this.cp[reg] = v;
    if (reg >= 0x50 && reg < 0xa0) this.sizes.fill(0); // what vertices consist of
    this.drawing?.cp(reg);
  }

  /** Load matrices or lights from an array in RAM. `which` has its own array:
   *  position matrices, normal matrices, texture matrices, lights. In `v`: 16 bits
   *  which entry of the array, 4 how many words minus 1, 12 where in XF. A model's
   *  display list can't contain its matrices, as they change with every picture;
   *  but it can say which ones it needs, like this. */
  private indexed(which: number, v: number): void {
    // Registers a0 to ab say where vertex data is, ac to af where these are;
    // b0 to bf, how far apart the entries.
    const from = this.cp[0xac + which] + (v >>> 16) * (this.cp[0xbc + which] & 0xff);
    const count = ((v >>> 12) & 15) + 1;
    const to = v & 0xfff;
    for (let i = 0; i < count; i++) if (to + i < this.xf.length) this.xf[to + i] = this.mem.readPhysical(from + 4 * i);
    this.drawing?.xf(to, count);
  }

  /**
   * Bytes per vertex.
   *
   * Registers 0x50 and 0x60, the "vertex descriptor" (VCD), say which parts a
   * vertex has, in this order:
   *
   *   50   bit 0        number of its matrix for the position, one byte
   *        bits 1-8     the same for each of the 8 texture coordinates
   *        bits 9-10    position           bits 11-12   normal
   *        bits 13-14   first colour       bits 15-16   second colour
   *   60   bits 0-15    8 texture coordinates
   *
   * Where there are two bits: 0 it isn't there, 1 it is, 2 an index of 8 bits,
   * 3 one of 16. The index is an entry of an array in RAM (vertices.ts).
   *
   * How the numbers are written is in the "vertex attribute table" (VAT). It has
   * eight formats, and each command that draws picks one. Format n is in the
   * registers 70 + n, 80 + n and 90 + n:
   *
   *   70   bit 0        position: 2 or 3 numbers
   *        bits 1-3     their type (NUMBER)
   *        bits 4-8     how many bits are behind the point
   *        bit 9        normal alone, or with two tangents
   *        bits 10-12   type
   *        bits 14-16   type of the first colour (COLOUR)
   *        bits 18-20   and of the second
   *        bit 31       normal and tangents have an index each
   *   then for each texture coordinate 9 bits, from bit 21 of 70 on: one or two
   *   numbers (1 bit), type (3), bits behind the point (5). The first one ends
   *   at bit 29, the next four are in 80 and the rest in 90. The fifth begins in
   *   80 and has its last part in 90.
   */
  vertexSize(format: number): number {
    if (this.sizes[format]) return this.sizes[format];
    const [parts, textures] = [this.cp[0x50], this.cp[0x60]];
    const [a, b, c] = [this.cp[0x70 + format], this.cp[0x80 + format], this.cp[0x90 + format]];
    let n = 0;
    for (let i = 0; i < 9; i++) n += (parts >> i) & 1; // which matrices to use: a byte each
    // `kind` is one of the two bits' values, `direct` the size if it's here.
    const add = (kind: number, direct: number, indices = 1): void => {
      n += kind === 0 ? 0 : kind === 1 ? direct : (kind - 1) * indices;
    };
    add((parts >> 9) & 3, (a & 1 ? 3 : 2) * NUMBER[(a >> 1) & 7]); // position
    const three = (a >> 9) & 1; // normal alone, or with two tangents
    add((parts >> 11) & 3, (three ? 9 : 3) * NUMBER[(a >> 10) & 7], three && a >>> 31 ? 3 : 1);
    add((parts >> 13) & 3, COLOUR[(a >> 14) & 7]);
    add((parts >> 15) & 3, COLOUR[(a >> 18) & 7]);
    // Per texture: one or two coordinates, and the kind of number.
    const formats = [a >> 21, b, b >> 9, b >> 18, b >> 27, c >> 5, c >> 14, c >> 23];
    formats.forEach((f, i) => add((textures >> (2 * i)) & 3, (f & 1 ? 2 : 1) * NUMBER[(f >> 1) & 7]));
    return (this.sizes[format] = n);
  }
}
