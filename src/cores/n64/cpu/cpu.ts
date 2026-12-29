/**
 * VR4300, the N64's main CPU: MIPS III (64-bit), with COP0 (system control:
 * exceptions, TLB, Count/Compare timer) built in. The FPU (COP1) is in cop1.ts.
 *
 * == 64 bits without BigInt ==
 *
 * GPRs are pairs of 32-bit halves (lo/hi). Most operations are 32-bit: they
 * write `lo` and sign-extend into `hi` (hi = lo>>31, one shift). True 64-bit
 * operations (DADD, DSLL32, LD...) put the halves together by hand. Only DMULT
 * and DDIV use BigInt (and MULT, if an operand isn't a sign-extended 32-bit
 * number): they are rare, and computing their exact 128-/64-bit results by hand
 * isn't worth the effort.
 *
 * == Timing model (an approximation on purpose, see ../README.md) ==
 *
 * Each instruction costs a fixed number of PCLK cycles: one for most, more for
 * multiplying, dividing and floating point (cyclesOf() in blocks.ts). Load
 * interlocks and cache misses are not modeled. COP0 Count increments on every
 * second PCLK, as on hardware, so the timer runs at ~46.875 MHz. Games rely on
 * Count/Compare for scheduling; they don't generally rely on exact
 * per-instruction stalls. Interrupts are taken between basic blocks, not
 * between instructions (see blocks.ts for the rule and the reason).
 *
 * == Addressing ==
 *
 * Games run in kernel mode with 32-bit addresses. KSEG0/KSEG1 map directly;
 * KUSEG/KSSEG/KSEG3 go through the 32-entry TLB. Many games never use that
 * (Super Mario 64 doesn't in any scene we test), but some run their code
 * through it.
 *
 * The CPU can do more, because its design comes from workstations: user and
 * supervisor mode, for programs that must not touch everything, 64-bit
 * addresses, and the other byte order. Status turns them on. As no game does,
 * all of it is kept out of the way: `special` is false, nobody looks at the
 * upper half of an address, and compiled code (jit/cpu.ts) only exists for that
 * case.
 *
 * What is missing: even with 32-bit addresses, registers have 64 bits, and an
 * address whose upper half isn't a copy of its sign is an exception on the real
 * CPU. A jump to one is noticed here (see jumpTo()), but loads and stores
 * ignore the upper half. Checking it would cost every one of them a little
 * time, to find a mistake that no finished game can contain.
 *
 * N64 のメイン CPU、VR4300。64 ビットの MIPS III で、COP0（システム制御: 例外、
 * TLB、Count/Compare タイマー）を内蔵している。FPU（COP1）は cop1.ts にある。
 *
 * == BigInt を使わない 64 ビット演算 ==
 *
 * 汎用レジスタ（GPR）は、32 ビットの下位（lo）と上位（hi）の組で表す。ほとんど
 * の演算は 32 ビットなので、`lo` に書き、`hi` には符号拡張した値を入れる（hi =
 * lo>>31、シフト 1 回）。本当に 64 ビットの演算（DADD、DSLL32、LD など）は、
 * 上位と下位を自前で組み合わせる。BigInt を使うのは DMULT と DDIV だけ（MULT
 * も、オペランドが 32 ビットの符号拡張でないときは使う）。この 2 つはめったに使
 * われず、128 ビットや 64 ビットの正確な結果を自前で計算するほどの価値がない。
 *
 * == タイミングのモデル（意図的な近似。../README.ja.md を参照） ==
 *
 * 命令ごとに、決まった数の PCLK サイクルがかかるものとする。ほとんどは 1
 * サイクルで、乗算、除算、浮動小数点演算はもっと長い（blocks.ts の
 * cyclesOf()）。ロード直後の待ち（インターロック）とキャッシュミスは再現してい
 * ない。COP0 の Count は実機と同じく PCLK の 2 サイクルごとに 1 増えるので、
 * タイマーは約 46.875 MHz で動く。ゲームはスケジューリングを Count/Compare に
 * 頼っているが、命令ごとの正確な待ち時間に頼ることは普通はない。割り込みは命令
 * と命令の間ではなく、基本ブロックの間で受け付ける（規則と理由は blocks.ts に
 * ある）。
 *
 * == アドレス ==
 *
 * ゲームはカーネルモードで動き、32 ビットのアドレスを使う。KSEG0 と KSEG1 は
 * 物理アドレスに直接対応し、KUSEG、KSSEG、KSEG3 は 32 エントリの TLB を通る。
 * TLB をまったく使わないゲームは多い（スーパーマリオ 64 も、テストしているどの
 * 場面でも使わない）が、TLB を通してコードを実行するゲームもある。
 *
 * この CPU の設計はワークステーションに由来するので、ほかにも機能がある。すべて
 * に触らせてはいけないプログラムのためのユーザーモードとスーパーバイザモード、
 * 64 ビットのアドレス、逆のバイト順の 3 つで、Status で有効にする。使うゲームは
 * ないので、普段の処理の邪魔にならないようにしてある。通常は `special` が false
 * で、アドレスの上位 32 ビットは誰も見ない。コンパイルされたコード
 * （jit/cpu.ts）も、この場合のものしかない。
 *
 * 再現していないこと: 32 ビットのアドレスを使うときも、レジスタは 64 ビット
 * ある。実機の CPU では、上位 32 ビットが符号のコピーになっていないアドレスを
 * 使うと例外になる。ここでは、そのようなアドレスへのジャンプは検出する
 * （jumpTo()を参照）が、ロードとストアは上位 32 ビットを無視する。検査すると
 * すべてのロードとストアが少しずつ遅くなり、見つかるのは、完成したゲームにある
 * はずのない間違いだけだから。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { CPU_COP0, CPU_GPR, CPU_HILO, CPU_LEFT, type N64Memory, RDRAM_SIZE } from "../memory";
import { BLOCK_SPAN, cyclesOf, isIdleLoop, MAX_CHAIN } from "./blocks";
import type { CpuJit } from "../jit/cpu";
import { Cop1 } from "./cop1";

/** The physical-address side of the CPU. The real machine's bus (RCP
 *  registers, RDRAM, PI...) implements this; test harnesses can inject
 *  a recorder, same pattern as Bus65816/BusSpc700.
 *  CPU の、物理アドレス側のインターフェース。普段はエミュレーターのバス（RCP の
 *  レジスタ、RDRAM、PI など）がこれを実装する。テストでは、アクセスを記録する
 *  ものに差し替えられる。Bus65816 や BusSpc700 と同じやり方。 */
export interface BusVR4300 {
  read32(paddr: number): number;
  write32(paddr: number, value: number): void;
  write64(paddr: number, high: number, low: number): void;
  read16(paddr: number): number;
  /** For narrow writes, the bus gets the whole register.
   *  幅の狭い書き込みでも、バスにはレジスタ全体を渡す。 */
  write16(paddr: number, value: number): void;
  read8(paddr: number): number;
  write8(paddr: number, value: number): void;
  /** PCLK cycles since power-on, exact to the current instruction.
   *  電源投入からの PCLK サイクル数。実行中の命令の時点まで正確。 */
  readonly cycles: number;
  /** Return to the event loop at the end of the current block.
   *  現在のブロックが終わったら、イベントループに戻らせる。 */
  stop(): void;
  /** Call the CPU's timerFired() at this absolute cycle.
   *  この時刻（通算のサイクル数）になったら、CPU の timerFired()を呼ぶ。 */
  setTimer(cycle: number): void;
  /** The cycle until which loads from paddr are certain to keep
   *  returning what they have returned since cycle `since`; 0 if there
   *  is no such promise.
   *  paddr からのロードが、サイクル `since` 以降に返してきたのと同じ値を返し
   *  続けると保証できる期限（サイクル）。保証できなければ 0。 */
  constantUntil(paddr: number, since: number): number;
  /** The next uncached store to RDRAM fills a whole range: repeat() is to
   *  do it, with the 8 bytes the CPU would put on the bus.
   *  RDRAM への次の非キャッシュストアが、範囲全体を埋める書き込みになる。それを
   *  実行するのが repeat()で、CPU がバスに出すはずの 8 バイトを渡す。 */
  readonly repeating: boolean;
  repeat(paddr: number, high: number, low: number): void;
}

// COP0 register indices (the architectural names, used throughout).
// COP0 レジスタの番号（アーキテクチャで決められた名前を、コード全体で使う）。
export const C0_INDEX = 0;
export const C0_RANDOM = 1;
export const C0_ENTRYLO0 = 2;
export const C0_ENTRYLO1 = 3;
export const C0_CONTEXT = 4;
export const C0_PAGEMASK = 5;
export const C0_WIRED = 6;
export const C0_BADVADDR = 8;
export const C0_COUNT = 9;
export const C0_ENTRYHI = 10;
export const C0_COMPARE = 11;
export const C0_STATUS = 12;
export const C0_CAUSE = 13;
export const C0_EPC = 14;
export const C0_PRID = 15;
export const C0_CONFIG = 16;
export const C0_LLADDR = 17;
export const C0_WATCHLO = 18;
export const C0_WATCHHI = 19;
export const C0_XCONTEXT = 20;
export const C0_PERR = 26;
export const C0_CACHEERR = 27;
export const C0_TAGLO = 28;
export const C0_TAGHI = 29;
export const C0_ERROREPC = 30;

/** Not registers at all: reading one gives what was last written to any.
 *  レジスタが存在しない番号。読むと、COP0 のどれかに最後に書かれた値が返る。 */
const C0_UNUSED = [7, 21, 22, 23, 24, 25, 31];
/** Those that have 64 bits. / 64 ビットあるレジスタ。 */
const C0_WIDE: ReadonlySet<number> = new Set([
  C0_CONTEXT, C0_BADVADDR, C0_ENTRYHI, C0_EPC, C0_XCONTEXT, C0_ERROREPC, ...C0_UNUSED,
]);
/** The bits software can change. / ソフトウェアから変更できるビット。 */
const C0_WRITABLE: Readonly<Record<number, number>> = {
  [C0_INDEX]: 0x8000003f,
  [C0_RANDOM]: 0,
  [C0_ENTRYLO0]: 0x3fffffff,
  [C0_ENTRYLO1]: 0x3fffffff,
  [C0_CONTEXT]: 0xff800000,
  [C0_PAGEMASK]: 0x01ffe000,
  [C0_WIRED]: 0x3f,
  [C0_BADVADDR]: 0,
  [C0_ENTRYHI]: 0xffffe0ff,
  [C0_STATUS]: 0xfff7ffff,
  [C0_CAUSE]: 0x300, // two interrupts that software can raise / ソフトウェアが起こせる 2 つの割り込み
  [C0_PRID]: 0,
  [C0_CONFIG]: 0x0f00800f,
  [C0_WATCHLO]: 0xfffffffb,
  [C0_WATCHHI]: 0xf,
  [C0_XCONTEXT]: 0,
  [C0_PERR]: 0xff,
  [C0_CACHEERR]: 0,
  [C0_TAGHI]: 0,
};

// Status register bits.
// Status レジスタのビット。
const SR_IE = 1 << 0;
const SR_EXL = 1 << 1;
const SR_ERL = 1 << 2;
const SR_KSU = 3 << 3; // mode: 0 kernel, 1 supervisor, 2 user
                       // モード: 0 カーネル、1 スーパーバイザ、2 ユーザー
/** 64-bit addresses in user, supervisor and kernel mode.
 *  ユーザー、スーパーバイザ、カーネルの各モードで、64 ビットのアドレスを使う。 */
const SR_UX = 1 << 5;
const SR_SX = 1 << 6;
const SR_KX = 1 << 7;
const SR_BEV = 1 << 22;
const SR_RE = 1 << 25; // user mode has the other byte order / ユーザーモードのバイト順を逆にする
const SR_FR = 1 << 26;
const SR_CU0 = 1 << 28;
const SR_CU1 = 1 << 29;
const SR_CU2 = 1 << 30;

/** How far the running program's rights go. / 実行中のプログラムの権限。 */
const enum Mode { Kernel, Supervisor, User }

// Exception codes (Cause.ExcCode).
// 例外コード（Cause.ExcCode）。
export const EXC_INT = 0;
export const EXC_MOD = 1;
export const EXC_TLBL = 2;
export const EXC_TLBS = 3;
export const EXC_ADEL = 4;
export const EXC_ADES = 5;
export const EXC_SYS = 8;
export const EXC_BP = 9;
export const EXC_RI = 10;
export const EXC_CPU = 11;
export const EXC_OV = 12;
export const EXC_TR = 13;
export const EXC_FPE = 15;

/** One TLB entry, pre-decoded for fast lookup.
 *  TLB の 1 エントリ。速く検索できるように、前もってデコードしておく。 */
interface TlbEntry {
  pageMask: number; // raw PageMask register value / PageMask レジスタの値そのまま
  entryHi: number; //  VPN2 | ASID
  high: number; //     its upper half: address bits 63-62 and 39-32
                //     その上位 32 ビット: アドレスのビット 63〜62 と 39〜32
  entryLo0: number;
  entryLo1: number;
  global: boolean;
}

