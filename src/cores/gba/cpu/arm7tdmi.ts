/**
 * ARM7TDMI: the GBA's processor, at 16.78 MHz.
 *
 * The 6502 and its relatives have a handful of registers, and instructions
 * that work on memory directly. ARM is the opposite, a RISC design: 16
 * registers of 32 bits, and arithmetic only between those. Memory is reached
 * by loads and stores alone. Descendants of this very design are in every
 * phone today.
 *
 * The letters in the name: T for Thumb, D and I for debugging aids, M for the
 * fast multiplier.
 *
 * == Two instruction sets ==
 *
 *   ARM    32 bits per instruction. Every one can be made conditional, and
 *          most can shift an operand along the way. (arm.ts)
 *   Thumb  16 bits per instruction: the most common ARM instructions in a
 *          shorter form. (thumb.ts)
 *
 * Thumb exists because of memory like the GBA's cartridge, which delivers 16
 * bits at a time. An ARM instruction from there takes two reads, a Thumb
 * instruction one. So games are mostly Thumb, with the few routines that
 * matter for speed written in ARM and copied to fast internal RAM. A program
 * switches with the BX instruction, whenever it likes.
 *
 * == The pipeline ==
 *
 * The processor works on three instructions at once: while it executes one,
 * it decodes the next and fetches the one after that. Two things follow.
 *
 * R15 is the program counter, and it points at what is being fetched. An
 * instruction that reads R15 sees its own address plus 8 (in Thumb, plus 4).
 * Compilers know that and subtract it.
 *
 * A jump throws away the two instructions that were on their way, and has to
 * fetch two new ones before anything can be executed. That is why a jump
 * takes three fetches, and why unrolling a loop makes it faster.
 *
 * The two waiting instructions are `pipeline`. What matters is that they are
 * fetched when the hardware fetches them, not only in terms of time: a
 * program that overwrites the instruction right behind the current one still
 * executes the old one.
 *
 * == Time ==
 *
 * Nothing here counts cycles. Each fetch, load, store and internal cycle is a
 * call to the bus, in the order the hardware makes them, and the bus knows how
 * long each takes (../bus.ts). For that, the CPU tells it one more thing:
 * whether an access is to the address right after the last one. Such a
 * "sequential" access is often cheaper.
 *
 * == Seven modes ==
 *
 * Interrupts and other exceptions switch the CPU to a mode of its own, and
 * each mode has its own R13 and R14 (and FIQ, for especially fast handlers,
 * also its own R8-R12). So a handler finds an empty stack pointer of its own,
 * and the return address doesn't overwrite anything. The registers that are
 * out of sight are in `banks`.
 *
 * Documentation: the ARM7TDMI Data Sheet (ARM DDI 0029E), and "GBATEK" by
 * nocash, which also has what the data sheet calls unpredictable.
 *
 * ARM7TDMI。GBA のプロセッサで、16.78 MHz で動く。
 *
 * 6502 の仲間はレジスタが少なく、命令がメモリを直接操作する。ARM はその反対の
 * RISC という設計で、32 ビットのレジスタが 16 個あり、計算はその
 * 間でしかできない。メモリに触れるのはロードとストアの命令だけ。この設計の
 * 子孫は、今のスマートフォンのどれにも入っている。
 *
 * 名前の文字の意味は、T が Thumb、D と I がデバッグ用の機能、M が高速な乗算器。
 *
 * == 2 つの命令セット ==
 *
 *   ARM    1 命令が 32 ビット。どの命令にも条件を付けられ、多くの命令では
 *          オペランドをシフトもできる。（arm.ts）
 *   Thumb  1 命令が 16 ビット。よく使う ARM 命令を短くしたもの。（thumb.ts）
 *
 * Thumb があるのは、GBA のカートリッジのように 16 ビットずつしか読めない
 * メモリのため。そこから ARM の命令を読むには 2 回、Thumb なら 1 回で済む。
 * そのため、ゲームの大部分は Thumb で書かれている。速さが必要な少数の
 * ルーチンだけは ARM で書かれ、速い内蔵 RAM にコピーされる。プログラムは BX
 * 命令で、いつでも切り替えられる。
 *
 * == パイプライン ==
 *
 * このプロセッサは 3 つの命令を同時に扱う。1 つを実行している間に、次の命令を
 * デコードし、その次の命令を読む。このことから、2 つの違いが生まれる。
 *
 * R15 はプログラムカウンタで、読んでいる命令を指している。そのため、R15 を読む
 * 命令には、自分のアドレスに 8（Thumb では 4）を足した値が見える。
 * コンパイラはこれを知っていて、その分を引く。
 *
 * ジャンプすると、途中まで処理した 2 つの命令は捨てられる。次の命令を実行する
 * 前に、新しく 2 つ読まなければならない。ジャンプに 3 回分の
 * 読み込みがかかるのも、ループ展開で速くなるのも、このため。
 *
 * 待っている 2 つの命令が `pipeline`。ハードウェアと同じ時点で読むことが
 * 大事で、これは時間だけの話ではない。今の命令のすぐ後ろを書き換える
 * プログラムでも、実行されるのは古いほうになる。
 *
 * == 時間 ==
 *
 * ここではサイクルを数えない。読み込み、ロード、ストア、内部サイクルはどれも、
 * ハードウェアと同じ順にバスを呼ぶ。それぞれにかかる時間は、バスが知っている
 * （../bus.ts）。そのために、CPU はもう 1 つだけバスに伝える。前のアクセスの
 * 次のアドレスかどうか。そのような「連続」アクセスは、安く済むことが多い。
 *
 * == 7 つのモード ==
 *
 * 割り込みなどの例外が起きると、CPU は専用のモードに切り替わる。モードごとに
 * 専用の R13 と R14 がある（特に速いハンドラのための FIQ には、R8〜R12
 * もある）。そのため、ハンドラは自分専用の空のスタックポインタを使え、戻り先の
 * アドレスが何かを上書きすることもない。見えていないレジスタは `banks` にある。
 *
 * 資料: ARM7TDMI Data Sheet（ARM DDI 0029E）と、nocash 氏の"GBATEK"。後者には、
 * データシートが「予測できない」としている動作も書かれている。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { ARM_INSTRUCTIONS } from "./arm";
import { THUMB_INSTRUCTIONS } from "./thumb";

/** Is this access to the address behind the previous one?
 *  このアクセスは、前のアクセスの次のアドレスか。 */
