/**
 * Where the values of floating point registers are while a region runs, and
 * in what format.
 *
 * A Gekko register is a pair of doubles, ps0 and ps1. Its instructions for
 * single precision round the result to a single, widen it to a double, and
 * put that in both halves. Doing exactly this for each instruction is
 * correct and wasteful: most results are used once, by another instruction
 * for singles, and that one doesn't care about the copy in ps1 or the
 * widening. So a result stays as it was calculated, in a local of its own
 * type, and the compiler keeps a note about it here, its "form". The real
 * register is only put together when something needs it.
 *
 * It also allows better instructions: with two singles as operands, a sum
 * can be calculated with singles right away, and gives the same result as
 * calculating with doubles and rounding. (A double has more than twice as
 * many digits as a single, which is enough to prove that for + - * and /.
 * It isn't true for multiply-add, which needs the exact product.)
 *
 * For example,
 *
 *     fadds  f1, f1, f2
 *     fmuls  f1, f1, f3
 *     stfs   f1, 0(r3)
 *
 * becomes this, where $f1 is the local with the real register and $s1 one for
 * a single:
 *
 *     $s1 = f32.demote(f64.add($f1.lane0, $f2.lane0))
 *     $s1 = f32.demote(f64.mul(f64.promote($s1), $f3.lane0))
 *     f32.store(place, $s1)         ;; and a test for NaN
 *
 * If all of f1, f2 and f3 came from other instructions for singles, it would be
 * f32.add and f32.mul. Nothing is done for the ps1 of the first result, as
 * nobody asks for it.
 *
 * == NaN ==
 *
 * NaN, "not a number", is the result of 0/0 and the like. There are many of
 * them, 2^53 - 2 different patterns of bits, and WebAssembly leaves open
 * which one a calculation returns, because processors differ. Programs can
 * look at the bits, so for the emulator to do the same thing everywhere,
 * each NaN that was calculated is replaced by the one that Gekko returns.
 *
 * Checking each result for this would be a seventh of all instructions. But for
 * calculating it doesn't matter which NaN it is, so the check can wait until
 * the bits are used: when the register is stored, or copied as bits. Most
 * results have been overwritten by then. And it needn't be a check for each:
 * the sum of some numbers is NaN if one of them is. (Or if there are
 * infinities of both signs. Then we look closely for nothing, no harm done.)
 *
 * NaNs that were loaded with lfd must be left alone, whatever their bits:
 * programs use doubles to copy data that isn't numbers at all, and fctiw
 * returns its integer in the lower half of a NaN. `nan` in a form tells one
 * kind from the other.
 */

import { FPR } from "../memory";
import { F32, F64, I32, Mem, Op, Simd, V128, type ValType } from "../../n64/jit/wasm";
import { type Code, Simd2 } from "./ops";

interface Form {
  /** F32: a single. F64: a double. V128: two singles, in the lower half of
   *  an f32x4. Each register has a local for each type, if needed. */
  readonly type: ValType;
  /** This is only ps0, and ps1 is where it always was. If not, a single is
   *  the value of both halves. */
  readonly half: boolean;
  /** It was calculated, and could be the wrong NaN. */
  readonly nan: boolean;
  /** The real register has been put together already. */
  readonly settled: boolean;
}

/** Registers that aren't mentioned are in their real place only. */
export type Forms = ReadonlyMap<number, Form>;

/** Two paths meet, where a register had these forms. If they are the same
 *  type, it's in the same local, and nothing needs to be done. */
export function meetForms(a: Form, b: Form): Form | undefined {
  if (a.type !== b.type || a.half !== b.half) return undefined;
  // A double that isn't a calculated one could be data, which must be left
  // alone, while the other's NaN must be corrected. No form says both.
  if (a.type === F64 && a.nan !== b.nan) return undefined;
  return { type: a.type, half: a.half, nan: a.nan || b.nan, settled: a.settled && b.settled };
}

/** What is needed of the compiler (RegionCompiler in cpu-code.ts). Registers
 *  are called F here, by their number there. */
