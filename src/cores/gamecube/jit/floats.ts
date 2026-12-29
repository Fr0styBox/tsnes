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
 *
 * リージョンの実行中、浮動小数点レジスタの値がどこに、どんな形式で置かれて
 * いるかを管理する。
 *
 * Gekko のレジスタは、2 つの倍精度数 ps0 と ps1 の組でできている。単精度の命令
 * は、結果を単精度に丸め、それを倍精度に広げて、両方に入れる。命令ごとにこの
 * とおりにすれば正しいが、無駄が多い。ほとんどの結果は、別の単精度命令に 1 回使
 * われるだけで、その命令には ps1 のコピーも、倍精度に広げることも要らない
 * からだ。そこで、結果は計算したときのまま、その型のローカル変数に置いておき、
 * それについての記録をコンパイラがここに残す。この記録を「形式（form）」と
 * 呼ぶ。本物のレジスタは、必要になったときに初めて組み立てる。
 *
 * こうすると、より良い命令も使える。オペランドが 2 つとも単精度なら、和を初め
 * から単精度で計算でき、倍精度で計算して丸めた場合と同じ結果になる。（倍精度の
 * 桁数は単精度の 2 倍より多い。それだけあれば、+ - * / についてはこのことを証明
 * できる。正確な積が必要な積和演算には当てはまらない。）
 *
 * 例えば、
 *
 *     fadds  f1, f1, f2
 *     fmuls  f1, f1, f3
 *     stfs   f1, 0(r3)
 *
 * は次のようになる。$f1 は本物のレジスタを持つローカル変数、$s1 は単精度用の
 * ローカル変数。
 *
 *     $s1 = f32.demote(f64.add($f1.lane0, $f2.lane0))
 *     $s1 = f32.demote(f64.mul(f64.promote($s1), $f3.lane0))
 *     f32.store(place, $s1)         ;; さらに NaN のテスト
 *
 * f1、f2、f3 がすべて別の単精度命令の結果なら、f32.add と f32.mul になる。最初
 * の結果の ps1 は誰も使わないので、そのための処理は何もない。
 *
 * == NaN ==
 *
 * NaN（非数、not a number）は、0/0 などの結果。ビットの並びは 2^53 - 2 通りも
 * あり、計算がそのうちのどれを返すかを、WebAssembly は決めていない。プロセッサ
 * によって違うからだ。プログラムはこのビットを見られるので、どこで動かしても
 * エミュレーターの動作が同じになるように、計算で生じた NaN はすべて、Gekko が
 * 返す NaN に置き換える。
 *
 * 結果を 1 つずつ調べると、その検査が全命令の 7 分の 1 を占めてしまう。しかし、
 * 計算に使うだけならどの NaN でも同じなので、検査はビットが使われるときまで
 * 延ばせる。つまり、レジスタをストアするときや、ビットとしてコピーするときだ。
 * ほとんどの結果は、それまでに上書きされている。しかも、1 つずつ検査する必要は
 * ない。いくつかの数の和は、そのうち 1 つでも NaN なら NaN になる。（正と負の
 * 無限大が両方あるときもそうなる。その場合は詳しく調べても何も見つからないが、
 * 害はない。）
 *
 * lfd で読み込んだ NaN は、ビットがどうであれ、そのまま残さなければならない。
 * プログラムは、数値ではないデータのコピーにも倍精度数を使う。また、fctiw は
 * 結果の整数を NaN の下位半分に入れて返す。この 2 種類は、形式の中の `nan` で
 * 区別する。
 */

import { FPR } from "../memory";
import { F32, F64, I32, Mem, Op, Simd, V128, type ValType } from "../../n64/jit/wasm";
import { type Code, Simd2 } from "./ops";