export const enum Access {
  NonSequential = 0,
  Sequential = 1,
}

/**
 * What the CPU is connected to. Values are signed 32-bit integers, addresses
 * may be anything: it is up to the bus to ignore the lowest bits, as the
 * GBA's does. `fetch` is a read of an instruction. Memory can't tell the
 * difference, but the GBA's cartridge prefetch only works for those.
 *
 * CPU がつながっている相手。値は符号付き 32 ビット整数。アドレスは何でもよい。
 * GBA のバスと同じように、下位のビットを無視するのはバスの役目。`fetch` は
 * 命令の読み込み。メモリからはほかの読み込みと区別がつかないが、GBA の
 * カートリッジのプリフェッチは命令にだけ働く。
 */
export interface BusArm7 {
  fetch32(address: number, access: Access): number;
  fetch16(address: number, access: Access): number;
  read32(address: number, access: Access): number;
  read16(address: number, access: Access): number;
  read8(address: number, access: Access): number;
  write32(address: number, value: number, access: Access): void;
  write16(address: number, value: number, access: Access): void;
  write8(address: number, value: number, access: Access): void;
  /** A cycle in which the CPU doesn't need the bus.
   *  CPU がバスを必要としないサイクル。 */
  idle(): void;
  /** SWP reads and writes without letting anybody in between.
   *  SWP は、間に誰も入れずに、読み込みと書き込みを行う。 */
  lock(on: boolean): void;
}

/** The bits of a status register that exist: four flags, and the lowest eight
 *  for interrupts, Thumb and the mode. The rest always reads as 0.
 *  ステータスレジスタに実在するビット。4 つのフラグと、割り込み、Thumb、
 *  モードに使う下位 8 ビット。残りは常に 0 と読める。 */
export const STATUS_BITS = 0xf00000ff;

/** The lowest 5 bits of the status register.
 *  ステータスレジスタの下位 5 ビット。 */
