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
 *
 * WebAssembly を式として書くための道具。
 *
 * wasm.ts は命令を 1 つずつ順に出力する。機械語を翻訳するにはそれが向いている。
 * 一方、RDP のコンパイラが生成するのは算術演算で、スタック操作の列よりも
 * `add(mul(a, b), 128)` のように書いてあるほうが、基準レンダラーと見比べ
 * やすい。
 *
 * Value は手順を表し、使うたびにそのコードが出力される。一度だけ計算して 2 回
 * 使いたいときは、Code.let() で変数に入れる。定数どうしの整数演算は、ここ、
 * つまりコンパイル時に済ませる。そのため、設定に合わせて特殊化したコードは自然
 * に短くなる。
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
 *
 * Wasm のスタックに値を 1 つ残すもの。
 *
 * スタックマシンのコードは、とても単純に組み合わせられる。a + b のコードは、a
 * のコード、b のコード、加算命令を順に並べたもの。だから式は、自分のコードを
 * 書き出せるオブジェクトとして表せる。そのとき、まず自分の部品にそれぞれの
 * コードを書き出させる。
 *
 *   add(mul(a, b), 128).emit(f)
 *     -> a.emit  b.emit  i32.mul  i32.const 128  i32.add
 */
interface Value {
  readonly emit: (f: Func) => void;
}
/** A 32-bit integer. / 32 ビット整数。 */
export interface Int extends Value {
  readonly type: "i32";
  /** Set if known at compile time. / コンパイル時に値がわかっていれば入る。 */
  readonly constant?: number;
}
/** A 128-bit vector, nearly always of four 32-bit integers.
 *  128 ビットのベクトル。ほとんどの場合、32 ビット整数 4 個。 */
export interface Vec extends Value {
  readonly type: "v128";
}
export type IntVar = Int & { readonly index: number };
export type VecVar = Vec & { readonly index: number };
type Arg = Int | number;

// ---- integers / 整数 -----------------------------------------------------------

export const int = (v: Arg): Int =>
  typeof v === "number" ? { type: "i32", constant: v | 0, emit: (f) => f.i32(v) } : v;

/**
 * An operation on two integers. `fold` does the same in JavaScript, for when
 * both are constants; `unit` is the right-hand side that changes nothing, as
 * in x + 0, x * 1 or x << 0. That is as much optimizing as is needed here:
 * the browser's compiler does the rest, but it can't know about settings, and
 * we can.
 *
 * 2 つの整数の演算。`fold` は同じ計算を JavaScript で行う関数で、両方が定数の
 * ときに使う。`unit` は、右辺に来ても結果が変わらない値（x + 0、x * 1、x << 0
 * など）。ここで必要な最適化はこれだけ。残りはブラウザのコンパイラがやって
 * くれる。ただし、設定の値はブラウザにはわからず、ここでしか利用できない。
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
/** Arithmetic and logical shift right. / 算術右シフトと論理右シフト。 */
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

/** `test ? a : b`, evaluating both. / `test ? a : b`。両方とも計算する。 */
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

/** These use an argument twice: pass variables or constants.
 *  引数を 2 回使うので、変数か定数を渡すこと。 */
export const min = (a: Arg, b: Arg): Int => select(lt(a, b), a, b);
export const max = (a: Arg, b: Arg): Int => select(gt(a, b), a, b);

/**
 * Loads take the address from the stack and add `offset`, which is part of
 * the instruction. That addition is free on all common processors, so fixed
 * addresses such as tables belong there.
 *
 * ロードはスタックからアドレスを取り、命令に含まれる `offset` を足す。この加算
 * は、一般的なプロセッサならどれでもコストがかからない。テーブルなどの固定
 * アドレスは `offset` に入れるとよい。
 */
const load = (op: readonly [number, number]) => (address: Arg, offset = 0): Int => ({
  type: "i32",
  emit: (f) => { int(address).emit(f); f.mem(op, offset); },
});
export const load32 = load(Mem.i32_load);
export const load16 = load(Mem.i32_load16_u);
export const load8 = load(Mem.i32_load8_u);

// ---- vectors / ベクトル --------------------------------------------------------

/**
 * A constant of four 32-bit lanes. Fewer arguments repeat: vec(a) is a a a a,
 * vec(a, b) is a b a b.
 *
 * 32 ビットのレーン 4 つからなる定数。引数が少なければ繰り返す。vec(a) は 4 つ
 * とも a、vec(a, b) は a b a b になる。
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

/** For operations on 8- and 16-bit lanes, or on floats, by opcode.
 *  8 ビットや 16 ビットのレーン、または浮動小数点数の演算用。オペコードで指定
 *  する。 */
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
/** Comparisons give all ones or all zeros per lane.
 *  比較の結果は、レーンごとにすべて 1 かすべて 0。 */
export const veq = vbinary(Simd.i32x4_eq);
export const vne = vbinary(Simd.i32x4_ne);
export const vlt = vbinary(Simd.i32x4_lt_s);
export const vgt = vbinary(Simd.i32x4_gt_s);
export const vge = vbinary(Simd.i32x4_ge_s);
/** Multiply as 16-bit lanes and add neighbours: lane = a0*b0 + a1*b1.
 *  16 ビットのレーンとして掛け、隣どうしを足す: レーン = a0*b0 + a1*b1。 */
export const vdot = vbinary(Simd.i32x4_dot_i16x8_s);
/** All lanes shift by the same amount. / どのレーンも同じ量だけシフトする。 */
export const vshl = vshift(Simd.i32x4_shl);
export const vshr = vshift(Simd.i32x4_shr_s);
export const vshrU = vshift(Simd.i32x4_shr_u);

