/**
 * Understanding graphics commands: the first half of the GameCube's graphics
 * chip, "GX".
 *
 * == Commands ==
 *
 * A byte that says what it is, and then:
 *
 *   00       nothing
 *   08       a register of this parser (CP): 1 byte number, 4 bytes value
 *   10       registers or memory of the transform unit (XF), many at once
 *   20..38   the same, but the values are in RAM, by index
 *   40       go through a list of commands in RAM ("display list")
 *   48       forget cached vertices
 *   61       a register of the pixel units (BP): number and value in 4 bytes
 *   80..bf   vertices: what kind of triangles, format 0 to 7, how many
 *
 * How long a vertex is isn't written anywhere: it follows from CP registers
 * that say for each part (position, normal, colours, texture coordinates)
 * if it's there or in RAM by index, and which kind of numbers it has. So
 * even who doesn't draw has to follow all of them, just to find the next
 * command.
 *
 * Commands may arrive in any number of pieces. What isn't complete yet
 * waits in `buffer`.
 */

import type { GameCubeMemory } from "../memory";

/** What happens as a result. */
export interface Listener {
  /** A pixel register was written: 24 bits. */
  pixel(reg: number, value: number): void;
}

/** Whoever draws: is told what changes, and what to draw. See picture.ts. */
export interface Drawing {
  /** Something in CP, XF or BP has a new value; `count` words of XF. */
  cp(reg: number): void;
  xf(from: number, count: number): void;
  bp(reg: number, before: number): void;
  /** Vertices: `count` of them, `size` bytes each, in `b` from `at` on. */
  primitive(kind: number, format: number, count: number, b: Uint8Array, view: DataView, at: number, size: number): void;
}

/** Bytes of one coordinate: u8, s8, u16, s16, float. */
export const NUMBER = [1, 1, 2, 2, 4, 4, 4, 4];
/** Bytes of a colour: 565, 888, 888x, 4444, 6666, 8888. */
export const COLOUR = [2, 3, 4, 2, 3, 4, 4, 4];

export class Parser {
  readonly cp = new Uint32Array(256);
  readonly xf = new Uint32Array(0x1100);
  readonly bp = new Uint32Array(256);

  private buffer = new Uint8Array(0x20000);
  private view = new DataView(this.buffer.buffer);
  private length = 0;
  /** Sizes of vertices per format, or 0 if they have to be calculated. */
  private readonly sizes = new Uint16Array(8);

  /** Null: commands are only followed, not drawn. */
  drawing: Drawing | null = null;
  /** Which bits the next write to BP changes: register fe, for once only. */
  private mask = 0xffffff;

  /** For statistics. */
  draws = 0;
  vertices = 0;
  lists = 0;

  constructor(private readonly mem: GameCubeMemory, private readonly listener: Listener) {}

  /** More commands: `count` bytes from RAM. */
  feed(at: number, count: number): void {
    if (this.length + count > this.buffer.length) this.grow(this.length + count);
    this.copy(at, count, this.buffer, this.length);
    this.length += count;
    const used = this.parse(this.buffer, this.view, this.length);
    this.buffer.copyWithin(0, used, this.length);
    this.length -= used;
  }

  private grow(size: number): void {
    const bigger = new Uint8Array(2 * size);
    bigger.set(this.buffer);
    this.buffer = bigger;
    this.view = new DataView(bigger.buffer);
  }

  /** From RAM, a word at a time: `at` and `count` are multiples of 4, or of
   *  32 as it is. */
  private copy(at: number, count: number, to: Uint8Array, offset: number): void {
    const view = new DataView(to.buffer);
    for (let i = 0; i < count; i += 4) view.setUint32(offset + i, this.mem.readPhysical(at + i));
  }

  /** Execute what is complete. Returns how many bytes that was. */
  private parse(b: Uint8Array, view: DataView, end: number): number {
    let at = 0;
    while (at < end) {
      const op = b[at];
      const left = end - at;
      if (op === 0 || op === 0x48) {
        at++;
      } else if (op === 0x08) {
        if (left < 6) break;
        this.setCp(b[at + 1], view.getUint32(at + 2));
        at += 6;
      } else if (op === 0x10) {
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
      } else if (op === 0x40) {
        if (left < 9) break;
        this.list(view.getUint32(at + 1), view.getUint32(at + 5));
        at += 9;
      } else if (op === 0x61) {
        if (left < 5) break;
        const v = view.getUint32(at + 1);
        const reg = v >>> 24;
        const before = this.bp[reg];
        this.bp[reg] = (before & ~this.mask) | (v & this.mask);
        this.mask = reg === 0xfe ? v & 0xffffff : 0xffffff;
        this.listener.pixel(reg, this.bp[reg]);
        this.drawing?.bp(reg, before);
        at += 5;
      } else if (op >= 0x80 && op < 0xc0) {
        if (left < 3) break;
        const count = view.getUint16(at + 1);
        const size = count * this.vertexSize(op & 7);
        if (left < 3 + size) break;
        this.draws++;
        this.vertices += count;
        if (this.drawing && count) this.drawing.primitive((op >> 3) & 7, op & 7, count, b, view, at + 3, size / count);
        at += 3 + size;
      } else throw new Error(`gx: unknown command ${op.toString(16)}`);
    }
    return at;
  }

  private listBuffer = new Uint8Array(0x10000);
  private list(at: number, size: number): void {
    this.lists++;
    if (size > this.listBuffer.length) this.listBuffer = new Uint8Array(2 * size);
    this.copy(at, size, this.listBuffer, 0);
    this.parse(this.listBuffer, new DataView(this.listBuffer.buffer), size);
  }

  private setCp(reg: number, v: number): void {
    this.cp[reg] = v;
    if (reg >= 0x50 && reg < 0xa0) this.sizes.fill(0);
    this.drawing?.cp(reg);
  }

  /** Load matrices or lights from an array in RAM. `which` has its own array:
   *  position matrices, normal matrices, texture matrices, lights. */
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
   * Bytes per vertex. Registers 0x50 and 0x60 have two bits per part: 0 it
   * isn't there, 1 it is, 2 an index of 8 bits, 3 one of 16. The formats of
   * the numbers are in 0x70, 0x80 and 0x90, eight of each.
   */
  vertexSize(format: number): number {
    if (this.sizes[format]) return this.sizes[format];
    const [parts, textures] = [this.cp[0x50], this.cp[0x60]];
    const [a, b, c] = [this.cp[0x70 + format], this.cp[0x80 + format], this.cp[0x90 + format]];
    let n = 0;
    for (let i = 0; i < 9; i++) n += (parts >> i) & 1; // which matrices to use: a byte each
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
