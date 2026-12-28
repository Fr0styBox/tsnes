/**
 * A minimal WebAssembly assembler: just enough of the binary format for
 * the recompilers in this directory to emit code at runtime.
 *
 * Wasm is a stack machine with structured control flow. Instructions
 * pop operands and push results; there is no goto, only branches to the
 * end of an enclosing `block` (forward) or the start of an enclosing
 * `loop` (backward). Branch targets are encoded as "how many constructs
 * out", which changes as code nests, so block()/loop()/if_() hand back a
 * Label and br() works out the distance.
 *
 * https://webassembly.github.io/spec/core/binary/ is the reference for
 * every byte below.
 */

export type ValType = 0x7f | 0x7e | 0x7d | 0x7c | 0x7b;
export const I32: ValType = 0x7f;
export const I64: ValType = 0x7e;
export const F32: ValType = 0x7d;
export const F64: ValType = 0x7c;
export const V128: ValType = 0x7b;
/** Block type for "leaves nothing on the stack". */
const VOID = 0x40;

/** Single-byte opcodes, by their text-format names. */
export const Op = {
  unreachable: 0x00, return_: 0x0f, call: 0x10, drop: 0x1a, select: 0x1b,
  i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49, i32_gt_s: 0x4a,
  i32_gt_u: 0x4b, i32_le_s: 0x4c, i32_le_u: 0x4d, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
  i32_clz: 0x67, i32_popcnt: 0x69, i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_and: 0x71, i32_or: 0x72,
  i32_xor: 0x73, i32_shl: 0x74, i32_shr_s: 0x75, i32_shr_u: 0x76, i32_rotl: 0x77,
} as const;

/** Memory access opcodes: [opcode, natural alignment log2]. */
export const Mem = {
  i32_load: [0x28, 2], i32_load8_s: [0x2c, 0], i32_load8_u: [0x2d, 0],
  i32_load16_s: [0x2e, 1], i32_load16_u: [0x2f, 1],
  i32_store: [0x36, 2], i32_store8: [0x3a, 0], i32_store16: [0x3b, 1],
} as const;

/** SIMD opcodes (all prefixed with 0xfd). */
export const Simd = {
  v128_load: 0x00, v128_load8_splat: 0x07, v128_load16_splat: 0x08, v128_load32_splat: 0x09,
  v128_store: 0x0b, v128_const: 0x0c, i8x16_shuffle: 0x0d, i8x16_swizzle: 0x0e,
  i8x16_splat: 0x0f, i16x8_splat: 0x10, i32x4_splat: 0x11,
  i8x16_extract_lane_u: 0x16, i8x16_replace_lane: 0x17, i16x8_extract_lane_s: 0x18,
  i16x8_extract_lane_u: 0x19, i16x8_replace_lane: 0x1a, i32x4_extract_lane: 0x1b,
  i32x4_replace_lane: 0x1c,
  i8x16_eq: 0x23, i8x16_ne: 0x24, i8x16_gt_u: 0x28,
  i16x8_eq: 0x2d, i16x8_ne: 0x2e, i16x8_lt_s: 0x2f, i16x8_lt_u: 0x30, i16x8_gt_s: 0x31,
  i16x8_le_s: 0x33, i16x8_ge_s: 0x35, i16x8_ge_u: 0x36,
  i32x4_eq: 0x37, i32x4_ne: 0x38, i32x4_lt_s: 0x39, i32x4_gt_s: 0x3b, i32x4_ge_s: 0x3f,
  v128_not: 0x4d, v128_and: 0x4e, v128_andnot: 0x4f, v128_or: 0x50, v128_xor: 0x51,
  v128_bitselect: 0x52, v128_any_true: 0x53, v128_load64_zero: 0x5d, v128_store64_lane: 0x5b,
  i8x16_narrow_i16x8_u: 0x66, i8x16_add: 0x6e, i8x16_sub: 0x71, i8x16_min_u: 0x77, i8x16_max_u: 0x79,
  i16x8_extend_low_i8x16_u: 0x89, i16x8_extend_high_i8x16_u: 0x8a,
  i16x8_bitmask: 0x84, i16x8_narrow_i32x4_s: 0x85, i16x8_shl: 0x8b, i16x8_shr_s: 0x8c,
  i16x8_shr_u: 0x8d, i16x8_add: 0x8e, i16x8_add_sat_s: 0x8f, i16x8_sub: 0x91,
  i16x8_sub_sat_s: 0x92, i16x8_mul: 0x95, i16x8_min_s: 0x96, i16x8_max_s: 0x98,
  i32x4_extend_low_s: 0xa7, i32x4_extend_high_s: 0xa8, i32x4_extend_low_u: 0xa9,
  i32x4_extend_high_u: 0xaa, i32x4_shl: 0xab, i32x4_shr_s: 0xac, i32x4_shr_u: 0xad,
  i32x4_all_true: 0xa3, i32x4_bitmask: 0xa4,
  i32x4_add: 0xae, i32x4_sub: 0xb1, i32x4_mul: 0xb5, i32x4_min_s: 0xb6, i32x4_max_s: 0xb8,
  i32x4_dot_i16x8_s: 0xba,
  i32x4_extmul_low_s: 0xbc, i32x4_extmul_high_s: 0xbd, i32x4_extmul_low_u: 0xbe,
  i32x4_extmul_high_u: 0xbf,
  f32x4_sqrt: 0xe3, i32x4_trunc_sat_f32x4_s: 0xf8, f32x4_convert_i32x4_s: 0xfa,
} as const;

