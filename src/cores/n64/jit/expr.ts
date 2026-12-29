/**
 * Writing WebAssembly as expressions.
 *
 * wasm.ts emits one instruction after another, which suits translating
 * machine code. The RDP compiler generates arithmetic instead, and
 * `add(mul(a, b), 128)` is easier to check against the reference renderer
 * than a list of stack operations.
 *
 * A Value is a recipe: it emits its code each time it is used. To compute
 * something once and use it twice, put it in a variable with Code.let().
 * Integer arithmetic on constants is done here, at compile time, so code
 * specialized by settings collapses by itself.
 */

import { Func, I32, type Label, Mem, Op, Simd, V128, type ValType } from "./wasm";

/**
 * Something that leaves one value on Wasm's stack.
 *
 * A stack machine composes in the simplest way there is: the code for a + b
 * is the code for a, the code for b, and an add. So an expression is an
 * object that can write itself, by asking its parts to do the same first:
 *
 *   add(mul(a, b), 128).emit(f)
 *     -> a.emit  b.emit  i32.mul  i32.const 128  i32.add
 */
interface Value {
  readonly emit: (f: Func) => void;
}
/** A 32-bit integer. */
export interface Int extends Value {
  readonly type: "i32";
  /** Set if known at compile time. */
  readonly constant?: number;
}
/** A 128-bit vector, nearly always of four 32-bit integers. */
export interface Vec extends Value {
  readonly type: "v128";
}
export type IntVar = Int & { readonly index: number };
export type VecVar = Vec & { readonly index: number };
type Arg = Int | number;

// ---- integers ------------------------------------------------------------------

export const int = (v: Arg): Int =>
  typeof v === "number" ? { type: "i32", constant: v | 0, emit: (f) => f.i32(v) } : v;

/**
 * An operation on two integers. `fold` does the same in JavaScript, for when
 * both are constants; `unit` is the right-hand side that changes nothing, as
 * in x + 0, x * 1 or x << 0. That is as much optimizing as is needed here:
 * the browser's compiler does the rest, but it can't know about settings, and
 * we can.
 */
const binary = (op: number, fold: (a: number, b: number) => number, unit?: number) => (a: Arg, b: Arg): Int => {
  const x = int(a);
  const y = int(b);
  if (y.constant !== undefined) {
    if (x.constant !== undefined) return int(fold(x.constant, y.constant));
    if (y.constant === unit) return x;
  }
  return { type: "i32", emit: (f) => { x.emit(f); y.emit(f); f.op(op); } };
};
const unary = (op: number, fold: (a: number) => number) => (a: Arg): Int => {
  const x = int(a);
  if (x.constant !== undefined) return int(fold(x.constant));
  return { type: "i32", emit: (f) => { x.emit(f); f.op(op); } };
};

export const add = binary(Op.i32_add, (a, b) => a + b, 0);
export const sub = binary(Op.i32_sub, (a, b) => a - b, 0);
export const mul = binary(Op.i32_mul, Math.imul, 1);
export const and = binary(Op.i32_and, (a, b) => a & b, -1);
export const or = binary(Op.i32_or, (a, b) => a | b, 0);
export const xor = binary(Op.i32_xor, (a, b) => a ^ b, 0);
export const shl = binary(Op.i32_shl, (a, b) => a << b, 0);
/** Arithmetic and logical shift right. */
export const shr = binary(Op.i32_shr_s, (a, b) => a >> b, 0);
export const shrU = binary(Op.i32_shr_u, (a, b) => a >>> b, 0);
export const eq = binary(Op.i32_eq, (a, b) => +(a === b));
export const ne = binary(Op.i32_ne, (a, b) => +(a !== b));
export const lt = binary(Op.i32_lt_s, (a, b) => +(a < b));
export const gt = binary(Op.i32_gt_s, (a, b) => +(a > b));
export const le = binary(Op.i32_le_s, (a, b) => +(a <= b));
export const ge = binary(Op.i32_ge_s, (a, b) => +(a >= b));
export const not = unary(Op.i32_eqz, (a) => +(a === 0));
export const clz = unary(Op.i32_clz, Math.clz32);
export const popcount = unary(Op.i32_popcnt, (a) => {
  let n = 0;
  for (; a; a &= a - 1) n++;
  return n;
});

