/**
 * COP1, the VR4300's floating-point unit: 32 registers of its own, and
 * arithmetic on singles (32 bits) and doubles (64). The CPU hands it all
 * instructions with opcode 0x11. How results are rounded, and what makes one
 * "inexact" or "invalid", is in float.ts.
 *
 * == The control register, FCR31 ==
 *
 *   24     FS: tiny results become zero
 *   23     C: the last comparison was true. Branches test this.
 *   17-12  cause: what the last operation had to report
 *   11-7   enables: which of those should be exceptions
 *   6-2    flags: what any operation had to report since they were cleared
 *   1-0    rounding mode
 *
 * Cause has one bit more, "unimplemented": the FPU gives up, always with an
 * exception. In the other fields the order is the same: invalid, division by
 * zero, overflow, underflow, inexact.
 *
 * Games run with FS on and exceptions for "invalid" only, as libultra sets it
 * up. What they never see is that nearly every calculation is inexact.
 *
 * == Two layouts for the registers ==
 *
 * Status.FR says if there are 32 registers of 64 bits, or 16 of them, which
 * is what older MIPS processors had. Then doubles have even numbers, and odd
 * ones mean the upper half of the register before. That goes for loads,
 * stores and moves. Arithmetic is less consistent: it ignores the lowest bit
 * of the first operand's number, but not of the others'.
 *
 * == NaN ==
 *
 * Every operation that produces one produces the VR4300's own, which is
 * signaling: MIPS of that age has "quiet" the other way round from everyone
 * else. It must not be left to the host, where the bits differ between
 * processors, or a movie could replay differently on another machine.
 *
 * VR4300 の浮動小数点ユニット（FPU）、COP1。専用のレジスタを 32 本持ち、単精度
 * （32 ビット）と倍精度（64 ビット）の演算をする。CPU は、オペコードが 0x11 の
 * 命令をすべてここに渡す。結果の丸め方と、「inexact」（不正確）や「invalid」
 * （無効）になる条件は、float.ts にある。
 *
 * == 制御レジスタ FCR31 ==
 *
 *   24     FS: 小さすぎる結果を 0 にする
 *   23     C: 直前の比較が真だった。分岐命令が調べる。
 *   17-12  cause: 直前の演算が報告した内容
 *   11-7   enables: そのうち例外にするもの
 *   6-2    flags: 前回クリアしてから、演算が報告した内容すべて
 *   1-0    丸めモード
 *
 * cause には、ほかより 1 ビット多く「unimplemented」（未実装）がある。FPU が
 * 計算をあきらめたことを示し、必ず例外になる。それ以外の並び順はどのフィールド
 * も同じで、invalid（無効）、0 での除算、オーバーフロー、アンダーフロー、
 * inexact（不正確）の順。
 *
 * ゲームは、libultra の初期設定のとおり、FS をオンにし、例外は「invalid」だけを
 * 有効にして動く。ほとんどの計算は inexact になるが、ゲームがそれに気づくことは
 * ない。
 *
 * == レジスタの 2 つの配置 ==
 *
 * 64 ビットのレジスタが 32 本あるか、16 本あるかは、Status.FR で決まる。16 本
 * というのは、古い MIPS プロセッサと同じ配置。この場合、倍精度は偶数番号を
 * 使い、奇数番号は 1 つ前のレジスタの上位 32 ビットを指す。ロード、ストア、転送
 * ではそうなる。演算にはあまり一貫性がなく、1 つ目のオペランドの番号は最下位
 * ビットを無視するが、ほかのオペランドでは無視しない。
 *
 * == NaN ==
 *
 * 結果が NaN になる演算は、必ず VR4300 独自の NaN を返す。これは signaling NaN
 * で、当時の MIPS では、"quiet"の表し方がほかのプロセッサと逆だった。NaN の生成
 * をホストに任せてはいけない。ビットの並びがプロセッサごとに違うので、ムービー
 * の再生結果が別のマシンで変わってしまう。
 */