export interface Registers {
  /** Where to write code, and the function that locals belong to. */
  readonly f: Code;
  readonly main: Code;
  /** Take notes: a register is read, or changed. */
  used(F: number): void;
  changed(F: number): void;
  /** The local with the real register: f64x2. */
  local(F: number): number;
}

/** The NaN that Gekko returns: a double, twice, in pieces of 16 bits, and a
 *  single. */
const NAN_64 = [0, 0, 0, 0x7ff8, 0, 0, 0, 0x7ff8]; // as f64x2
const NAN_32 = 0x7fc00000;

export class Floats {
  /** Forms are replaced, never modified: a copy of the map is a snapshot. */
  private forms = new Map<number, Form>();
  private readonly own = new Map<number, number>(); // register, type -> local
  /** A local per type, for anyNaN(). */
  private readonly sums = new Map<ValType, number>();

  /** `first` is the number of register 0; `tidy` that of a function that
   *  corrects registers in memory, `singleBits` that of ../cpu/single.ts. */
  constructor(
    private readonly c: Registers, private readonly first: number, private readonly tidy: number,
    private readonly singleBits: number, private readonly exactNaN: boolean,
  ) {}

  // Forms belong to a place in the program. Where a path begins, the compiler
  // restores what was true there.
  snapshot(): Forms {
    return new Map(this.forms);
  }
  restore(forms: Forms | undefined): void {
    this.forms = new Map(forms);
  }

  /** The local for this register while it has a form of this type. */
  private ownLocal(F: number, type: ValType): number {
    const key = F * 256 + type;
    let l = this.own.get(key);
    if (l === undefined) this.own.set(key, (l = this.c.main.local(type)));
    return l;
  }

  /** A local for a moment. */
  private temp(type: ValType, n = 0): number {
    const key = -1 - (n * 256 + type); // the others are positive
    let l = this.own.get(key);
    if (l === undefined) this.own.set(key, (l = this.c.main.local(type)));
    return l;
  }

  // ---- questions ---------------------------------------------------------------------

  /** Is this half known to be a single? */
  isSingle(F: number, lane: number): boolean {
    const form = this.forms.get(F);
    return form !== undefined && (form.type === V128 || (form.type === F32 && (lane === 0 || !form.half)));
  }
  areSingles(...registers: number[]): boolean {
    return registers.every((F) => this.isSingle(F, 0) && this.isSingle(F, 1));
  }
  /** Both halves are the same single, and it's at hand. */
  isOne(F: number): boolean {
    const form = this.forms.get(F);
    return form?.type === F32 && !form.half;
  }
  /** Could it be a wrong NaN? */
  mayBeNaN(F: number): boolean {
    return this.exactNaN && (this.forms.get(F)?.nan ?? false);
  }
  /** Is ps0 a number or a NaN that was calculated, and not data? */
  isNumber(F: number): boolean {
    return this.isSingle(F, 0) || (this.forms.get(F)?.nan ?? false);
  }

  // ---- reading, to calculate: if it's a NaN, it could be any ---------------------------