/** `test ? a : b`, evaluating both. */
export function select(test: Arg, a: Arg, b: Arg): Int;
export function select(test: Arg, a: Vec, b: Vec): Vec;
export function select(test: Arg, a: Arg | Vec, b: Arg | Vec): Int | Vec {
  const t = int(test);
  const x = typeof a === "number" ? int(a) : a;
  const y = typeof b === "number" ? int(b) : b;
  if (t.constant !== undefined) return t.constant ? x : y;
  const emit = (f: Func): void => {
    x.emit(f);
    y.emit(f);
    t.emit(f);
    f.op(Op.select);
  };
  return x.type === "i32" ? { type: "i32", emit } : { type: "v128", emit };
}

/** These use an argument twice: pass variables or constants. */
export const min = (a: Arg, b: Arg): Int => select(lt(a, b), a, b);
export const max = (a: Arg, b: Arg): Int => select(gt(a, b), a, b);

/**
 * Loads take the address from the stack and add `offset`, which is part of
 * the instruction. That addition is free on all common processors, so fixed
 * addresses such as tables belong there.
 */
const load = (op: readonly [number, number]) => (address: Arg, offset = 0): Int => ({
  type: "i32",
  emit: (f) => { int(address).emit(f); f.mem(op, offset); },
});
export const load32 = load(Mem.i32_load);
export const load16 = load(Mem.i32_load16_u);
export const load8 = load(Mem.i32_load8_u);

// ---- vectors -------------------------------------------------------------------

/**
 * A constant of four 32-bit lanes. Fewer arguments repeat: vec(a) is a a a a,
 * vec(a, b) is a b a b.
 */
export const vec = (a: number, b = a, c = a, d = b): Vec => ({
  type: "v128",
  emit: (f) => f.v128([a, b, c, d].flatMap((v) => [v & 0xffff, v >>> 16])),
});
export const splat = (v: Arg): Vec => {
  const x = int(v);
  if (x.constant !== undefined) return vec(x.constant);
  return { type: "v128", emit: (f) => { x.emit(f); f.simd(Simd.i32x4_splat); } };
};

/** For operations on 8- and 16-bit lanes, or on floats, by opcode. */
export const vunary = (op: number) => (a: Vec): Vec => ({ type: "v128", emit: (f) => { a.emit(f); f.simd(op); } });
export const vbinary = (op: number) => (a: Vec, b: Vec): Vec =>
  ({ type: "v128", emit: (f) => { a.emit(f); b.emit(f); f.simd(op); } });
export const vshift = (op: number) => (a: Vec, n: Arg): Vec =>
  ({ type: "v128", emit: (f) => { a.emit(f); int(n).emit(f); f.simd(op); } });

export const vadd = vbinary(Simd.i32x4_add);
export const vsub = vbinary(Simd.i32x4_sub);
export const vmul = vbinary(Simd.i32x4_mul);
export const vand = vbinary(Simd.v128_and);
/** a & ~b */
export const vandNot = vbinary(Simd.v128_andnot);
export const vor = vbinary(Simd.v128_or);
export const vxor = vbinary(Simd.v128_xor);
export const vmin = vbinary(Simd.i32x4_min_s);
export const vmax = vbinary(Simd.i32x4_max_s);
/** Comparisons give all ones or all zeros per lane. */
export const veq = vbinary(Simd.i32x4_eq);
export const vne = vbinary(Simd.i32x4_ne);
export const vlt = vbinary(Simd.i32x4_lt_s);
export const vgt = vbinary(Simd.i32x4_gt_s);
export const vge = vbinary(Simd.i32x4_ge_s);
/** Multiply as 16-bit lanes and add neighbours: lane = a0*b0 + a1*b1. */
export const vdot = vbinary(Simd.i32x4_dot_i16x8_s);
/** All lanes shift by the same amount. */
export const vshl = vshift(Simd.i32x4_shl);
export const vshr = vshift(Simd.i32x4_shr_s);
export const vshrU = vshift(Simd.i32x4_shr_u);

