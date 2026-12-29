/**
 * The RSP (Reality Signal Processor): a scalar MIPS core without
 * multiplication, division and exceptions, plus a vector unit that computes on
 * eight 16-bit lanes at once. All of the N64's microcode runs on it, for
 * graphics and for sound. This emulator executes that microcode as it is, so
 * every variant of it works without per-game hacks (README.md, "LLE, not HLE").
 *
 * The details of the vector unit follow the hardware's behavior as documented
 * by the n64brew community and implemented in ares: how the accumulator wraps,
 * when results saturate, what VCH, VCL and VCR do with the flags in VCO, VCC
 * and VCE, how the reciprocal ROM is generated, and the odd ways in which some
 * loads and stores shuffle bytes (LTV, SFV, SWV...). krom's RSPTest ROMs check
 * them here. Reserved compute opcodes execute as VZERO (ACC lo = s+t, vd = 0),
 * as they do on the real chip; krom's RESERVED suite checks that.
 *
 * Timing: the RSP runs at 62.5 MHz alongside the CPU. The bus's event loop
 * gives it slices of limited length and charges one RCP clock (1.5 PCLK) per
 * instruction. The real chip can issue two instructions at once but also has to
 * stall at times, so on average it comes out near one per clock. A slice
 * executes in one go at its start; the effects of BREAK (halt, interrupt) are
 * held back until the slice's time is up, so the CPU never sees a task finish
 * early.
 *
 * RSP（Reality Signal Processor）。乗算、除算、例外を持たないスカラの MIPS コア
 * に、16 ビットのレーン 8 本を同時に計算するベクトルユニットが付いている。N64
 * のマイクロコードは、映像用も音用もすべてこの上で動く。このエミュレーターは
 * マイクロコードをそのまま実行するので、どの種類のものも、ゲームごとの特別な
 * 処理なしで動く（README.ja.md の「HLE ではなく LLE」）。
 *
 * ベクトルユニットの細かい動作は、n64brew コミュニティの資料と ares の実装に示
 * されている実機の動作に従う。アキュムレータの折り返し方、結果が飽和する条件、
 * VCH、VCL、VCR が VCO、VCC、VCE のフラグをどう使うか、逆数 ROM の作り方、一部
 * のロードとストアの変わったバイトの並べ替え（LTV、SFV、SWV など）がそれ
 * にあたる。ここでは krom の RSPTest ROM で確認している。予約済みの演算
 * オペコードは、実機と同じく VZERO として実行する（ACC lo = s+t、vd = 0）。これ
 * は krom の RESERVED のテストで確認している。
 *
 * タイミングについて。RSP は 62.5 MHz で、CPU と並行して動く。バスの
 * イベントループが RSP に長さの限られたスライスを割り当て、1 命令につき RCP の
 * 1 クロック（1.5 PCLK）を消費したことにする。実機は 2 命令を同時に発行できる
 * が、待たされることもあるので、平均すると 1 クロックに 1 命令ほどになる。
 * スライスは開始時に一気に実行する。BREAK の効果（停止と割り込み）はスライスの
 * 時間が過ぎるまで保留するので、CPU から見て処理が早く終わりすぎることはない。
 */

import { MI_SP, type N64Bus } from "./bus";
import {
  IMEM_BASE,
  RDRAM_MASK,
  RSP_ACC_HI,
  RSP_ACC_LO,
  RSP_ACC_MD,
  RSP_FLAGS,
  RSP_GPR,
  RSP_RCP_ROM,
  RSP_RSQ_ROM,
  RSP_VPR,
  SPMEM_BASE,
} from "./memory";
import type { RspJit } from "./jit/rsp";
import type { StateReader, StateWriter } from "../shared/serialize";

/** Broadcast patterns for the vector-op element field.
 *  ベクトル演算の element フィールドが表す、レーンの繰り返しパターン。 */
const ELEM: number[][] = [];
// Any vector instruction can use its second operand with some lanes repeated,
// by this 4-bit field:
//
//   e     lanes 0-7 read      assembly
//   0, 1  0 1 2 3 4 5 6 7     v2
//   2     0 0 2 2 4 4 6 6     v2[0q]   (quarters)
//   3     1 1 3 3 5 5 7 7     v2[1q]
//   4-7   0 0 0 0 4 4 4 4...  v2[0h]   (halves)
//   8-15  0 0 0 0 0 0 0 0...  v2[0]    (one lane for all)
//
// Multiplying a vector by one number, or a matrix by a vertex, needs no
// separate instructions this way.
//
// ベクトル命令はどれも、2 つ目のオペランドの一部のレーンを繰り返して使える。
// この 4 ビットのフィールドで指定する。
//
//   e     レーン 0〜7 が読む  アセンブリ
//   0, 1  0 1 2 3 4 5 6 7     v2
//   2     0 0 2 2 4 4 6 6     v2[0q]   （2 レーンずつ）
//   3     1 1 3 3 5 5 7 7     v2[1q]
//   4〜7  0 0 0 0 4 4 4 4...  v2[0h]   （4 レーンずつ）
//   8〜15 0 0 0 0 0 0 0 0...  v2[0]    （1 レーンを全体に）
//
// このおかげで、ベクトルに 1 つの数を掛けたり、行列に頂点を掛けたりするのに、
// 専用の命令が要らない。
for (let e = 0; e < 16; e++) {
  const row: number[] = [];
  for (let n = 0; n < 8; n++) {
    if (e < 2) row.push(n);
    else if (e < 4) row.push((n & ~1) | (e & 1)); //         0q/1q
    else if (e < 8) row.push((n & ~3) | (e & 3)); //         0h..3h
    else row.push(e & 7); //                                 single / 1 本だけ
  }
  ELEM.push(row);
}

/** VRCP's reciprocal ROM (512 entries), generated so that it matches dumps of
 *  the real one.
 *  VRCP の逆数 ROM（512 個）。実機から読み出した内容と一致するように計算で
 *  作る。 */
const RCP_ROM = new Uint16Array(512);
RCP_ROM[0] = 0xffff;
for (let i = 1; i < 512; i++) {
  RCP_ROM[i] = Math.floor((Math.floor(2 ** 34 / (i + 512)) + 1) / 256) & 0xffff;
}

/** VRSQ inverse-square-root ROM (512 entries). / VRSQ の平方根の逆数 ROM（512 個）。 */
const RSQ_ROM = new Uint16Array(512);
for (let i = 0; i < 512; i++) {
  const a = (i + 512) >> (i % 2 === 1 ? 1 : 0);
  let b = 1 << 17;
  // Largest b with a*b^2 < 2^44 (exact in doubles: < 2^53).
  // a*b^2 < 2^44 を満たす最大の b（double で正確に計算できる: < 2^53）。
  while (a * (b + 1) * (b + 1) < 2 ** 44) b++;
  RSQ_ROM[i] = (b >> 1) & 0xffff;
}

// Saturation: a result too large for 16 bits becomes the largest there is,
// rather than wrapping around to a negative one. For sound that is the
// difference between slight distortion and a loud crack.
// 飽和。16 ビットに収まらない大きな結果は、折り返して負の数になる代わりに、
// 表せる最大の値になる。音の場合、わずかなひずみで済むか、大きな破裂音になるか
// の違いになる。
const clamp16 = (v: number): number => (v < -32768 ? -32768 : v > 32767 ? 32767 : v) & 0xffff;

/** What the two bits for a flag in SP_STATUS, from `bit` up, ask for.
 *  SP_STATUS の `bit` から始まる 2 ビットが、フラグに何を求めているか。 */
const enum Command { None, Clear, Set }
function command(status: number, bit: number): Command {
  const both = (status >>> bit) & 3;
  return both === 3 ? Command.None : both;
}

export class Rsp {
  /** Scalar registers (r0 is always zero, as on the VR4300).
   *  スカラレジスタ（VR4300 と同じく、r0 は常に 0）。 */
  readonly r: Int32Array;
  pc = 0;
  nextPc = 4;
  private branchNext = false;

  halted = true;
  broke = false;
  /** BREAK has executed; finishBreak() makes it visible to the CPU.
   *  BREAK を実行した。finishBreak()で CPU から見えるようになる。 */
  breakPending = false;
  /** Ends the current run(): BREAK, a halt, or single-step.
   *  今の run()を終わらせる。BREAK、停止、シングルステップのとき。 */
  stopped = false;
  sstep = false;
  intrOnBreak = false;
  signals = 0; // 8 bits / 8 ビット
  semaphore = 0;

  // DMA registers.
  // DMA のレジスタ。
  memAddr = 0; // bit 12 selects IMEM / ビット 12 で IMEM を選ぶ
  dramAddr = 0;