  /** Push one half, as f32. Only if isSingle(). */
  single(F: number, lane: number): void {
    this.c.used(F);
    const { f } = this.c;
    if (this.forms.get(F)!.type === F32) f.get(this.ownLocal(F, F32));
    else f.get(this.ownLocal(F, V128)).lane(Simd2.f32x4_extract_lane, lane);
  }
  /** Push one half, as f64. */
  double(F: number, lane: number): void {
    this.c.used(F);
    const { f } = this.c;
    if (this.isSingle(F, lane)) {
      this.single(F, lane);
      f.op(Op.f64_promote_f32);
    } else if (lane === 0 && this.forms.get(F)?.type === F64) f.get(this.ownLocal(F, F64));
    else f.get(this.c.local(F)).lane(Simd2.f64x2_extract_lane, lane);
  }
  /** Push one half, rounded to f32. */
  rounded(F: number, lane: number): void {
    if (this.isSingle(F, lane)) this.single(F, lane);
    else {
      this.double(F, lane);
      this.c.f.op(Op.f32_demote_f64);
    }
  }
  /** Push both halves, as f32x4. Only if areSingles(). */
  singles(F: number): void {
    this.c.used(F);
    const { f } = this.c;
    if (this.forms.get(F)!.type === V128) f.get(this.ownLocal(F, V128));
    else f.get(this.ownLocal(F, F32)).simd(Simd2.f32x4_splat);
  }
  /** Push both halves, as f64x2. */
  doubles(F: number): void {
    this.c.used(F);
    const { f } = this.c;
    const form = this.forms.get(F);
    if (!form || form.settled) f.get(this.c.local(F));
    else if (form.half) {
      f.get(this.c.local(F));
      this.double(F, 0);
      f.lane(Simd2.f64x2_replace_lane, 0);
    } else if (form.type === V128) f.get(this.ownLocal(F, V128)).simd(Simd2.f64x2_promote_low_f32x4);
    else f.get(this.ownLocal(F, F32)).op(Op.f64_promote_f32).simd(Simd2.f64x2_splat);
  }
  /** Push both halves, rounded, as f32x4. */
  bothRounded(F: number): void {
    if (this.areSingles(F)) this.singles(F);
    else {
      this.doubles(F);
      this.c.f.simd(Simd2.f32x4_demote_f64x2_zero);
    }
  }

  // ---- reading the bits ----------------------------------------------------------------

  /** Push ps0 as f64, exactly as a GameCube would have it. */
  bits(F: number): void {
    const { f } = this.c;
    const form = this.forms.get(F);
    if (!form || form.settled) {
      this.c.used(F);
      f.get(this.c.local(F)).lane(Simd2.f64x2_extract_lane, 0);
      return;
    }
    this.double(F, 0);
    if (!this.mayBeNaN(F)) return;
    // d === d ? d : NaN
    const d = this.ownLocal(F, F64);
    // (No harm in using that local, unless the form is F64: then it's the same value.)
    f.tee(d).double(NaN).get(d).get(d).op(Op.f64_eq, Op.select);
  }
  /** Push both halves as f64x2, exactly. */
  exact(F: number): void {
    this.settle([F]);
    this.c.used(F);
    this.c.f.get(this.c.local(F));
  }

  /** Put the real registers together, as a GameCube would have them: both
   *  halves, as doubles, and with the right NaN. */
  settle(registers: readonly number[]): void {
    const { f } = this.c;
    const open = registers.filter((F) => this.forms.get(F)?.settled === false);
    for (const F of open) {
      this.doubles(F);
      f.set(this.c.local(F));
    }
    const wrong = open.filter((F) => this.mayBeNaN(F));
    if (wrong.length) {
      this.anyNaN(wrong);
      f.unlikely().if_();
      for (const F of wrong) {
        const l = this.c.local(F);
        if (this.forms.get(F)!.half) {
          f.get(l);
          this.bits(F);
          f.lane(Simd2.f64x2_replace_lane, 0).set(l);
        } else f.get(l).v128(NAN_64).get(l).get(l).simd(Simd2.f64x2_eq).simd(Simd.v128_bitselect).set(l);
      }
      f.end();
    }
    for (const F of open) this.forms.set(F, { ...this.forms.get(F)!, settled: true });
  }

  /** Push a condition: true if there is a NaN among these registers, and
   *  hardly ever otherwise. */
  anyNaN(registers: readonly number[]): void {
    const { f } = this.c;
    let conditions = 0;
    for (const [type, add] of [[F32, Op.f32_add], [F64, Op.f64_add], [V128, 0]] as const) {
      const group = registers.filter((F) => this.forms.get(F)!.type === type);
      if (group.length === 0) continue;
      group.forEach((F, i) => {
        f.get(this.ownLocal(F, type));
        if (i === 0) return;
        if (add) f.op(add);
        else f.simd(Simd2.f32x4_add);
      });
      let sum = this.sums.get(type);
      if (sum === undefined) this.sums.set(type, (sum = this.c.main.local(type)));
      // Only a NaN isn't equal to itself. A comparison of vectors makes all ones
      // of each lane where it's true, so two lanes without NaN are -1 as an i64.
      f.tee(sum).get(sum);
      if (type === F32) f.op(Op.f32_ne);
      else if (type === F64) f.op(Op.f64_ne);
      else f.simd(Simd2.f32x4_eq).lane(Simd2.i64x2_extract_lane, 0).i64(-1).op(Op.i64_ne);
      if (conditions++) f.op(Op.i32_or);
    }
  }