interface Form {
  /** F32: a single. F64: a double. V128: two singles, in the lower half of
   *  an f32x4. Each register has a local for each type, if needed.
   *  F32: 単精度 1 つ。F64: 倍精度 1 つ。V128: 単精度 2 つで、f32x4 の下位半分
   *  に入る。レジスタごとに、必要に応じて型ごとのローカル変数がある。 */
  readonly type: ValType;
  /** This is only ps0, and ps1 is where it always was. If not, a single is
   *  the value of both halves.
   *  true なら、これは ps0 だけの値で、ps1 は元の場所にある。false なら、1 つの
   *  単精度数が両方の値になる。 */
  readonly half: boolean;
  /** It was calculated, and could be the wrong NaN.
   *  計算で得た値で、正しくない NaN かもしれない。 */
  readonly nan: boolean;
  /** The real register has been put together already.
   *  本物のレジスタがもう組み立ててある。 */
  readonly settled: boolean;
}

/** Registers that aren't mentioned are in their real place only.
 *  ここにないレジスタの値は、本来の場所にだけある。 */
export type Forms = ReadonlyMap<number, Form>;

/** Two paths meet, where a register had these forms. If they are the same
 *  type, it's in the same local, and nothing needs to be done.
 *  2 つの経路が合流し、あるレジスタがそれぞれこの形式だった。型が同じなら同じ
 *  ローカル変数にあるので、何もしなくてよい。 */
export function meetForms(a: Form, b: Form): Form | undefined {
  if (a.type !== b.type || a.half !== b.half) return undefined;
  // A double that isn't a calculated one could be data, which must be left
  // alone, while the other's NaN must be corrected. No form says both.
  // 計算で得たのではない倍精度数は、データかもしれないので、そのまま残さなけれ
  // ばならない。一方、もう片方の NaN は直さなければならない。両方を表せる形式は
  // ない。
  if (a.type === F64 && a.nan !== b.nan) return undefined;
  return { type: a.type, half: a.half, nan: a.nan || b.nan, settled: a.settled && b.settled };
}

/** What is needed of the compiler (RegionCompiler in cpu-code.ts). Registers
 *  are called F here, by their number there.
 *  コンパイラ（cpu-code.ts の RegionCompiler）に必要な機能。ここではレジスタを
 *  F と書き、番号は cpu-code.ts でのものを使う。 */
export interface Registers {
  /** Where to write code, and the function that locals belong to.
   *  コードを書き込む先と、ローカル変数が属する関数。 */
  readonly f: Code;
  readonly main: Code;
  /** Take notes: a register is read, or changed.
   *  記録する: レジスタが読まれた、または変更された。 */
  used(F: number): void;
  changed(F: number): void;
  /** The local with the real register: f64x2.
   *  本物のレジスタを持つローカル変数: f64x2。 */
  local(F: number): number;
}

/** The NaN that Gekko returns: a double, twice, in pieces of 16 bits, and a
 *  single.
 *  Gekko が返す NaN。倍精度を 2 つ並べ、16 ビットずつに分けたものと、単精度の
 *  もの。 */
const NAN_64 = [0, 0, 0, 0x7ff8, 0, 0, 0, 0x7ff8]; // as f64x2 / f64x2 として
const NAN_32 = 0x7fc00000;

export class Floats {
  /** Forms are replaced, never modified: a copy of the map is a snapshot.
   *  形式は置き換えるだけで、書き換えることはない。だから、マップのコピーが
   *  そのままスナップショットになる。 */
  private forms = new Map<number, Form>();
  private readonly own = new Map<number, number>(); // register, type -> local / レジスタ、型 -> ローカル変数
  /** A local per type, for anyNaN(). / anyNaN()で使う、型ごとのローカル変数。 */
  private readonly sums = new Map<ValType, number>();

  /** `first` is the number of register 0; `tidy` that of a function that
   *  corrects registers in memory, `singleBits` that of ../cpu/single.ts.
   *  `first` はレジスタ 0 の番号。`tidy` はメモリ上のレジスタを直す関数の番号、
   *  `singleBits` は ../cpu/single.ts の関数の番号。 */
  constructor(
    private readonly c: Registers, private readonly first: number, private readonly tidy: number,
    private readonly singleBits: number, private readonly exactNaN: boolean,
  ) {}