export interface Label {
  /** Nesting depth at which the construct was opened. */
  readonly depth: number;
}

/** One function body under construction. */
export class Func {
  private buf = new Uint8Array(1024);
  private len = 0;
  private depth = 0;
  private readonly localTypes: ValType[] = [];

  constructor(readonly params: readonly ValType[], readonly results: readonly ValType[]) {}

  /** Declare a local; parameters come first in the same index space. */
  local(type: ValType): number {
    this.localTypes.push(type);
    return this.params.length + this.localTypes.length - 1;
  }

  // ---- raw encoding --------------------------------------------------------

  byte(b: number): this {
    if (this.len === this.buf.length) {
      const next = new Uint8Array(this.len * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = b;
    return this;
  }

  /** Unsigned LEB128. */
  u(n: number): this {
    n >>>= 0;
    while (n > 0x7f) {
      this.byte((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    return this.byte(n);
  }

  /** Signed LEB128 of an int32. */
  s(n: number): this {
    for (;;) {
      const b = n & 0x7f;
      n >>= 7;
      if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) return this.byte(b);
      this.byte(b | 0x80);
    }
  }

  // ---- instructions --------------------------------------------------------

  op(...ops: number[]): this {
    for (const o of ops) this.byte(o);
    return this;
  }

  simd(op: number): this {
    return this.byte(0xfd).u(op);
  }

  /** SIMD op with a lane immediate. */
  lane(op: number, lane: number): this {
    return this.simd(op).byte(lane);
  }

  i32(n: number): this {
    return this.byte(0x41).s(n | 0);
  }

  get(local: number): this {
    return this.byte(0x20).u(local);
  }

  set(local: number): this {
    return this.byte(0x21).u(local);
  }

  tee(local: number): this {
    return this.byte(0x22).u(local);
  }

  call(funcIndex: number): this {
    return this.byte(Op.call).u(funcIndex);
  }

  /** Load/store at (popped address) + offset. */
  mem([op, align]: readonly [number, number], offset: number): this {
    return this.byte(op).u(align).u(offset);
  }

  /** v128 load/store at (popped address) + offset. */
  vmem(op: number, align: number, offset: number): this {
    return this.simd(op).u(align).u(offset);
  }

  /** Pick 16 bytes from the 32 of two popped vectors. */
  shuffle(bytes: readonly number[]): this {
    this.simd(Simd.i8x16_shuffle);
    for (const b of bytes) this.byte(b);
    return this;
  }

  /** The same, picking whole 16-bit lanes (0-7 first vector, 8-15 second). */
  shuffle16(lanes: readonly number[]): this {
    return this.shuffle(lanes.flatMap((l) => [l * 2, l * 2 + 1]));
  }

  v128(lanes16: readonly number[]): this {
    this.simd(Simd.v128_const);
    for (const v of lanes16) this.byte(v & 0xff).byte((v >>> 8) & 0xff);
    return this;
  }

  // ---- control flow --------------------------------------------------------

  private open(op: number, type: number): Label {
    this.byte(op).byte(type);
    return { depth: this.depth++ };
  }

  block(type: number = VOID): Label {
    return this.open(0x02, type);
  }

  loop(): Label {
    return this.open(0x03, VOID);
  }

  /** Pops a condition. */
  if_(type: number = VOID): Label {
    return this.open(0x04, type);
  }

  else_(): this {
    return this.byte(0x05);
  }

  end(): this {
    this.depth--;
    return this.byte(0x0b);
  }

  private distance(l: Label): number {
    return this.depth - 1 - l.depth;
  }

  br(l: Label): this {
    return this.byte(0x0c).u(this.distance(l));
  }

  brIf(l: Label): this {
    return this.byte(0x0d).u(this.distance(l));
  }

  /** Pops an index; branches to targets[index], or to `other` beyond. */
  brTable(targets: readonly Label[], other: Label): this {
    this.byte(0x0e).u(targets.length);
    for (const t of targets) this.u(this.distance(t));
    return this.u(this.distance(other));
  }

  /** Put another function's code in front of this one's. It must have been
   *  written in terms of this one's locals. */
  prepend(code: Func): this {
    const mine = this.bytes().slice();
    this.len = 0;
    for (const b of code.bytes()) this.byte(b);
    for (const b of mine) this.byte(b);
    return this;
  }

  /** Size-prefixed body: locals (one group each), code, final `end`. */
  encode(): Uint8Array {
    if (this.depth !== 0) throw new Error("unbalanced wasm control flow");
    const head = new Func([], []);
    // Consecutive locals of one type share an entry.
    const groups: [number, ValType][] = [];
    for (const t of this.localTypes) {
      const last = groups[groups.length - 1];
      if (last && last[1] === t) last[0]++;
      else groups.push([1, t]);
    }
    head.u(groups.length);
    for (const [n, t] of groups) head.u(n).byte(t);
    const locals = head.bytes();
    const size = new Func([], []).u(locals.length + this.len + 1).bytes();
    const out = new Uint8Array(size.length + locals.length + this.len + 1);
    out.set(size);
    out.set(locals, size.length);
    out.set(this.bytes(), size.length + locals.length);
    out[out.length - 1] = 0x0b;
    return out;
  }

  private bytes(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
}

export interface ImportedFunc {
  name: string;
  params: readonly ValType[];
  results: readonly ValType[];
}

/**
 * Assemble a module that imports the machine's memory (as env.memory)
 * plus some functions, and exports each of `funcs` by name. Function
 * indices for call(): imports first, in order, then `funcs` in order.
 */
export function buildModule(
  imports: readonly ImportedFunc[],
  funcs: Readonly<Record<string, Func>>,
  pages: number,
): Uint8Array<ArrayBuffer> {
  const out: Uint8Array[] = [];
  const text = new TextEncoder();
  const enc = (fill: (f: Func) => void): Uint8Array => {
    const f = new Func([], []);
    fill(f);
    return f["bytes"]();
  };
  const name = (f: Func, s: string): void => {
    const b = text.encode(s);
    f.u(b.length).op(...b);
  };
  const section = (id: number, body: Uint8Array): void => {
    out.push(enc((f) => f.byte(id).u(body.length)), body);
  };
  const defs = Object.entries(funcs);
  const signatures = [...imports, ...defs.map(([, f]) => f)];

  out.push(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  section(1, enc((f) => { // one type per function; duplicates are harmless
    f.u(signatures.length);
    for (const s of signatures) f.byte(0x60).u(s.params.length).op(...s.params).u(s.results.length).op(...s.results);
  }));
  section(2, enc((f) => {
    f.u(imports.length + 1);
    name(f, "env");
    name(f, "memory");
    f.op(0x02, 0x01).u(pages).u(pages); // memory, with a maximum
    imports.forEach((imp, i) => {
      name(f, "env");
      name(f, imp.name);
      f.byte(0x00).u(i);
    });
  }));
  section(3, enc((f) => {
    f.u(defs.length);
    defs.forEach((_, i) => f.u(imports.length + i));
  }));
  section(7, enc((f) => {
    f.u(defs.length);
    defs.forEach(([n], i) => {
      name(f, n);
      f.byte(0x00).u(imports.length + i);
    });
  }));
  const bodies = defs.map(([, f]) => f.encode());
  const codeSize = bodies.reduce((n, b) => n + b.length, 0);
  const count = enc((f) => f.u(bodies.length));
  out.push(enc((f) => f.byte(10).u(count.length + codeSize)), count, ...bodies);

  const total = out.reduce((n, b) => n + b.length, 0);
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const b of out) {
    bytes.set(b, at);
    at += b.length;
  }
  return bytes;
}