import { CODE_TABLE_SIZE, CPU_FCR31, CPU_FPR, CPU_FPU_DOUBLES, CPU_FPU_LAST, CPU_FPU_SINGLES } from "../memory";
import { EXC_CPU, EXC_FPE, type VR4300 } from "./cpu";
import { FloatMath, INVALID, MIN_NORMAL_D, MIN_NORMAL_S, Round, UNIMPLEMENTED } from "./float";

/** The VR4300's NaN: single, and the two halves of the double.
 *  VR4300 の NaN。単精度の値と、倍精度の上位と下位。 */
export const NAN_S = 0x7fbfffff;
export const NAN_D_HI = 0x7ff7ffff;
export const NAN_D_LO = 0xffffffff;

/** Bits of FCR31. / FCR31 のビット。 */
export const FCR_FS = 1 << 24;
export const FCR_CONDITION = 1 << 23;
const CAUSE = 0x3f000;
const WRITABLE = 0x0183ffff;

/** In CPU_FPU_LAST: an instruction that had nothing to report.
 *  CPU_FPU_LAST の値: 報告することのない命令だった。 */
export const NOTHING = 1;

export class Cop1 {
  private readonly f64: Float64Array; // 32 doubles / 倍精度 32 個
  private readonly f32: Float32Array; // 64 singles / 単精度 64 個
  private readonly u32: Uint32Array; //  64 words / 64 ワード
  private readonly i32: Int32Array;

  /** FCR31, then Status.FR in the form compiled code wants (memory.ts).
   *  FCR31。その次は、コンパイルされたコードが使う形にした Status.FR
   *  （memory.ts）。 */
  private readonly control: Uint32Array;
  /** Status.FR: 32 independent 64-bit registers when set.
   *  Status.FR。セットされていれば、独立した 64 ビットのレジスタが 32 本ある。 */
  get fr(): boolean {
    return this.control[1] !== 0;
  }
  set fr(on: boolean) {
    this.control[1] = on ? CODE_TABLE_SIZE / 2 : 0;
  }
  /** The whole of FCR31. In here, control[0] will do if it isn't about the
   *  cause: that may be out of date after compiled code.
   *  FCR31 全体。このファイルの中では、cause に関係がなければ control[0]を使え
   *  ばよい。cause だけは、コンパイルされたコードを実行した後で古くなっている
   *  ことがある。 */
  get fcr31(): number {
    if (this.last[0] !== 0) this.catchUp();
    return this.control[0];
  }
  set fcr31(v: number) {
    this.control[0] = v;
    this.last[0] = 0;
  }
  private readonly last: Uint32Array;

  private readonly math = new FloatMath();

  constructor(private readonly cpu: VR4300, private readonly buf: ArrayBuffer) {
    this.f64 = new Float64Array(buf, CPU_FPR, 32);
    this.f32 = new Float32Array(buf, CPU_FPR, 64);
    this.u32 = new Uint32Array(buf, CPU_FPR, 64);
    this.i32 = new Int32Array(buf, CPU_FPR, 64);
    this.control = new Uint32Array(buf, CPU_FCR31, 2);
    this.last = new Uint32Array(buf, CPU_FPU_LAST, 1);
  }

  /**
   * Compiled code only does ordinary calculations, where all there may be to
   * report is that the result is inexact. Finding that out takes longer than
   * the calculation, and hardly anybody asks. So it just notes what it did
   * last; if somebody does ask, we do that again.
   *
   * コンパイルされたコードがするのは普通の計算だけで、報告することがある
   * とすれば、結果が inexact だったことしかない。それを調べるのは計算そのもの
   * より時間がかかり、しかも知りたがる相手はほとんどいない。そこで、最後に何を
   * 計算したかだけを記録しておき、実際に聞かれたら、ここで同じ計算をやり直す。
   */
  private catchUp(): void {
    const op = this.last[0];
    let cause = 0;
    if (op !== NOTHING) {
      const format = (op >>> 21) & 31;
      const [a, b] =
        format === 0x10 ? new Float32Array(this.buf, CPU_FPU_SINGLES, 2)
        : format === 0x11 ? new Float64Array(this.buf, CPU_FPU_DOUBLES, 2)
        : new Int32Array(this.buf, CPU_FPU_SINGLES, 2);
      this.math.mode = Round.Nearest;
      this.calculate(op & 0x3f, a, b, format === 0x10);
      cause = this.math.cause;
    }
    this.fcr31 = (this.control[0] & ~CAUSE) | (cause << 12);
  }