export const enum Mode {
  User = 0x10,
  /** Fast interrupt. The GBA doesn't use it.
   *  高速割り込み。GBA では使わない。 */
  Fiq = 0x11,
  Irq = 0x12,
  /** Entered by SWI, the instruction for calling the BIOS.
   *  BIOS を呼ぶ命令 SWI で入る。 */
  Supervisor = 0x13,
  Abort = 0x17,
  Undefined = 0x1b,
  /** Shares User's registers, but may change the mode. Games run in it.
   *  User と同じレジスタを使うが、モードを変えることができる。ゲームはこの
   *  モードで動く。 */
  System = 0x1f,
}

/** Which registers belong to a mode: 0 for User and System.
 *  モードがどのレジスタを使うか。User と System は 0。 */
const enum Bank {
  User,
  Fiq,
  Supervisor,
  Abort,
  Irq,
  Undefined,
}

function bankOf(mode: number): Bank {
  switch (mode) {
    case Mode.Fiq: return Bank.Fiq;
    case Mode.Irq: return Bank.Irq;
    case Mode.Supervisor: return Bank.Supervisor;
    case Mode.Abort: return Bank.Abort;
    case Mode.Undefined: return Bank.Undefined;
    default: return Bank.User;
  }
}

/** Where the CPU goes when something happens. These are the first bytes of
 *  the BIOS; each has room for one instruction, a jump.
 *  何かが起きたときに CPU が進む先。BIOS の先頭にあり、それぞれに 1 命令分
 *  （ジャンプ 1 つ）の場所がある。 */
export const enum Vector {
  Reset = 0x00,
  Undefined = 0x04,
  SoftwareInterrupt = 0x08,
  Irq = 0x18,
}

export class Arm7tdmi {
  /** The 16 registers as the current mode sees them. By convention R13 is the
   *  stack pointer (SP), and by design R14 receives the return address of
   *  calls (LR), and R15 is the program counter.
   *  現在のモードから見える 16 個のレジスタ。R13 は、慣習として
   *  スタックポインタ（SP）。R14 には、設計上、呼び出しの戻り先が入る
   *  （LR）。R15 はプログラムカウンタ。 */
  readonly r = new Int32Array(16);

  // The status register (CPSR), in pieces, because its pieces are used far
  // more often than the whole. Flags are 0 or 1.
  // ステータスレジスタ（CPSR）を部分ごとに分けたもの。全体よりも、個々の
  // 部分のほうがずっとよく使われるため。フラグは 0 か 1。
  /** Negative: bit 31 of the last result.
   *  Negative: 直前の結果のビット 31。 */
  n = 0;
  /** Zero: the last result was 0. / Zero: 直前の結果が 0 だった。 */
  z = 0;
  /** Carry. / キャリー。 */
  c = 0;
  /** Overflow of signed numbers. / 符号付きの数のオーバーフロー。 */
  v = 0;
  /** 1: no interrupts, please. / 1 なら、割り込みを受け付けない。 */
  irqDisable = 1;
  fiqDisable = 1;
  /** 1: executing Thumb instructions. / 1 なら、Thumb の命令を実行している。 */
  thumb = 0;
  mode: number = Mode.Supervisor;

  /** R8-R14 of each mode while it isn't active, 7 for each bank.
   *  使われていないときの、各モードの R8〜R14。バンクごとに 7 個。 */
  readonly banks = new Int32Array(6 * 7);
  /** Saved status: what CPSR was before an exception, for each bank. (User
   *  has none, and its place stays unused.)
   *  例外が起きる前の CPSR（SPSR）。バンクごとに 1 つ。（User にはなく、その
   *  場所は使わない） */
  readonly spsr = new Int32Array(6);

  /** The next two instructions: decoded, and just fetched.
   *  次の 2 つの命令。デコード済みのものと、読んだばかりのもの。 */
  readonly pipeline = new Int32Array(2);
  /** Kind of the next fetch. A load or store in between breaks the sequence.
   *  次の読み込みの種類。ロードやストアが挟まると、連続が切れる。 */
  nextFetch = Access.NonSequential;
  /** Did the current instruction jump? / 今の命令はジャンプしたか。 */
  private jumped = false;
  /** Some registers are mixed up: see `stepWithMixedRegisters`. This only lasts
   *  for a moment within `step`, so savestates needn't know.
   *  レジスタのいくつかが混ざっている。`stepWithMixedRegisters` を参照。
   *  `step` の途中の一瞬だけなので、ステートセーブに入れる必要はない。 */
  mixed = false;
  private readonly unmixed = new Int32Array(7);
  private readonly mixture = new Int32Array(7);
  /** What `irqDisable` was before the current instruction.
   *  今の命令の前の `irqDisable`。 */
  private irqDisabledBefore = 1;