/** The bits of an address's upper half that the TLB compares.
 *  アドレスの上位 32 ビットのうち、TLB が比較するビット。 */
const TLB_HIGH = 0xc00000ff | 0;

/** Where an address leads. / アドレスの行き先。 */
const enum Where { Nowhere, Mapped, Direct }

/** Instructions for 64-bit programs only, by function and major opcode:
 *  DSLLV to DSRAV, DMULT to DDIVU, DADD to DSUBU and the DSLL family; DADDI
 *  to LDR, LWU, SDL, SDR, LLD, LD, SCD and SD.
 *  64 ビットのプログラム専用の命令。function フィールドで選ぶものは、DSLLV〜
 *  DSRAV、DMULT〜DDIVU、DADD〜DSUBU、DSLL の仲間。主オペコードで選ぶものは、
 *  DADDI〜LDR、LWU、SDL、SDR、LLD、LD、SCD、SD。 */
const DOUBLE_SPECIAL: ReadonlySet<number> = new Set([
  0x14, 0x16, 0x17, 0x1c, 0x1d, 0x1e, 0x1f, 0x2c, 0x2d, 0x2e, 0x2f, 0x38, 0x3a, 0x3b, 0x3c, 0x3e, 0x3f,
]);
const DOUBLE_MAJOR: ReadonlySet<number> = new Set([0x18, 0x19, 0x1a, 0x1b, 0x27, 0x2c, 0x2d, 0x34, 0x37, 0x3c, 0x3f]);

/** Thrown internally when translating an address or checking its alignment
 *  raises an exception. The step() driver catches it; by then, exception() has
 *  set the state.
 *  アドレスの変換やアラインメントの検査で例外が起きたときに、内部で投げる。
 *  受け止めるのは step()。その時点で、CPU の状態は exception()が設定し終えて
 *  いる。 */
class MemFault {}
const MEM_FAULT = new MemFault(); // singleton: hot-path throw allocates nothing
                                  // 1 つを使い回すので、投げてもメモリ確保は起きない

export class VR4300 {
  // GPRs as little-endian 64-bit pairs: register r's low half is gpr[2r], its
  // high half gpr[2r+1]. They are in the shared linear memory, where compiled
  // code reads each pair as one i64. Register 0 is always zero. Writes to it go
  // through and are then cleared again, which is cheaper than a branch on every
  // write.
  // GPR は、リトルエンディアンの 64 ビットの組として並べる。レジスタ r の下位
  // 32 ビットが gpr[2r]、上位 32 ビットが gpr[2r+1]。共有の線形メモリに置いて
  // あり、コンパイルされたコードは 1 組を 1 つの i64 として読む。レジスタ 0 は
  // 常に 0。書き込みはいったん通し、その後で 0 に戻す。書き込みのたびに分岐する
  // より速い。
  readonly gpr: Int32Array;
  /** Multiply/divide registers, same pairing: HI is md[0..1], LO md[2..3].
   *  乗算と除算の結果のレジスタ。並び方は同じで、HI が md[0..1]、LO が
   *  md[2..3]。 */
  readonly md: Int32Array;

  pc = 0xbfc00000 >>> 0;
  nextPc = 0xbfc00004 >>> 0;
  /** True while the instruction being executed sits in a branch delay slot,
   *  which decides Cause.BD and the value of EPC. It is a delay slot whether or
   *  not the branch was taken: if the instruction in it faults, EPC must be set
   *  to the branch, so that ERET executes both again.
   *  実行中の命令が分岐の遅延スロットにある間、true。Cause.BD と EPC の値がこれ
   *  で決まる。分岐が成立したかどうかに関係なく、遅延スロットとして扱う。
   *  スロットの命令が例外を起こしたら、ERET で両方を実行し直せるように、EPC に
   *  は分岐命令のアドレスを入れる必要がある。 */
  private inDelaySlot = false;
  /** Where that branch is. Usually right before its slot, but if it sits in
   *  another branch's slot, it is somewhere else altogether.
   *  その分岐命令のアドレス。普通はスロットの直前だが、分岐命令自体が別の分岐の
   *  スロットにあるときは、まったく別の場所になる。 */
  private branchPc = 0;
  private lastPc = 0;
  /** Set by executing any branch or jump: the next instruction is in its delay
   *  slot.
   *  分岐やジャンプを実行すると設定される。次の命令はその遅延スロットにある。 */
  private branchNext = false;

  readonly cop0: Uint32Array;
  /** Upper halves of the COP0 registers in C0_WIDE; 0 for the others.
   *  C0_WIDE にある COP0 レジスタの上位 32 ビット。ほかのレジスタでは 0。 */
  private readonly cop0High = new Int32Array(32);
  readonly cop1: Cop1;
  /** The one register of a coprocessor 2 that was never built.
   *  実際には作られなかったコプロセッサ 2 の、ただ 1 つのレジスタ。 */
  private readonly cop2 = new Int32Array(2);

  /** See "Addressing" above. Anything but kernel mode and 32 bits: then
   *  `wide` and `mode` count, and so do the upper halves of addresses.
   *  上の「アドレス」の説明を参照。カーネルモードで 32 ビットアドレス、という
   *  通常の状態以外なら true。その場合は `wide` と `mode` が意味を持ち、
   *  アドレスの上位 32 ビットも有効になる。 */
  special = false;
  private wide = false;
  private mode = Mode.Kernel;
  private pcHigh = -1;
  private nextHigh = -1;
  /** Of the instruction being executed, and of the address it uses: as it
   *  counts, and as the program gave it (see setHigh()).
   *  アドレスの上位 32 ビット。上から順に、実行中の命令のもの、その命令が使う
   *  アドレスのもの（実際に効く値）、同じアドレスでプログラムが指定したままの値
   *  （setHigh()を参照）。 */
  private faultHigh = -1;
  private addressHigh = -1;
  private givenHigh = -1;
  /** A jump went to an address with a wrong upper half.
   *  上位 32 ビットが正しくないアドレスにジャンプした。 */
  private astray = false;
  /** User mode with the other byte order: what to flip in an address.
   *  逆のバイト順のユーザーモードで、アドレスのどのビットを反転するか。 */
  private reverse = 0;
  // The TLB maps pairs of pages (4KB to 16MB each) anywhere in physical
  // memory. Unlike on a PC there are no page tables that the hardware knows
  // about: on a miss it raises an exception, and the operating system writes
  // the entry that was missing.
  // TLB は、2 ページの組（1 ページは 4KB〜16MB）を、物理メモリの好きな場所に
  // 割り当てる。パソコンと違い、ハードウェアが知っているページテーブルはない。
  // エントリが見つからなければ例外が起き、足りなかったエントリを OS が
  // 書き込む。
  private readonly tlb: TlbEntry[] = [];
  /**
   * Set by LL, cleared by anything that interrupts; SC only stores if it is
   * still set. That is how to build a lock without turning interrupts off.
   *
   * LL でセットされ、途中で割り込むものがあるとクリアされる。SC は、まだセット
   * されているときだけストアする。割り込みを禁止せずにロックを作るための
   * 仕組み。
   */
  llBit = false;

  /** Count = (bus cycles / 2 + countBase) mod 2^32. Writing Count moves
   *  the base; the machine's own timebase never jumps.
   *  Count = (バスのサイクル数 / 2 + countBase) mod 2^32。Count に書き込むと
   *  countBase が変わる。エミュレーター自体の時刻が飛ぶことはない。 */
  private countBase = 0;
  /** The same for Random, which counts down with every cycle.
   *  Random についても同じ。Random は 1 サイクルごとに減る。 */
  private randomBase = 0;
  /** Compiled code (jit/cpu.ts); null interprets everything.
   *  コンパイルされたコード（jit/cpu.ts）。null なら、すべてインタプリタで実行
   *  する。 */
  jit: CpuJit | null = null;
  /** An enabled interrupt is waiting; the event loop takes it.
   *  許可されている割り込みが待っている。イベントループが受け付ける。 */
  irqPending = false;
  /** Set by anything that ends the current block early.
   *  現在のブロックを途中で終わらせるものが設定する。 */
  private blockEnd = false;
  private readonly i32: Int32Array;

  constructor(readonly bus: BusVR4300, readonly mem: N64Memory) {
    const b = mem.memory.buffer;
    this.gpr = new Int32Array(b, CPU_GPR, 64);
    this.md = new Int32Array(b, CPU_HILO, 4);
    this.cop0 = new Uint32Array(b, CPU_COP0, 32);
    this.i32 = mem.i32;
    this.cop1 = new Cop1(this, b);
    for (let i = 0; i < 32; i++) {
      this.tlb.push({ pageMask: 0, entryHi: 0, high: 0, entryLo0: 0, entryLo1: 0, global: false });
    }
    this.powerOn();
  }

  powerOn(): void {
    this.gpr.fill(0);
    this.md.fill(0);
    this.cop0.fill(0);
    this.cop0High.fill(0);
    this.cop2.fill(0);
    // Post-reset architectural state (VR4300 manual §6.4.4/9.2):
    // リセット直後の状態（VR4300 のマニュアル §6.4.4/9.2）:
    this.cop0[C0_STATUS] = (SR_BEV | SR_ERL | SR_CU1 | 0x04000000) >>> 0; // FPU usable (CU1), with all 32 registers (bit 26, FR)
                                                                          // FPU 使用可（CU1）、レジスタ 32 本（ビット
                                                                          // 26、FR）
    this.cop0[C0_PRID] = 0x00000b22; // VR4300 rev 2.2
    this.cop0[C0_CONFIG] = 0x7006e463;
    this.cop0[C0_RANDOM] = 31;
    this.pc = 0xbfc00000 >>> 0;
    this.nextPc = 0xbfc00004 >>> 0;
    this.llBit = false;
    this.inDelaySlot = this.branchNext = this.astray = false;
    this.countBase = this.randomBase = 0;
    this.scheduleTimer();
    this.updateMode();
    this.updateIrq();
  }

  // ---- register helpers / レジスタ操作の補助関数 ---------------------------

  /** Write a sign-extended 32-bit result. / 32 ビットの結果を、符号拡張して書き込む。 */
  private set32(r: number, v: number): void {
    this.gpr[2 * r] = v;
    this.gpr[2 * r + 1] = this.gpr[2 * r] >> 31;
    this.gpr[0] = 0;
    this.gpr[1] = 0;
  }

  /** Write all 64 bits. / 64 ビットすべてを書き込む。 */
  private set64(r: number, loV: number, hiV: number): void {
    this.gpr[2 * r] = loV;
    this.gpr[2 * r + 1] = hiV;
    this.gpr[0] = 0;
    this.gpr[1] = 0;
  }

  // ---- COP0 / exceptions / COP0 と例外 ---------------------------------------

  /** Status changed: find out which mode the CPU is in now, and which addresses
   *  it uses.
   *  Status が変わった。現在のモードと、使うアドレスの種類を求め直す。 */
  updateMode(): void {
    const sr = this.cop0[C0_STATUS];
    const was = this.special;
    // Exceptions always lead to the kernel, whatever KSU says.
    // KSU の値に関係なく、例外が起きると必ずカーネルに入る。
    const ksu = sr & (SR_EXL | SR_ERL) ? 0 : (sr & SR_KSU) >> 3;
    this.mode = ksu === 0 ? Mode.Kernel : ksu === 1 ? Mode.Supervisor : Mode.User;
    this.wide = (sr & (ksu === 0 ? SR_KX : ksu === 1 ? SR_SX : SR_UX)) !== 0;
    this.special = this.wide || this.mode !== Mode.Kernel || this.astray;
    this.reverse = this.mode === Mode.User && sr & SR_RE ? 7 : 0;
    if (!this.special || was) return;
    this.pcHigh = this.pc >> 31;
    this.nextHigh = this.nextPc >> 31;
    this.bus.stop(); // don't go on with compiled code / コンパイルされたコードを続けさせない
  }

  /** Re-evaluate "pending and enabled" after anything that touches
   *  Status or Cause, and leave the current run of blocks if so.
   *  Status や Cause に触れたら、「保留中で、許可もされている」割り込みがあるか
   *  を調べ直す。あれば、連続して実行中のブロックから抜ける。 */
  updateIrq(): void {
    const sr = this.cop0[C0_STATUS];
    this.irqPending =
      (sr & (SR_IE | SR_EXL | SR_ERL)) === SR_IE &&
      (sr & this.cop0[C0_CAUSE] & 0xff00) !== 0;
    if (this.irqPending) this.bus.stop();
  }

  /** Enter the interrupt vector. Only called between blocks, so there
   *  is never a branch in flight.
   *  割り込みベクタに入る。ブロックの間でしか呼ばれないので、分岐の途中という
   *  ことはない。 */
  takeInterrupt(): void {
    this.inDelaySlot = false;
    this.faultHigh = this.pcHigh;
    this.exception(EXC_INT, this.pc);
    this.i32[CPU_LEFT >> 2]--;
  }

  /** External interrupt lines (MI → IP2, timer → IP7).
   *  外部の割り込み線（MI → IP2、タイマー → IP7）。 */
  setIrq(bit: number, on: boolean): void {
    const mask = 1 << (8 + bit);
    if (on) this.cop0[C0_CAUSE] |= mask;
    else this.cop0[C0_CAUSE] &= ~mask;
    this.updateIrq();
  }