  // Vector unit state.
  // ベクトルユニットの状態。
  readonly vpr: Uint16Array;
  /**
   * The accumulator: 48 bits per lane, in three slices. Sums of many products
   * are built up here at full precision, and only what is copied to a
   * register gets rounded and clamped. VSAR reads the slices.
   *
   * アキュムレータ。1 レーンあたり 48 ビットで、3 つに分けて持つ。多くの積の和
   * を、ここで精度を落とさずに積み上げる。丸めと飽和を受けるのは、レジスタに
   * コピーする値だけ。VSAR で 3 つの部分を読める。
   */
  readonly accHi: Uint16Array;
  readonly accMd: Uint16Array;
  readonly accLo: Uint16Array;
  /** The current op's vt operand after element broadcast (two views).
   *  現在の命令の vt オペランド。element によるレーンの繰り返しを適用した後の値
   *  （符号なしと符号付きの 2 通りで見える）。 */
  private readonly vtU = new Uint16Array(8);
  private readonly vtS = new Int16Array(this.vtU.buffer);
  /** Flag and divider registers, in shared memory like the rest.
   *  フラグと除算用のレジスタ。ほかと同じく共有メモリに置く。 */
  private readonly fl: Int32Array;
  /** VCO: 8 bits of carry per lane, 8 of not-equal.
   *  VCO: 各レーンにつき、キャリーが 1 ビット（計 8 ビット）と、「等しくない」
   *  が 1 ビット（計 8 ビット）。 */
  get vcoLo(): number { return this.fl[0]; }
  set vcoLo(v: number) { this.fl[0] = v; }
  get vcoHi(): number { return this.fl[1]; }
  set vcoHi(v: number) { this.fl[1] = v; }
  get vccLo(): number { return this.fl[2]; }
  set vccLo(v: number) { this.fl[2] = v; }
  get vccHi(): number { return this.fl[3]; }
  set vccHi(v: number) { this.fl[3] = v; }
  get vce(): number { return this.fl[4]; }
  set vce(v: number) { this.fl[4] = v; }
  get divIn(): number { return this.fl[5]; }
  set divIn(v: number) { this.fl[5] = v; }
  get divOut(): number { return this.fl[6]; }
  set divOut(v: number) { this.fl[6] = v; }
  get divDp(): number { return this.fl[7]; }
  set divDp(v: number) { this.fl[7] = v; }

  /** Compiled execution (jit/rsp.ts); null runs the interpreter, which
   *  is the reference the compiler has to match bit for bit.
   *  コンパイル済みコードによる実行（jit/rsp.ts）。null ならインタプリタを
   *  使う。インタプリタが基準で、コンパイラの結果はこれと 1 ビットも違っては
   *  ならない。 */
  jit: RspJit | null = null;
  /** IMEM has been written: compiled code must be looked up again.
   *  IMEM に書き込みがあった。コンパイル済みのコードを探し直す必要がある。 */
  imemDirty = true;

  constructor(private readonly bus: N64Bus) {
    const b = bus.mem.memory.buffer;
    this.r = new Int32Array(b, RSP_GPR, 32);
    this.vpr = new Uint16Array(b, RSP_VPR, 32 * 8);
    this.accHi = new Uint16Array(b, RSP_ACC_HI, 8);
    this.accMd = new Uint16Array(b, RSP_ACC_MD, 8);
    this.accLo = new Uint16Array(b, RSP_ACC_LO, 8);
    this.fl = new Int32Array(b, RSP_FLAGS, 16);
    bus.mem.u16.set(RCP_ROM, RSP_RCP_ROM >> 1);
    bus.mem.u16.set(RSQ_ROM, RSP_RSQ_ROM >> 1);
    this.u8 = bus.mem.u8;
    this.u32 = bus.mem.u32;
  }

  private readonly u8: Uint8Array;
  private readonly u32: Uint32Array;

  // ---- CPU-facing registers (0x0404xxxx / 0x04080000) / CPU から見えるレジスタ ---

  /**
   * SP_STATUS. Bits 7-14 are "signals", which mean whatever the CPU and the
   * microcode agree on: libultra uses them to ask a task to yield, and to say
   * that it has.
   *
   * SP_STATUS。ビット 7〜14 は「シグナル」で、意味は CPU とマイクロコードの間の
   * 取り決めで決まる。libultra は、タスクに中断を求めるときと、タスクが中断した
   * ことを知らせるときに使う。
   */
  statusRead(): number {
    let s = 0;
    if (this.halted) s |= 1;
    if (this.broke) s |= 2;
    if (this.sstep) s |= 1 << 5;
    if (this.intrOnBreak) s |= 1 << 6;
    s |= this.signals << 7;
    return s >>> 0;
  }

  /**
   * Writing doesn't set the register but gives commands: each flag has one
   * bit that clears it and another that sets it. So either side can change
   * one flag without reading the others first, which two processors could not
   * do safely at the same time. With both bits, the flag stays as it is.
   *
   * 書き込みはレジスタの値を直接決めるのではなく、命令になる。フラグごとに、
   * クリアするビットとセットするビットがある。そのため、CPU と RSP のどちらも、
   * 先にほかのフラグを読まずに 1 つのフラグだけを変えられる。読んでから書く方式
   * では、2 つのプロセッサが同時に動くと安全にできない。両方のビットを立てる
   * と、フラグは変わらない。
   */
  statusWrite(v: number): void {
    const halt = command(v, 0);
    if (halt === Command.Clear) {
      this.halted = false;
      this.bus.rspWoke();
    } else if (halt === Command.Set) this.halted = this.stopped = true;
    if (v & 4) this.broke = false; // no bit to set this one / これをセットするビットはない
    const interrupt = command(v, 3);
    if (interrupt === Command.Clear) this.bus.lower(MI_SP);
    else if (interrupt === Command.Set) this.bus.raise(MI_SP);
    const sstep = command(v, 5);
    if (sstep !== Command.None) this.sstep = sstep === Command.Set;
    const onBreak = command(v, 7);
    if (onBreak !== Command.None) this.intrOnBreak = onBreak === Command.Set;
    for (let s = 0; s < 8; s++) {
      const signal = command(v, 9 + s * 2);
      if (signal === Command.Clear) this.signals &= ~(1 << s);
      else if (signal === Command.Set) this.signals |= 1 << s;
    }
  }

  /**
   * The registers as the CPU sees them, in its address space. The RSP reaches
   * the same ones as its COP0 (mfc0/mtc0 below).
   *
   * CPU のアドレス空間から見たレジスタ。RSP は同じものを自分の COP0 として扱う
   * （下の mfc0 と mtc0）。
   */
  cpuRead(addr: number): number {
    switch (addr & 0xfffff) {
      case 0x40000: return this.memAddr >>> 0;
      case 0x40004: return this.dramAddr >>> 0;
      case 0x40008: return 0xff8; // RD_LEN reads back as last, approx / RD_LEN には最後の値が読める（近似）
      case 0x4000c: return 0xff8;
      case 0x40010: return this.statusRead();
      case 0x40014: return 0; // DMA_FULL
      case 0x40018: return 0; // DMA_BUSY
      // Reading returns the old value and sets it to 1, in one step. Whoever
      // reads 0 has the lock; writing anything releases it. Without that,
      // both processors could read 0 and both think it's theirs.
      // 読むと元の値が返り、同時に 1 になる。0 を読んだほうがロックを取得し、何
      // かを書くと解放される。この仕組みがなければ、2 つのプロセッサがどちらも
      // 0 を読み、両方が自分のものだと思ってしまう。
      case 0x4001c: { // semaphore: read acquires / セマフォ: 読むと取得
        const v = this.semaphore;
        this.semaphore = 1;
        return v;
      }
      case 0x80000: return this.pc >>> 0; // SP_PC
    }
    return 0;
  }

  cpuWrite(addr: number, v: number): void {
    switch (addr & 0xfffff) {
      case 0x40000: this.memAddr = v & 0x1ff8; if (v & 0x1000) this.memAddr |= 0x1000; return;
      case 0x40004: this.dramAddr = v & 0xfffff8; return;
      case 0x40008: this.dma(v, false); return; // DRAM → SP mem / DRAM → SP のメモリ
      case 0x4000c: this.dma(v, true); return; //  SP mem → DRAM / SP のメモリ → DRAM
      case 0x40010: this.statusWrite(v); return;
      case 0x4001c: this.semaphore = 0; return;
      case 0x80000: this.pc = v & 0xffc; this.nextPc = (this.pc + 4) & 0xfff; return;
    }
  }

  /** SP DMA: length low 12 bits = bytes-1 (rounded to 8), plus
   *  count/skip fields for strided transfers.
   *  SP DMA。長さは下位 12 ビットで、「バイト数-1」（8 バイト単位に切り上げ）。
   *  さらに、間隔をあけた転送のための回数と読み飛ばしのフィールドがある。 */
  private dma(lenReg: number, toDram: boolean): void {
    const len = ((lenReg & 0xfff) | 7) + 1;
    const count = ((lenReg >>> 12) & 0xff) + 1;
    const skip = (lenReg >>> 20) & 0xff8; // low 3 bits don't exist: DMA is 8-byte granular
                                          // 下位 3 ビットは存在しない。DMA は 8 バイト単位
    let mem = this.memAddr & 0x1ff8;
    let dram = this.dramAddr & 0xfffff8;
    // Both sides are 8-byte aligned and store words the same way, so
    // whole words move unchanged.
    // どちらの側も 8 バイト境界にそろっていて、ワードの格納のしかたも同じ
    // なので、ワード単位でそのまま移せる。
    const { u32 } = this;
    const half = SPMEM_BASE | (this.memAddr & 0x1000);
    if (!toDram && this.memAddr & 0x1000) this.imemDirty = true;
    for (let c = 0; c < count; c++) {
      for (let i = 0; i < len; i += 4) {
        // SP mem wraps within its half (DMEM or IMEM).
        // SP のメモリは、それぞれの半分（DMEM または IMEM）の中で折り返す。
        const m = (half | (mem & 0xfff)) >> 2;
        const d = ((dram + i) & RDRAM_MASK) >> 2;
        if (toDram) u32[d] = u32[m];
        else u32[m] = u32[d];
        mem += 4;
      }
      if (toDram) this.bus.ramWritten(dram & RDRAM_MASK, len);
      dram += len + skip;
    }
    this.memAddr = (this.memAddr & 0x1000) | (mem & 0xfff);
    this.dramAddr = dram & 0xfffff8;
  }