  /**
   * What to do about undefined instructions inside the BIOS. Ours has some,
   * where it hands over to a function in TypeScript (../bios/program.ts). False
   * means that the function isn't finished, and wants to go on in a moment.
   *
   * BIOS の中にある未定義命令の扱い。自作の BIOS には、TypeScript の関数に
   * 処理を渡す場所として、これがいくつかある（../bios/program.ts）。false を
   * 返した場合は、関数がまだ終わっておらず、少し後で続きをしたいという意味。
   */
  onTrap: ((instruction: number) => boolean) | null = null;

  /** Called after each jump backwards by a B, as at the end of a loop.
   *  (../waiting.ts)
   *  B で後ろへジャンプするたびに呼ばれる。ループの終わりにあるもの。
   *  （../waiting.ts） */
  onLoop: (() => void) | null = null;

  constructor(readonly bus: BusArm7) {}

  // ---- running / 実行 --------------------------------------------------------------

  /** Execute one instruction. / 命令を 1 つ実行する。 */
  step(): void {
    const { r, pipeline } = this;
    const instruction = pipeline[0];
    pipeline[0] = pipeline[1];
    this.jumped = false;
    this.irqDisabledBefore = this.irqDisable;
    // This fetch happens during the first cycle of the instruction, so an
    // instruction with nothing else to do on the bus takes no time besides.
    // この読み込みは、命令の最初のサイクルに行われる。そのため、ほかにバスを
    // 使わない命令には、これ以上の時間がかからない。
    if (this.thumb) {
      pipeline[1] = this.bus.fetch16(r[15] & ~1, this.nextFetch);
      this.nextFetch = Access.Sequential;
      THUMB_INSTRUCTIONS[(instruction >>> 6) & 0x3ff](this, instruction);
      if (!this.jumped) r[15] += 2;
    } else {
      pipeline[1] = this.bus.fetch32(r[15] & ~3, this.nextFetch);
      this.nextFetch = Access.Sequential;
      // Most instructions have no condition ("always"), so ask for that first.
      // ほとんどの命令には条件がない（「いつも」）ので、先にそれを調べる。
      const condition = instruction >>> 28;
      if (condition === 0xe || this.condition(condition)) {
        ARM_INSTRUCTIONS[((instruction >>> 16) & 0xff0) | ((instruction >>> 4) & 0xf)](this, instruction);
      }
      if (!this.jumped) r[15] += 4;
    }
  }

  /** Continue at `address`, in ARM or Thumb, whichever is active: fetch two
   *  instructions.
   *  `address` から続ける。ARM か Thumb かは、今のほう。命令を 2 つ読む。 */
  jump(address: number): void {
    const { r, pipeline, bus } = this;
    this.jumped = true;
    if (this.thumb) {
      address &= ~1;
      pipeline[0] = bus.fetch16(address, Access.NonSequential);
      pipeline[1] = bus.fetch16(address + 2, Access.Sequential);
      r[15] = address + 4;
    } else {
      address &= ~3;
      pipeline[0] = bus.fetch32(address, Access.NonSequential);
      pipeline[1] = bus.fetch32(address + 4, Access.Sequential);
      r[15] = address + 8;
    }
    this.nextFetch = Access.Sequential;
  }

  /** B: jump by a distance. / B: 距離を指定したジャンプ。 */
  branch(distance: number): void {
    this.jump(this.r[15] + distance);
    if (distance < 0 && this.onLoop !== null) this.onLoop();
  }

  /** Execute the current instruction once more, after a possible interrupt.
   *  割り込みがあればそのあとで、今の命令をもう一度実行する。 */
  repeat(instruction: number): void {
    this.pipeline[1] = this.pipeline[0];
    this.pipeline[0] = instruction;
    // R15 stays where it is, and what is there is fetched again
    // R15 は動かさず、そこにあるものを読み直す
    this.jumped = true;
  }