  /** Enter the general exception vector. `faultPc` is the address of
   *   the faulting instruction (already latched by step()).
   *  一般例外ベクタに入る。`faultPc` は、例外を起こした命令のアドレス（step()が
   *  すでに控えてある）。 */
  exception(code: number, faultPc: number, tlbRefill = false): void {
    const sr = this.cop0[C0_STATUS];
    const { wide } = this;
    if (!(sr & SR_EXL)) {
      this.cop0High[C0_EPC] = this.special ? this.faultHigh : faultPc >> 31;
      if (this.inDelaySlot) {
        this.cop0[C0_CAUSE] |= 0x80000000; // BD
        this.cop0[C0_EPC] = this.branchPc;
      } else {
        this.cop0[C0_CAUSE] &= ~0x80000000;
        this.cop0[C0_EPC] = faultPc >>> 0;
      }
    }
    this.cop0[C0_STATUS] = (sr | SR_EXL) >>> 0;
    // Bits 28-29 say which coprocessor was unusable, and nothing otherwise.
    // ビット 28〜29 は、使用できなかったコプロセッサの番号。ほかの例外では 0 に
    // する。
    const keep = code === EXC_CPU ? ~0x7c : ~0x3000007c;
    this.cop0[C0_CAUSE] = ((this.cop0[C0_CAUSE] & keep) | (code << 2)) >>> 0;
    const base = sr & SR_BEV ? 0xbfc00200 : 0x80000000;
    // TLB refill (miss with EXL clear) uses vector +0x000, or +0x080 with
    // 64-bit addresses; everything else +0x180. Inside EXL, refills also
    // use +0x180.
    // TLB リフィル（EXL がクリアのときの TLB ミス）は、ベクタ+0x000 を使う。64
    // ビットのアドレスなら+0x080。それ以外の例外はすべて+0x180。EXL がセットさ
    // れている間は、リフィルも+0x180 を使う。
    const off = tlbRefill && !(sr & SR_EXL) ? (wide ? 0x080 : 0x000) : 0x180;
    this.pc = (base + off) >>> 0;
    this.nextPc = (this.pc + 4) >>> 0;
    this.updateMode();
    this.pcHigh = this.nextHigh = -1;
    this.branchNext = false; // the vector target is not a delay slot / ベクタの飛び先は遅延スロットではない
    this.blockEnd = true;
    this.llBit = false;
    this.irqPending = false; // EXL is set now / EXL がセットされたため
  }

  /** Coprocessor-unusable, with Cause.CE = which coprocessor.
   *  コプロセッサ使用不可の例外。Cause.CE に、どのコプロセッサかを入れる。 */
  private copUnusable(unit: number, faultPc: number): void {
    this.cop0[C0_CAUSE] = ((this.cop0[C0_CAUSE] & ~0x30000000) | (unit << 28)) >>> 0;
    this.exception(EXC_CPU, faultPc);
  }

  /**
   * An address can't be used: misaligned, not allowed, or not in the TLB.
   * Some registers are prepared for the most frequent case, a TLB miss. The
   * number of the page pair is in Context as an offset into a table with 16
   * bytes per pair, whose address the system has put into the rest of the
   * register. So the handler can read Context, load two words from there,
   * and write the new entry: EntryHi is right already.
   *
   * アドレスが使えない。アラインメントが合っていないか、許可されていないか、TLB
   * にない。最も多い TLB ミスに備えて、いくつかのレジスタを用意しておく。
   * Context には、ページの組の番号が、1 組 16 バイトの表の中でのオフセットの形
   * で入る。その表のアドレスは、OS があらかじめ Context の残りの部分に入れて
   * ある。ハンドラは、Context を読み、そこから 2 ワードをロードして、新しい
   * エントリを書けばよい。EntryHi はすでに正しい値になっている。
   */
  private addressFault(code: number, vaddr: number, faultPc: number, refill = false): never {
    const { cop0, cop0High } = this;
    const va = vaddr >>> 0;
    const high = this.special ? this.addressHigh : va >> 31;
    cop0[C0_BADVADDR] = va;
    // Of an upper half that didn't count, some bits show up all the same.
    // 効かなかった上位 32 ビットも、一部のビットはここに現れる。
    cop0High[C0_BADVADDR] = this.special && this.ignoresHigh(va) ? this.givenHigh & 0x3fffff00 : high;
    cop0[C0_ENTRYHI] = ((va & 0xffffe000) | (cop0[C0_ENTRYHI] & 0xff)) >>> 0;
    cop0High[C0_ENTRYHI] = high & TLB_HIGH;
    cop0[C0_CONTEXT] = ((cop0[C0_CONTEXT] & 0xff800000) | ((va >>> 13) << 4)) >>> 0;
    // XContext is the same for 64-bit addresses. Bits 31 and 32 say which
    // region of memory it was.
    // XContext は、同じものの 64 ビットアドレス版。ビット 31 と 32 は、メモリの
    // どの領域だったかを示す。
    cop0[C0_XCONTEXT] = (((high >>> 30) << 31) | ((high & 0xff) << 23) | ((va >>> 13) << 4)) >>> 0;
    cop0High[C0_XCONTEXT] = (cop0High[C0_XCONTEXT] & ~1) | (high >>> 31);
    this.exception(code, faultPc, refill);
    throw MEM_FAULT;
  }

  // ---- TLB -------------------------------------------------------------------

  /**
   * Virtual → physical. KSEG0/1 are direct-mapped; everything else
   * walks the TLB. On fault: raises the exception and throws MEM_FAULT
   * (caught by step(), which simply ends the instruction).
   *
   * 仮想アドレスを物理アドレスに変換する。KSEG0 と KSEG1 は直接対応し、それ以外
   * は TLB を調べる。変換できなければ、例外を起こして MEM_FAULT を投げる
   * （step()が受け止め、その命令を終わりにする）。
   */
  translate(vaddr: number, write: boolean, faultPc: number): number {
    const va = vaddr >>> 0;
    if (this.special) {
      const where = this.locate(va, this.addressHigh);
      if (where === Where.Nowhere) this.addressFault(write ? EXC_ADES : EXC_ADEL, va, faultPc);
      if (where === Where.Direct) return this.addressHigh === -1 ? va & 0x1fffffff : va;
    } else if (va >= 0x80000000 && va < 0xc0000000) return va & 0x1fffffff;
    // TLB-mapped: KUSEG (<0x80000000), KSSEG/KSEG3 (>=0xC0000000).
    // TLB を通る領域: KUSEG（<0x80000000）、KSSEG と KSEG3（>=0xC0000000）。
    const e = this.lookUp(va, this.special ? this.addressHigh : va >> 31);
    if (!e) return this.addressFault(write ? EXC_TLBS : EXC_TLBL, va, faultPc, true);
    // Even or odd page: the bit just above the page size selects.
    // 偶数ページか奇数ページか。ページ内オフセットのすぐ上のビットで決まる。
    const mask = e.pageMask | 0x1fff; // bits covered by page+odd/even select
                                      // ページ内オフセットと、偶数・奇数の選択のビット
    const lo = va & ((mask + 1) >>> 1) ? e.entryLo1 : e.entryLo0;
    // V clear → TLB invalid (not refill: the entry matched).
    // V がクリア → TLB 無効（一致するエントリはあったので、リフィルではない）。
    if (!(lo & 2)) this.addressFault(write ? EXC_TLBS : EXC_TLBL, va, faultPc);
    if (write && !(lo & 4)) this.addressFault(EXC_MOD, va, faultPc);
    return (((lo >>> 6) << 12) | (va & (mask >>> 1))) >>> 0;
  }

  /**
   * Where a load or store of `size` bytes goes. It has to be aligned:
   * misaligned words are an exception on MIPS, and compilers use LWL and LWR
   * where they can happen.
   *
   * With the other byte order, a program has its bytes in the opposite order
   * within each 8. The CPU doesn't move them: it goes to where the wanted
   * ones are. Byte 0 is then at 7, and the word at 0 is the one at 4.
   *
   * `size` バイトのロードやストアが、どこにアクセスするか。アドレスはアラインさ
   * れていなければならない。MIPS では、アラインされていないワードへのアクセスは
   * 例外になる。その可能性がある場所では、コンパイラは LWL と LWR を使う。
   *
   * 逆のバイト順では、8 バイトごとに、プログラムから見たバイトの並びが逆に
   * なる。CPU はバイトを並べ替えず、目的のバイトがある場所のほうにアクセス
   * する。このとき、バイト 0 は位置 7 に、位置 0 のワードは位置 4 にある。
   */
  private place(vaddr: number, size: number, write: boolean, faultPc: number): number {
    if (vaddr & (size - 1)) this.addressFault(write ? EXC_ADES : EXC_ADEL, vaddr, faultPc);
    const paddr = this.translate(vaddr, write, faultPc);
    return this.reverse ? (paddr ^ (8 - size)) >>> 0 : paddr;
  }

  /** In 32-bit user mode, the upper half of the user's own addresses makes
   *  no difference.
   *  32 ビットのユーザーモードでは、ユーザー領域のアドレスの上位 32 ビットは
   *  結果に影響しない。 */
  private ignoresHigh(va: number): boolean {
    return va < 0x80000000 && !this.wide && this.mode === Mode.User;
  }
  private setHigh(va: number, high: number): void {
    this.givenHigh = high;
    this.addressHigh = this.ignoresHigh(va) ? 0 : high;
  }

  /**
   * MI repeat mode is on, and this store will use it up. Only uncached ones
   * do: the others stay in the CPU's cache for now. (When they do get
   * written to RDRAM, that is repeated too. We have no cache, so here it
   * isn't.) RDRAM's registers count, those of the RCP don't.
   *
   * MI のリピートモードがオンで、このストアがそれを使い切るかどうか。使い切るの
   * は、キャッシュを通さないストアだけ。ほかのストアは、ひとまず CPU の
   * キャッシュに留まる。（後で RDRAM に書き出されるときには、それも繰り返さ
   * れる。このエミュレーターにはキャッシュがないので、繰り返されない。）RDRAM
   * のレジスタへのストアは対象になり、RCP のレジスタへのストアは対象になら
   * ない。
   */
  private repeats(vaddr: number, paddr: number): boolean {
    return this.bus.repeating && paddr < 0x04000000 && this.isUncached(vaddr >>> 0);
  }

  /** Does an address say to go past the cache? KSEG1 and one of the eight
   *  views of physical memory do, and each page in the TLB has a setting.
   *  キャッシュを通さないアドレスかどうか。KSEG1 と、8 つある物理メモリの見え方
   *  のうち 1 つがそうなっている。TLB のページには、それぞれに設定がある。 */
  private isUncached(va: number): boolean {
    const high = this.special ? this.addressHigh : va >> 31;
    if (high === -1 && va >= 0x80000000 && va < 0xc0000000) return va >= 0xa0000000;
    if (high >>> 30 === 2) return ((high >>> 27) & 7) === 2;
    const e = this.lookUp(va, high);
    if (!e) return false;
    const lo = va & (((e.pageMask | 0x1fff) + 1) >>> 1) ? e.entryLo1 : e.entryLo0;
    return ((lo >>> 3) & 7) === 2;
  }

  /** Side-effect-free translate: returns -1 instead of faulting.
   *  副作用のない変換。例外を起こす代わりに-1 を返す。 */
  translatePeek(vaddr: number, write = false): number {
    const va = vaddr >>> 0;
    if (va >= 0x80000000 && va < 0xc0000000) return va & 0x1fffffff;
    const e = this.lookUp(va, va >> 31);
    if (!e) return -1;
    const mask = e.pageMask | 0x1fff;
    const lo = va & ((mask + 1) >>> 1) ? e.entryLo1 : e.entryLo0;
    if (!(lo & 2) || (write && !(lo & 4))) return -1;
    return (((lo >>> 6) << 12) | (va & (mask >>> 1))) >>> 0;
  }

  /** The TLB entry for an address in the current address space.
   *  現在のアドレス空間で、このアドレスに対応する TLB エントリ。 */
  private lookUp(va: number, high: number): TlbEntry | null {
    const asid = this.cop0[C0_ENTRYHI] & 0xff;
    for (let i = 0; i < 32; i++) {
      const e = this.tlb[i];
      if ((va ^ e.entryHi) & ~(e.pageMask | 0x1fff) || (high ^ e.high) & TLB_HIGH) continue;
      if (e.global || (e.entryHi & 0xff) === asid) return e;
    }
    return null;
  }