  // Forms belong to a place in the program. Where a path begins, the compiler
  // restores what was true there.
  // 形式は、プログラムの中の場所に結びついている。経路の始まりで、コンパイラは
  // そこで成り立っていた形式に戻す。
  snapshot(): Forms {
    return new Map(this.forms);
  }
  restore(forms: Forms | undefined): void {
    this.forms = new Map(forms);
  }

  /** The local for this register while it has a form of this type.
   *  このレジスタがこの型の形式である間に使うローカル変数。 */
  private ownLocal(F: number, type: ValType): number {
    const key = F * 256 + type;
    let l = this.own.get(key);
    if (l === undefined) this.own.set(key, (l = this.c.main.local(type)));
    return l;
  }

  /** A local for a moment. / 一時的に使うローカル変数。 */
  private temp(type: ValType, n = 0): number {
    const key = -1 - (n * 256 + type); // the others are positive / ほかはどれも正の数
    let l = this.own.get(key);
    if (l === undefined) this.own.set(key, (l = this.c.main.local(type)));
    return l;
  }

  // ---- questions / 問い合わせ --------------------------------------------------------

  /** Is this half known to be a single?
   *  ps0 または ps1（`lane`）が単精度だと分かっているか。 */
  isSingle(F: number, lane: number): boolean {
    const form = this.forms.get(F);
    return form !== undefined && (form.type === V128 || (form.type === F32 && (lane === 0 || !form.half)));
  }
  areSingles(...registers: number[]): boolean {
    return registers.every((F) => this.isSingle(F, 0) && this.isSingle(F, 1));
  }
  /** Both halves are the same single, and it's at hand.
   *  両方が同じ単精度数で、すぐに使えるか。 */
  isOne(F: number): boolean {
    const form = this.forms.get(F);
    return form?.type === F32 && !form.half;
  }
  /** Could it be a wrong NaN? / 正しくない NaN の可能性があるか。 */
  mayBeNaN(F: number): boolean {
    return this.exactNaN && (this.forms.get(F)?.nan ?? false);
  }
  /** Is ps0 a number or a NaN that was calculated, and not data?
   *  ps0 は、数値か計算で生じた NaN のどちらかで、データではないか。 */
  isNumber(F: number): boolean {
    return this.isSingle(F, 0) || (this.forms.get(F)?.nan ?? false);
  }

  // ---- reading, to calculate: if it's a NaN, it could be any / 計算用の読み出し: NaN の種類は不定 ---

  /** Push one half, as f32. Only if isSingle().
   *  片方を f32 として積む。isSingle()のときだけ使える。 */
  single(F: number, lane: number): void {
    this.c.used(F);
    const { f } = this.c;
    if (this.forms.get(F)!.type === F32) f.get(this.ownLocal(F, F32));
    else f.get(this.ownLocal(F, V128)).lane(Simd2.f32x4_extract_lane, lane);
  }
  /** Push one half, as f64. / 片方を f64 として積む。 */
  double(F: number, lane: number): void {
    this.c.used(F);
    const { f } = this.c;
    if (this.isSingle(F, lane)) {
      this.single(F, lane);
      f.op(Op.f64_promote_f32);
    } else if (lane === 0 && this.forms.get(F)?.type === F64) f.get(this.ownLocal(F, F64));
    else f.get(this.c.local(F)).lane(Simd2.f64x2_extract_lane, lane);
  }
  /** Push one half, rounded to f32. / 片方を f32 に丸めて積む。 */
  rounded(F: number, lane: number): void {
    if (this.isSingle(F, lane)) this.single(F, lane);
    else {
      this.double(F, lane);
      this.c.f.op(Op.f32_demote_f64);
    }
  }
  /** Push both halves, as f32x4. Only if areSingles().
   *  両方を f32x4 として積む。areSingles()のときだけ使える。 */
  singles(F: number): void {
    this.c.used(F);
    const { f } = this.c;
    if (this.forms.get(F)!.type === V128) f.get(this.ownLocal(F, V128));
    else f.get(this.ownLocal(F, F32)).simd(Simd2.f32x4_splat);
  }
  /** Push both halves, as f64x2. / 両方を f64x2 として積む。 */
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
  /** Push both halves, rounded, as f32x4. / 両方を丸めて、f32x4 として積む。 */
  bothRounded(F: number): void {
    if (this.areSingles(F)) this.singles(F);
    else {
      this.doubles(F);
      this.c.f.simd(Simd2.f32x4_demote_f64x2_zero);
    }
  }