  /** It has been checked that this isn't NaN. */
  notNaN(F: number): void {
    this.forms.set(F, { ...this.forms.get(F)!, nan: false });
  }

  // ---- writing ---------------------------------------------------------------------------

  // `nan` is false if the value can't be a wrong NaN: it was an integer, or has
  // to keep its bits (lfd), or was copied from something that couldn't be one.

  private pop(F: number, type: ValType, half: boolean, nan: boolean): void {
    this.c.changed(F);
    this.c.f.set(this.ownLocal(F, type));
    this.forms.set(F, { type, half, nan, settled: false });
  }
  /** Pop an f32 into both halves. */
  setSingle(F: number, nan = true): void {
    this.pop(F, F32, false, nan);
  }
  /** Pop an f32x4 whose first two are the halves. */
  setSingles(F: number, nan = true): void {
    this.pop(F, V128, false, nan);
  }
  /** Pop the exact register, f64x2. */
  setExact(F: number): void {
    this.c.changed(F);
    this.c.f.set(this.c.local(F));
    this.forms.delete(F);
  }
  /** Before pushing what is only for ps0: make sure ps1 isn't lost. */
  keepSecond(F: number): void {
    this.c.used(F);
    if (this.forms.get(F)?.half === false) this.settle([F]);
  }
  /** Pop an f64 into ps0. */
  setFirst(F: number, nan = true): void {
    this.pop(F, F64, true, nan);
  }
  /** Pop an f32 into ps0. */
  setFirstSingle(F: number, nan = true): void {
    this.pop(F, F32, true, nan);
  }

  // ---- memory ----------------------------------------------------------------------------

  /**
   * Store registers where they belong between regions. First as they are;
   * wrong NaNs are corrected there, by a function, so that this takes hardly
   * any room here. `rare`: this is rarely executed, and small is better than
   * fast.
   */
  store(registers: readonly number[], rare: boolean): void {
    const { f } = this.c;
    const wrong: number[] = [];
    for (const F of registers) {
      f.i32(0);
      this.doubles(F);
      f.vmem(Simd.v128_store, 4, FPR + 16 * (F - this.first));
      if (this.forms.get(F)?.settled === false && this.mayBeNaN(F)) wrong.push(F);
    }
    if (wrong.length === 0) return;
    if (!rare) {
      this.anyNaN(wrong);
      f.unlikely().if_();
    }
    // For each half, which registers: a bit each.
    const mask = (list: number[]): number => list.reduce((m, F) => m | (1 << (F - this.first)), 0);
    f.i32(mask(wrong)).i32(mask(wrong.filter((F) => !this.forms.get(F)!.half))).call(this.tidy);
    if (!rare) f.end();
  }

  // ---- storing singles -------------------------------------------------------------------
  //
  // Two things can be special about a value that is to be stored as a single,
  // and both are rare: it's a NaN, which has to be the GameCube's; or it's a
  // double that doesn't fit, of which the bits that are too many have to be
  // cut off (../cpu/single.ts), while WebAssembly can only round. If the
  // value is known to be a single, a comparison with itself finds the NaN.
  // If not, make it a single and that a double again, and compare it with
  // the original: it differs in both cases.

  /** Store ps0 in RAM. `place` is a local with the address. */
  storeFirst(place: number, offset: number, F: number): void {
    const { f } = this.c;
    const value = this.temp(F32);
    if (this.isSingle(F, 0)) {
      this.single(F, 0);
      f.set(value).get(place).get(value).mem(Mem.f32_store, offset);
      if (!this.exactNaN) return;
      f.get(value).get(value).op(Op.f32_ne).unlikely().if_();
      f.get(place).i32(NAN_32).mem(Mem.i32_store, offset).end();
      return;
    }
    const exact = this.temp(F64);
    this.double(F, 0);
    f.tee(exact).op(Op.f32_demote_f64).set(value).get(place).get(value).mem(Mem.f32_store, offset);
    f.get(value).op(Op.f64_promote_f32).get(exact).op(Op.f64_ne).unlikely().if_();
    f.get(place).get(exact).call(this.singleBits).mem(Mem.i32_store, offset).end();
  }