/** Bit by bit: `mask ? a : b`. */
export const vpick = (mask: Vec, a: Vec, b: Vec): Vec => ({
  type: "v128",
  emit: (f) => { a.emit(f); b.emit(f); mask.emit(f); f.simd(Simd.v128_bitselect); },
});
/** Lanes 0-3 of `a` and 4-7 of `b`, in any order. */
export const vshuffle = (a: Vec, b: Vec, lanes: readonly number[]): Vec => ({
  type: "v128",
  emit: (f) => { a.emit(f); b.emit(f); f.shuffle(lanes.flatMap((l) => [l * 4, l * 4 + 1, l * 4 + 2, l * 4 + 3])); },
});
/** The same with 16-bit lanes, 0-7 and 8-15. */
export const vshuffle16 = (a: Vec, b: Vec, lanes: readonly number[]): Vec => ({
  type: "v128",
  emit: (f) => { a.emit(f); b.emit(f); f.shuffle16(lanes); },
});
/** And with bytes, 0-15 and 16-31. */
export const vshuffle8 = (a: Vec, b: Vec, bytes: readonly number[]): Vec => ({
  type: "v128",
  emit: (f) => { a.emit(f); b.emit(f); f.shuffle(bytes); },
});
/** Pick bytes by the numbers in `from`; 16 and up give zero. If `from` is a
 *  variable, this is faster than any but the most regular shuffles. */
export const vswizzle = vbinary(Simd.i8x16_swizzle);

export const lane = (v: Vec, n: number): Int =>
  ({ type: "i32", emit: (f) => { v.emit(f); f.lane(Simd.i32x4_extract_lane, n); } });
export const withLane = (v: Vec, n: number, x: Arg): Vec =>
  ({ type: "v128", emit: (f) => { v.emit(f); int(x).emit(f); f.lane(Simd.i32x4_replace_lane, n); } });
/** One bit per lane, from a comparison. */
export const vmask = (v: Vec): Int =>
  ({ type: "i32", emit: (f) => { v.emit(f); f.simd(Simd.i32x4_bitmask); } });
export const vallTrue = (v: Vec): Int =>
  ({ type: "i32", emit: (f) => { v.emit(f); f.simd(Simd.i32x4_all_true); } });
export const vany = (v: Vec): Int =>
  ({ type: "i32", emit: (f) => { v.emit(f); f.simd(Simd.v128_any_true); } });
/**
 * Loading and repeating in one instruction, which is also one on ARM (LD1R)
 * and x86 (VBROADCAST).
 */
const loadSplat = (op: number, align: number) => (address: Arg, offset = 0): Vec =>
  ({ type: "v128", emit: (f) => { int(address).emit(f); f.vmem(op, align, offset); } });
/** Load a number into every 8-, 16- or 32-bit lane. */
export const loadSplat8 = loadSplat(Simd.v128_load8_splat, 0);
export const loadSplat16 = loadSplat(Simd.v128_load16_splat, 1);
export const loadSplat32 = loadSplat(Simd.v128_load32_splat, 2);
export const loadVec = (address: Arg, offset = 0): Vec =>
  ({ type: "v128", emit: (f) => { int(address).emit(f); f.vmem(Simd.v128_load, 4, offset); } });

// ---- statements ----------------------------------------------------------------

/** A function being written. All its parameters are integers. */
export class Code {
  readonly func: Func;
  /** Runs before everything else. */
  private readonly head = new Func([], []);
  private readonly constants = new Map<string, Vec>();

  constructor(params = 0) {
    this.func = new Func(new Array<ValType>(params).fill(I32), []);
  }