  /**
   * What an address means outside of 32-bit kernel mode.
   *
   * 64-bit addresses only use 40 bits, plus the top two for the region: 0 is
   * the user's, 1 the supervisor's and 3 the kernel's. Region 2 is all of
   * physical memory, eight times, with different ways of caching. And at the
   * very end is what a sign-extended 32-bit address means in 32-bit mode, so
   * that such programs still run. The less privileged only see a part.
   *
   * 32 ビットのカーネルモード以外で、アドレスが何を指すか。
   *
   * 64 ビットのアドレスで使われるのは 40 ビットだけで、ほかに最上位の 2 ビット
   * が領域を表す。領域 0 はユーザー、1 はスーパーバイザ、3 はカーネルのもの。
   * 領域 2 には物理メモリ全体が 8 回並び、それぞれキャッシュの使い方が違う。
   * そして空間の最後の部分では、符号拡張した 32 ビットアドレスが、32
   * ビットモードと同じ意味になる。32 ビットのプログラムがそのまま動くようにする
   * ためだ。権限の低いモードからは、一部しか見えない。
   */
  private locate(va: number, high: number): Where {
    const { mode } = this;
    if (va < 0x80000000 && !this.wide) return Where.Mapped; // whatever `high` is / `high` の値によらない
    if (high === -1 && va >= 0x80000000) {
      if (mode === Mode.Kernel) return va < 0xc0000000 ? Where.Direct : Where.Mapped;
      return mode === Mode.Supervisor && va >= 0xc0000000 && va < 0xe0000000 ? Where.Mapped : Where.Nowhere;
    }
    if (!this.wide) return Where.Nowhere;
    switch (high >>> 8) {
      case 0x000000: return Where.Mapped;
      case 0x400000: return mode === Mode.User ? Where.Nowhere : Where.Mapped;
      case 0xc00000: // ends 2GB early / 2GB 手前で終わる
        return mode === Mode.Kernel && !(high === (0xc00000ff | 0) && va >= 0x80000000) ? Where.Mapped : Where.Nowhere;
    }
    return mode === Mode.Kernel && high >>> 30 === 2 && (high & 0x07ffffff) === 0 ? Where.Direct : Where.Nowhere;
  }

  /**
   * TLBP: is there an entry for the address in EntryHi? Software has to check
   * before adding one, as two matching entries are not allowed.
   *
   * TLBP: EntryHi のアドレスに一致するエントリがあるか。一致するエントリが 2 つ
   * あってはいけないので、ソフトウェアは追加する前に確認しなければならない。
   */
  private tlbProbe(): number {
    const e = this.lookUp(this.cop0[C0_ENTRYHI], this.cop0High[C0_ENTRYHI]);
    return e ? this.tlb.indexOf(e) : -1;
  }

  /**
   * TLBWI and TLBWR: COP0 registers to a TLB entry. TLBWR picks an entry with
   * Random, the cheapest replacement policy there is; Wired protects the
   * first few from it.
   *
   * TLBWI と TLBWR: COP0 レジスタの内容を TLB エントリに書く。TLBWR は、
   * 書き込み先を Random で選ぶ。これ以上ないほど安上がりな置き換え方法で、先頭
   * のいくつかは Wired で保護できる。
   */
  private tlbWrite(index: number): void {
    const e = this.tlb[index & 31];
    // Each step in page size is a factor of four, so mask bits come in
    // pairs. The TLB only has the upper one of each.
    // ページサイズは 1 段階ごとに 4 倍になるので、マスクのビットは 2 つずつ組に
    // なっている。TLB が持っているのは、各組の上のビットだけ。
    const pairs = this.cop0[C0_PAGEMASK] & 0x01554000;
    e.pageMask = pairs | (pairs >>> 1);
    e.entryHi = (this.cop0[C0_ENTRYHI] & ~e.pageMask) >>> 0;
    e.high = this.cop0High[C0_ENTRYHI];
    e.entryLo0 = this.cop0[C0_ENTRYLO0] & 0x03ffffff;
    e.entryLo1 = this.cop0[C0_ENTRYLO1] & 0x03ffffff;
    // G is the AND of both EntryLo G bits (hardware quirk).
    // G は、2 つの EntryLo の G ビットの AND（ハードウェアの癖）。
    e.global = !!(e.entryLo0 & e.entryLo1 & 1);
    this.jit?.tlbChanged();
  }

  // ---- memory access (virtual, alignment-checked) / メモリアクセス（仮想アドレス、アラインメント検査あり） ---

  /** A 32-bit load by virtual address. / 仮想アドレスによる 32 ビットのロード。 */
  readV32(vaddr: number, faultPc: number): number {
    return this.bus.read32(this.place(vaddr, 4, false, faultPc));
  }

  /**
   * A 64-bit load, for LD, LLD and LDC1: upper half first, as it is in
   * memory. The address has to be a multiple of 8, although the data arrives
   * in two parts. (The array is one and the same every time: loads are far
   * too frequent to leave garbage behind.)
   *
   * LD、LLD、LDC1 のための 64 ビットのロード。メモリ上の並びと同じく、上位 32
   * ビットが先。データは 2 回に分けて届くが、アドレスは 8 の倍数でなければなら
   * ない。（返す配列は毎回同じもの。ロードは非常に多いので、そのたびにごみを
   * 残すわけにはいかない。）
   */
  readV64(vaddr: number, faultPc: number): Int32Array {
    const paddr = this.place(vaddr, 8, false, faultPc);
    this.halves[0] = this.bus.read32(paddr);
    this.halves[1] = this.bus.read32(paddr + 4);
    return this.halves;
  }
  private readonly halves = new Int32Array(2);

  writeV32(vaddr: number, v: number, faultPc: number): void {
    const paddr = this.place(vaddr, 4, true, faultPc);
    if (this.repeats(vaddr, paddr)) this.bus.repeat(paddr, v, v);
    else this.bus.write32(paddr, v >>> 0);
  }

  writeV64(vaddr: number, high: number, low: number, faultPc: number): void {
    const paddr = this.place(vaddr, 8, true, faultPc);
    if (this.repeats(vaddr, paddr)) this.bus.repeat(paddr, high, low);
    else this.bus.write64(paddr, high >>> 0, low >>> 0);
  }

  /**
   * SB and SH. The CPU doesn't send the byte by itself, but the register's
   * whole lower half, shifted so that the byte is where it belongs. RDRAM
   * takes just that part, unless it is told to repeat.
   *
   * SB と SH。CPU は、そのバイトだけを送るのではない。レジスタの下位 32 ビット
   * 全体を、目的のバイトが正しい位置に来るようにシフトして送る。RDRAM は必要な
   * 部分だけを受け取る。ただし、リピートを指示されているときは別。
   */
  private writeNarrow(vaddr: number, size: 1 | 2, v: number, faultPc: number): void {
    const paddr = this.place(vaddr, size, true, faultPc);
    if (this.repeats(vaddr, paddr)) {
      const word = v << ((4 - size - (paddr & 3)) << 3);
      this.bus.repeat(paddr, word, word);
    } else if (size === 1) this.bus.write8(paddr, v);
    else this.bus.write16(paddr, v);
  }

  // ---- COP0 register access / COP0 レジスタへのアクセス ----------------------

  /**
   * MFC0. Two registers change by themselves, and are computed from the time
   * when somebody asks.
   *
   * MFC0。2 つのレジスタは自然に変化していくので、読まれたときに時刻から計算
   * する。
   */
  readCop0(reg: number): number {
    switch (reg) {
      case C0_COUNT:
        return this.count();
      case C0_RANDOM: {
        // Decrements each cycle from 31 down to Wired, wrapping. If Wired is
        // more than that, it goes past 0 and comes down from 63.
        // 31 から Wired まで 1 サイクルごとに減り、また 31 に戻る。Wired が 31
        // より大きいと、0 を通り過ぎて 63 から下りてくる。
        const wired = this.cop0[C0_WIRED];
        const range = wired < 32 ? 32 - wired : 96 - wired;
        return (31 - ((this.bus.cycles - this.randomBase) % range)) & 63;
      }
      default:
        return this.cop0[reg] >>> 0;
    }
  }

  /**
   * MTC0. Several have effects beyond their value, and most of those can make
   * an interrupt due or change what addresses mean, which is why a block ends
   * after it.
   *
   * MTC0。値が変わるだけでは済まないレジスタがいくつかある。その多くは、
   * 割り込みを起こせる状態にしたり、アドレスの意味を変えたりする。そのため、
   * この命令の後でブロックを終える。
   */
  private mtc0(reg: number, v: number, high: number): void {
    const { cop0, cop0High } = this;
    // Whatever is written stays on the internal bus, and that is what a
    // register that doesn't exist reads as.
    // 書いた値は内部バスに残る。存在しないレジスタを読むと、それが返る。
    for (const r of C0_UNUSED) {
      cop0[r] = v;
      cop0High[r] = high;
    }
    const mask = C0_WRITABLE[reg] ?? 0xffffffff;
    cop0[reg] = (cop0[reg] & ~mask) | (v & mask);
    switch (reg) {
      case C0_COUNT:
        this.countBase = (this.countBase + (v >>> 0) - this.count()) >>> 0;
        this.scheduleTimer();
        break;
      case C0_COMPARE:
        this.setIrq(7, false); // writing Compare clears the timer IP
                               // Compare に書くと、タイマーの IP がクリアされる
        this.scheduleTimer();
        break;
      case C0_WIRED:
        this.randomBase = this.bus.cycles;
        break;
      case C0_CAUSE:
        this.updateIrq();
        break;
      case C0_STATUS:
        this.cop1.fr = !!(v & SR_FR);
        this.updateMode();
        this.updateIrq();
        break;
      case C0_ENTRYHI: // holds the current address space's number (ASID)
                       // 現在のアドレス空間の番号（ASID）を持つ
        cop0High[reg] = high & TLB_HIGH;
        this.jit?.tlbChanged();
        break;
      case C0_XCONTEXT:
        cop0High[reg] = (high & ~1) | (cop0High[reg] & 1);
        break;
      case C0_CONTEXT: case C0_EPC: case C0_ERROREPC:
        cop0High[reg] = high;
        break;
    }
  }

  /**
   * The CPU's clock, at half its frequency. libultra's timers and osGetTime()
   * are built on it.
   *
   * CPU の時計。CPU の半分の周波数で進む。libultra のタイマーと osGetTime()は、
   * これを基にしている。
   */
  private count(): number {
    return (Math.floor(this.bus.cycles / 2) + this.countBase) >>> 0;
  }

  /** Ask for a call at the cycle when Count reaches Compare.
   *  Count が Compare に達するサイクルに、呼び出しを予約する。 */
  private scheduleTimer(): void {
    // Distance in Count ticks (32-bit wraparound), then ×2 for PCLK.
    // Count の単位での残り（32 ビットで折り返す）を求め、2 倍して PCLK にする。
    const dist = ((this.cop0[C0_COMPARE] - this.count()) >>> 0) || 0x100000000;
    this.bus.setTimer((Math.floor(this.bus.cycles / 2) + dist) * 2);
  }

  /** Count has reached Compare: raise IP7 until Compare is rewritten.
   *  Count が Compare に達した。Compare が書き直されるまで、IP7 をアサートして
   *  おく。 */
  timerFired(): void {
    this.setIrq(7, true);
    this.scheduleTimer();
  }

  // ---- the interpreter / インタプリタ ----------------------------------------

  /** Run whole blocks until the next event is due.
   *  次のイベントの時刻が来るまで、ブロック単位で実行する。 */
  run(): void {
    if (this.jit) {
      this.jit.run();
      return;
    }
    do this.runBlock();
    while (this.i32[CPU_LEFT >> 2] > 0);
  }

  /** Execute one basic block (blocks.ts), charging cycles as it goes.
   *  基本ブロック（blocks.ts）を 1 つ実行する。サイクル数は命令ごとに差し引い
   *  ていく。 */
  runBlock(): void {
    if (this.astray && this.pcHigh === this.pc >> 31) {
      this.astray = false; // it came back / 正しいアドレスに戻ってきた
      this.updateMode();
    }
    const entry = this.pc;
    const n = this.finishBlock();
    if (this.pc === entry && this.inDelaySlot && n) this.skipIfIdle(entry, n);
  }

  /** Go on from the middle of a block to its end. `slot`: the instruction
   *  at `pc` is a delay slot, with `nextPc` following it.
   *  ブロックの途中から最後まで進む。`slot`: `pc` の命令は遅延スロットにあり、
   *  その次は `nextPc` に進む。 */
  resumeBlock(pc: number, nextPc: number, slot: boolean): void {
    this.pc = pc;
    this.nextPc = nextPc;
    this.branchNext = slot;
    this.lastPc = (pc - 4) >>> 0;
    this.finishBlock();
  }

  /** Returns the number of instructions executed, or 0 if a branch sat in
   *  another's delay slot: they weren't executed in order then.
   *  実行した命令の数を返す。分岐が別の分岐の遅延スロットにあったときは 0。その
   *  場合、命令は並び順に実行されていない。 */
  private finishBlock(): number {
    const { i32 } = this;
    this.blockEnd = false;
    let n = 0;
    let chain = 0;
    for (;;) {
      // Not `i32[...] -= this.step()`: that reads the old value first, and
      // an instruction can change it, by moving the next event.
      // `i32[...] -= this.step()` とは書けない。それでは先に古い値を読んで
      // しまうが、命令が次のイベントを動かして、その値を変えることがある。
      const cycles = this.step();
      i32[CPU_LEFT >> 2] -= cycles;
      n++;
      // A branch still owes its delay slot, whatever else happened.
      // ほかに何が起きても、分岐の後には必ず遅延スロットを実行する。
      if (this.branchNext) {
        if (++chain < MAX_CHAIN) continue;
        // Give up on the last one, so that the block ends like any other:
        // nothing outside of here can represent half a jump.
        // 最後の分岐はあきらめて、ほかのブロックと同じ終わり方にする。途中まで
        // 済んだジャンプは、この関数の外では表せない。
        this.branchNext = false;
        this.nextPc = (this.pc + 4) >>> 0;
        return 0;
      }
      if (this.blockEnd || this.inDelaySlot || this.pc % BLOCK_SPAN === 0) return chain > 1 ? 0 : n;
    }
  }