  /**
   * The condition in the top 4 bits of every ARM instruction. If it isn't met,
   * the instruction does nothing, and takes one fetch to do it. That is
   * cheaper than jumping over it.
   *
   * CMP a, b computes a - b, and then the names make sense: EQ (equal) if the
   * result was zero, LT (less than) if it was negative, allowing for overflow,
   * and so on. HI, LS, CS and CC compare unsigned numbers.
   *
   * ARM の命令の上位 4 ビットにある条件。成り立たなければ、命令は何もせず、1
   * 回の読み込みの時間だけで終わる。これを飛び越すジャンプより安い。
   *
   * CMP a, b は a - b を計算する。そう考えると、名前の意味がわかる。EQ
   * （等しい）は結果が 0、LT（より小さい）は結果が負（オーバーフローも考えに
   * 入れる）、など。HI、LS、CS、CC は、符号なしの数を比べる。
   */
  condition(code: number): boolean {
    switch (code) {
      case 0xe: return true; // AL: always / AL: いつも
      case 0x0: return this.z === 1; // EQ
      case 0x1: return this.z === 0; // NE
      case 0x2: return this.c === 1; // CS
      case 0x3: return this.c === 0; // CC
      case 0x4: return this.n === 1; // MI: minus / MI: 負
      case 0x5: return this.n === 0; // PL: plus / PL: 正か 0
      case 0x6: return this.v === 1; // VS
      case 0x7: return this.v === 0; // VC
      case 0x8: return this.c === 1 && this.z === 0; // HI: higher / HI: より大きい
      case 0x9: return this.c === 0 || this.z === 1; // LS: lower or same / LS: 小さいか等しい
      case 0xa: return this.n === this.v; // GE
      case 0xb: return this.n !== this.v; // LT
      case 0xc: return this.z === 0 && this.n === this.v; // GT
      case 0xd: return this.z === 1 || this.n !== this.v; // LE
      // NV: never. Later ARMs use it for other things.
      // NV: 決して実行しない。後の ARM は別の用途に使っている。
      default: return false;
    }
  }

  // ---- status / ステータス ---------------------------------------------------------

  setNZ(result: number): void {
    this.n = result >>> 31;
    this.z = result === 0 ? 1 : 0;
  }

  get cpsr(): number {
    return (
      (this.n << 31) | (this.z << 30) | (this.c << 29) | (this.v << 28) |
      (this.irqDisable << 7) | (this.fiqDisable << 6) | (this.thumb << 5) | this.mode
    );
  }

  /** Everything at once, as when returning from an exception.
   *  例外から戻るときのように、全体をまとめて。 */
  set cpsr(value: number) {
    this.setFlags(value);
    this.irqDisable = (value >>> 7) & 1;
    this.fiqDisable = (value >>> 6) & 1;
    this.thumb = (value >>> 5) & 1;
    this.switchMode(value & 0x1f);
  }

  /** Only the flags, which is all that User mode may change.
   *  フラグだけ。User モードが変えてよいのは、これだけ。 */
  setFlags(value: number): void {
    this.n = value >>> 31;
    this.z = (value >>> 30) & 1;
    this.c = (value >>> 29) & 1;
    this.v = (value >>> 28) & 1;
  }

  /** Does the current mode have a saved status?
   *  現在のモードに、保存されたステータスがあるか。 */
  get hasSpsr(): boolean {
    return bankOf(this.mode) !== Bank.User;
  }

  /** Without one of its own, a mode reads the current status instead.
   *  自分の保存領域がないモードでは、代わりに現在のステータスが読める。 */
  get savedStatus(): number {
    return this.hasSpsr ? this.spsr[bankOf(this.mode)] : this.cpsr;
  }

  set savedStatus(value: number) {
    if (this.hasSpsr) this.spsr[bankOf(this.mode)] = value & STATUS_BITS;
  }

  // ---- modes and exceptions / モードと例外 -----------------------------------------