  /** Store both halves in RAM. */
  storeBoth(place: number, offset: number, F: number): void {
    const { f } = this.c;
    const value = this.temp(V128);
    const store = (): void => void f.get(place).get(value).vmem(Simd.v128_store64_lane, 2, offset).byte(0);
    if (this.areSingles(F)) {
      this.singles(F);
      f.set(value);
      store();
      if (!this.exactNaN) return;
      f.get(value).get(value).simd(Simd2.f32x4_eq).lane(Simd2.i64x2_extract_lane, 0).i64(-1).op(Op.i64_ne);
      f.unlikely().if_();
      f.get(value);
      this.correctSingles(value);
      f.set(value);
      store();
      f.end();
      return;
    }
    const exact = this.temp(V128, 1);
    this.doubles(F);
    f.tee(exact).simd(Simd2.f32x4_demote_f64x2_zero).set(value);
    store();
    this.differ(value, exact);
    f.unlikely().if_();
    for (const lane of [0, 1]) {
      f.get(place).get(exact).lane(Simd2.f64x2_extract_lane, lane).call(this.singleBits).mem(Mem.i32_store, offset + 4 * lane);
    }
    f.end();
  }

  /** Push ps0 as a single's bits: for addresses that aren't in RAM. */
  firstBits(F: number): void {
    const { f } = this.c;
    const value = this.temp(F32);
    if (this.isSingle(F, 0)) {
      this.single(F, 0);
      this.correctSingle(value);
      return;
    }
    const exact = this.temp(F64);
    this.double(F, 0);
    f.tee(exact).op(Op.f32_demote_f64).tee(value).op(Op.f64_promote_f32).get(exact).op(Op.f64_ne).unlikely().if_(I32);
    f.get(exact).call(this.singleBits).else_().get(value).op(Op.i32_reinterpret_f32).end();
  }

  /** The same for both, as the first two of an i32x4. */
  bothBits(F: number): void {
    const { f } = this.c;
    const value = this.temp(V128);
    if (this.areSingles(F)) {
      this.singles(F);
      this.correctSingles(value);
      return;
    }
    const exact = this.temp(V128, 1);
    this.doubles(F);
    f.tee(exact).simd(Simd2.f32x4_demote_f64x2_zero).set(value);
    this.differ(value, exact);
    f.unlikely().if_(V128);
    for (const lane of [0, 1]) {
      f.get(exact).lane(Simd2.f64x2_extract_lane, lane).call(this.singleBits);
      if (lane === 0) f.simd(Simd.i32x4_splat);
      else f.lane(Simd.i32x4_replace_lane, 1);
    }
    f.else_().get(value).end();
  }

  /** Is one of two singles not the same as the double it was made from? */
  private differ(singles: number, doubles: number): void {
    const { f } = this.c;
    f.get(singles).simd(Simd2.f64x2_promote_low_f32x4).get(doubles).simd(Simd2.f64x2_eq).simd(Simd.i32x4_all_true).op(Op.i32_eqz);
  }

  /** Replace the f32 on the stack, as i32, if it's NaN. Without a jump. */
  correctSingle(value: number): void {
    const { f } = this.c;
    if (this.exactNaN) f.tee(value).op(Op.i32_reinterpret_f32).i32(NAN_32).get(value).get(value).op(Op.f32_eq, Op.select);
    else f.op(Op.i32_reinterpret_f32);
  }
  /** The same for an f32x4. */
  correctSingles(value: number): void {
    if (!this.exactNaN) return;
    this.c.f.tee(value).i32(NAN_32).simd(Simd.i32x4_splat).get(value).get(value).simd(Simd2.f32x4_eq).simd(Simd.v128_bitselect);
  }
}