  /** The block just run jumped back to its own start. If it is only
   *  waiting for something, wait efficiently: charge the cycles for as
   *  many further passes as are certain to go the same way.
   *  今実行したブロックが、自分の先頭に戻った。何かを待っているだけなら、効率
   *  よく待つ。この先も確実に同じ動きをする周回の分だけ、サイクルをまとめて
   *  差し引く。 */
  skipIfIdle(entry: number, n: number): void {
    if (!this.idleSkipping || this.special) return;
    const ops = this.idleOps;
    ops.length = 0;
    const base = this.translatePeek(entry);
    if (base < 0 || base >= RDRAM_SIZE) return;
    for (let i = 0; i < n; i++) ops.push(this.mem.u32[(base >> 2) + i]);
    if (isIdleLoop(ops)) this.skipIdle(ops, n);
  }
  private readonly idleOps: number[] = [];
  /** Off only in tests, which check that it changes nothing.
   *  オフにするのはテストだけ。オンでもオフでも結果が変わらないことを確かめる。 */
  idleSkipping = true;

  /** `ops` is an idle loop of n cycles that has completed a pass.
   *  `ops` は 1 周が n サイクルの待ちループで、すでに 1 周を終えている。 */
  skipIdle(ops: readonly number[], n: number): void {
    // Registers have settled, so load addresses can be recomputed here.
    // レジスタの値は落ち着いているので、ロードのアドレスをここで計算し直せる。
    let until = Infinity;
    for (const op of ops) {
      if (op >>> 26 < 0x20) continue;
      const addr = (this.gpr[2 * ((op >>> 21) & 31)] + ((op << 16) >> 16)) >>> 0;
      const phys = this.translatePeek(addr);
      if (phys < 0) return;
      until = Math.min(until, this.bus.constantUntil(phys, this.bus.cycles - n));
    }
    const left = this.i32[CPU_LEFT >> 2];
    if (left <= 0) return;
    // To the deadline: exactly the pass that would have crossed it. To
    // an earlier change: stop a full pass short, and let real passes
    // observe the change at the right cycle.
    // 期限まで進めるときは、ちょうど期限をまたぐ周回まで進める。その前に値が
    // 変わるときは、丸 1 周分手前で止め、残りは実際に実行して、正しいサイクルで
    // 変化を読み取らせる。
    let passes = Math.ceil(left / n);
    if (until !== Infinity) {
      passes = Math.min(passes, Math.floor((until - this.bus.cycles) / n) - 1);
    }
    if (passes > 0) this.i32[CPU_LEFT >> 2] = left - passes * n;
  }

  /** Execute one instruction; returns the cycles it took.
   *  命令を 1 つ実行し、かかったサイクル数を返す。 */
  private step(): number {
    const faultPc = this.pc;
    this.inDelaySlot = this.branchNext;
    if (this.branchNext) this.branchPc = this.lastPc;
    this.lastPc = faultPc;
    this.branchNext = false;
    const { special } = this;
    if (special) {
      this.faultHigh = this.pcHigh;
      this.setHigh(faultPc, this.pcHigh);
      this.pcHigh = this.nextHigh;
    }

    let op: number;
    // Fast path for fetching: nearly all code runs from RDRAM through KSEG0 or
    // KSEG1, and can skip the general translation and the bus.
    // フェッチの近道。ほとんどのコードは、KSEG0 か KSEG1 を通して RDRAM から
    // 実行される。その場合は、一般のアドレス変換とバスを省略する。
    if (
      faultPc >= 0x80000000 &&
      faultPc < 0xc0000000 &&
      (faultPc & 0x1fffffff) < RDRAM_SIZE &&
      (faultPc & 3) === 0 &&
      !special
    ) {
      op = this.mem.u32[(faultPc & 0x1fffffff) >> 2];
    } else {
      try {
        op = this.bus.read32(this.place(faultPc, 4, false, faultPc));
      } catch (e) {
        if (e === MEM_FAULT) return 1;
        throw e;
      }
    }

    // Move pc and nextPc on before executing: a branch overwrites nextPc, and
    // the delay slot at the old nextPc runs on the next step.
    // 実行する前に、pc と nextPc を進めておく。分岐は nextPc を上書きし、元の
    // nextPc にある遅延スロットは次のステップで実行される。
    this.pc = this.nextPc;
    this.nextPc = (this.pc + 4) >>> 0;

    try {
      if (special && this.forbidden(op, faultPc)) return 1;
      this.execute(op, faultPc);
    } catch (e) {
      if (e !== MEM_FAULT) throw e;
    }
    return cyclesOf(op);
  }

  /** Is an instruction not for the current mode? Then it was an exception.
   *  現在のモードで許されていない命令か。true なら、例外はもう起こしてある。 */
  private forbidden(op: number, faultPc: number): boolean {
    if (this.mode === Mode.Kernel) return false;
    const major = op >>> 26;
    if ((major === 0x10 || major === 0x2f) && !(this.cop0[C0_STATUS] & SR_CU0)) {
      this.copUnusable(0, faultPc);
      return true;
    }
    if (this.wide || !(major === 0 ? DOUBLE_SPECIAL : DOUBLE_MAJOR).has(major === 0 ? op & 0x3f : major)) return false;
    this.exception(EXC_RI, faultPc); // 64-bit arithmetic for 64-bit programs
                                     // 64 ビット演算は 64 ビットのプログラム専用
    return true;
  }

  /** Where a load or store goes. / ロードやストアのアドレス。 */
  private address(rs: number, imm: number): number {
    const sum = (this.gpr[2 * rs] >>> 0) + imm;
    if (this.special) this.setHigh(sum >>> 0, (this.gpr[2 * rs + 1] + Math.floor(sum / 2 ** 32)) | 0);
    return sum >>> 0;
  }

  /**
   * JR, JALR: the target comes from a register, all of it. That way a 32-bit
   * program can get to an address with a wrong upper half. (The only other
   * one is ERET.) The TLB can lead somewhere from there, so go on with full
   * addresses until the program is back.
   *
   * JR、JALR: ジャンプ先は、レジスタの 64 ビットすべてで決まる。このため 32
   * ビットのプログラムでも、上位 32 ビットが正しくないアドレスに行くことが
   * ある。（ほかにそうなるのは ERET だけ。）TLB によってはそこにも行き先がある
   * ので、プログラムが戻ってくるまで、64 ビットのアドレスのまま続ける。
   */
  private jumpTo(rs: number): void {
    const high = this.gpr[2 * rs + 1];
    this.nextPc = this.gpr[2 * rs] >>> 0;
    if (!this.special && high !== this.nextPc >> 31) {
      this.astray = true;
      this.updateMode();
    }
    this.nextHigh = high;
    this.branchNext = true;
  }

  /** The address to return to: behind the delay slot. `pc` is at the slot
   *  already, or if this jump is itself in a slot, wherever that leads.
   *  戻り先のアドレス。遅延スロットの次になる。`pc` はもうスロットを指して
   *  いる。このジャンプ自体が別のスロットにあるときは、その分岐の行き先を指して
   *  いる。 */
  private link(r: number): void {
    this.set32(r, (this.pc + 4) | 0);
    if (this.special && r) this.gpr[2 * r + 1] = this.faultHigh;
  }

  /** Shared branch semantics (also used by COP1's BC1 family).
   *  分岐に共通の動作（COP1 の BC1 系も使う）。 */
  applyBranch(taken: boolean, target: number, likely: boolean): void {
    if (taken) {
      this.nextPc = target >>> 0;
      this.branchNext = true;
    } else if (likely) {
      // Branch-likely annuls the delay slot when not taken: skip it.
      // branch-likely 命令は、分岐しないとき遅延スロットを無効にするので、
      // 飛ばす。
      this.pc = this.nextPc;
      this.nextPc = (this.pc + 4) >>> 0;
      this.blockEnd = true;
    } else {
      this.branchNext = true;
    }
  }

  private branch(taken: boolean, target: number, likely: boolean): void {
    this.applyBranch(taken, target, likely);
  }