  /** Put away the registers of one mode and bring out those of another.
   *  あるモードのレジスタをしまい、別のモードのものを出す。 */
  switchMode(mode: number): void {
    mode |= 0x10; // this bit is always set / このビットはいつも 1
    const from = bankOf(this.mode);
    const to = bankOf(mode);
    this.mode = mode;
    if (from === to) return;
    if (this.mixed) this.unmix();
    const { r, banks } = this;
    banks[from * 7 + 5] = r[13];
    banks[from * 7 + 6] = r[14];
    r[13] = banks[to * 7 + 5];
    r[14] = banks[to * 7 + 6];
    // R8-R12 only exist twice: once for FIQ, and once for everybody else.
    // R8〜R12 は 2 組しかない。FIQ 用と、それ以外の全モード用。
    if (from === Bank.Fiq || to === Bank.Fiq) {
      const old = from === Bank.Fiq ? Bank.Fiq : Bank.User;
      const now = to === Bank.Fiq ? Bank.Fiq : Bank.User;
      for (let i = 0; i < 5; i++) {
        banks[old * 7 + i] = r[8 + i];
        r[8 + i] = banks[now * 7 + i];
      }
    }
  }

  /** A register, as the current mode sees it or, for the LDM and STM that ask
   *  for that, as User mode does.
   *  現在のモードから見たレジスタ。または、LDM や STM がそう指定した場合は、
   *  User モードから見たもの。 */
  register(i: number, user: boolean): number {
    return user && this.isHidden(i) ? this.banks[i - 8] : this.r[i];
  }

  setRegister(i: number, value: number, user: boolean): void {
    if (user && this.isHidden(i)) this.banks[i - 8] = value;
    else this.r[i] = value;
  }

  /**
   * Execute the instruction after an LDM that loaded User mode's registers.
   *
   * To reach those, the CPU connects them to its internal lines although another
   * mode is active, and it is a little slow to disconnect them again. During
   * the next cycle, both versions of a register are on the same lines, and
   * reading gives a mixture: a bit is 1 if it is 1 in either. The data sheet only
   * says to put an instruction there that doesn't use them. Writing works as
   * usual. (Test ROMs: alyosha's LDM/.)
   *
   * User モードのレジスタをロードした LDM の、次の命令を実行する。
   *
   * CPU は、別のモードにいるままで User モードのレジスタに届くように、それらを
   * 内部の線につなぐ。その切り離しが少し遅れる。次の 1 サイクルの間は、
   * レジスタの 2 つの版が同じ線につながっていて、読むと混ざった値になる。
   * どちらかで 1 のビットが 1 になる。データシートには、そこにはそれらの
   * レジスタを使わない命令を置くように、とだけ書いてある。書き込みは
   * 普段どおり。（テスト ROM: alyosha の LDM/）
   */
  stepWithMixedRegisters(): void {
    const { r, banks } = this;
    r[15] += 4; // the LDM is finished / LDM が終わった
    for (let i = 8; i < 15; i++) {
      this.unmixed[i - 8] = r[i];
      if (this.isHidden(i)) r[i] |= banks[i - 8];
      this.mixture[i - 8] = r[i];
    }
    this.mixed = true;
    this.step();
    if (this.mixed) this.unmix();
    this.jumped = true; // R15 is already right / R15 はもう正しい
  }

  /** The first cycle is over: put back the registers that haven't been written.
   *  最初のサイクルが終わった。書き込まれなかったレジスタを元に戻す。 */
  unmix(): void {
    this.mixed = false;
    for (let i = 0; i < 7; i++) {
      if (this.r[8 + i] === this.mixture[i]) this.r[8 + i] = this.unmixed[i];
    }
  }

  /** Is User mode's version of this register put away at the moment?
   *  このレジスタの User モードの版は、今しまわれているか。 */
  private isHidden(i: number): boolean {
    const bank = bankOf(this.mode);
    return bank !== Bank.User && i >= (bank === Bank.Fiq ? 8 : 13) && i < 15;
  }

  /**
   * Leave the program for one of the BIOS's vectors, in another mode, with
   * interrupts off. `returnTo` goes into the new mode's R14, and the status
   * into its SPSR, so that one instruction at the end of the handler can
   * restore both: MOVS PC, LR.
   *
   * プログラムを離れ、別のモードで BIOS のベクタの 1 つへ進む。割り込みは
   * オフにする。`returnTo` は新しいモードの R14 に、ステータスはその SPSR に
   * 入れる。そうすれば、ハンドラの最後の 1 命令 MOVS PC, LR で、両方を元に
   * 戻せる。
   */
  exception(vector: Vector, mode: Mode, returnTo: number): void {
    const status = this.cpsr;
    this.switchMode(mode);
    this.savedStatus = status;
    this.r[14] = returnTo;
    this.thumb = 0; // the vectors are ARM code / ベクタは ARM のコード
    this.irqDisable = 1;
    this.jump(vector);
  }