  // ---- execution / 実行 --------------------------------------------------------

  /** Run about `budget` instructions, or to a halt/break; returns how
   *  many ran. The budget is only checked between blocks (compiled code
   *  checks at the same places), so it can overshoot.
   *  約 `budget` 命令だけ、または停止か BREAK まで実行し、実行した命令数を
   *  返す。budget を確認するのはブロックの間だけなので（コンパイル済みコードも
   *  同じ場所で確認する）、行き過ぎることがある。 */
  run(budget: number): number {
    this.stopped = false;
    if (this.sstep) {
      this.step();
      this.halted = true;
      return 1;
    }
    if (this.jit) return this.jit.run(budget);
    let n = 0;
    do n += this.runBlock();
    while (!this.stopped && n < budget);
    return n;
  }

  /** Interpret one block: up to and including the next branch's delay
   *  slot, or to the end of IMEM. Returns the instruction count.
   *  1 ブロックをインタプリタで実行する。次の分岐の遅延スロットまで、または
   *  IMEM の終わりまで。命令数を返す。 */
  runBlock(): number {
    let n = 0;
    do {
      this.step();
      n++;
    } while (!this.branchNext && !this.stopped && this.pc !== 0);
    // The delay slot; a branch inside it chains into another slot. Two
    // of those can feed each other forever, so give up after a while:
    // nextPc remembers the pending jump and the next block takes it.
    // 遅延スロット。その中の分岐は、さらに別の遅延スロットに続く。2 つが
    // お互いに永遠に続くことがあるので、しばらくしたら打ち切る。保留中の
    // ジャンプは nextPc に残っていて、次のブロックが受け継ぐ。
    for (let k = 0; k < 64 && this.branchNext && !this.stopped; k++) {
      this.step();
      n++;
    }
    return n;
  }

  /** The slice that executed BREAK has used up its time.
   *  BREAK を実行したスライスの時間が過ぎた。 */
  finishBreak(): void {
    this.breakPending = false;
    this.halted = true;
    this.broke = true;
    if (this.intrOnBreak) this.bus.raise(MI_SP);
  }

  /**
   * Instructions come from IMEM only, and all of it is visible at once: 1024
   * of them. There is no cache and nothing to wait for. Larger programs load
   * their parts ("overlays") by DMA as they go.
   *
   * 命令は IMEM からしか読めず、その全体が一度に見える。1024 命令分ある。
   * キャッシュも待ち時間もない。それより大きなプログラムは、動きながら DMA で
   * 部品（「オーバーレイ」）を読み込む。
   */
  private fetch(addr: number): number {
    return this.u32[(IMEM_BASE | (addr & 0xffc)) >> 2];
  }

  /**
   * DMEM is the only data memory the RSP can address, 4KB of it. Everything
   * else has to be copied in and out by DMA, usually while it computes on
   * something else. Addresses wrap, and may be misaligned.
   *
   * RSP がアドレスを指定して読み書きできるデータメモリは DMEM だけで、4 KB
   * ある。ほかのデータはすべて DMA で出し入れしなければならない。普通は、別の
   * 計算をしている間に転送する。アドレスは折り返し、アラインメントがずれていて
   * もよい。
   */
  private dread8(addr: number): number {
    return this.u8[(SPMEM_BASE | (addr & 0xfff)) ^ 3];
  }

  private dwrite8(addr: number, v: number): void {
    this.u8[(SPMEM_BASE | (addr & 0xfff)) ^ 3] = v;
  }

  dread16(addr: number): number {
    return (this.dread8(addr) << 8) | this.dread8(addr + 1);
  }

  dread32(addr: number): number {
    if ((addr & 3) === 0) return this.u32[(SPMEM_BASE | (addr & 0xffc)) >> 2];
    return (
      ((this.dread8(addr) << 24) |
        (this.dread8(addr + 1) << 16) |
        (this.dread8(addr + 2) << 8) |
        this.dread8(addr + 3)) >>>
      0
    );
  }

  dwrite16(addr: number, v: number): void {
    this.dwrite8(addr, v >>> 8);
    this.dwrite8(addr + 1, v);
  }

  dwrite32(addr: number, v: number): void {
    if ((addr & 3) === 0) {
      this.u32[(SPMEM_BASE | (addr & 0xffc)) >> 2] = v;
      return;
    }
    this.dwrite8(addr, v >>> 24);
    this.dwrite8(addr + 1, v >>> 16);
    this.dwrite8(addr + 2, v >>> 8);
    this.dwrite8(addr + 3, v);
  }

  private branch(taken: boolean, target: number): void {
    if (taken) this.nextPc = target & 0xfff;
    this.branchNext = true;
  }

  /**
   * One instruction. `pc` and `nextPc` are the two instructions that are
   * already decided: a branch only changes what comes after its delay slot.
   * The program counter has 12 bits, so behind the end of IMEM comes its
   * start, also for the return address of a call down there.
   *
   * 1 命令を実行する。`pc` と `nextPc` は、すでに決まっている次の 2 つの命令を
   * 指す。分岐が変えるのは、遅延スロットより後の行き先だけ。プログラムカウンタ
   * は 12 ビットなので、IMEM の終わりの次は先頭に戻る。そこで呼び出した
   * サブルーチンの戻りアドレスも同じ。
   */
  step(): void {
    const op = this.fetch(this.pc);
    const thisPc = this.pc;
    this.branchNext = false;
    this.pc = this.nextPc;
    this.nextPc = (this.pc + 4) & 0xfff;
    this.execute(op, thisPc);
    this.r[0] = 0;
  }

  /**
   * The scalar unit is an ordinary MIPS processor and runs the loops,
   * computes addresses and starts DMA. It has no multiply, no 64-bit
   * registers and no exceptions: ADD and ADDU are the same.
   *
   * スカラユニットは普通の MIPS プロセッサで、ループを回し、アドレスを計算し、
   * DMA を始める。乗算、64 ビットレジスタ、例外がないため、ADD と ADDU は同じに
   * なる。
   */
  private execute(op: number, thisPc: number): void {
    const r = this.r;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const sa = (op >>> 6) & 31;
    const imm = (op << 16) >> 16;
    const immU = op & 0xffff;

    switch (op >>> 26) {
      case 0x00: // SPECIAL
        switch (op & 0x3f) {
          case 0x00: r[rd] = r[rt] << sa; return;
          case 0x02: r[rd] = r[rt] >>> sa; return;
          case 0x03: r[rd] = r[rt] >> sa; return;
          case 0x04: r[rd] = r[rt] << (r[rs] & 31); return;
          case 0x06: r[rd] = r[rt] >>> (r[rs] & 31); return;
          case 0x07: r[rd] = r[rt] >> (r[rs] & 31); return;
          case 0x08: this.nextPc = r[rs] & 0xffc; this.branchNext = true; return; // JR
          case 0x09: { const t = r[rs] & 0xffc; r[rd] = (thisPc + 8) & 0xfff; this.nextPc = t; this.branchNext = true; return; } // JALR
          case 0x0d: { // BREAK
            this.brk();
            return;
          }
          case 0x20: case 0x21: r[rd] = (r[rs] + r[rt]) | 0; return; // ADD(U): no overflow trap
                                                                     // ADD(U): オーバーフローの例外はない
          case 0x22: case 0x23: r[rd] = (r[rs] - r[rt]) | 0; return;
          case 0x24: r[rd] = r[rs] & r[rt]; return;
          case 0x25: r[rd] = r[rs] | r[rt]; return;
          case 0x26: r[rd] = r[rs] ^ r[rt]; return;
          case 0x27: r[rd] = ~(r[rs] | r[rt]); return;
          case 0x2a: r[rd] = r[rs] < r[rt] ? 1 : 0; return;
          case 0x2b: r[rd] = (r[rs] >>> 0) < (r[rt] >>> 0) ? 1 : 0; return;
          default: return; // unimplemented scalar ops execute as NOP / 未実装のスカラ命令は NOP として実行
        }
      case 0x01: // REGIMM
        switch (rt) {
          case 0x00: this.branch(r[rs] < 0, thisPc + 4 + (imm << 2)); return;
          case 0x01: this.branch(r[rs] >= 0, thisPc + 4 + (imm << 2)); return;
          // BLTZAL, BGEZAL: test first, in case it is r31 they test.
          // BLTZAL、BGEZAL: 先に判定する。判定対象が r31 かもしれないため。
          case 0x10: this.branch(r[rs] < 0, thisPc + 4 + (imm << 2)); r[31] = (thisPc + 8) & 0xfff; return;
          case 0x11: this.branch(r[rs] >= 0, thisPc + 4 + (imm << 2)); r[31] = (thisPc + 8) & 0xfff; return;
          default: return;
        }
      case 0x02: this.nextPc = (op << 2) & 0xffc; this.branchNext = true; return; // J
      case 0x03: r[31] = (thisPc + 8) & 0xfff; this.nextPc = (op << 2) & 0xffc; this.branchNext = true; return; // JAL
      case 0x04: this.branch(r[rs] === r[rt], thisPc + 4 + (imm << 2)); return;
      case 0x05: this.branch(r[rs] !== r[rt], thisPc + 4 + (imm << 2)); return;
      case 0x06: this.branch(r[rs] <= 0, thisPc + 4 + (imm << 2)); return;
      case 0x07: this.branch(r[rs] > 0, thisPc + 4 + (imm << 2)); return;
      case 0x08: case 0x09: r[rt] = (r[rs] + imm) | 0; return;
      case 0x0a: r[rt] = r[rs] < imm ? 1 : 0; return;
      case 0x0b: r[rt] = (r[rs] >>> 0) < (imm >>> 0) ? 1 : 0; return;
      case 0x0c: r[rt] = r[rs] & immU; return;
      case 0x0d: r[rt] = r[rs] | immU; return;
      case 0x0e: r[rt] = r[rs] ^ immU; return;
      case 0x0f: r[rt] = imm << 16; return;
      case 0x10: this.cop0(rs, rt, rd); return;
      case 0x12: this.cop2(op); return;
      case 0x20: r[rt] = (this.dread8(r[rs] + imm) << 24) >> 24; return; // LB
      case 0x21: r[rt] = (this.dread16(r[rs] + imm) << 16) >> 16; return; // LH (unaligned OK)
                                                                          // LH（アラインメントは不要）
      case 0x23: r[rt] = this.dread32(r[rs] + imm) | 0; return; // LW
      case 0x24: r[rt] = this.dread8(r[rs] + imm); return; // LBU
      case 0x25: r[rt] = this.dread16(r[rs] + imm); return; // LHU
      case 0x27: r[rt] = this.dread32(r[rs] + imm) | 0; return; // LWU
      case 0x28: this.dwrite8(r[rs] + imm, r[rt]); return; // SB
      case 0x29: this.dwrite16(r[rs] + imm, r[rt]); return; // SH
      case 0x2b: this.dwrite32(r[rs] + imm, r[rt] >>> 0); return; // SW
      case 0x32: this.lwc2(op, r[rs]); return;
      case 0x3a: this.swc2(op, r[rs]); return;
      default:
        return;
    }
  }