  /**
   * Decode and do one instruction. All are 32 bits, in one of three shapes:
   *
   *   R   opcode 6 | rs 5 | rt 5 | rd 5 | sa 5 | function 6
   *   I   opcode 6 | rs 5 | rt 5 | immediate 16
   *   J   opcode 6 | target 26
   *
   * rs and rt are sources and rd the destination in R; in I, rt is the
   * destination. The jumps are written out so that each line can be read by
   * itself.
   *
   * Branch offsets count from the delay slot, which is where `pc` is by now.
   *
   * Two rules explain most of the code. A 32-bit result is sign-extended to
   * the register's 64 bits, whether the instruction is "unsigned" or not. And
   * the U in ADDU, ADDIU and SUBU doesn't mean unsigned: it means that
   * overflow is no exception.
   *
   * 命令を 1 つデコードして実行する。どの命令も 32 ビットで、形は 3 つある:
   *
   *   R   opcode 6 | rs 5 | rt 5 | rd 5 | sa 5 | function 6
   *   I   opcode 6 | rs 5 | rt 5 | 即値 16
   *   J   opcode 6 | ジャンプ先 26
   *
   * R では rs と rt が入力、rd が出力先。I では rt が出力先になる。ジャンプの
   * 処理は、どの行もそれだけで読めるように、省略せずに書いてある。
   *
   * 分岐のオフセットは遅延スロットから数える。`pc` は、この時点でもうそこを指し
   * ている。
   *
   * 2 つの規則を知っていれば、コードの大部分が分かる。1 つ目は、32 ビットの結果
   * は、命令が「unsigned」であってもなくても、レジスタの 64 ビットに符号拡張さ
   * れること。2 つ目は、ADDU、ADDIU、SUBU の U が、符号なしという意味ではない
   * こと。オーバーフローしても例外にならない、という意味だ。
   */
  private execute(op: number, faultPc: number): void {
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const sa = (op >>> 6) & 31;
    const imm = (op << 16) >> 16; // sign-extended / 符号拡張
    const immU = op & 0xffff;
    const g = this.gpr; // g[2r] low half, g[2r+1] high half / g[2r]が下位、g[2r+1]が上位

    switch (op >>> 26) {
      case 0x00: // SPECIAL
        switch (op & 0x3f) {
          case 0x00: this.set32(rd, g[2 * rt] << sa); return; // SLL (incl. NOP) / NOP も含む
          case 0x02: this.set32(rd, g[2 * rt] >>> sa); return; // SRL
          // These two shift all 64 bits, and only then take the lower half.
          // SRA と SRAV は、64 ビット全体をシフトしてから下位 32 ビットを取る。
          case 0x03: this.set32(rd, sa ? (g[2 * rt] >>> sa) | (g[2 * rt + 1] << (32 - sa)) : g[2 * rt]); return; // SRA
          case 0x04: this.set32(rd, g[2 * rt] << (g[2 * rs] & 31)); return; // SLLV
          case 0x06: this.set32(rd, g[2 * rt] >>> (g[2 * rs] & 31)); return; // SRLV
          case 0x07: { const n = g[2 * rs] & 31; this.set32(rd, n ? (g[2 * rt] >>> n) | (g[2 * rt + 1] << (32 - n)) : g[2 * rt]); return; } // SRAV
          case 0x08: this.jumpTo(rs); return; // JR
          case 0x09: this.jumpTo(rs); this.link(rd); return; // JALR
          case 0x0c: this.exception(EXC_SYS, faultPc); return; // SYSCALL
          case 0x0d: this.exception(EXC_BP, faultPc); return; // BREAK
          case 0x0f: return; // SYNC
          case 0x10: this.set64(rd, this.md[0], this.md[1]); return; // MFHI
          case 0x11: this.md[0] = g[2 * rs]; this.md[1] = g[2 * rs + 1]; return; // MTHI
          case 0x12: this.set64(rd, this.md[2], this.md[3]); return; // MFLO
          case 0x13: this.md[2] = g[2 * rs]; this.md[3] = g[2 * rs + 1]; return; // MTLO
          case 0x14: this.dshift(rd, rt, g[2 * rs] & 63, "sll"); return; // DSLLV
          case 0x16: this.dshift(rd, rt, g[2 * rs] & 63, "srl"); return; // DSRLV
          case 0x17: this.dshift(rd, rt, g[2 * rs] & 63, "sra"); return; // DSRAV
          case 0x18: this.mult(rs, rt); return; // MULT
          case 0x19: this.mult32(g[2 * rs], g[2 * rt], false); return; // MULTU
          case 0x1a: this.div32(g[2 * rs], g[2 * rt], true); return; // DIV
          case 0x1b: this.div32(g[2 * rs] >>> 0, g[2 * rt] >>> 0, false); return; // DIVU
          case 0x1c: this.dmult(rs, rt, true); return; // DMULT
          case 0x1d: this.dmult(rs, rt, false); return; // DMULTU
          case 0x1e: this.ddiv(rs, rt, true); return; // DDIV
          case 0x1f: this.ddiv(rs, rt, false); return; // DDIVU
          case 0x20: { // ADD (overflow-checked) / オーバーフローを検査
            const a = g[2 * rs], b = g[2 * rt], r = (a + b) | 0;
            if (((a ^ r) & (b ^ r)) < 0) { this.exception(EXC_OV, faultPc); return; }
            this.set32(rd, r); return;
          }
          case 0x21: this.set32(rd, (g[2 * rs] + g[2 * rt]) | 0); return; // ADDU
          case 0x22: { // SUB
            const a = g[2 * rs], b = g[2 * rt], r = (a - b) | 0;
            if (((a ^ b) & (a ^ r)) < 0) { this.exception(EXC_OV, faultPc); return; }
            this.set32(rd, r); return;
          }
          case 0x23: this.set32(rd, (g[2 * rs] - g[2 * rt]) | 0); return; // SUBU
          case 0x24: this.set64(rd, g[2 * rs] & g[2 * rt], g[2 * rs + 1] & g[2 * rt + 1]); return; // AND
          case 0x25: this.set64(rd, g[2 * rs] | g[2 * rt], g[2 * rs + 1] | g[2 * rt + 1]); return; // OR
          case 0x26: this.set64(rd, g[2 * rs] ^ g[2 * rt], g[2 * rs + 1] ^ g[2 * rt + 1]); return; // XOR
          case 0x27: this.set64(rd, ~(g[2 * rs] | g[2 * rt]), ~(g[2 * rs + 1] | g[2 * rt + 1])); return; // NOR
          case 0x2a: this.set32(rd, this.lt64(rs, rt) ? 1 : 0); return; // SLT
          case 0x2b: this.set32(rd, this.ltu64(rs, rt) ? 1 : 0); return; // SLTU
          case 0x2c: case 0x2d: { // DADD/DADDU
            const l = (g[2 * rs] >>> 0) + (g[2 * rt] >>> 0);
            const carry = l > 0xffffffff ? 1 : 0;
            const h = (g[2 * rs + 1] + g[2 * rt + 1] + carry) | 0;
            if ((op & 1) === 0 && ((g[2 * rs + 1] ^ h) & (g[2 * rt + 1] ^ h)) < 0) { this.exception(EXC_OV, faultPc); return; }
            this.set64(rd, l | 0, h); return;
          }
          case 0x2e: case 0x2f: { // DSUB/DSUBU
            const borrow = (g[2 * rs] >>> 0) < (g[2 * rt] >>> 0) ? 1 : 0;
            const l = (g[2 * rs] - g[2 * rt]) | 0;
            const h = (g[2 * rs + 1] - g[2 * rt + 1] - borrow) | 0;
            if ((op & 1) === 0 && ((g[2 * rs + 1] ^ g[2 * rt + 1]) & (g[2 * rs + 1] ^ h)) < 0) { this.exception(EXC_OV, faultPc); return; }
            this.set64(rd, l, h); return;
          }
          case 0x30: if (!this.lt64(rs, rt)) this.exception(EXC_TR, faultPc); return; // TGE
          case 0x31: if (!this.ltu64(rs, rt)) this.exception(EXC_TR, faultPc); return; // TGEU
          case 0x32: if (this.lt64(rs, rt)) this.exception(EXC_TR, faultPc); return; // TLT
          case 0x33: if (this.ltu64(rs, rt)) this.exception(EXC_TR, faultPc); return; // TLTU
          case 0x34: if (g[2 * rs] === g[2 * rt] && g[2 * rs + 1] === g[2 * rt + 1]) this.exception(EXC_TR, faultPc); return; // TEQ
          case 0x36: if (g[2 * rs] !== g[2 * rt] || g[2 * rs + 1] !== g[2 * rt + 1]) this.exception(EXC_TR, faultPc); return; // TNE
          case 0x38: this.dshift(rd, rt, sa, "sll"); return; // DSLL
          case 0x3a: this.dshift(rd, rt, sa, "srl"); return; // DSRL
          case 0x3b: this.dshift(rd, rt, sa, "sra"); return; // DSRA
          case 0x3c: this.dshift(rd, rt, sa + 32, "sll"); return; // DSLL32
          case 0x3e: this.dshift(rd, rt, sa + 32, "srl"); return; // DSRL32
          case 0x3f: this.dshift(rd, rt, sa + 32, "sra"); return; // DSRA32
          default: this.exception(EXC_RI, faultPc); return;
        }

      case 0x01: { // REGIMM
        switch (rt) {
          case 0x00: this.branch(this.isNeg(rs), this.pc + (imm << 2), false); return; // BLTZ
          case 0x01: this.branch(!this.isNeg(rs), this.pc + (imm << 2), false); return; // BGEZ
          case 0x02: this.branch(this.isNeg(rs), this.pc + (imm << 2), true); return; // BLTZL
          case 0x03: this.branch(!this.isNeg(rs), this.pc + (imm << 2), true); return; // BGEZL
          case 0x08: if (!this.lt64s(g[2 * rs], g[2 * rs + 1], imm, imm >> 31)) this.exception(EXC_TR, faultPc); return; // TGEI
          case 0x09: if (!this.ltu64imm(rs, imm)) this.exception(EXC_TR, faultPc); return; // TGEIU
          case 0x0a: if (this.lt64s(g[2 * rs], g[2 * rs + 1], imm, imm >> 31)) this.exception(EXC_TR, faultPc); return; // TLTI
          case 0x0b: if (this.ltu64imm(rs, imm)) this.exception(EXC_TR, faultPc); return; // TLTIU
          case 0x0c: if (g[2 * rs] === imm && g[2 * rs + 1] === imm >> 31) this.exception(EXC_TR, faultPc); return; // TEQI
          case 0x0e: if (g[2 * rs] !== imm || g[2 * rs + 1] !== imm >> 31) this.exception(EXC_TR, faultPc); return; // TNEI
          // These also store the return address. If that goes to the register
          // they test, they test what was there before.
          // 戻り先のアドレスも保存する分岐。保存先が、調べるレジスタと同じ
          // なら、保存する前の値を調べる。
          case 0x10: case 0x12: { // BLTZAL, BLTZALL
            const taken = this.isNeg(rs);
            this.link(31);
            this.branch(taken, this.pc + (imm << 2), rt === 0x12);
            return;
          }
          case 0x11: case 0x13: { // BGEZAL, BGEZALL
            const taken = !this.isNeg(rs);
            this.link(31);
            this.branch(taken, this.pc + (imm << 2), rt === 0x13);
            return;
          }
          default: this.exception(EXC_RI, faultPc); return;
        }
      }

      case 0x02: this.nextPc = ((this.pc & 0xf0000000) | ((op & 0x3ffffff) << 2)) >>> 0; this.branchNext = true; return; // J
      case 0x03: this.link(31); this.nextPc = ((this.pc & 0xf0000000) | ((op & 0x3ffffff) << 2)) >>> 0; this.branchNext = true; return; // JAL
      case 0x04: this.branch(g[2 * rs] === g[2 * rt] && g[2 * rs + 1] === g[2 * rt + 1], this.pc + (imm << 2), false); return; // BEQ
      case 0x05: this.branch(g[2 * rs] !== g[2 * rt] || g[2 * rs + 1] !== g[2 * rt + 1], this.pc + (imm << 2), false); return; // BNE
      case 0x06: this.branch(this.lez(rs), this.pc + (imm << 2), false); return; // BLEZ
      case 0x07: this.branch(!this.lez(rs), this.pc + (imm << 2), false); return; // BGTZ
      case 0x08: { // ADDI
        const a = g[2 * rs], r = (a + imm) | 0;
        if (((a ^ r) & (imm ^ r)) < 0) { this.exception(EXC_OV, faultPc); return; }
        this.set32(rt, r); return;
      }
      case 0x09: this.set32(rt, (g[2 * rs] + imm) | 0); return; // ADDIU
      case 0x0a: this.set32(rt, this.lt64s(g[2 * rs], g[2 * rs + 1], imm, imm >> 31) ? 1 : 0); return; // SLTI
      case 0x0b: this.set32(rt, this.ltu64imm(rs, imm) ? 1 : 0); return; // SLTIU
      case 0x0c: this.set64(rt, g[2 * rs] & immU, 0); return; // ANDI (zero-extends) / ゼロ拡張
      case 0x0d: this.set64(rt, g[2 * rs] | immU, g[2 * rs + 1]); return; // ORI
      case 0x0e: this.set64(rt, g[2 * rs] ^ immU, g[2 * rs + 1]); return; // XORI
      case 0x0f: this.set32(rt, imm << 16); return; // LUI

      case 0x10: this.cop0Op(op, rs, rt, rd, faultPc); return; // COP0
      case 0x11: this.cop1.execute(op, faultPc); return; // COP1
      case 0x12: this.cop2Op(rs, rt, faultPc); return; // COP2
      // Its loads and stores. What they do if it is on is not well understood.
      // COP2 のロードとストア。COP2 が有効なときの動作は、よく分かっていない。
      case 0x32: case 0x36: case 0x3a: case 0x3e:
        if (!(this.cop0[C0_STATUS] & SR_CU2)) this.copUnusable(2, faultPc);
        return;

      case 0x14: this.branch(g[2 * rs] === g[2 * rt] && g[2 * rs + 1] === g[2 * rt + 1], this.pc + (imm << 2), true); return; // BEQL
      case 0x15: this.branch(g[2 * rs] !== g[2 * rt] || g[2 * rs + 1] !== g[2 * rt + 1], this.pc + (imm << 2), true); return; // BNEL
      case 0x16: this.branch(this.lez(rs), this.pc + (imm << 2), true); return; // BLEZL
      case 0x17: this.branch(!this.lez(rs), this.pc + (imm << 2), true); return; // BGTZL

      case 0x18: case 0x19: { // DADDI/DADDIU (imm sign-extends to 64) / 即値は 64 ビットに符号拡張
        const addLo = (g[2 * rs] >>> 0) + (imm >>> 0);
        const carry = addLo > 0xffffffff ? 1 : 0;
        const h = (g[2 * rs + 1] + (imm >> 31) + carry) | 0;
        if ((op >>> 26) === 0x18 && ((g[2 * rs + 1] ^ h) & ((imm >> 31) ^ h)) < 0) { this.exception(EXC_OV, faultPc); return; }
        this.set64(rt, addLo | 0, h); return;
      }

      case 0x1a: this.ldSide(rs, rt, imm, faultPc, true); return; // LDL
      case 0x1b: this.ldSide(rs, rt, imm, faultPc, false); return; // LDR

      case 0x20: { const a = this.address(rs, imm); const v = this.bus.read8(this.place(a, 1, false, faultPc)); this.set32(rt, (v << 24) >> 24); return; } // LB
      case 0x21: { // LH
        const v = this.bus.read16(this.place(this.address(rs, imm), 2, false, faultPc));
        this.set32(rt, (v << 16) >> 16); return;
      }
      case 0x22: this.lwSide(rs, rt, imm, faultPc, true); return; // LWL
      case 0x23: { const a = this.address(rs, imm); this.set32(rt, this.readV32(a, faultPc) | 0); return; } // LW
      case 0x24: { const a = this.address(rs, imm); this.set64(rt, this.bus.read8(this.place(a, 1, false, faultPc)), 0); return; } // LBU
      case 0x25: { // LHU
        this.set64(rt, this.bus.read16(this.place(this.address(rs, imm), 2, false, faultPc)), 0); return;
      }
      case 0x26: this.lwSide(rs, rt, imm, faultPc, false); return; // LWR
      case 0x27: { const a = this.address(rs, imm); this.set64(rt, this.readV32(a, faultPc) | 0, 0); return; } // LWU
      case 0x28: this.writeNarrow(this.address(rs, imm), 1, g[2 * rt], faultPc); return; // SB
      case 0x29: this.writeNarrow(this.address(rs, imm), 2, g[2 * rt], faultPc); return; // SH
      case 0x2a: this.swSide(rs, rt, imm, faultPc, true); return; // SWL
      case 0x2b: { const a = this.address(rs, imm); this.writeV32(a, g[2 * rt], faultPc); return; } // SW
      case 0x2c: this.sdSide(rs, rt, imm, faultPc, true); return; // SDL
      case 0x2d: this.sdSide(rs, rt, imm, faultPc, false); return; // SDR
      case 0x2e: this.swSide(rs, rt, imm, faultPc, false); return; // SWR
      case 0x2f: { // CACHE. There are none here, but the address has to be good.
                   // このエミュレーターにキャッシュはないが、アドレスは正しくなければならない。
        const a = this.address(rs, imm);
        if (a & 3) this.addressFault(EXC_ADEL, a, faultPc);
        return;
      }

      case 0x30: { const a = this.address(rs, imm); this.set32(rt, this.readV32(a, faultPc) | 0); this.llBit = true; this.cop0[C0_LLADDR] = this.translate(a, false, faultPc) >>> 4; return; } // LL
      case 0x31: this.cop1.lwc1(rt, this.address(rs, imm), faultPc); return; // LWC1
      case 0x34: { const a = this.address(rs, imm); const [h, l] = this.readV64(a, faultPc); this.set64(rt, l, h); this.llBit = true; this.cop0[C0_LLADDR] = this.translate(a, false, faultPc) >>> 4; return; } // LLD
      case 0x35: this.cop1.ldc1(rt, this.address(rs, imm), faultPc); return; // LDC1
      case 0x37: { // LD
        const [h, l] = this.readV64(this.address(rs, imm), faultPc);
        this.set64(rt, l, h); return;
      }
      case 0x38: { // SC
        const a = this.address(rs, imm);
        if (this.llBit) { this.writeV32(a, g[2 * rt], faultPc); this.set32(rt, 1); }
        else this.set32(rt, 0);
        this.llBit = false; return;
      }
      case 0x39: this.cop1.swc1(rt, this.address(rs, imm), faultPc); return; // SWC1
      case 0x3c: { // SCD
        const a = this.address(rs, imm);
        if (this.llBit) { this.writeV64(a, g[2 * rt + 1], g[2 * rt], faultPc); this.set32(rt, 1); }
        else this.set32(rt, 0);
        this.llBit = false; return;
      }
      case 0x3d: this.cop1.sdc1(rt, this.address(rs, imm), faultPc); return; // SDC1
      case 0x3f: { // SD
        const a = this.address(rs, imm);
        this.writeV64(a, g[2 * rt + 1], g[2 * rt], faultPc);
        return;
      }
      default:
        this.exception(EXC_RI, faultPc);
    }
  }