  // ---- registers for loads, stores and moves / ロード、ストア、転送のためのレジスタアクセス ---

  /** u32-view index of FPR i's 32-bit word (MTC1/MFC1/LWC1/SWC1).
   *  FPR i の 32 ビットワードが、u32 の配列の何番目か（MTC1/MFC1/LWC1/SWC1）。 */
  private wordIndex(i: number): number {
    // Little-endian views: u32[2i] is the low word of f64[i].
    // 配列はリトルエンディアンなので、u32[2i]が f64[i]の下位ワードになる。
    return this.fr ? 2 * i : 2 * (i & ~1) + (i & 1);
  }

  /** f64-view index for FPR i as a double.
   *  FPR i を倍精度として使うとき、f64 の配列の何番目か。 */
  private dblIndex(i: number): number {
    return this.fr ? i : i & ~1;
  }

  /** 32 bits of a register: a single or an integer.
   *  レジスタの 32 ビット。単精度か整数。 */
  getW(i: number): number {
    return this.i32[this.wordIndex(i)];
  }

  setW(i: number, v: number): void {
    this.i32[this.wordIndex(i)] = v;
  }

  /** All 64 bits, as [lo, hi] halves. / 64 ビットすべてを、[下位, 上位]の組で返す。 */
  private getL(i: number): [number, number] {
    const d = this.dblIndex(i);
    return [this.u32[2 * d] | 0, this.u32[2 * d + 1] | 0];
  }

  private setL(i: number, lo: number, hi: number): void {
    const d = this.dblIndex(i);
    this.u32[2 * d] = lo >>> 0;
    this.u32[2 * d + 1] = hi >>> 0;
  }

  // ---- CPU-facing loads/stores/moves / CPU から呼ばれるロード、ストア、転送 ---

  private cu1Check(faultPc: number): boolean {
    // Every use of COP1 needs Status.CU1. (Operating systems use this to save
    // the FPU's registers only when they have to.)
    // COP1 を使う命令には、必ず Status.CU1 が必要。（OS はこれを利用して、FPU
    // のレジスタの保存を必要になるまで遅らせる。）
    if (this.cpu.cop0[12] & (1 << 29)) return true;
    this.cpu.cop0[13] = ((this.cpu.cop0[13] & ~0x30000000) | (1 << 28)) >>> 0;
    this.cpu.exception(EXC_CPU, faultPc);
    return false;
  }

  /**
   * Loads and stores go directly between memory and the FPU's registers,
   * without converting anything.
   *
   * ロードとストアは、メモリと FPU のレジスタの間で、値をそのまま変換せずに
   * 移す。
   */
  lwc1(ft: number, vaddr: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    this.setW(ft, this.cpu.readV32(vaddr, faultPc) | 0);
  }

  swc1(ft: number, vaddr: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    this.cpu.writeV32(vaddr, this.getW(ft) >>> 0, faultPc);
  }

  ldc1(ft: number, vaddr: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    const [hi, lo] = this.cpu.readV64(vaddr, faultPc);
    this.setL(ft, lo, hi);
  }

  sdc1(ft: number, vaddr: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    const [lo, hi] = this.getL(ft);
    this.cpu.writeV64(vaddr, hi, lo, faultPc);
  }

  // ---- COP1 major opcode / COP1 の主オペコード --------------------------------