  // ---- COP0: the SP/DPC registers from the RSP's side / COP0: RSP 側から見た SP/DPC レジスタ ---

  private cop0(rs: number, rt: number, rd: number): void {
    if (rs === 0) {
      this.r[rt] = this.mfc0(rd & 15);
      this.r[0] = 0;
    } else if (rs === 4) this.mtc0(rd & 15, this.r[rt] >>> 0);
  }

  /**
   * COP0 on the RSP has nothing to do with the CPU's: registers 0-7 are the
   * RSP's own, 8-15 the RDP's. Graphics microcode writes the latter to hand
   * over its finished drawing commands.
   *
   * RSP の COP0 は、CPU の COP0 とは関係がない。レジスタ 0〜7 は RSP 自身の
   * もの、8〜15 は RDP のもの。グラフィックス用のマイクロコードは、できあがった
   * 描画コマンドを渡すために後者に書き込む。
   */
  mfc0(reg: number): number {
    switch (reg) {
      case 0: return this.memAddr;
      case 1: return this.dramAddr;
      case 2: case 3: return 0xff8;
      case 4: return this.statusRead();
      case 5: return 0; // DMA_FULL
      case 6: return 0; // DMA_BUSY
      case 7: { // semaphore: read acquires / セマフォ: 読むと取得
        const v = this.semaphore;
        this.semaphore = 1;
        return v;
      }
      default: return this.bus.dpcRead(reg & 7) | 0;
    }
  }

  mtc0(reg: number, v: number): void {
    switch (reg) {
      case 0: this.memAddr = v & 0x1ff8; return;
      case 1: this.dramAddr = v & 0xfffff8; return;
      case 2: this.dma(v, false); return;
      case 3: this.dma(v, true); return;
      case 4: this.statusWrite(v); return;
      case 5: case 6: return; // read-only / 読み取り専用
      case 7: this.semaphore = 0; return;
      default: this.bus.dpcWrite(reg & 7, v); return;
    }
  }

  /** BREAK: takes effect when the slice's time is up.
   *  BREAK: スライスの時間が過ぎたときに効果を現す。 */
  brk(): void {
    this.breakPending = this.stopped = true;
  }

  // ---- vector unit / ベクトルユニット --------------------------------------------

  /** A lane is 16 bits, signed or unsigned depending on who's asking.
   *  レーンは 16 ビット。符号付きか符号なしかは、使う側によって変わる。 */
  private lane(reg: number, n: number): number {
    return this.vpr[reg * 8 + n];
  }

  private laneS(reg: number, n: number): number {
    return (this.vpr[reg * 8 + n] << 16) >> 16;
  }

  private setLane(reg: number, n: number, v: number): void {
    this.vpr[reg * 8 + n] = v & 0xffff;
  }

  /** Loads, stores and moves address registers by byte, high byte first.
   *  ロード、ストア、転送命令は、レジスタをバイト単位で扱う。上位バイトが先。 */
  private byteGet(reg: number, k: number): number {
    const lane = this.vpr[reg * 8 + ((k >> 1) & 7)];
    return (k & 1 ? lane : lane >>> 8) & 0xff;
  }

  private byteSet(reg: number, k: number, v: number): void {
    const i = reg * 8 + ((k >> 1) & 7);
    if (k & 1) this.vpr[i] = (this.vpr[i] & 0xff00) | (v & 0xff);
    else this.vpr[i] = (this.vpr[i] & 0x00ff) | ((v & 0xff) << 8);
  }

  /**
   * A double holds integers up to 2^53 exactly, so the 48-bit accumulator
   * fits in a JavaScript number. Bit operations don't work on it, however:
   * those cut everything to 32 bits. Hence the arithmetic with powers of two.
   *
   * double は 2^53 までの整数を正確に表せるので、48 ビットのアキュムレータは
   * JavaScript の数に収まる。ただし、ビット演算は使えない。すべてを 32 ビットに
   * 切り詰めてしまうためだ。そこで、2 のべき乗を使った算術演算で計算する。
   */
  private accGetS(n: number): number {
    const u = this.accHi[n] * 0x100000000 + this.accMd[n] * 0x10000 + this.accLo[n];
    return this.accHi[n] & 0x8000 ? u - 0x1000000000000 : u;
  }

  private accSet(n: number, v: number): void {
    // Wrap into 48 bits (values stay well under 2^53, so this is exact).
    // 48 ビットに折り返す（値は 2^53 より十分小さいので正確）。
    let u = v % 0x1000000000000;
    if (u < 0) u += 0x1000000000000;
    this.accHi[n] = Math.floor(u / 0x100000000) & 0xffff;
    this.accMd[n] = Math.floor(u / 0x10000) & 0xffff;
    this.accLo[n] = u & 0xffff;
  }

  /** The shared post-op saturation (ares accumulatorSaturate).
   *  演算の後に共通で行う飽和（ares の accumulatorSaturate）。 */
  private accSat(n: number, mid: boolean, neg: number, pos: number): number {
    const hiS = (this.accHi[n] << 16) >> 16;
    if (hiS < 0) {
      if (this.accHi[n] !== 0xffff) return neg;
      if (((this.accMd[n] << 16) >> 16) >= 0) return neg;
    } else {
      if (this.accHi[n] !== 0) return pos;
      if (((this.accMd[n] << 16) >> 16) < 0) return pos;
    }
    return mid ? this.accMd[n] : this.accLo[n];
  }

  private cop2(op: number): void {
    if (op & 0x02000000) {
      this.vecOp(op);
      return;
    }
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const e = (op >>> 7) & 15;
    switch (rs) {
      case 0x00: { // MFC2: 16 bits from byte offset e (wraps) / MFC2: バイト位置 e から 16 ビット（折り返す）
        const hi = this.byteGet(rd, e);
        const lo = this.byteGet(rd, (e + 1) & 15);
        this.r[rt] = (((hi << 8) | lo) << 16) >> 16;
        this.r[0] = 0;
        return;
      }
      case 0x02: { // CFC2
        let lo = 0;
        let hi = 0;
        switch (rd & 3) {
          case 0: lo = this.vcoLo; hi = this.vcoHi; break;
          case 1: lo = this.vccLo; hi = this.vccHi; break;
          default: lo = this.vce; hi = 0; break;
        }
        this.r[rt] = (((hi << 8) | lo) << 16) >> 16;
        this.r[0] = 0;
        return;
      }
      case 0x04: { // MTC2
        const v = this.r[rt];
        this.byteSet(rd, e, v >>> 8);
        if (e !== 15) this.byteSet(rd, e + 1, v);
        return;
      }
      case 0x06: { // CTC2
        const v = this.r[rt];
        switch (rd & 3) {
          case 0: this.vcoLo = v & 0xff; this.vcoHi = (v >>> 8) & 0xff; break;
          case 1: this.vccLo = v & 0xff; this.vccHi = (v >>> 8) & 0xff; break;
          default: this.vce = v & 0xff; break;
        }
        return;
      }
    }
  }