/** Bit by bit: `mask ? a : b`. / ビットごとの `mask ? a : b`。 */
export const vpick = (mask: Vec, a: Vec, b: Vec): Vec => ({
  type: "v128",
  emit: (f) => { a.emit(f); b.emit(f); mask.emit(f); f.simd(Simd.v128_bitselect); },
});
/** Lanes 0-3 of `a` and 4-7 of `b`, in any order.
 *  `a` のレーン（0〜3）と `b` のレーン（4〜7）を、好きな順に並べる。 */
export const vshuffle = (a: Vec, b: Vec, lanes: readonly number[]): Vec => ({
  type: "v128",
  emit: (f) => { a.emit(f); b.emit(f); f.shuffle(lanes.flatMap((l) => [l * 4, l * 4 + 1, l * 4 + 2, l * 4 + 3])); },
});
/** The same with 16-bit lanes, 0-7 and 8-15.
 *  16 ビットのレーン（0〜7 と 8〜15）で同じことをする。 */
export const vshuffle16 = (a: Vec, b: Vec, lanes: readonly number[]): Vec => ({
  type: "v128",
  emit: (f) => { a.emit(f); b.emit(f); f.shuffle16(lanes); },
});
/** And with bytes, 0-15 and 16-31. / バイト単位（0〜15 と 16〜31）の場合。 */
export const vshuffle8 = (a: Vec, b: Vec, bytes: readonly number[]): Vec => ({
  type: "v128",
  emit: (f) => { a.emit(f); b.emit(f); f.shuffle(bytes); },
});
/** Pick bytes by the numbers in `from`; 16 and up give zero. If `from` is a
 *  variable, this is faster than any but the most regular shuffles.
 *  `from` に書かれた番号のバイトを選ぶ。16 以上の番号は 0 になる。`from` が変数
 *  なら、よほど規則的な並べ替え以外は shuffle よりもこちらが速い。 */
export const vswizzle = vbinary(Simd.i8x16_swizzle);

export const lane = (v: Vec, n: number): Int =>
  ({ type: "i32", emit: (f) => { v.emit(f); f.lane(Simd.i32x4_extract_lane, n); } });
export const withLane = (v: Vec, n: number, x: Arg): Vec =>
  ({ type: "v128", emit: (f) => { v.emit(f); int(x).emit(f); f.lane(Simd.i32x4_replace_lane, n); } });
/** One bit per lane, from a comparison.
 *  比較の結果から、レーンごとに 1 ビットを取り出す。 */
export const vmask = (v: Vec): Int =>
  ({ type: "i32", emit: (f) => { v.emit(f); f.simd(Simd.i32x4_bitmask); } });
export const vallTrue = (v: Vec): Int =>
  ({ type: "i32", emit: (f) => { v.emit(f); f.simd(Simd.i32x4_all_true); } });
export const vany = (v: Vec): Int =>
  ({ type: "i32", emit: (f) => { v.emit(f); f.simd(Simd.v128_any_true); } });
/**
 * Loading and repeating in one instruction, which is also one on ARM (LD1R)
 * and x86 (VBROADCAST).
 *
 * ロードと全レーンへのコピーを 1 命令で行う。ARM（LD1R）でも x86（VBROADCAST）
 * でも 1 命令になる。
 */
const loadSplat = (op: number, align: number) => (address: Arg, offset = 0): Vec =>
  ({ type: "v128", emit: (f) => { int(address).emit(f); f.vmem(op, align, offset); } });
/** Load a number into every 8-, 16- or 32-bit lane.
 *  1 つの数を読み込み、8 ビット、16 ビット、32 ビットの全レーンに入れる。 */
export const loadSplat8 = loadSplat(Simd.v128_load8_splat, 0);
export const loadSplat16 = loadSplat(Simd.v128_load16_splat, 1);
export const loadSplat32 = loadSplat(Simd.v128_load32_splat, 2);
export const loadVec = (address: Arg, offset = 0): Vec =>
  ({ type: "v128", emit: (f) => { int(address).emit(f); f.vmem(Simd.v128_load, 4, offset); } });

// ---- statements / 文 -----------------------------------------------------------

/** A function being written. All its parameters are integers.
 *  作成中の関数。引数はすべて整数。 */
export class Code {
  readonly func: Func;
  /** Runs before everything else. / ほかのどのコードよりも先に実行される。 */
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

  /** A new variable holding `v`. / `v` の値を入れた新しい変数。 */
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
   *  depend on memory and on other such variables.
   *  同じだが、関数の先頭で 1 回だけ計算する。`v` が依存してよいのは、メモリ
   *  と、同じように作った変数だけ。 */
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
   *  gets a variable, set at the start.
   *  ベクトルの定数。作るのに数命令かかるので、それぞれ変数に入れ、関数の先頭で
   *  設定する。 */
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
   *
   * 条件の値がすでにわかっていれば、`if` は出力しない。片方だけを書き出し、もう
   * 片方は最初から存在しない。コードを特殊化するときの設定は、ほとんどが
   * こうして消える。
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

  /** Code that can be left early, with leave(). / leave() で途中から抜けられるコード。 */
  block(body: (exit: Label) => void): void {
    body(this.func.block());
    this.func.end();
  }

  /** Repeats when the body calls leave() with its label.
   *  本体が leave() にこのラベルを渡して呼ぶと、先頭に戻って繰り返す。 */
  loop(body: (top: Label) => void): void {
    body(this.func.loop());
    this.func.end();
  }

  /** Jump to the end of a block or the start of a loop, if `test`.
   *  `test` が成り立てば、ブロックの末尾かループの先頭へジャンプする。 */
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

  /** The complete function: what once() collected, and then the rest.
   *  完成した関数。once() で集めたコードの後に、残りが続く。 */
  finish(): Func {
    return this.func.prepend(this.head);
  }
}