  /**
   * Decode by format: moves to and from the CPU, branches, then arithmetic on
   * singles, doubles, and 32- or 64-bit integers.
   *
   * 形式ごとにデコードする。CPU との転送、分岐、それから単精度、倍精度、32
   * ビット整数、64 ビット整数の演算。
   */
  execute(op: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    const fmt = (op >>> 21) & 31;
    const ft = (op >>> 16) & 31;
    const fs = (op >>> 11) & 31;
    const fd = (op >>> 6) & 31;

    switch (fmt) {
      case 0x00: { // MFC1
        const v = this.getW(fs);
        this.cpu.gpr[2 * ft] = v;
        this.cpu.gpr[2 * ft + 1] = v >> 31;
        this.cpu.gpr[0] = 0; this.cpu.gpr[1] = 0;
        return;
      }
      case 0x01: { // DMFC1
        const [lo, hi] = this.getL(fs);
        this.cpu.gpr[2 * ft] = lo;
        this.cpu.gpr[2 * ft + 1] = hi;
        this.cpu.gpr[0] = 0; this.cpu.gpr[1] = 0;
        return;
      }
      // Control registers: 31 has the rounding mode, exception flags and the
      // result of the last comparison; 0 identifies the chip.
      // 制御レジスタ。31 には、丸めモード、例外のフラグ、直前の比較の結果が
      // ある。0 はチップの種類を示す。
      case 0x02: { // CFC1
        const v = fs === 31 ? this.fcr31 : fs === 0 ? 0x00000a00 : 0;
        this.cpu.gpr[2 * ft] = v | 0;
        this.cpu.gpr[2 * ft + 1] = this.cpu.gpr[2 * ft] >> 31;
        this.cpu.gpr[0] = 0; this.cpu.gpr[1] = 0;
        return;
      }
      case 0x04: this.setW(fs, this.cpu.gpr[2 * ft]); return; // MTC1
      case 0x05: this.setL(fs, this.cpu.gpr[2 * ft], this.cpu.gpr[2 * ft + 1]); return; // DMTC1
      case 0x06: // CTC1
        if (fs !== 31) return;
        this.fcr31 = this.cpu.gpr[2 * ft] & WRITABLE;
        // Software can raise these exceptions, too.
        // これらの例外は、ソフトウェアからも起こせる。
        if (this.traps(this.fcr31 >>> 12)) this.cpu.exception(EXC_FPE, faultPc);
        return;
      // Branches test a flag that an earlier C.cond has set: comparing and
      // branching are separate instructions.
      // 分岐は、先に実行した C.cond 命令が設定したフラグを調べる。比較と分岐は
      // 別々の命令になっている。
      case 0x08: { // BC1
        if (ft & 0x1c) break;
        const c = (this.control[0] & FCR_CONDITION) !== 0;
        const imm = (op << 16) >> 16;
        const target = this.cpu.pc + (imm << 2);
        const nd = (op >>> 17) & 1; // likely / likely 形か
        const tf = (op >>> 16) & 1; // branch on true / 真のときに分岐するか
        this.cpuBranch(tf ? c : !c, target, !!nd);
        return;
      }
      case 0x10: case 0x11: case 0x14: case 0x15: { // S, D, W and L / S、D、W、L 形式
        const first = this.fr ? fs : fs & ~1;
        if (fmt >= 0x14) this.fromInteger(op & 0x3f, first, fd, fmt === 0x14, faultPc);
        else this.arith(op & 0x3f, first, ft, fd, fmt === 0x10, faultPc);
        return;
      }
    }
    this.settle(UNIMPLEMENTED, faultPc); // no such instruction / そのような命令はない
  }

  private cpuBranch(taken: boolean, target: number, likely: boolean): void {
    // VR4300.branch() is private. This is what it does, too.
    // VR4300.branch()は private なので呼べない。中身はこれと同じ。
    this.cpu.applyBranch(taken, target, likely);
  }

  // ---- arithmetic / 演算 ----------------------------------------------------------
  // From here on, register numbers are those of the 64-bit registers.
  // ここから先のレジスタ番号は、64 ビットレジスタの番号。