  /** Vector computes. Layout: fn = op[5:0], e = op[24:21],
   *  vt = op[20:16], vs = op[15:11], vd = op[10:6].
   *  ベクトル演算。ビットの配置: fn = op[5:0]、e = op[24:21]、vt = op[20:16]、
   *  vs = op[15:11]、vd = op[10:6]。 */
  vecOp(op: number): void {
    const fn = op & 0x3f;
    const e = (op >>> 21) & 15;
    const vt = (op >>> 16) & 31;
    const vs = (op >>> 11) & 31;
    const vd = (op >>> 6) & 31;
    const accLo = this.accLo;
    // Copy the second operand before any lane is written. Otherwise, if vd is
    // also vt, the result of lane 0 would go into lanes 1-7. (F3D does this
    // when it scales by the clip ratio: VMADH v21, v29, v21[0].)
    // どのレーンにも書き込む前に、2 つ目のオペランドを写しておく。vd と vt が
    // 同じ場合、そうしないとレーン 0 の結果がレーン 1〜7 の入力に入ってしまう。
    // （F3D がクリップ比率を掛けるときの `VMADH v21, v29, v21[0]` がこれ
    // にあたる。）
    const tu = this.vtU;
    const ts = this.vtS;
    const sel = ELEM[e];
    for (let n = 0; n < 8; n++) tu[n] = this.vpr[vt * 8 + sel[n]];

    switch (fn) {
      // Multiply fractions. Lanes are read as numbers from -1 to 1 with 15
      // bits behind the point. A product then has 30, so it is doubled to
      // line up with the accumulator's middle slice, and 0x8000 is half of
      // what gets cut off: rounding to nearest. VMULU clamps negative results
      // to 0, for colors.
      // 小数の乗算。レーンを、小数点以下 15 ビットを持つ -1〜1 の数として読む。
      // すると積の小数点以下は 30 ビットになるので、2 倍してアキュムレータの
      // 中央の部分に位置を合わせる。加える 0x8000 は切り捨てられる部分の半分
      // で、これで四捨五入になる。VMULU は負の結果を 0 にする。色に使うため。
      case 0x00: case 0x01: { // VMULF / VMULU
        for (let n = 0; n < 8; n++) {
          this.accSet(n, this.laneS(vs, n) * ts[n] * 2 + 0x8000);
          if (fn === 0x00) this.setLane(vd, n, this.accSat(n, true, 0x8000, 0x7fff));
          else {
            const h = (this.accHi[n] << 16) >> 16;
            const m = (this.accMd[n] << 16) >> 16;
            this.setLane(vd, n, h < 0 ? 0 : (h ^ m) < 0 ? 0xffff : this.accMd[n]);
          }
        }
        return;
      }
      case 0x02: case 0x0a: { // VRNDP / VRNDN (MPEG rounding) / VRNDP / VRNDN（MPEG 用の丸め）
        const roundPositive = fn === 0x02;
        for (let n = 0; n < 8; n++) {
          let product = ts[n];
          if (vs & 1) product *= 0x10000;
          let acc = this.accGetS(n);
          if (roundPositive ? acc >= 0 : acc < 0) acc += product;
          this.accSet(n, acc);
          // Arithmetic >>16 of the signed 48-bit accumulator. It has to be a
          // floor division: "/ | 0" rounds towards zero, which is wrong for
          // negative values.
          // 符号付き 48 ビットアキュムレータの算術右シフト（>>16）。切り下げの
          // 除算でなければならない。"/ | 0"は 0 に向かって丸めるので、負の値で
          // 間違った結果になる。
          this.setLane(vd, n, clamp16(Math.floor(this.accGetS(n) / 0x10000)));
        }
        return;
      }
      case 0x03: { // VMULQ
        for (let n = 0; n < 8; n++) {
          let product = this.laneS(vs, n) * ts[n];
          if (product < 0) product += 31;
          this.accHi[n] = (product >> 16) & 0xffff;
          this.accMd[n] = product & 0xffff;
          this.accLo[n] = 0;
          this.setLane(vd, n, clamp16(product >> 1) & ~15);
        }
        return;
      }
      // The four partial products of a 32 x 32 bit multiplication, as on
      // paper. With numbers split in an integer (i) and a fraction (f) part,
      // s * t is
      //
      //   VMUDL  s.f * t.f >> 16
      //   VMADM  s.i * t.f
      //   VMADN  s.f * t.i
      //   VMADH  s.i * t.i << 16
      //
      // all added up in the accumulator: the last two results are the
      // product's fraction and integer part. (The first of a sequence is
      // VMUD, which clears the accumulator, the others VMAD, which add.)
      //
      // 32×32 ビットの乗算の 4 つの部分積。筆算と同じやり方になる。数を整数部
      // （i）と小数部（f）に分けると、s * t は次のようになる。
      //
      //   VMUDL  s.f * t.f >> 16
      //   VMADM  s.i * t.f
      //   VMADN  s.f * t.i
      //   VMADH  s.i * t.i << 16
      //
      // これらをすべてアキュムレータに足し合わせる。最後の 2 つの結果が、積の
      // 小数部と整数部になる。（続けて使うときの最初の命令は VMUD で、
      // アキュムレータを一度消してから入れる。残りは VMAD で、足していく。）
      case 0x04: { // VMUDL
        for (let n = 0; n < 8; n++) {
          this.accSet(n, Math.floor((this.lane(vs, n) * tu[n]) / 0x10000));
          this.setLane(vd, n, this.accLo[n]);
        }
        return;
      }
      case 0x05: { // VMUDM
        for (let n = 0; n < 8; n++) {
          this.accSet(n, this.laneS(vs, n) * tu[n]);
          this.setLane(vd, n, this.accMd[n]);
        }
        return;
      }
      case 0x06: { // VMUDN
        for (let n = 0; n < 8; n++) {
          this.accSet(n, this.lane(vs, n) * ts[n]);
          this.setLane(vd, n, this.accLo[n]);
        }
        return;
      }
      case 0x07: { // VMUDH
        for (let n = 0; n < 8; n++) {
          this.accSet(n, this.laneS(vs, n) * ts[n] * 0x10000);
          this.setLane(vd, n, this.accSat(n, true, 0x8000, 0x7fff));
        }
        return;
      }
      case 0x08: case 0x09: { // VMACF / VMACU
        for (let n = 0; n < 8; n++) {
          this.accSet(n, this.accGetS(n) + this.laneS(vs, n) * ts[n] * 2);
          if (fn === 0x08) this.setLane(vd, n, this.accSat(n, true, 0x8000, 0x7fff));
          else {
            const h = (this.accHi[n] << 16) >> 16;
            const m = (this.accMd[n] << 16) >> 16;
            this.setLane(vd, n, h < 0 ? 0 : h !== 0 || m < 0 ? 0xffff : this.accMd[n]);
          }
        }
        return;
      }
      case 0x0b: { // VMACQ
        for (let n = 0; n < 8; n++) {
          let product = ((this.accHi[n] << 16) | this.accMd[n]) | 0;
          if (product < 0 && !(product & 32)) product += 32;
          else if (product >= 32 && !(product & 32)) product -= 32;
          this.accHi[n] = (product >> 16) & 0xffff;
          this.accMd[n] = product & 0xffff;
          this.setLane(vd, n, clamp16(product >> 1) & ~15);
        }
        return;
      }
      case 0x0c: { // VMADL
        for (let n = 0; n < 8; n++) {
          this.accSet(n, this.accGetS(n) + Math.floor((this.lane(vs, n) * tu[n]) / 0x10000));
          this.setLane(vd, n, this.accSat(n, false, 0x0000, 0xffff));
        }
        return;
      }
      case 0x0d: { // VMADM
        for (let n = 0; n < 8; n++) {
          this.accSet(n, this.accGetS(n) + this.laneS(vs, n) * tu[n]);
          this.setLane(vd, n, this.accSat(n, true, 0x8000, 0x7fff));
        }
        return;
      }
      case 0x0e: { // VMADN
        for (let n = 0; n < 8; n++) {
          this.accSet(n, this.accGetS(n) + this.lane(vs, n) * ts[n]);
          this.setLane(vd, n, this.accSat(n, false, 0x0000, 0xffff));
        }
        return;
      }
      case 0x0f: { // VMADH
        for (let n = 0; n < 8; n++) {
          this.accSet(n, this.accGetS(n) + this.laneS(vs, n) * ts[n] * 0x10000);
          this.setLane(vd, n, this.accSat(n, true, 0x8000, 0x7fff));
        }
        return;
      }
      // Add, with the carry of a preceding VADDC, and clamp. A 32-bit
      // addition is VADDC on the low halves, then VADD on the high ones.
      // 加算。直前の VADDC のキャリーも足し、結果を飽和させる。32 ビットの加算
      // は、下位の半分に VADDC、続いて上位の半分に VADD を使う。
      case 0x10: { // VADD
        for (let n = 0; n < 8; n++) {
          const result = this.laneS(vs, n) + ts[n] + ((this.vcoLo >> n) & 1);
          accLo[n] = result & 0xffff;
          this.setLane(vd, n, clamp16(result));
        }
        this.vcoLo = 0;
        this.vcoHi = 0;
        return;
      }
      case 0x11: { // VSUB
        for (let n = 0; n < 8; n++) {
          const result = this.laneS(vs, n) - ts[n] - ((this.vcoLo >> n) & 1);
          accLo[n] = result & 0xffff;
          this.setLane(vd, n, clamp16(result));
        }
        this.vcoLo = 0;
        this.vcoHi = 0;
        return;
      }
      case 0x13: { // VABS
        for (let n = 0; n < 8; n++) {
          const s = this.laneS(vs, n);
          const t = ts[n];
          if (s < 0) {
            if (t === -32768) {
              accLo[n] = 0x8000;
              this.setLane(vd, n, 0x7fff);
            } else {
              accLo[n] = -t & 0xffff;
              this.setLane(vd, n, -t);
            }
          } else if (s > 0) {
            accLo[n] = t & 0xffff;
            this.setLane(vd, n, t);
          } else {
            accLo[n] = 0;
            this.setLane(vd, n, 0);
          }
        }
        return;
      }
      case 0x14: { // VADDC
        this.vcoLo = 0;
        for (let n = 0; n < 8; n++) {
          const result = this.lane(vs, n) + tu[n];
          accLo[n] = result & 0xffff;
          if (result > 0xffff) this.vcoLo |= 1 << n;
          this.setLane(vd, n, accLo[n]);
        }
        this.vcoHi = 0;
        return;
      }
      case 0x15: { // VSUBC
        this.vcoLo = 0;
        this.vcoHi = 0;
        for (let n = 0; n < 8; n++) {
          const result = this.lane(vs, n) - tu[n];
          accLo[n] = result & 0xffff;
          if (result < 0) this.vcoLo |= 1 << n;
          if (result !== 0) this.vcoHi |= 1 << n;
          this.setLane(vd, n, accLo[n]);
        }
        return;
      }
      case 0x1d: { // VSAR: read an accumulator slice / VSAR: アキュムレータの一部を読む
        const src = e === 8 ? this.accHi : e === 9 ? this.accMd : e === 10 ? this.accLo : null;
        for (let n = 0; n < 8; n++) this.setLane(vd, n, src ? src[n] : 0);
        return;
      }
      // Lane-wise minimum, with a note in VCC of which side won. The flags of
      // a preceding VSUBC on the low halves break ties, for 32-bit
      // comparisons: if the high halves are equal, s < t if the low halves
      // borrowed.
      // レーンごとの最小値。どちらが選ばれたかを VCC に残す。32 ビットの比較
      // では、直前に下位の半分にかけた VSUBC のフラグで、値が等しい場合を
      // 決める。上位の半分が等しければ、下位の引き算で借りが出たときに s < t と
      // なる。
      case 0x20: { // VLT
        this.vccLo = 0;
        for (let n = 0; n < 8; n++) {
          const s = this.laneS(vs, n);
          const t = ts[n];
          const carry = (this.vcoLo >> n) & 1;
          const ne = (this.vcoHi >> n) & 1;
          const cond = s < t || (s === t && !!(carry && ne));
          if (cond) this.vccLo |= 1 << n;
          accLo[n] = cond ? s & 0xffff : t & 0xffff;
          this.setLane(vd, n, accLo[n]);
        }
        this.vccHi = 0;
        this.vcoLo = 0;
        this.vcoHi = 0;
        return;
      }
      case 0x21: { // VEQ
        this.vccLo = 0;
        for (let n = 0; n < 8; n++) {
          const cond = !((this.vcoHi >> n) & 1) && this.lane(vs, n) === tu[n];
          if (cond) this.vccLo |= 1 << n;
          accLo[n] = cond ? this.lane(vs, n) : tu[n];
          this.setLane(vd, n, accLo[n]);
        }
        this.vccHi = 0;
        this.vcoLo = 0;
        this.vcoHi = 0;
        return;
      }
      case 0x22: { // VNE
        this.vccLo = 0;
        for (let n = 0; n < 8; n++) {
          const cond = this.lane(vs, n) !== tu[n] || !!((this.vcoHi >> n) & 1);
          if (cond) this.vccLo |= 1 << n;
          accLo[n] = cond ? this.lane(vs, n) : tu[n];
          this.setLane(vd, n, accLo[n]);
        }
        this.vccHi = 0;
        this.vcoLo = 0;
        this.vcoHi = 0;
        return;
      }
      case 0x23: { // VGE
        this.vccLo = 0;
        for (let n = 0; n < 8; n++) {
          const s = this.laneS(vs, n);
          const t = ts[n];
          const carry = (this.vcoLo >> n) & 1;
          const ne = (this.vcoHi >> n) & 1;
          const cond = s > t || (s === t && (!carry || !ne));
          if (cond) this.vccLo |= 1 << n;
          accLo[n] = cond ? s & 0xffff : t & 0xffff;
          this.setLane(vd, n, accLo[n]);
        }
        this.vccHi = 0;
        this.vcoLo = 0;
        this.vcoHi = 0;
        return;
      }
      case 0x24: this.vcl(vd, vs); return;
      case 0x25: this.vch(vd, vs); return;
      case 0x26: this.vcr(vd, vs); return;
      // Merge: take each lane from one of two registers, by VCC. There are no
      // branches per lane, so this is the RSP's `if`: compute both results,
      // then choose.
      // マージ。VCC に従い、レーンごとに 2 つのレジスタのどちらかから取る。
      // レーンごとの分岐はないので、これが RSP の `if` になる。両方の結果を計算
      // しておき、後から選ぶ。
      case 0x27: { // VMRG
        for (let n = 0; n < 8; n++) {
          accLo[n] = (this.vccLo >> n) & 1 ? this.lane(vs, n) : tu[n];
          this.setLane(vd, n, accLo[n]);
        }
        this.vcoLo = 0;
        this.vcoHi = 0;
        return;
      }
      case 0x28: case 0x29: case 0x2a: case 0x2b: case 0x2c: case 0x2d: { // logic / 論理演算
        for (let n = 0; n < 8; n++) {
          const s = this.lane(vs, n);
          const t = tu[n];
          let v: number;
          switch (fn) {
            case 0x28: v = s & t; break;
            case 0x29: v = ~(s & t); break;
            case 0x2a: v = s | t; break;
            case 0x2b: v = ~(s | t); break;
            case 0x2c: v = s ^ t; break;
            default: v = ~(s ^ t); break;
          }
          accLo[n] = v & 0xffff;
          this.setLane(vd, n, accLo[n]);
        }
        return;
      }
      case 0x30: this.vrcp(vd, vs, vt, e, false, false); return; // VRCP
      case 0x31: this.vrcp(vd, vs, vt, e, true, false); return; //  VRCPL
      case 0x32: this.vrcpH(vd, vs, vt, e); return; //             VRCPH
      case 0x33: { // VMOV
        const de = vs & 7;
        const v = tu[de];
        for (let n = 0; n < 8; n++) accLo[n] = tu[n];
        this.setLane(vd, de, v);
        return;
      }
      case 0x34: this.vrcp(vd, vs, vt, e, false, true); return; // VRSQ
      case 0x35: this.vrcp(vd, vs, vt, e, true, true); return; //  VRSQL
      case 0x36: this.vrcpH(vd, vs, vt, e); return; //             VRSQH
      case 0x37: case 0x3f: return; // VNOP / VNULL
      default: { // reserved compute ops = VZERO: ACC lo = s+t, vd = 0
                 // 予約済みの演算オペコード = VZERO: ACC lo = s+t、vd = 0
        for (let n = 0; n < 8; n++) {
          accLo[n] = (this.laneS(vs, n) + ts[n]) & 0xffff;
          this.setLane(vd, n, 0);
        }
        return;
      }
    }
  }