  /**
   * Would the CPU accept an interrupt now, between two instructions?
   *
   * It decides that during the last cycle of the instruction before. If that is
   * the one that changes the flag, and takes only this one cycle, the change
   * comes too late to matter. So an interrupt can still get in right after
   * they have been switched off with MSR. If it returned from an exception,
   * that was a jump, and took long enough. (Test ROM: alyosha's psr/psr.)
   *
   * 2 つの命令の間で、CPU は今、割り込みを受け付けるか。
   *
   * それを決めるのは、前の命令の最後のサイクル。その命令がフラグを
   * 変えるもので、1 サイクルしかかからない場合、変更は間に合わない。そのため、
   * MSR で割り込みをオフにした直後にも、まだ割り込みが入ることがある。例外から
   * 戻る命令の場合はジャンプでもあるので、時間は十分にかかる。（テスト ROM:
   * alyosha の psr/psr）
   */
  get acceptsInterrupts(): boolean {
    return (this.jumped ? this.irqDisable : this.irqDisabledBefore) === 0;
  }

  /**
   * An interrupt arrived, and the CPU accepts it before the next instruction.
   *
   * That instruction is the one in pipeline[0], at R15 - 8 (or - 4). Its first
   * fetch is already under way and can't be called back, so it costs time.
   * The address to return to is off by 4 in both instruction sets: handlers
   * end in SUBS PC, LR, #4.
   *
   * 割り込みが来て、CPU が次の命令の前に受け付けた。
   *
   * 次の命令とは pipeline[0] のもので、R15 - 8（Thumb では R15 - 4）にある。
   * その最初の読み込みはもう始まっていて取り消せないので、時間がかかる。
   * 戻り先のアドレスは、どちらの命令セットでも 4 だけずれている。ハンドラは
   * SUBS PC, LR, #4 で終わる。
   */
  interrupt(): void {
    const { r } = this;
    if (this.thumb) {
      this.bus.fetch16(r[15] & ~1, this.nextFetch);
      this.exception(Vector.Irq, Mode.Irq, r[15]);
    } else {
      this.bus.fetch32(r[15] & ~3, this.nextFetch);
      this.exception(Vector.Irq, Mode.Irq, r[15] - 4);
    }
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  /** For waiting.ts: write down everything on which the next instructions depend,
   *  between two of them. Returns the position behind it.
   *  waiting.ts 用。命令と命令の間で、次の命令を決めるものをすべて書き出す。
   *  戻り値は、その次の位置。 */
  describe(into: Float64Array, i: number): number {
    for (let n = 0; n < 16; n++) into[i++] = this.r[n];
    into[i++] = this.cpsr;
    into[i++] = this.pipeline[0];
    into[i++] = this.pipeline[1];
    into[i++] = this.nextFetch;
    for (let n = 0; n < this.banks.length; n++) into[i++] = this.banks[n];
    for (let n = 0; n < this.spsr.length; n++) into[i++] = this.spsr[n];
    return i;
  }

  saveState(w: StateWriter): void {
    w.i32s(this.r);
    w.i32(this.cpsr);
    w.i32s(this.banks);
    w.i32s(this.spsr);
    w.i32s(this.pipeline);
    w.u8(this.nextFetch);
    w.bool(this.jumped);
    w.u8(this.irqDisabledBefore);
  }

  loadState(r: StateReader): void {
    const registers = new Int32Array(16);
    r.i32s(registers);
    // Setting the status moves registers between banks, so do it first.
    // ステータスを設定するとレジスタのバンクが入れ替わるので、先に行う。
    this.cpsr = r.i32();
    this.r.set(registers);
    r.i32s(this.banks);
    r.i32s(this.spsr);
    r.i32s(this.pipeline);
    this.nextFetch = r.u8();
    this.jumped = r.bool();
    this.irqDisabledBefore = r.u8();
  }
}