  // ---- reading the bits / ビットの読み出し ---------------------------------------------

  /** Push ps0 as f64, exactly as a GameCube would have it.
   *  ps0 を、ゲームキューブとまったく同じビットの f64 として積む。 */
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
    // (That local is free, unless the form is F64: then it has the same value
    // already.)
    // （このローカル変数は空いている。形式が F64 なら、もう同じ値が入って
    // いる。）
    f.tee(d).double(NaN).get(d).get(d).op(Op.f64_eq, Op.select);
  }
  /** Push both halves as f64x2, exactly. / 両方を、正確なビットの f64x2 として積む。 */
  exact(F: number): void {
    this.settle([F]);
    this.c.used(F);
    this.c.f.get(this.c.local(F));
  }

  /** Put the real registers together, as a GameCube would have them: both
   *  halves, as doubles, and with the right NaN.
   *  本物のレジスタを、ゲームキューブと同じ内容に組み立てる。両方とも倍精度で、
   *  NaN も正しいものにする。 */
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
   *  hardly ever otherwise.
   *  条件を積む。これらのレジスタの中に NaN があれば真。なければ、真になること
   *  はめったにない。 */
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
      // 自分自身と等しくないのは NaN だけ。ベクトルの比較では、成り立ったレーン
      // の全ビットが 1 になるので、NaN のないレーンが 2 つ並ぶと、i64 として -1
      // になる。
      f.tee(sum).get(sum);
      if (type === F32) f.op(Op.f32_ne);
      else if (type === F64) f.op(Op.f64_ne);
      else f.simd(Simd2.f32x4_eq).lane(Simd2.i64x2_extract_lane, 0).i64(-1).op(Op.i64_ne);
      if (conditions++) f.op(Op.i32_or);
    }
  }

  /** It has been checked that this isn't NaN. / これが NaN でないことは確認済み。 */
  notNaN(F: number): void {
    this.forms.set(F, { ...this.forms.get(F)!, nan: false });
  }

  // ---- writing / 書き込み ----------------------------------------------------------------

  // `nan` is false if the value can't be a wrong NaN: it was an integer, or has
  // to keep its bits (lfd), or was copied from something that couldn't be one.
  // 値が正しくない NaN ではありえないとき、`nan` は false。もともと整数
  // だったか、ビットを保たなければならないか（lfd）、正しくない NaN ではありえ
  // ないものからコピーした場合だ。

  private pop(F: number, type: ValType, half: boolean, nan: boolean): void {
    this.c.changed(F);
    this.c.f.set(this.ownLocal(F, type));
    this.forms.set(F, { type, half, nan, settled: false });
  }
  /** Pop an f32 into both halves. / f32 を取り出し、両方の値にする。 */
  setSingle(F: number, nan = true): void {
    this.pop(F, F32, false, nan);
  }
  /** Pop an f32x4 whose first two are the halves.
   *  f32x4 を取り出す。最初の 2 つが ps0 と ps1 になる。 */
  setSingles(F: number, nan = true): void {
    this.pop(F, V128, false, nan);
  }
  /** Pop the exact register, f64x2. / レジスタの正確な値を、f64x2 として取り出す。 */
  setExact(F: number): void {
    this.c.changed(F);
    this.c.f.set(this.c.local(F));
    this.forms.delete(F);
  }
  /** Before pushing what is only for ps0: make sure ps1 isn't lost.
   *  ps0 だけに入れる値を積む前に呼び、ps1 が失われないようにする。 */
  keepSecond(F: number): void {
    this.c.used(F);
    if (this.forms.get(F)?.half === false) this.settle([F]);
  }
  /** Pop an f64 into ps0. / f64 を取り出し、ps0 に入れる。 */
  setFirst(F: number, nan = true): void {
    this.pop(F, F64, true, nan);
  }
  /** Pop an f32 into ps0. / f32 を取り出し、ps0 に入れる。 */
  setFirstSingle(F: number, nan = true): void {
    this.pop(F, F32, true, nan);
  }

  // ---- memory / メモリ -------------------------------------------------------------------

  /**
   * Store registers where they belong between regions. First as they are;
   * wrong NaNs are corrected there, by a function, so that this takes hardly
   * any room here. `rare`: this is rarely executed, and small is better than
   * fast.
   *
   * レジスタを、リージョンの外での置き場所に保存する。まずそのまま書き込み、
   * 正しくない NaN は、書き込んだ先で関数が直す。こうすると、ここのコードは
   * ほとんど増えない。`rare`: めったに実行されない場所なので、速さより小ささを
   * 優先する。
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
    // ps0 用と ps1 用に、どのレジスタが対象かを 1 ビットずつで表す。
    const mask = (list: number[]): number => list.reduce((m, F) => m | (1 << (F - this.first)), 0);
    f.i32(mask(wrong)).i32(mask(wrong.filter((F) => !this.forms.get(F)!.half))).call(this.tidy);
    if (!rare) f.end();
  }

  // ---- storing singles / 単精度のストア --------------------------------------------------
  //
  // Two things can be special about a value that is to be stored as a single,
  // and both are rare: it's a NaN, which has to be the GameCube's; or it's a
  // double that doesn't fit, of which the bits that are too many have to be
  // cut off (../cpu/single.ts), while WebAssembly can only round. If the
  // value is known to be a single, a comparison with itself finds the NaN.
  // If not, make it a single and that a double again, and compare it with
  // the original: it differs in both cases.
  //
  // 単精度としてストアする値には、特別な場合が 2 つある。どちらもまれだ。1 つは
  // NaN で、ゲームキューブの NaN にしなければならない。もう 1 つは、単精度に収
  // まらない倍精度数。余ったビットを切り捨てなければならないが
  // （../cpu/single.ts）、WebAssembly には丸める命令しかない。値が単精度だと分
  // かっていれば、自分自身と比べるだけで NaN が見つかる。分かっていなければ、
  // 単精度にしてから倍精度に戻し、元の値と比べる。どちらの場合も違いが出る。

  /** Store ps0 in RAM. `place` is a local with the address.
   *  ps0 を RAM にストアする。`place` は、アドレスを持つローカル変数。 */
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

  /** Store both halves in RAM. / 両方を RAM にストアする。 */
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

  /** Push ps0 as a single's bits: for addresses that aren't in RAM.
   *  ps0 を単精度のビットとして積む。RAM にないアドレス用。 */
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

  /** The same for both, as the first two of an i32x4.
   *  両方について同じことをする。結果は i32x4 の最初の 2 つ。 */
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

  /** Is one of two singles not the same as the double it was made from?
   *  2 つの単精度数のどちらかが、元の倍精度数と違っているか。 */
  private differ(singles: number, doubles: number): void {
    const { f } = this.c;
    f.get(singles).simd(Simd2.f64x2_promote_low_f32x4).get(doubles).simd(Simd2.f64x2_eq).simd(Simd.i32x4_all_true).op(Op.i32_eqz);
  }

  /** Replace the f32 on the stack, as i32, if it's NaN. Without a jump.
   *  スタックにある f32 を、NaN なら置き換えて、i32 として残す。ジャンプは使わ
   *  ない。 */
  correctSingle(value: number): void {
    const { f } = this.c;
    if (this.exactNaN) f.tee(value).op(Op.i32_reinterpret_f32).i32(NAN_32).get(value).get(value).op(Op.f32_eq, Op.select);
    else f.op(Op.i32_reinterpret_f32);
  }
  /** The same for an f32x4. / f32x4 について同じことをする。 */
  correctSingles(value: number): void {
    if (!this.exactNaN) return;
    this.c.f.tee(value).i32(NAN_32).simd(Simd.i32x4_splat).get(value).get(value).simd(Simd2.f32x4_eq).simd(Simd.v128_bitselect);
  }
}