  /**
   * Clip test, high halves: clamp s to -t..t. In a 3D transformation t is W
   * and s is X, Y or Z, so this answers whether a vertex is on the screen,
   * for the left and right edge at once: VCC low says "s <= -t", VCC high "s
   * >= t".
   *
   * If the signs differ, only -t can be exceeded, and s + t decides,
   * otherwise only t and s - t does. VCO and VCE remember where the high
   * halves alone couldn't tell, for VCL.
   *
   * クリッピング判定の上位半分。s を -t〜t の範囲に収める。3D 変換では、t が
   * W、s が X、Y、Z のどれかなので、頂点が画面の中にあるかを、左右の端について
   * 同時に調べられる。VCC の下位は「s <= -t」、上位は「s >= t」を表す。
   *
   * 符号が違うときに超える可能性があるのは -t だけなので、s + t で決まる。同じ
   * ときは t だけなので、s - t で決まる。VCO と VCE は、上位半分だけでは決まら
   * なかった場所を、VCL のために覚えておく。
   */
  private vch(vd: number, vs: number): void {
    const { vtS: ts } = this;
    this.vcoLo = 0;
    this.vcoHi = 0;
    this.vccLo = 0;
    this.vccHi = 0;
    this.vce = 0;
    for (let n = 0; n < 8; n++) {
      const s = this.laneS(vs, n);
      const t = ts[n];
      if ((s ^ t) < 0) {
        const result = (s + t) << 16 >> 16;
        this.accLo[n] = (result <= 0 ? -t : s) & 0xffff;
        if (result <= 0) this.vccLo |= 1 << n;
        if (t < 0) this.vccHi |= 1 << n;
        this.vcoLo |= 1 << n;
        if (result !== 0 && (s & 0xffff) !== ((t ^ 0xffff) & 0xffff)) this.vcoHi |= 1 << n;
        if (result === -1) this.vce |= 1 << n;
      } else {
        const result = (s - t) << 16 >> 16;
        this.accLo[n] = (result >= 0 ? t : s) & 0xffff;
        if (t < 0) this.vccLo |= 1 << n;
        if (result >= 0) this.vccHi |= 1 << n;
        if (result !== 0 && (s & 0xffff) !== ((t ^ 0xffff) & 0xffff)) this.vcoHi |= 1 << n;
      }
      this.setLane(vd, n, this.accLo[n]);
    }
  }