  // ---- comparison helpers (64-bit via halves) / 比較の補助関数（64 ビットを上位と下位に分けて比べる） ---

  /** The sign is in the upper half. / 符号は上位 32 ビットにある。 */
  private isNeg(r: number): boolean {
    return this.gpr[2 * r + 1] < 0;
  }

  private lez(r: number): boolean {
    return this.gpr[2 * r + 1] < 0 || (this.gpr[2 * r + 1] === 0 && this.gpr[2 * r] === 0);
  }

  /**
   * Signed: the upper halves decide, and only if they're equal the lower
   * ones, which are always unsigned.
   *
   * 符号つきの比較。上位 32 ビットで決まる。それが等しいときだけ下位 32 ビット
   * を比べ、こちらは常に符号なしとして扱う。
   */
  private lt64(a: number, b: number): boolean {
    return this.lt64s(this.gpr[2 * a], this.gpr[2 * a + 1], this.gpr[2 * b], this.gpr[2 * b + 1]);
  }

  private lt64s(alo: number, ahi: number, blo: number, bhi: number): boolean {
    if (ahi !== bhi) return ahi < bhi;
    return (alo >>> 0) < (blo >>> 0);
  }

  private ltu64(a: number, b: number): boolean {
    const ah = this.gpr[2 * a + 1] >>> 0, bh = this.gpr[2 * b + 1] >>> 0;
    if (ah !== bh) return ah < bh;
    return (this.gpr[2 * a] >>> 0) < (this.gpr[2 * b] >>> 0);
  }

  private ltu64imm(r: number, imm: number): boolean {
    // imm sign-extends to 64 then compares unsigned.
    // 即値を 64 ビットに符号拡張し、符号なしで比べる。
    const ih = (imm >> 31) >>> 0, il = imm >>> 0;
    const ah = this.gpr[2 * r + 1] >>> 0;
    if (ah !== ih) return ah < ih;
    return (this.gpr[2 * r] >>> 0) < il;
  }

  // ---- multiply/divide / 乗算と除算 ------------------------------------------

  /**
   * MULT. Its operands should be sign-extended 32-bit numbers. If they aren't,
   * the result is officially undefined, but really it is that of a multiplier
   * which takes all of rs and 35 bits of rt.
   *
   * MULT。オペランドは、32 ビットの数を符号拡張したものでなければならない。そう
   * でないときの結果は公式には未定義だが、実際には、rs の 64 ビットすべてと rt
   * の 35 ビットを受け取る乗算器の結果になる。
   */
  private mult(rs: number, rt: number): void {
    const g = this.gpr;
    if (g[2 * rs + 1] === g[2 * rs] >> 31 && g[2 * rt + 1] === g[2 * rt] >> 31) {
      this.mult32(g[2 * rs], g[2 * rt], true);
      return;
    }
    const product = BigInt.asIntN(64, this.big64(rs, true) * BigInt.asIntN(35, this.big64(rt, true)));
    this.md[2] = Number(BigInt.asIntN(32, product));
    this.md[3] = this.md[2] >> 31;
    this.md[0] = Number(product >> 32n);
    this.md[1] = this.md[0] >> 31;
  }

  /** MULT and MULTU. A double is only exact up to 2^53, and this has 64 bits.
   *  MULT と MULTU。double で正確に表せるのは 2^53 までだが、積は 64 ビット
   *  ある。 */
  private mult32(a: number, b: number, signed: boolean): void {
    // 32x32→64 exactly, without BigInt: split into 16-bit limbs.
    // 32x32→64 を、BigInt なしで正確に計算する。16 ビットずつに分けて掛ける。
    const au = a >>> 0, bu = b >>> 0;
    const a0 = au & 0xffff, a1 = au >>> 16;
    const b0 = bu & 0xffff, b1 = bu >>> 16;
    const p00 = a0 * b0;
    const p01 = a0 * b1;
    const p10 = a1 * b0;
    const p11 = a1 * b1;
    let loP = p00 + (((p01 & 0xffff) * 0x10000)) + (((p10 & 0xffff) * 0x10000));
    let hiP = p11 + (p01 >>> 16) + (p10 >>> 16);
    hiP += Math.floor(loP / 0x100000000);
    loP = loP >>> 0;
    let hi32 = hiP >>> 0;
    if (signed) {
      // Two's-complement correction: signed = unsigned − 2³²(sa·b + sb·a).
      // 2 の補数の補正: 符号つき = 符号なし − 2³²(sa·b + sb·a)。
      if (a < 0) hi32 = (hi32 - bu) >>> 0;
      if (b < 0) hi32 = (hi32 - au) >>> 0;
    }
    // Hardware sign-extends both halves of the product into HI/LO.
    // ハードウェアは、積の上位と下位をそれぞれ符号拡張し、HI と LO に入れる。
    this.md[2] = loP | 0;
    this.md[3] = this.md[2] >> 31;
    this.md[0] = hi32 | 0;
    this.md[1] = this.md[0] >> 31;
  }

  /**
   * DIV and DIVU: quotient to LO, remainder to HI. This does fit in a double:
   * both operands are exact, and a quotient of 32-bit numbers can't round up
   * to the next integer.
   *
   * DIV と DIVU: 商は LO に、余りは HI に入る。こちらは double で計算できる。
   * オペランドは 2 つとも正確に表せるし、32 ビットの数どうしの商が、丸めで次の
   * 整数になってしまうことはない。
   */
  private div32(a: number, b: number, signed: boolean): void {
    if (b === 0) {
      // Dividing by zero raises no exception. LO = a<0 ? 1 : -1 if signed, -1
      // if unsigned; HI = the dividend. These values have no meaning, but the
      // hardware always gives them, and games occasionally rely on that.
      // 0 で割っても例外は起きない。LO は、符号つきなら a<0 ? 1 : -1、符号なし
      // なら-1。HI は割られる数になる。値に意味はないが、ハードウェアは必ずこの
      // 値を返し、それに頼るゲームもたまにある。
      this.md[2] = signed ? (a < 0 ? 1 : -1) : -1;
      this.md[3] = this.md[2] >> 31;
      this.md[0] = a | 0;
      this.md[1] = this.md[0] >> 31;
      return;
    }
    let q: number, r: number;
    if (signed) {
      if (a === -0x80000000 && b === -1) { q = -0x80000000; r = 0; }
      else { q = (a / b) | 0; r = (a % b) | 0; }
    } else {
      q = Math.floor((a >>> 0) / (b >>> 0)) | 0;
      r = ((a >>> 0) % (b >>> 0)) | 0;
    }
    this.md[2] = q;
    this.md[3] = q >> 31;
    this.md[0] = r;
    this.md[1] = r >> 31;
  }

  private dmult(rs: number, rt: number, signed: boolean): void {
    // 64x64→128: cold path, BigInt is fine and exact.
    // 64x64→128: めったに使われないので、BigInt で問題ない。結果も正確になる。
    const a = this.big64(rs, signed);
    const b = this.big64(rt, signed);
    let p = a * b;
    if (p < 0n) p += 1n << 128n;
    const loB = p & 0xffffffffffffffffn;
    const hiB = (p >> 64n) & 0xffffffffffffffffn;
    this.md[2] = Number(loB & 0xffffffffn) | 0;
    this.md[3] = Number(loB >> 32n) | 0;
    this.md[0] = Number(hiB & 0xffffffffn) | 0;
    this.md[1] = Number(hiB >> 32n) | 0;
  }

  /** DDIV and DDIVU. */
  private ddiv(rs: number, rt: number, signed: boolean): void {
    const a = this.big64(rs, signed);
    const b = this.big64(rt, signed);
    let q: bigint, r: bigint;
    if (b === 0n) {
      q = signed ? (a < 0n ? 1n : -1n) : -1n;
      r = a;
    } else if (signed && a === -(1n << 63n) && b === -1n) {
      q = a; r = 0n;
    } else {
      q = a / b; r = a % b;
    }
    const qm = q & 0xffffffffffffffffn;
    const rm = r & 0xffffffffffffffffn;
    this.md[2] = Number(qm & 0xffffffffn) | 0;
    this.md[3] = Number(qm >> 32n) | 0;
    this.md[0] = Number(rm & 0xffffffffn) | 0;
    this.md[1] = Number(rm >> 32n) | 0;
  }

  private big64(r: number, signed: boolean): bigint {
    const u = (BigInt(this.gpr[2 * r + 1] >>> 0) << 32n) | BigInt(this.gpr[2 * r] >>> 0);
    if (!signed) return u;
    return u >= 1n << 63n ? u - (1n << 64n) : u;
  }

  // ---- 64-bit shifts / 64 ビットのシフト -------------------------------------

  private dshift(rd: number, rt: number, amount: number, kind: "sll" | "srl" | "sra"): void {
    const l = this.gpr[2 * rt], h = this.gpr[2 * rt + 1];
    let nl: number, nh: number;
    const n = amount & 63;
    if (kind === "sll") {
      if (n === 0) { nl = l; nh = h; }
      else if (n < 32) { nl = l << n; nh = (h << n) | (l >>> (32 - n)); }
      else { nl = 0; nh = l << (n - 32); }
    } else if (kind === "srl") {
      if (n === 0) { nl = l; nh = h; }
      else if (n < 32) { nl = (l >>> n) | (h << (32 - n)); nh = h >>> n; }
      else { nl = h >>> (n - 32); nh = 0; }
    } else {
      if (n === 0) { nl = l; nh = h; }
      else if (n < 32) { nl = (l >>> n) | (h << (32 - n)); nh = h >> n; }
      else { nl = h >> (n - 32); nh = h >> 31; }
    }
    this.set64(rd, nl | 0, nh | 0);
  }

  // ---- unaligned load/store (LWL/LWR family) / アラインされていないロードとストア（LWL/LWR の仲間） ---

  /**
   * LWL and LWR load a word from any address, together: each reads the
   * aligned word one end of it is in, and replaces only its own part of the
   * register. On a big-endian machine, LWL takes the address of the first
   * byte and LWR that of the last. (All of this family ask for a byte's
   * place, which has the other byte order taken care of.)
   *
   * LWL と LWR は、2 つ合わせて、任意のアドレスから 1 ワードをロードする。
   * どちらも、目的のワードの片方の端が入っている、アラインされたワードを読み、
   * レジスタのうち自分の担当部分だけを置き換える。ビッグエンディアンのマシン
   * では、LWL が先頭のバイトのアドレスを、LWR が最後のバイトのアドレスを取る。
   * （この仲間の命令はどれも、1 バイトの位置としてアドレスを求める。バイト順が
   * 逆の場合も、それで処理される。）
   */
  private lwSide(rs: number, rt: number, imm: number, faultPc: number, left: boolean): void {
    const paddr = this.place(this.address(rs, imm), 1, false, faultPc);
    const word = this.bus.read32((paddr & ~3) >>> 0);
    const shift = (paddr & 3) << 3; // 0/8/16/24
    const old = this.gpr[2 * rt];
    if (left) {
      // LWL puts the left part of the wanted word into the register's left
      // side. With shift=0 that is the whole word: the mask (1<<0)-1 is 0, and
      // nothing of the old value is kept.
      // LWL は、目的のワードの左の部分を、レジスタの左側に入れる。shift=0 なら
      // ワード全体になる。マスク (1<<0)-1 が 0 なので、古い値は残らない。
      this.set32(rt, (word << shift) | (old & ((1 << shift) - 1)));
      return;
    }
    // LWR: right part; s=0 (addr&3 == 3) → whole word, since
    // ~(0xffffffff>>>0) is 0.
    // LWR: 右の部分。s=0（addr&3 == 3）ならワード全体になる。~(0xffffffff>>>0)
    // が 0 だから。
    const s = 24 - shift;
    const v = (old & ~(0xffffffff >>> s)) | (word >>> s);
    // Only then does it have the sign bit, and extends it. Otherwise the
    // register's upper half stays, like everything else left of the part.
    // 符号ビットが含まれ、符号拡張するのは、このときだけ。それ以外では、置き
    // 換えた部分より左にあるものと同じく、レジスタの上位 32 ビットもそのまま
    // 残る。
    if (s === 0) this.set32(rt, v);
    else this.set64(rt, v, this.gpr[2 * rt + 1]);
  }