  param(n: number): IntVar {
    return this.variable(n, "i32") as IntVar;
  }

  private local(type: ValType): number {
    return this.func.local(type);
  }

  private variable(index: number, type: "i32" | "v128"): IntVar | VecVar {
    return { type, index, emit: (f: Func) => f.get(index) } as IntVar | VecVar;
  }

  /** A new variable holding `v`. */
  let(v: Arg): IntVar;
  let(v: Vec): VecVar;
  let(v: Arg | Vec): IntVar | VecVar {
    const value = typeof v === "number" ? int(v) : v;
    const at = this.local(value.type === "i32" ? I32 : V128);
    value.emit(this.func);
    this.func.set(at);
    return this.variable(at, value.type);
  }

  /** The same, computed once at the start of the function. `v` can only
   *  depend on memory and on other such variables. */
  once(v: Arg): Int;
  once(v: Vec): Vec;
  once(v: Arg | Vec): Int | Vec {
    const value = typeof v === "number" ? int(v) : v;
    if (value.type === "i32" && value.constant !== undefined) return value;
    const at = this.local(value.type === "i32" ? I32 : V128);
    value.emit(this.head);
    this.head.set(at);
    return this.variable(at, value.type);
  }

  /** A vector constant. Building one takes several instructions, so each
   *  gets a variable, set at the start. */
  constant(...lanes: number[]): Vec {
    const v = vec(lanes[0], lanes[1], lanes[2], lanes[3]);
    if (lanes.every((l) => l === 0)) return v;
    const key = lanes.join();
    let held = this.constants.get(key);
    if (!held) this.constants.set(key, (held = this.once(v)));
    return held;
  }

  set(to: IntVar, v: Arg): void;
  set(to: VecVar, v: Vec): void;
  set(to: IntVar | VecVar, v: Arg | Vec): void {
    (typeof v === "number" ? int(v) : v).emit(this.func);
    this.func.set(to.index);
  }

  private store(op: readonly [number, number], address: Arg, offset: number, v: Arg): void {
    int(address).emit(this.func);
    int(v).emit(this.func);
    this.func.mem(op, offset);
  }
  store32(address: Arg, offset: number, v: Arg): void { this.store(Mem.i32_store, address, offset, v); }
  store16(address: Arg, offset: number, v: Arg): void { this.store(Mem.i32_store16, address, offset, v); }
  store8(address: Arg, offset: number, v: Arg): void { this.store(Mem.i32_store8, address, offset, v); }

  storeVec(address: Arg, offset: number, v: Vec): void {
    int(address).emit(this.func);
    v.emit(this.func);
    this.func.vmem(Simd.v128_store, 4, offset);
  }

  /**
   * If the condition is known already, there is no `if`: one side gets
   * written and the other never exists. Most of the settings that code is
   * specialized for disappear this way.
   */
  if(test: Arg, then: () => void, otherwise?: () => void): void {
    const t = int(test);
    if (t.constant !== undefined) {
      if (t.constant) then();
      else otherwise?.();
      return;
    }
    t.emit(this.func);
    this.func.if_();
    then();
    if (otherwise) {
      this.func.else_();
      otherwise();
    }
    this.func.end();
  }

  /** Code that can be left early, with leave(). */
  block(body: (exit: Label) => void): void {
    body(this.func.block());
    this.func.end();
  }

  /** Repeats when the body calls leave() with its label. */
  loop(body: (top: Label) => void): void {
    body(this.func.loop());
    this.func.end();
  }

  /** Jump to the end of a block or the start of a loop, if `test`. */
  leave(label: Label, test: Arg = 1): void {
    const t = int(test);
    if (t.constant === 0) return;
    if (t.constant !== undefined) {
      this.func.br(label);
      return;
    }
    t.emit(this.func);
    this.func.brIf(label);
  }

  /** The complete function: what once() collected, and then the rest. */
  finish(): Func {
    return this.func.prepend(this.head);
  }
}