  /**
   * Clip test, low halves, unsigned. Where VCH found the high halves decisive
   * (VCO not-equal) its answer in VCC stands.
   *
   * クリッピング判定の下位半分。符号なし。VCH の時点で上位半分だけで決まってい
   * た場所（VCO の「等しくない」）では、VCC に入っている答えをそのまま使う。
   */
  private vcl(vd: number, vs: number): void {
    const { vtU } = this;
    for (let n = 0; n < 8; n++) {
      const su = this.lane(vs, n);
      const tu = vtU[n];
      const col = (this.vcoLo >> n) & 1;
      const coh = (this.vcoHi >> n) & 1;
      if (col) {
        let le: number;
        if (coh) {
          le = (this.vccLo >> n) & 1;
        } else {
          const sum = (su + tu) & 0xffff;
          const carry = su + tu > 0xffff ? 1 : 0;
          if ((this.vce >> n) & 1) le = !sum || !carry ? 1 : 0;
          else le = !sum && !carry ? 1 : 0;
          this.vccLo = (this.vccLo & ~(1 << n)) | (le << n);
        }
        this.accLo[n] = (le ? -tu : su) & 0xffff;
      } else {
        let ge: number;
        if (coh) {
          ge = (this.vccHi >> n) & 1;
        } else {
          ge = su - tu >= 0 ? 1 : 0;
          this.vccHi = (this.vccHi & ~(1 << n)) | (ge << n);
        }
        this.accLo[n] = (ge ? tu : su) & 0xffff;
      }
      this.setLane(vd, n, this.accLo[n]);
    }
    this.vcoLo = 0;
    this.vcoHi = 0;
    this.vce = 0;
  }

  /**
   * Clip test in one go, for 16-bit numbers. The lower bound is ~t, not -t:
   * one off, but quicker to make in hardware.
   *
   * 16 ビットの数のクリッピング判定を 1 命令で済ませる。下限は -t ではなく ~t。
   * 1 だけずれるが、ハードウェアで作るにはそのほうが速い。
   */
  private vcr(vd: number, vs: number): void {
    const { vtS: ts } = this;
    this.vccLo = 0;
    this.vccHi = 0;
    for (let n = 0; n < 8; n++) {
      const s = this.laneS(vs, n);
      const t = ts[n];
      if ((s ^ t) < 0) {
        if (t < 0) this.vccHi |= 1 << n;
        const le = s + t + 1 <= 0;
        if (le) this.vccLo |= 1 << n;
        this.accLo[n] = (le ? ~t : s) & 0xffff;
      } else {
        if (t < 0) this.vccLo |= 1 << n;
        const ge = s - t >= 0;
        if (ge) this.vccHi |= 1 << n;
        this.accLo[n] = (ge ? t : s) & 0xffff;
      }
      this.setLane(vd, n, this.accLo[n]);
    }
    this.vcoLo = 0;
    this.vcoHi = 0;
    this.vce = 0;
  }

  /** VRCP, VRCPL, VRSQ and VRSQL: look up an estimate in the reciprocal ROM.
   *  Microcode can refine it with Newton's method.
   *  VRCP、VRCPL、VRSQ、VRSQL。逆数 ROM から概算値を引く。マイクロコードは、
   *  これをニュートン法で精密にできる。 */
  private vrcp(vd: number, vsField: number, vt: number, e: number, l: boolean, rsq: boolean): void {
    const de = vsField & 7;
    const input = l && this.divDp
      ? ((this.divIn << 16) | this.lane(vt, e & 7)) | 0
      : this.laneS(vt, e & 7);
    let result: number;
    // Work with the absolute value and flip the sign back at the end. (`x ^
    // mask` is x or ~x; subtracting the mask adds the missing 1.)
    // 絶対値で計算し、最後に符号を戻す。（`x ^ mask` は x または ~x になる。
    // mask を引くと、足りない 1 が加わる。）
    const mask = input >> 31;
    let data = input ^ mask;
    if (input > -32768) data -= mask;
    if (data === 0) {
      result = 0x7fffffff;
    } else if (input === -32768) {
      result = 0xffff0000 | 0;
    } else {
      let shift = Math.clz32(data);
      const index = ((data * 2 ** shift) & 0x7fc00000) >>> 22;
      if (rsq) {
        result = RSQ_ROM[(index & 0x1fe) | (shift & 1)];
        result = ((0x10000 | result) << 14) >> ((31 - shift) >> 1);
      } else {
        result = RCP_ROM[index];
        result = ((0x10000 | result) << 14) >> (31 - shift);
      }
      result = (result ^ mask) | 0;
    }
    this.divDp = 0;
    this.divOut = (result >> 16) & 0xffff;
    const sel = ELEM[e];
    for (let n = 0; n < 8; n++) this.accLo[n] = this.lane(vt, sel[n]);
    this.setLane(vd, de, result & 0xffff);
  }

  /**
   * VRCPH and VRSQH: hand in the upper half of a 32-bit input for the next
   * VRCPL or VRSQL, and collect the upper half of the last result. Chained,
   * each instruction does both.
   *
   * VRCPH と VRSQH は、次の VRCPL または VRSQL のために 32 ビット入力の上位半分
   * を渡し、前回の結果の上位半分を受け取る。続けて使うと、1 つの命令で両方を
   * こなせる。
   */
  private vrcpH(vd: number, vsField: number, vt: number, e: number): void {
    const de = vsField & 7;
    const sel = ELEM[e];
    for (let n = 0; n < 8; n++) this.accLo[n] = this.lane(vt, sel[n]);
    this.divDp = 1;
    this.divIn = this.lane(vt, e & 7);
    this.setLane(vd, de, this.divOut);
  }

  // ---- vector loads/stores / ベクトルのロードとストア -----------------------------

  /**
   * Vector loads. LBV to LDV fill 1 to 8 bytes from byte `e` on. LQV reads up
   * to the next 16-byte boundary and LRV what comes after it, so that the two
   * together load from a misaligned address. The "packed" ones spread bytes
   * over lanes: LPV puts each in the upper byte, LUV one bit lower, so that a
   * color of 0-255 becomes a positive fraction.
   *
   * ベクトルのロード。LBV から LDV は、バイト `e` から 1〜8 バイトを埋める。LQV
   * は次の 16 バイト境界まで、LRV はその続きを読むので、2 つを組み合わせれば、
   * アラインメントのずれたアドレスからロードできる。「パック」形式の命令は、
   * バイトをレーンに広げる。LPV は各バイトをレーンの上位バイトに入れ、LUV は
   * それより 1 ビット下に入れる。こうすると、0〜255 の色が正の小数になる。
   */
  lwc2(op: number, r: number): void {
    const vt = (op >>> 16) & 31;
    const type = (op >>> 11) & 31;
    const e = (op >>> 7) & 15;
    const off = (op << 25) >> 25; // signed 7-bit / 符号付き 7 ビット
    switch (type) {
      case 0x00: this.byteSet(vt, e, this.dread8(r + off)); return; // LBV
      case 0x01: { // LSV
        const a = r + off * 2;
        for (let i = e, k = 0; i < Math.min(e + 2, 16); i++, k++) this.byteSet(vt, i & 15, this.dread8(a + k));
        return;
      }
      case 0x02: { // LLV
        const a = r + off * 4;
        for (let i = e, k = 0; i < Math.min(e + 4, 16); i++, k++) this.byteSet(vt, i & 15, this.dread8(a + k));
        return;
      }
      case 0x03: { // LDV
        const a = r + off * 8;
        for (let i = e, k = 0; i < Math.min(e + 8, 16); i++, k++) this.byteSet(vt, i & 15, this.dread8(a + k));
        return;
      }
      case 0x04: { // LQV: to the end of the 16-byte block / LQV: 16 バイトのブロックの終わりまで
        const a = r + off * 16;
        const end = Math.min(16 + e - (a & 15), 16);
        for (let i = e, k = 0; i < end; i++, k++) this.byteSet(vt, i & 15, this.dread8(a + k));
        return;
      }
      case 0x05: { // LRV: the remainder from the block start / LRV: ブロックの先頭からの残り
        const a = r + off * 16;
        const start = 16 - ((a & 15) - e);
        const aligned = a & ~15;
        for (let i = start, k = 0; i < 16; i++, k++) this.byteSet(vt, i & 15, this.dread8(aligned + k));
        return;
      }
      case 0x06: { // LPV: packed signed bytes → lanes << 8 / LPV: パックされた符号付きバイト → レーン << 8
        const a = r + off * 8;
        const index = (a & 7) - e;
        const aligned = a & ~7;
        for (let n = 0; n < 8; n++) this.setLane(vt, n, this.dread8(aligned + ((index + n) & 15)) << 8);
        return;
      }
      case 0x07: { // LUV: packed unsigned bytes → lanes << 7 / LUV: パックされた符号なしバイト → レーン << 7
        const a = r + off * 8;
        const index = (a & 7) - e;
        const aligned = a & ~7;
        for (let n = 0; n < 8; n++) this.setLane(vt, n, this.dread8(aligned + ((index + n) & 15)) << 7);
        return;
      }
      case 0x08: { // LHV: every other byte << 7 / LHV: 1 つおきのバイト << 7
        const a = r + off * 16;
        const index = (a & 7) - e;
        const aligned = a & ~7;
        for (let n = 0; n < 8; n++) this.setLane(vt, n, this.dread8(aligned + ((index + n * 2) & 15)) << 7);
        return;
      }
      case 0x09: { // LFV: fourth bytes << 7 into half the register
                   // LFV: 4 バイトごとに 1 バイト << 7 をレジスタの半分に
        const a = r + off * 16;
        const index = (a & 7) - e;
        const aligned = a & ~7;
        const tmp = new Uint16Array(8);
        for (let o = 0; o < 4; o++) {
          tmp[o] = this.dread8(aligned + ((index + o * 4) & 15)) << 7;
          tmp[o + 4] = this.dread8(aligned + ((index + o * 4 + 8) & 15)) << 7;
        }
        for (let i = e; i < Math.min(e + 8, 16); i++) {
          const lane = tmp[(i >> 1) & 7];
          this.byteSet(vt, i, i & 1 ? lane & 0xff : lane >>> 8);
        }
        return;
      }
      case 0x0a:
        // "LWV": load type 10 does nothing on the hardware. No register is
        // written, for any element and address (krom's LWV check tables show
        // the destination as unchanged). Only the store, SWV, exists.
        // "LWV": ロードの種類 10 は、実機では何もしない。どの element と
        // アドレスでも、レジスタには書き込まれない（krom の LWV の照合表でも、
        // 書き込み先は変わらない）。あるのはストアの SWV だけ。
        return;
      case 0x0b: { // LTV: transposed load into a register group's diagonals
                   // LTV: レジスタ群の対角線に沿って、転置しながらロード
        const a = r + off * 16;
        const begin = a & ~7;
        let addr = begin + ((e + (a & 8)) & 15);
        const vtBase = vt & ~7;
        let vtOff = e >> 1;
        for (let i = 0; i < 8; i++) {
          this.byteSet(vtBase + vtOff, i * 2, this.dread8(addr));
          addr++;
          if (addr === begin + 16) addr = begin;
          this.byteSet(vtBase + vtOff, i * 2 + 1, this.dread8(addr));
          addr++;
          if (addr === begin + 16) addr = begin;
          vtOff = (vtOff + 1) & 7;
        }
        return;
      }
    }
  }