  /** SWL and SWR, the same for stores: read, merge, write back.
   *  SWL と SWR。同じことをストアでする。読み込み、合成して、書き戻す。 */
  private swSide(rs: number, rt: number, imm: number, faultPc: number, left: boolean): void {
    const vaddr = this.address(rs, imm);
    const at = this.place(vaddr, 1, true, faultPc);
    const paddr = (at & ~3) >>> 0;
    const shift = (at & 3) << 3;
    const reg = this.gpr[2 * rt] >>> 0;
    if (this.repeats(vaddr, paddr)) {
      // On the bus: the register, shifted into place. From the left, its
      // upper half moves in.
      // バスに出るのは、位置を合わせてシフトしたレジスタの値。左からは、上位 32
      // ビットの値が入ってくる。
      const v = !left ? reg << (24 - shift) : shift ? (reg >>> shift) | (this.gpr[2 * rt + 1] << (32 - shift)) : reg;
      this.bus.repeat(left ? at : paddr, v, v);
      return;
    }
    const word = this.bus.read32(paddr);
    let v: number;
    if (left) {
      if (shift === 0) v = reg;
      else v = ((word & ~((0xffffffff >>> shift) >>> 0)) | (reg >>> shift)) >>> 0;
    } else {
      const s = 24 - shift;
      if (s === 0) v = reg;
      else v = ((word & ((1 << s) - 1)) | ((reg << s) >>> 0)) >>> 0;
    }
    this.bus.write32(paddr, v >>> 0);
  }

  private ldSide(rs: number, rt: number, imm: number, faultPc: number, left: boolean): void {
    // LDL/LDR: the same idea over 8 bytes, put together byte by byte. This runs
    // rarely (compilers emit these for memcpy), so being correct matters more
    // than speed here.
    // LDL/LDR: 同じことを 8 バイトでする。1 バイトずつ組み立てる。めったに通ら
    // ない（コンパイラが memcpy のために出力する命令）ので、速さより正しさを
    // 優先している。
    const at = this.place(this.address(rs, imm), 1, false, faultPc);
    const off = at & 7;
    const base = at - off;
    const bytes = new Array<number>(8);
    for (let i = 0; i < 8; i++) bytes[i] = this.bus.read8(base + i);
    let l = this.gpr[2 * rt], h = this.gpr[2 * rt + 1];
    const cur = [
      (h >>> 24) & 0xff, (h >>> 16) & 0xff, (h >>> 8) & 0xff, h & 0xff,
      (l >>> 24) & 0xff, (l >>> 16) & 0xff, (l >>> 8) & 0xff, l & 0xff,
    ];
    if (left) {
      for (let i = 0; i + off < 8; i++) cur[i] = bytes[i + off];
    } else {
      for (let i = 0; i <= off; i++) cur[7 - i] = bytes[off - i];
    }
    h = ((cur[0] << 24) | (cur[1] << 16) | (cur[2] << 8) | cur[3]) | 0;
    l = ((cur[4] << 24) | (cur[5] << 16) | (cur[6] << 8) | cur[7]) | 0;
    this.set64(rt, l, h);
  }

  /** SDL and SDR, byte by byte. / SDL と SDR。1 バイトずつ書く。 */
  private sdSide(rs: number, rt: number, imm: number, faultPc: number, left: boolean): void {
    const vaddr = this.address(rs, imm);
    const at = this.place(vaddr, 1, true, faultPc);
    const off = at & 7;
    const base = at - off;
    const l = this.gpr[2 * rt], h = this.gpr[2 * rt + 1];
    const reg = [
      (h >>> 24) & 0xff, (h >>> 16) & 0xff, (h >>> 8) & 0xff, h & 0xff,
      (l >>> 24) & 0xff, (l >>> 16) & 0xff, (l >>> 8) & 0xff, l & 0xff,
    ];
    /** The register byte that belongs at position `i` of the 8 in memory.
     *  メモリの 8 バイトのうち、位置 `i` に入れるレジスタのバイト。 */
    const from = left ? -off : 7 - off;
    let i = left ? off : 0;
    const last = left ? 7 : off;
    if (this.repeats(vaddr, at)) {
      if (off === (left ? 0 : 7)) { // all 8 bytes / 8 バイトすべて
        this.bus.repeat(base, h, l);
        return;
      }
      // The CPU sends one word after the other, and only the first gets
      // repeated. The second, if there is one, is an ordinary store.
      // CPU はワードを 1 つずつ送り、繰り返されるのは最初のワードだけ。2 つ目が
      // ある場合は、普通のストアになる。
      const start = i & 4;
      let word = 0;
      for (let b = start; b < start + 4; b++) word = (word << 8) | (reg[b + from] ?? 0);
      this.bus.repeat(left ? at : base, word, word);
      i = start + 4;
    }
    for (; i <= last; i++) this.bus.write8(base + i, reg[i + from]);
  }

  // ---- COP0 dispatch / COP0 の命令の振り分け -----------------------------------

  /**
   * System control. Everything except reading a register may change what
   * comes next, so the block ends.
   *
   * システム制御。レジスタを読む命令以外は、この後の実行に影響するかもしれない
   * ので、ブロックを終える。
   */
  private cop0Op(op: number, rs: number, rt: number, rd: number, faultPc: number): void {
    switch (rs) {
      case 0x00: this.set32(rt, this.readCop0(rd) | 0); return; // MFC0
      case 0x01: this.set64(rt, this.readCop0(rd) | 0, C0_WIDE.has(rd) ? this.cop0High[rd] : 0); return; // DMFC0
      case 0x04: // MTC0. It moves all 64 bits, too. / これも 64 ビットすべてを送る
      case 0x05: // DMTC0
        this.mtc0(rd, this.gpr[2 * rt], this.gpr[2 * rt + 1]);
        this.blockEnd = true;
        return;
      default:
        this.blockEnd = true;
        if (rs < 0x10) {
          // CFC0, CTC0 and BC0 exist, but there is nothing for them to do.
          // CFC0、CTC0、BC0 は存在するが、することは何もない。
          if (rs !== 0x02 && rs !== 0x06 && rs !== 0x08) this.exception(EXC_RI, faultPc);
          return;
        }
        switch (op & 0x3f) {
          case 0x01: this.tlbRead(); return; // TLBR
          case 0x02: this.tlbWrite(this.cop0[C0_INDEX] & 31); return; // TLBWI
          case 0x06: this.tlbWrite(this.readCop0(C0_RANDOM)); return; // TLBWR
          case 0x08: { // TLBP
            const i = this.tlbProbe();
            this.cop0[C0_INDEX] = i >= 0 ? i : 0x80000000;
            return;
          }
          case 0x18: { // ERET
            const sr = this.cop0[C0_STATUS];
            const from = sr & SR_ERL ? C0_ERROREPC : C0_EPC;
            this.cop0[C0_STATUS] = (sr & (sr & SR_ERL ? ~SR_ERL : ~SR_EXL)) >>> 0;
            this.pc = this.cop0[from];
            this.nextPc = (this.pc + 4) >>> 0;
            // All 64 bits count, as in jumpTo(): an exception may have come
            // from an address with a wrong upper half.
            // jumpTo()と同じく、64 ビットすべてが有効。例外が、上位 32 ビットの
            // 正しくないアドレスで起きたのかもしれない。
            const high = this.cop0High[from];
            this.astray = high !== this.pc >> 31;
            this.updateMode();
            this.pcHigh = this.nextHigh = high;
            this.llBit = false;
            this.updateIrq();
            return;
          }
          case 0x10: this.exception(EXC_RI, faultPc); return; // was RFE, ERET's predecessor
                                                              // かつての RFE（ERET の前身）
          // All others are ignored.
          // ほかはすべて無視される。
        }
    }
  }

  /** MFC2 and so on. There is no COP2, but its connection to the CPU has a
   *  register, whatever the number.
   *  MFC2 など。COP2 は存在しないが、CPU との接続部分にレジスタが 1 つあり、
   *  どの番号を指定してもそれになる。 */
  private cop2Op(rs: number, rt: number, faultPc: number): void {
    if (!(this.cop0[C0_STATUS] & SR_CU2)) this.copUnusable(2, faultPc);
    else if (rs === 0x00) this.set32(rt, this.cop2[0]);
    else if (rs === 0x01) this.set64(rt, this.cop2[0], this.cop2[1]);
    else if (rs === 0x04 || rs === 0x05) {
      this.cop2[0] = this.gpr[2 * rt];
      this.cop2[1] = this.gpr[2 * rt + 1];
    } else if (rs === 0x03 || rs === 0x07) { // DCFC2 and DCTC2
      this.exception(EXC_RI, faultPc);
      this.cop0[C0_CAUSE] |= 2 << 28; // not only for "unusable", after all
                                      // 「使用不可」以外の例外でも設定される
    }
  }

  /** TLBR: the other way, into the COP0 registers.
   *  TLBR: 逆方向。TLB エントリを COP0 レジスタに読み出す。 */
  private tlbRead(): void {
    const e = this.tlb[this.cop0[C0_INDEX] & 31];
    this.cop0[C0_PAGEMASK] = e.pageMask >>> 0;
    this.cop0[C0_ENTRYHI] = e.entryHi;
    this.cop0High[C0_ENTRYHI] = e.high;
    this.jit?.tlbChanged();
    const g = e.global ? 1 : 0;
    this.cop0[C0_ENTRYLO0] = ((e.entryLo0 & ~1) | g) >>> 0;
    this.cop0[C0_ENTRYLO1] = ((e.entryLo1 & ~1) | g) >>> 0;
  }

  // ---- savestates / ステートセーブ -------------------------------------------

  saveState(w: StateWriter): void {
    for (let i = 0; i < 32; i++) {
      w.u32(this.gpr[2 * i] >>> 0);
      w.u32(this.gpr[2 * i + 1] >>> 0);
    }
    w.u32(this.md[0] >>> 0);
    w.u32(this.md[1] >>> 0);
    w.u32(this.md[2] >>> 0);
    w.u32(this.md[3] >>> 0);
    w.u32(this.pc);
    w.u32(this.nextPc);
    w.u8((this.llBit ? 1 : 0) | (this.astray ? 2 : 0));
    for (let i = 0; i < 32; i++) w.u32(this.cop0[i]);
    for (let i = 0; i < 32; i++) w.u32(this.cop0High[i] >>> 0);
    w.u32(this.cop2[0] >>> 0);
    w.u32(this.cop2[1] >>> 0);
    w.u32(this.pcHigh >>> 0);
    for (const e of this.tlb) {
      w.u32(e.pageMask);
      w.u32(e.entryHi);
      w.u32(e.high >>> 0);
      w.u32(e.entryLo0);
      w.u32(e.entryLo1);
      w.bool(e.global);
    }
    w.u32(this.countBase);
    w.f64(this.randomBase);
    w.bytes(this.cop1.regsBytes());
    w.u32(this.cop1.fcr31);
    w.bool(this.cop1.fr);
  }

  loadState(r: StateReader): void {
    for (let i = 0; i < 32; i++) {
      this.gpr[2 * i] = r.u32() | 0;
      this.gpr[2 * i + 1] = r.u32() | 0;
    }
    this.md[0] = r.u32() | 0;
    this.md[1] = r.u32() | 0;
    this.md[2] = r.u32() | 0;
    this.md[3] = r.u32() | 0;
    this.pc = r.u32();
    this.nextPc = r.u32();
    this.inDelaySlot = this.branchNext = false; // states sit between blocks
                                                // ステートはブロックの間で保存される
    const flags = r.u8();
    this.llBit = (flags & 1) !== 0;
    this.astray = (flags & 2) !== 0;
    for (let i = 0; i < 32; i++) this.cop0[i] = r.u32();
    for (let i = 0; i < 32; i++) this.cop0High[i] = r.u32();
    this.cop2[0] = r.u32();
    this.cop2[1] = r.u32();
    this.updateMode();
    this.pcHigh = this.nextHigh = r.u32() | 0;
    for (const e of this.tlb) {
      e.pageMask = r.u32();
      e.entryHi = r.u32();
      e.high = r.u32() | 0;
      e.entryLo0 = r.u32();
      e.entryLo1 = r.u32();
      e.global = r.bool();
    }
    this.countBase = r.u32();
    this.randomBase = r.f64();
    r.bytes(this.cop1.regsBytes());
    this.cop1.fcr31 = r.u32();
    this.cop1.fr = r.bool();
    this.jit?.revalidate();
    this.updateIrq();
  }
}