  /**
   * Could an operation use this operand? If not, returns what it has to
   * report. The FPU can't deal with denormals, nor with signaling NaNs.
   *
   * このオペランドを演算に使えるか。使えなければ、報告すべき内容を返す。この
   * FPU は、非正規化数も signaling NaN も扱えない。
   */
  private refuses(i: number, v: number, single: boolean): number {
    if (v !== v) {
      const quiet = single ? this.u32[2 * i] & 0x400000 : this.u32[2 * i + 1] & 0x80000;
      return quiet ? INVALID : UNIMPLEMENTED;
    }
    return v !== 0 && Math.abs(v) < (single ? MIN_NORMAL_S : MIN_NORMAL_D) ? UNIMPLEMENTED : 0;
  }

  private traps(cause: number): boolean {
    return (cause & ((this.control[0] >>> 7) | UNIMPLEMENTED) & 0x3f) !== 0;
  }

  /** An operation is done, or has failed: report. Returns false if there was
   *  an exception; then nothing else may change.
   *  演算が終わったか、失敗したので、報告する。例外が起きたら false を返す。
   *  その場合、ほかには何も変えてはいけない。 */
  private settle(cause: number, faultPc: number): boolean {
    this.fcr31 = (this.control[0] & ~CAUSE) | (cause << 12);
    if (this.traps(cause)) {
      this.cpu.exception(EXC_FPE, faultPc);
      return false;
    }
    this.control[0] |= cause << 2;
    return true;
  }

  /** Results of 32 bits clear the other half of the register.
   *  結果が 32 ビットなら、レジスタの残り半分は 0 になる。 */
  private putS(i: number, v: number): void {
    if (v === v) this.f32[2 * i] = v;
    else this.u32[2 * i] = NAN_S;
    this.u32[2 * i + 1] = 0;
  }

  private putD(i: number, v: number): void {
    if (v === v) this.f64[i] = v;
    else {
      this.u32[2 * i] = NAN_D_LO;
      this.u32[2 * i + 1] = NAN_D_HI;
    }
  }

  private arith(fn: number, fs: number, ft: number, fd: number, single: boolean, faultPc: number): void {
    const { math, u32 } = this;
    if (fn === 0x06) { // MOV: just that. It doesn't report anything, either.
                       // MOV: 移すだけで、何も報告しない。
      const high = u32[2 * fs + 1];
      u32[2 * fd] = u32[2 * fs];
      u32[2 * fd + 1] = high;
      return;
    }
    const a = single ? this.f32[2 * fs] : this.f64[fs];
    if (fn >= 0x30) {
      this.compare(fn, a, single ? this.f32[2 * ft] : this.f64[ft], fs, ft, single, faultPc);
      return;
    }
    // Not instructions: the gaps, and converting to the same format.
    // 命令として存在しないもの: 番号の空きと、同じ形式への変換。
    if (fn >= 0x10 && (fn < 0x20 || fn > 0x25 || (fn & 6) === 2 || fn === (single ? 0x20 : 0x21))) {
      this.settle(UNIMPLEMENTED, faultPc);
      return;
    }

    const fcr31 = this.control[0];
    math.mode = fcr31 & 3;
    // Whoever enables exceptions for underflow or inexact results wants to deal
    // with tiny results in their own way.
    // アンダーフローか不正確な結果の例外が有効なら、小さすぎる結果をどうするか
    // は、有効にした側に任せる。
    math.flush = (fcr31 & (FCR_FS | 0x180)) === FCR_FS;
    let b = 0;
    let cause = this.refuses(fs, a, single);
    if (fn < 4) {
      b = single ? this.f32[2 * ft] : this.f64[ft];
      cause |= this.refuses(ft, b, single);
    }
    if (cause & UNIMPLEMENTED) cause = UNIMPLEMENTED;
    const toInteger = fn >= 0x08 && fn !== 0x20 && fn !== 0x21;
    let v = NaN;
    if (cause === 0) {
      v = this.calculate(fn, a, b, single);
      cause = math.cause;
    } else if (toInteger) cause = UNIMPLEMENTED; // there is no integer for NaN / NaN を表す整数はない
    if (!this.settle(cause, faultPc)) return;
    if (toInteger) {
      u32[2 * fd] = v; // typed arrays keep the lower 32 bits / 型付き配列には下位 32 ビットだけが残る
      u32[2 * fd + 1] = isLong(fn) ? Math.floor(v / 2 ** 32) : 0;
    } else if (fn < 0x20 ? single : fn === 0x20) this.putS(fd, v);
    else this.putD(fd, v);
  }