  /**
   * Vector stores, the counterparts. STV and LTV, storing and loading a
   * register group along its diagonals, transpose an 8x8 matrix: the DCT in
   * JPEG and MPEG decoders needs that between its two passes.
   *
   * ベクトルのストアで、ロードと対になる。STV と LTV で、レジスタ群の対角線に
   * 沿ってストアやロードをすると、8x8 の行列を転置できる。JPEG や MPEG の
   * デコーダの DCT は 2 回に分けて計算し、その間でこの転置を必要とする。
   */
  swc2(op: number, r: number): void {
    const vt = (op >>> 16) & 31;
    const type = (op >>> 11) & 31;
    const e = (op >>> 7) & 15;
    const off = (op << 25) >> 25;
    switch (type) {
      case 0x00: this.dwrite8(r + off, this.byteGet(vt, e)); return; // SBV
      case 0x01: { // SSV
        const a = r + off * 2;
        for (let i = e, k = 0; i < e + 2; i++, k++) this.dwrite8(a + k, this.byteGet(vt, i & 15));
        return;
      }
      case 0x02: { // SLV
        const a = r + off * 4;
        for (let i = e, k = 0; i < e + 4; i++, k++) this.dwrite8(a + k, this.byteGet(vt, i & 15));
        return;
      }
      case 0x03: { // SDV
        const a = r + off * 8;
        for (let i = e, k = 0; i < e + 8; i++, k++) this.dwrite8(a + k, this.byteGet(vt, i & 15));
        return;
      }
      case 0x04: { // SQV
        const a = r + off * 16;
        const end = e + (16 - (a & 15));
        for (let i = e, k = 0; i < end; i++, k++) this.dwrite8(a + k, this.byteGet(vt, i & 15));
        return;
      }
      case 0x05: { // SRV
        const a = r + off * 16;
        const end = e + (a & 15);
        const basePos = 16 - (a & 15);
        const aligned = a & ~15;
        for (let i = e, k = 0; i < end; i++, k++) this.dwrite8(aligned + k, this.byteGet(vt, (i + basePos) & 15));
        return;
      }
      case 0x06: { // SPV
        const a = r + off * 8;
        let addr = a;
        for (let i = e; i < e + 8; i++, addr++) {
          if ((i & 15) < 8) this.dwrite8(addr, this.byteGet(vt, ((i & 7) << 1)));
          else this.dwrite8(addr, this.lane(vt, i & 7) >>> 7);
        }
        return;
      }
      case 0x07: { // SUV
        const a = r + off * 8;
        let addr = a;
        for (let i = e; i < e + 8; i++, addr++) {
          if ((i & 15) < 8) this.dwrite8(addr, this.lane(vt, i & 7) >>> 7);
          else this.dwrite8(addr, this.byteGet(vt, ((i & 7) << 1)));
        }
        return;
      }
      case 0x08: { // SHV
        const a = r + off * 16;
        const index = a & 7;
        const aligned = a & ~7;
        for (let n = 0; n < 8; n++) {
          const byte = e + n * 2;
          const value = ((this.byteGet(vt, byte & 15) << 1) | (this.byteGet(vt, (byte + 1) & 15) >>> 7)) & 0xff;
          this.dwrite8(aligned + ((index + n * 2) & 15), value);
        }
        return;
      }
      case 0x09: { // SFV: fourth-byte scatter, element-pattern dependent
                   // SFV: 4 バイトごとに 1 バイト書く。元のレーンの並びは element で変わる
        const a = r + off * 16;
        const basePos = a & 7;
        const aligned = a & ~7;
        const put = (o: number, lane: number): void =>
          this.dwrite8(aligned + ((basePos + o) & 15), (this.lane(vt, lane) >>> 7) & 0xff);
        const patterns: Record<number, number[]> = {
          0: [0, 1, 2, 3], 15: [0, 1, 2, 3],
          1: [6, 7, 4, 5],
          4: [1, 2, 3, 0],
          5: [7, 4, 5, 6],
          8: [4, 5, 6, 7],
          11: [3, 0, 1, 2],
          12: [5, 6, 7, 4],
        };
        const p = patterns[e];
        if (p) for (let o = 0; o < 4; o++) put(o * 4, p[o]);
        else for (let o = 0; o < 4; o++) this.dwrite8(aligned + ((basePos + o * 4) & 15), 0);
        return;
      }
      case 0x0a: { // SWV
        const a = r + off * 16;
        let basePos = a & 7;
        const aligned = a & ~7;
        for (let i = e; i < e + 16; i++, basePos++) {
          this.dwrite8(aligned + (basePos & 15), this.byteGet(vt, i & 15));
        }
        return;
      }
      case 0x0b: { // STV: transposed store from a register group / STV: レジスタ群から転置しながらストア
        const a = r + off * 16;
        const start = vt & ~7;
        let element = 16 - (e & ~1);
        let basePos = (a & 7) - (e & ~1);
        const aligned = a & ~7;
        for (let reg = start; reg < start + 8; reg++) {
          this.dwrite8(aligned + (basePos++ & 15), this.byteGet(reg, element++ & 15));
          this.dwrite8(aligned + (basePos++ & 15), this.byteGet(reg, element++ & 15));
        }
        return;
      }
    }
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    for (let i = 0; i < 32; i++) w.u32(this.r[i] >>> 0);
    w.u32(this.pc);
    w.u32(this.nextPc);
    w.bool(this.breakPending);
    w.bool(this.halted);
    w.bool(this.broke);
    w.bool(this.sstep);
    w.bool(this.intrOnBreak);
    w.u8(this.signals);
    w.u8(this.semaphore);
    w.u32(this.memAddr);
    w.u32(this.dramAddr);
    for (let i = 0; i < 256; i++) w.u16(this.vpr[i]);
    for (let i = 0; i < 8; i++) {
      w.u16(this.accHi[i]);
      w.u16(this.accMd[i]);
      w.u16(this.accLo[i]);
    }
    w.u8(this.vcoLo);
    w.u8(this.vcoHi);
    w.u8(this.vccLo);
    w.u8(this.vccHi);
    w.u8(this.vce);
    w.u16(this.divIn);
    w.u16(this.divOut);
    w.u8(this.divDp);
  }

  loadState(r: StateReader): void {
    for (let i = 0; i < 32; i++) this.r[i] = r.u32() | 0;
    this.pc = r.u32();
    this.nextPc = r.u32();
    this.breakPending = r.bool();
    this.halted = r.bool();
    this.broke = r.bool();
    this.sstep = r.bool();
    this.intrOnBreak = r.bool();
    this.signals = r.u8();
    this.semaphore = r.u8();
    this.memAddr = r.u32();
    this.dramAddr = r.u32();
    for (let i = 0; i < 256; i++) this.vpr[i] = r.u16();
    for (let i = 0; i < 8; i++) {
      this.accHi[i] = r.u16();
      this.accMd[i] = r.u16();
      this.accLo[i] = r.u16();
    }
    this.vcoLo = r.u8();
    this.vcoHi = r.u8();
    this.vccLo = r.u8();
    this.vccHi = r.u8();
    this.vce = r.u8();
    this.divIn = r.u16();
    this.divOut = r.u16();
    this.divDp = r.u8();
    this.imemDirty = true;
  }
}