  /** Just the arithmetic. What there is to report is in math.cause.
   *  計算だけをする。報告する内容は math.cause に入る。 */
  private calculate(fn: number, a: number, b: number, single: boolean): number {
    const { math } = this;
    switch (fn) {
      case 0x00: return math.add(a, b, single); // ADD
      case 0x01: return math.add(a, -b, single); // SUB
      case 0x02: return math.multiply(a, b, single); // MUL
      case 0x03: return math.divide(a, b, single); // DIV
      case 0x04: return math.root(a, single); // SQRT
      case 0x05: math.cause = 0; return Math.abs(a); // ABS
      case 0x07: math.cause = 0; return -a; // NEG
      case 0x20: case 0x21: return math.convert(a, fn === 0x20); // CVT.S, CVT.D
    }
    // To integers. The mode is in the instruction (ROUND.L, TRUNC.L, CEIL.L,
    // FLOOR.L, then the same for W) or in FCR31 (CVT.W, CVT.L).
    // 整数への変換。丸めモードは、命令自体に含まれているか（ROUND.L、TRUNC.L、
    // CEIL.L、FLOOR.L、続いて W も同じ順）、FCR31 で決まる（CVT.W、CVT.L）。
    return math.toInteger(a, fn < 0x20 ? fn & 3 : math.mode, isLong(fn));
  }

  /**
   * Sixteen comparisons from three questions: less, equal, or "unordered",
   * which is what any comparison with NaN is. The upper eight don't like
   * that and report it as invalid; the lower ones only if it is a quiet NaN.
   *
   * 16 種類の比較は、3 つの問いの組み合わせでできている。小さいか、等しいか、
   * 「unordered」（順序がつかない）か。NaN との比較は、どれも unordered に
   * なる。後半の 8 種類は、unordered なら invalid と報告する。前半の 8 種類が
   * invalid と報告するのは、quiet NaN のときだけ。
   */
  private compare(fn: number, a: number, b: number, fs: number, ft: number, single: boolean, faultPc: number): void {
    const unordered = a !== a || b !== b;
    let cause = 0;
    if (unordered) {
      if (fn & 8 || (a !== a && this.refuses(fs, a, single) === INVALID) || (b !== b && this.refuses(ft, b, single) === INVALID)) {
        cause = INVALID;
      }
    }
    if (!this.settle(cause, faultPc)) return;
    const c = (fn & 4 && a < b) || (fn & 2 && a === b) || (fn & 1 && unordered);
    if (c) this.control[0] |= FCR_CONDITION;
    else this.control[0] &= ~FCR_CONDITION;
  }

  /** From integers there are only the two conversions.
   *  整数から変換する命令は、この 2 つしかない。 */
  private fromInteger(fn: number, fs: number, fd: number, word: boolean, faultPc: number): void {
    const { math, i32 } = this;
    const single = fn === 0x20;
    if (!single && fn !== 0x21) {
      this.settle(UNIMPLEMENTED, faultPc);
      return;
    }
    math.mode = this.control[0] & 3;
    const v = word
      ? math.convert(i32[2 * fs], single)
      : math.fromLong(i32[2 * fs], i32[2 * fs + 1], single);
    if (!this.settle(math.cause, faultPc)) return;
    if (single) this.putS(fd, v);
    else this.putD(fd, v);
  }

  // ---- savestate / ステートセーブ ------------------------------------------------

  regsBytes(): Uint8Array {
    return new Uint8Array(this.buf, CPU_FPR, 32 * 8);
  }
}

/** To a 64-bit integer, not a 32-bit one?
 *  32 ビットではなく、64 ビットの整数への変換か。 */
const isLong = (fn: number): boolean => fn < 0x20 ? fn < 0x0c : fn === 0x25;
