/**
 * The CPU core of the 2A03: a MOS 6502, made by Ricoh under license, with the
 * circuitry for BCD (decimal arithmetic) disconnected.
 *
 * == How cycle accuracy works here ==
 *
 * A real 6502 accesses the bus on every single cycle. It never idles: when it
 * has nothing useful to do, it does a read whose result is ignored (a "dummy"
 * read), or occasionally a dummy write. We make use of that. Every call to
 * read() or write() below costs one CPU cycle, and the Bus advances the rest of
 * the machine (3 PPU dots, 1 APU cycle) inside each access. If the sequence of
 * bus accesses is right, the timing is right as well, including the odd cases
 * that test ROMs look for:
 *
 * - indexed reads that cross a page first do a dummy read at the address
 *   without the carry (LDA $80FF,X reads $8004 before $8104);
 * - indexed writes and read-modify-writes always do that dummy read, whether
 *   they cross a page or not;
 * - read-modify-write (RMW) instructions write the unmodified value back before
 *   the new one (INC $2000 writes the old byte to the PPU first);
 * - implied-mode instructions, which have no operand, spend their second cycle
 *   reading the next opcode byte and throw it away.
 *
 * == Interrupts ==
 *
 * At the end of each instruction the 6502 polls internal signals to decide
 * whether to service an interrupt, but the signals it looks at are one cycle
 * old. We model that with a short pipeline. The Bus calls pollInterrupts() at
 * the end of every cycle, and the check at the end of an instruction uses the
 * value computed one cycle before the instruction's final cycle (`pollPrev`).
 * This reproduces several documented behaviors, and only the branches need a
 * special case:
 *
 * - CLI/SEI/PLP change the I flag after the poll point, so their effect on IRQs
 *   is delayed by one instruction;
 * - RTI restores P two cycles before it finishes, so its effect isn't delayed;
 * - a taken branch ignores an IRQ that asserts during its final cycle (blargg's
 *   5-branch_delays_irq);
 * - NMIs are recognized at the same point, and are edge-triggered.
 *
 * BRK and hardware interrupts share the same 7-cycle sequence, which is how an
 * NMI can "hijack" a BRK. If the NMI edge comes before the vector fetch, the
 * sequence reads $FFFA instead of $FFFE, although P has already been pushed
 * with the B flag of a BRK. The test 2-nmi_and_brk checks this.
 *
 * References: https://www.nesdev.org/wiki/CPU_interrupts, the "64doc"
 * cycle-by-cycle guide, and Visual6502 traces.
 *
 * 2A03 の CPU コア。リコーがライセンスを受けて作った MOS 6502 で、BCD（10 進
 * 演算）の回路が切り離されている。
 *
 * == サイクル単位の正確さを実現するしくみ ==
 *
 * 実物の 6502 は、毎サイクル必ずバスにアクセスする。休むサイクルはなく、する
 * ことがないときは、結果を使わない読み込み（ダミーリード）か、まれに無意味な
 * 書き込み（ダミーライト）をする。ここではその性質を利用する。下の read()と
 * write()は、1 回呼ぶごとに CPU の 1 サイクルを使い、Bus は 1 回のアクセスの中
 * で、ほかの部分（PPU の 3 ドット、APU の 1 サイクル）を進める。バスアクセスの
 * 順序が正しければ、タイミングも正しくなる。テスト ROM が調べる次のような変
 * わった動作も、これで再現できる。
 *
 * - インデックス付きの読み込みがページをまたぐと、先に、桁上がりを反映してい
 *   ないアドレスからダミーリードをする（LDA $80FF,X は、$8104 の前に $8004 を
 *   読む）
 * - インデックス付きの書き込みとリードモディファイライトは、ページをまたがなく
 *   ても、必ずこのダミーリードをする
 * - リードモディファイライト（RMW）命令は、新しい値の前に、元の値をそのまま書き
 *   戻す（INC $2000 は、まず古い値を PPU に書く）
 * - オペランドのない implied モードの命令は、2 サイクル目に次のオペコードの
 *   バイトを読んで捨てる
 *
 * == 割り込み ==
 *
 * 6502 は、命令の終わりに内部の信号をポーリングして、割り込みを処理するかどうか
 * を決める。ただし、見ているのは 1 サイクル前の信号。ここでは、これを短い
 * パイプラインで表す。Bus は毎サイクルの終わりに pollInterrupts()を呼び、命令の
 * 終わりの判定には、その命令の最後のサイクルより 1 サイクル前に計算した値
 * （`pollPrev`）を使う。これで、資料に書かれている次の動作が再現される。特別
 * 扱いが必要なのは分岐命令だけ。
 *
 * - CLI/SEI/PLP が I フラグを変えるのはポーリングの後なので、IRQ への影響は 1
 *   命令遅れる
 * - RTI は、終わる 2 サイクル前に P を元に戻すので、遅れない
 * - 成立した分岐は、最後のサイクルでアサートされた IRQ を無視する（blargg の
 *   5-branch_delays_irq）
 * - NMI も同じ時点で認識される。こちらはエッジで検出する
 *
 * BRK とハードウェア割り込みは、同じ 7 サイクルの手順を使う。そのため、NMI が
 * BRK を「乗っ取る」（hijack）ことがある。ベクタを読む前に NMI のエッジが来る
 * と、$FFFE ではなく $FFFA を読む。このとき、BRK の B フラグが付いた P は、
 * すでにスタックに積まれている。テスト 2-nmi_and_brk がこれを確かめる。
 *
 * 参考: https://www.nesdev.org/wiki/CPU_interrupts、1 サイクルごとの動作を解説
 * した「64doc」、Visual6502 のトレース。
 */

import type { Bus } from "../bus";
import type { StateReader, StateWriter, Serializable } from "../../shared/serialize";

const NMI_VECTOR = 0xfffa;
const RESET_VECTOR = 0xfffc;
const IRQ_VECTOR = 0xfffe;

export class Cpu implements Serializable {
  // ---- architectural registers / プログラムから見えるレジスタ ---
  // Accumulator and two index registers, 8 bits each: all the CPU has. Page
  // zero (addresses $00-$FF) has short, fast instructions and serves as extra
  // registers.
  // アキュムレータと 2 つのインデックスレジスタ。どれも 8 ビットで、CPU にある
  // のはこれだけ。ゼロページ（アドレス $00〜$FF）は短くて速い命令で読み書き
  // できるので、追加のレジスタのように使われる。
  a = 0;
  x = 0;
  y = 0;
  /** Stack pointer (low byte; the stack lives at $0100-$01FF).
   *  スタックポインタ（下位バイト。スタックは $0100〜$01FF にある）。 */
  sp = 0;
  pc = 0;

  // The flags are kept separately, as 0 or 1, and only combined into P for
  // pushes and pulls.
  // フラグは 0 か 1 で別々に持ち、スタックに積むときと戻すときだけ P に
  // まとめる。
  fC = 0;
  fZ = 0;
  fI = 0;
  /** Decimal flag: it can be set and pushed, but the 2A03's ADC and SBC ignore
   *  it.
   *  10 進フラグ: 値を変えたり、スタックに積んだりはできるが、2A03 の ADC と
   *  SBC はこれを無視する。 */
  fD = 0;
  fV = 0;
  fN = 0;

  // ---- interrupt pipeline / 割り込みのパイプライン ---
  /** NMI is edge-triggered: latched here until serviced.
   *  NMI はエッジで検出する。処理されるまで、ここにラッチしておく。 */
  private nmiPending = false;
  private prevNmiLine = false;
  /** Poll results at the end of the latest cycle and of the one before it. NMI
   *  and IRQ are kept apart because an NMI takes precedence and has its own
   *  vector.
   *  最新のサイクルの終わりと、その 1 つ前のサイクルの終わりのポーリング結果。
   *  NMI は優先され、ベクタも別なので、IRQ とは分けてある。 */
  private pollNowNmi = false;
  private pollNowIrq = false;
  private pollPrevNmi = false;
  private pollPrevIrq = false;
  /** Set by BRK so the post-instruction poll is skipped (the sequence
   *  itself never polls; NMIs wait for the handler's first instruction).
   *  BRK がセットし、その命令の後のポーリングを飛ばす（割り込みの手順は
   *  ポーリングをしない。NMI は、ハンドラの最初の命令まで待つ）。 */
  private suppressPoll = false;

  /** A JAM/KIL opcode stops the CPU until a reset.
   *  JAM/KIL 命令を実行すると、CPU はリセットされるまで止まる。 */
  jammed = false;

  constructor(private bus: Bus) {}

  // ==========================================================================
  // Bus access. All timing comes from here: every call takes 1 cycle.
  // バスアクセス。タイミングはすべてここで決まる（1 回の呼び出しが 1
  // サイクル）。
  // ==========================================================================

  private read(addr: number): number {
    return this.bus.read(addr);
  }

  private write(addr: number, value: number): void {
    this.bus.write(addr, value);
  }

  /** Read the byte at PC and advance it. / PC が指すバイトを読み、PC を進める。 */
  private fetch(): number {
    const v = this.bus.read(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return v;
  }

  /**
   * Called by the Bus at the end of every CPU cycle (including DMA stalls) with
   * the current level of the NMI and IRQ lines.
   *
   * CPU の毎サイクルの終わりに（DMA で待たされている間も）、NMI 線と IRQ 線の今
   * のレベルを渡して Bus が呼ぶ。
   */
  pollInterrupts(nmiLine: boolean, irqLine: boolean): void {
    if (nmiLine && !this.prevNmiLine) this.nmiPending = true;
    this.prevNmiLine = nmiLine;
    this.pollPrevNmi = this.pollNowNmi;
    this.pollPrevIrq = this.pollNowIrq;
    this.pollNowNmi = this.nmiPending;
    this.pollNowIrq = irqLine && this.fI === 0;
  }

  // ==========================================================================
  // Running instructions
  // 命令の実行
  // ==========================================================================

  /** Execute one instruction (or interrupt sequence).
   *  1 命令（または割り込みの手順）を実行する。 */
  step(): void {
    if (this.jammed) {
      // Stopped by a JAM: the rest of the machine keeps running, the CPU stays
      // where it is.
      // JAM で停止中: ほかの部分は動かし続け、CPU はその場にとどまる。
      this.read(this.pc);
      return;
    }

    const opcode = this.fetch();
    this.execute(opcode);

    if (this.suppressPoll) {
      this.suppressPoll = false;
      return;
    }
    // The poll: uses the signal state as of the end of this instruction's
    // second-to-last cycle (see header comment).
    // ポーリング: この命令の最後から 2 番目のサイクルが終わった時点の信号を使う
    // （ファイル冒頭の説明を参照）。
    if (this.pollPrevNmi || this.pollPrevIrq) {
      this.interruptSequence();
    }
  }

  /**
   * The 7-cycle entry that NMI and IRQ share. The vector is chosen late, after
   * the pushes, so an NMI edge that arrives during the first ~4 cycles hijacks
   * what started as an IRQ.
   *
   * NMI と IRQ に共通の、7 サイクルの開始手順。ベクタを選ぶのは、スタックに積み
   * 終わった後。そのため、最初の約 4 サイクルの間に NMI のエッジが来ると、IRQ
   * として始まった手順が NMI に乗っ取られる。
   */
  private interruptSequence(): void {
    this.read(this.pc); // dummy opcode fetch / オペコードのダミーリード
    this.read(this.pc); // dummy operand fetch / オペランドのダミーリード
    this.push(this.pc >> 8);
    this.push(this.pc & 0xff);
    this.push(this.composeP(0)); // B clear: hardware interrupt / B は 0: ハードウェア割り込み
    // Hijack check: the vector is chosen from the NMI state of one cycle ago
    // (the internal signal lags behind the edge). An edge in the last cycle
    // before the vector fetch therefore comes too late and waits for the
    // handler's first instruction. blargg's 3-nmi_and_irq measures this window.
    // 乗っ取りの判定: ベクタは、1 サイクル前の NMI の状態で選ぶ（内部の信号は
    // エッジより遅れる）。そのため、ベクタを読む直前のサイクルに来たエッジは間
    // に合わず、ハンドラの最初の命令まで待つ。blargg の 3-nmi_and_irq が、この
    // 期間を測る。
    const useNmi = this.pollPrevNmi;
    if (useNmi) this.nmiPending = false;
    this.fI = 1;
    const vector = useNmi ? NMI_VECTOR : IRQ_VECTOR;
    const lo = this.read(vector);
    const hi = this.read(vector + 1);
    this.pc = (hi << 8) | lo;
    // No extra work for polling is needed at the end: from the push of P
    // onward, the sequence's own cycles went through pollInterrupts() with I=1.
    // 最後にポーリングのための処理は要らない。P を積んだ後のサイクルは、I=1 の
    // 状態で pollInterrupts()を通っている。
  }

  /**
   * RESET: internally the same sequence as an interrupt, but with the stack
   * writes turned into reads. SP is still decremented 3 times, which takes it
   * from $00 at power-on to $FD. The sequence takes 7 cycles, and that is why
   * the first line of nestest's trace says CYC:7.
   *
   * RESET: 内部では割り込みと同じ手順だが、スタックへの書き込みが読み込みに
   * 変わる。それでも SP は 3 回減るので、電源投入時の $00 から $FD になる。手順
   * には 7 サイクルかかる。nestest のトレースの最初の行が CYC:7 なのは、この
   * ため。
   */
  reset(): void {
    this.jammed = false;
    this.read(this.pc);
    this.read(this.pc);
    this.read(0x100 | this.sp);
    this.sp = (this.sp - 1) & 0xff;
    this.read(0x100 | this.sp);
    this.sp = (this.sp - 1) & 0xff;
    this.read(0x100 | this.sp);
    this.sp = (this.sp - 1) & 0xff;
    this.fI = 1;
    const lo = this.read(RESET_VECTOR);
    const hi = this.read(RESET_VECTOR + 1);
    this.pc = (hi << 8) | lo;
    this.nmiPending = false;
    this.pollNowNmi = this.pollNowIrq = false;
    this.pollPrevNmi = this.pollPrevIrq = false;
  }

  // ==========================================================================
  // Flags
  // フラグ
  // ==========================================================================

  /** Set Z and N from a result; nearly every instruction does this.
   *  結果から Z と N を決める。ほとんどの命令がこれを使う。 */
  private setZN(v: number): number {
    this.fZ = v === 0 ? 1 : 0;
    this.fN = (v >> 7) & 1;
    return v;
  }

  /** Compose P for a push. B (bit 4) only exists on the pushed copy:
   *  1 for BRK/PHP, 0 for NMI/IRQ. Bit 5 always reads 1.
   *  スタックに積む P を組み立てる。B（ビット 4）は、積まれた値の中にしか存在
   *  しない。BRK/PHP なら 1、NMI/IRQ なら 0。ビット 5 は常に 1。 */
  composeP(b: number): number {
    return (
      this.fC |
      (this.fZ << 1) |
      (this.fI << 2) |
      (this.fD << 3) |
      (b << 4) |
      0x20 |
      (this.fV << 6) |
      (this.fN << 7)
    );
  }

  private applyP(v: number): void {
    this.fC = v & 1;
    this.fZ = (v >> 1) & 1;
    this.fI = (v >> 2) & 1;
    this.fD = (v >> 3) & 1;
    this.fV = (v >> 6) & 1;
    this.fN = (v >> 7) & 1;
  }

  // ==========================================================================
  // Addressing modes. Each one returns an effective address, and the bus reads
  // it does on the way take as many cycles as on the real CPU.
  // アドレッシングモード。どれも実効アドレスを返す。途中のバスの読み込みに、
  // 実機と同じサイクル数がかかる。
  // ==========================================================================

  /** Immediate: the operand's address is the current PC.
   *  即値: オペランドのアドレスは、今の PC そのもの。 */
  private imm(): number {
    const addr = this.pc;
    this.pc = (this.pc + 1) & 0xffff;
    return addr;
  }

  // Zero page: a one-byte address.
  // ゼロページ: 1 バイトのアドレス。
  private zp(): number {
    return this.fetch();
  }

  /** zp,X / zp,Y: a dummy read at the address without the index while the adder
   *  works. The result wraps around within page zero ($FF+1 → $00).
   *  zp,X / zp,Y: 加算器が計算している間に、インデックスを足す前のアドレスから
   *  ダミーリードをする。結果はゼロページの中で折り返す（$FF+1 → $00）。 */
  private zpIndexed(reg: number): number {
    const base = this.fetch();
    this.read(base);
    return (base + reg) & 0xff;
  }

  // Absolute: a two-byte address, low byte first.
  // 絶対アドレス: 2 バイトのアドレスで、下位バイトが先。
  private abs(): number {
    const lo = this.fetch();
    return (this.fetch() << 8) | lo;
  }

  /**
   * abs,X / abs,Y. The 6502 first adds the index to the low byte and already
   * reads from the resulting address, which may be wrong. Reads take an extra
   * cycle to correct it only if they really crossed a page. Writes and RMWs
   * always take it. (The dummy read can have side effects; cpu_dummy_reads
   * checks both cases.)
   *
   * abs,X / abs,Y。6502 は、まず下位バイトだけにインデックスを足し、間違って
   * いるかもしれないそのアドレスから先に読んでしまう。読み込み命令で修正の
   * サイクルが増えるのは、実際にページをまたいだときだけ。書き込みと RMW では
   * 必ず増える。（ダミーリードには副作用があり得る。cpu_dummy_reads は両方の
   * 場合を調べる。）
   */
  private absIndexed(reg: number, alwaysFix: boolean): number {
    const lo = this.fetch();
    const base = (this.fetch() << 8) | lo;
    const ea = (base + reg) & 0xffff;
    if (alwaysFix || (ea & 0xff00) !== (base & 0xff00)) {
      this.read((base & 0xff00) | (ea & 0xff));
    }
    return ea;
  }

  /** (zp,X): a dummy read at the pointer, then the index is added, then both
   *  bytes of the address are read. All of this stays within page zero and
   *  wraps around there.
   *  (zp,X): ポインタの位置からダミーリードをし、インデックスを足してから、
   *  アドレスの 2 バイトを読む。すべてゼロページの中で行われ、端では折り返す。 */
  private izx(): number {
    let p = this.fetch();
    this.read(p);
    p = (p + this.x) & 0xff;
    const lo = this.read(p);
    const hi = this.read((p + 1) & 0xff);
    return (hi << 8) | lo;
  }

  /** (zp),Y: pointer fetch (page-zero wrapped), then indexed like abs,Y.
   *  (zp),Y: アドレスの 2 バイトを読み（ゼロページの中で折り返す）、あとは
   *  abs,Y と同じようにインデックスを足す。 */
  private izy(alwaysFix: boolean): number {
    const p = this.fetch();
    const lo = this.read(p);
    const hi = this.read((p + 1) & 0xff);
    const base = (hi << 8) | lo;
    const ea = (base + this.y) & 0xffff;
    if (alwaysFix || (ea & 0xff00) !== (base & 0xff00)) {
      this.read((base & 0xff00) | (ea & 0xff));
    }
    return ea;
  }

  // ==========================================================================
  // Basic operations
  // 基本の演算
  // ==========================================================================

  private push(v: number): void {
    this.write(0x100 | this.sp, v);
    this.sp = (this.sp - 1) & 0xff;
  }

  private pull(): number {
    this.sp = (this.sp + 1) & 0xff;
    return this.read(0x100 | this.sp);
  }

  private adc(v: number): void {
    // The 2A03 has no decimal mode; fD is only stored.
    // 2A03 に 10 進モードはない。fD は値を持っているだけ。
    const sum = this.a + v + this.fC;
    this.fC = sum > 0xff ? 1 : 0;
    // Overflow: both operands same sign, result different sign.
    // オーバーフロー: 2 つのオペランドの符号が同じで、結果の符号だけが違う。
    this.fV = (~(this.a ^ v) & (this.a ^ sum) & 0x80) !== 0 ? 1 : 0;
    this.a = this.setZN(sum & 0xff);
  }

  private sbc(v: number): void {
    this.adc(v ^ 0xff); // A - M - !C  ==  A + ~M + C
  }

  // A subtraction that only sets flags. Carry set means reg >= v.
  // フラグだけを変える引き算。キャリーが立てば、reg >= v。
  private compare(reg: number, v: number): void {
    this.fC = reg >= v ? 1 : 0;
    this.setZN((reg - v) & 0xff);
  }

  // Z: do A and memory have a bit in common? V and N are bits 6 and 7 of
  // memory, so status registers like $2002 can be tested without disturbing A.
  // Z は、A とメモリの値に共通のビットがあるかどうか。V と N には、メモリの値の
  // ビット 6 と 7 がそのまま入る。そのため、$2002 のようなステータスレジスタ
  // を、A を壊さずに調べられる。
  private bit(v: number): void {
    this.fZ = (this.a & v) === 0 ? 1 : 0;
    this.fV = (v >> 6) & 1;
    this.fN = (v >> 7) & 1;
  }

  // Shift/rotate value transforms (used for both A and memory forms).
  // シフトとローテートの計算（A とメモリの両方で使う）。
  private asl(v: number): number {
    this.fC = (v >> 7) & 1;
    return this.setZN((v << 1) & 0xff);
  }

  private lsr(v: number): number {
    this.fC = v & 1;
    return this.setZN(v >> 1);
  }

  private rol(v: number): number {
    const c = this.fC;
    this.fC = (v >> 7) & 1;
    return this.setZN(((v << 1) | c) & 0xff);
  }

  private ror(v: number): number {
    const c = this.fC;
    this.fC = v & 1;
    return this.setZN((v >> 1) | (c << 7));
  }

  /**
   * Conditional branch: 2 cycles if not taken, 3 if taken, 4 if taken across a
   * page. (The read, dummy write and write of the RMW instructions are written
   * out in each of the *M methods below, without closures, because they run so
   * often.)
   *
   * 条件分岐: 成立しなければ 2 サイクル、成立すれば 3 サイクル、成立してページ
   * をまたぐと 4 サイクル。（RMW 命令の「読み込み、ダミーライト、書き込み」は、
   * よく実行されるので、クロージャを使わず、下の *M の各メソッドに直接書いて
   * ある。）
   */
  private branch(taken: boolean): void {
    const off = this.fetch();
    if (!taken) return;
    const target = (this.pc + ((off << 24) >> 24)) & 0xffff;
    const crossed = (target & 0xff00) !== (this.pc & 0xff00);

    if (!crossed) {
      // Branches have an odd behavior here (blargg's 5-branch_delays_irq): a
      // taken branch that stays in its page doesn't poll for interrupts in its
      // final cycle. In this model, an interrupt that was first seen at the end
      // of cycle 2 is taken out of the poll pipeline here, between cycle 2 and
      // the final cycle, so the next instruction runs first. (An NMI isn't
      // lost: its edge latch stays set, and the next cycle's poll puts it back
      // into the pipeline.)
      // 分岐命令の変わった動作（blargg の 5-branch_delays_irq）: 成立しても
      // ページをまたがない分岐は、最後のサイクルで割り込みをポーリングしない。
      // このコアでは、サイクル 2 の終わりに初めて検出された割り込みを、ここ、
      // つまりサイクル 2 と最後のサイクルの間で、パイプラインから取り除く。
      // そのため、次の命令が先に実行される。（NMI は失われない。エッジのラッチ
      // は立ったままなので、次のサイクルのポーリングで、またパイプラインに
      // 入る。）
      if (this.pollNowIrq && !this.pollPrevIrq) this.pollNowIrq = false;
      if (this.pollNowNmi && !this.pollPrevNmi) this.pollNowNmi = false;
    }

    // Cycle 3: dummy read at the not-yet-redirected PC while the adder
    // computes the new low byte.
    // サイクル 3: 加算器が新しい下位バイトを計算している間、まだ変わっていない
    // PC からダミーリードをする。
    this.read(this.pc);
    if (crossed) {
      // Cycle 4 (page cross only): a read at the half-corrected address.
      // Branches that cross a page poll normally.
      // サイクル 4（ページをまたぐときだけ）: 半分だけ修正したアドレスから
      // 読む。ページをまたぐ分岐は、普通にポーリングする。
      this.read((this.pc & 0xff00) | (target & 0xff));
    }
    this.pc = target;
  }

  // ---- unofficial-opcode helpers / 非公式命令の補助関数 ---

  /**
   * The SHA/SHX/SHY/TAS family stores the register ANDed with the high byte of
   * the address plus one. When the index crosses a page, that value also
   * replaces the high byte of the address. These instructions are unstable on
   * real chips; we implement the behavior that is documented as the most common
   * one.
   *
   * The AND isn't deliberate: both values drive the same internal bus in the
   * same cycle, and a 0 wins over a 1. If a DMA halts the CPU on the read right
   * before the store, the high byte has left that bus by the time the store
   * happens, and the register is stored unmasked.
   *
   * SHA/SHX/SHY/TAS の仲間は、レジスタと「アドレスの上位バイト + 1」の AND を
   * 書き込む。インデックスの加算でページをまたぐと、アドレスの上位バイトもその
   * 値に置き換わる。実物のチップでは動作が安定しない。ここでは、資料で最も一般
   * 的とされる動作を実装している。
   *
   * この AND は、意図して作られたものではない。2 つの値が同じサイクルに同じ内部
   * バスに出て、0 が 1 に勝つために起きる。書き込み直前の読み込みで DMA が CPU
   * を止めると、書き込むときには上位バイトがもうバスから消えているので、
   * レジスタの値がそのまま書き込まれる。
   */
  private shStore(regs: number, base: number, ea: number): void {
    const hiPlus1 = ((base >> 8) + 1) & 0xff;
    const v = regs & hiPlus1;
    let addr = ea;
    if ((base & 0xff00) !== (ea & 0xff00)) {
      addr = (v << 8) | (ea & 0xff);
    }
    this.write(addr, this.bus.lastReadStalled ? regs : v);
  }

  /** abs,Y addressing for the SH* instructions, which also need the base
   *  address before indexing.
   *  SH* 命令用の abs,Y アドレッシング。インデックスを足す前のアドレスも必要に
   *  なる。 */
  private shAbsY(regs: number): void {
    const lo = this.fetch();
    const base = (this.fetch() << 8) | lo;
    const ea = (base + this.y) & 0xffff;
    this.read((base & 0xff00) | (ea & 0xff));
    this.shStore(regs, base, ea);
  }

  // ==========================================================================
  // The opcode switch: one case per opcode, grouped by operation. The helpers
  // above take care of each one's bus accesses.
  // オペコードの振り分け。オペコードごとに 1 つの case があり、演算の種類ごとに
  // 並べてある。バスアクセスは、上の補助関数が受け持つ。
  // ==========================================================================

  // Convenience wrappers keep cases one-liners.
  // case を 1 行で書くための補助関数。
  private ldA(addr: number): void {
    this.a = this.setZN(this.read(addr));
  }
  private ldX(addr: number): void {
    this.x = this.setZN(this.read(addr));
  }
  private ldY(addr: number): void {
    this.y = this.setZN(this.read(addr));
  }
  private oraM(addr: number): void {
    this.a = this.setZN(this.a | this.read(addr));
  }
  private andM(addr: number): void {
    this.a = this.setZN(this.a & this.read(addr));
  }
  private eorM(addr: number): void {
    this.a = this.setZN(this.a ^ this.read(addr));
  }
  private adcM(addr: number): void {
    this.adc(this.read(addr));
  }
  private sbcM(addr: number): void {
    this.sbc(this.read(addr));
  }
  private cmpM(addr: number): void {
    this.compare(this.a, this.read(addr));
  }

  /**
   * Read-modify-write: read, write the old value back, write the new one.
   * Hardware registers see both writes.
   *
   * リードモディファイライト: 読み、古い値を書き戻し、新しい値を書く。
   * ハードウェアのレジスタには、両方の書き込みが届く。
   */
  private aslM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    this.write(addr, this.asl(v));
  }
  private lsrM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    this.write(addr, this.lsr(v));
  }
  private rolM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    this.write(addr, this.rol(v));
  }
  private rorM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    this.write(addr, this.ror(v));
  }
  private incM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    this.write(addr, this.setZN((v + 1) & 0xff));
  }
  private decM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    this.write(addr, this.setZN((v - 1) & 0xff));
  }

  // Unofficial RMW+ALU combos (write-class addressing).
  // The 6502 decodes opcodes with a grid of logic gates. Opcodes that nobody
  // assigned still activate some gates, often those of two instructions at
  // once: SLO is ASL followed by ORA. A few games and many test ROMs rely on
  // them.
  // 非公式の、RMW と ALU の演算を組み合わせた命令（アドレッシングは書き込み命令
  // と同じ）。6502 は、格子状に並んだ論理ゲートでオペコードを解読する。割り当て
  // のないオペコードでも、いくつかのゲートは動く。2 つの命令のゲートが同時に
  // 動くことも多く、例えば SLO は、ASL の後に ORA をする。一部のゲームと多くの
  // テスト ROM が、これらの命令を使っている。
  private sloM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    const r = this.asl(v);
    this.write(addr, r);
    this.a = this.setZN(this.a | r);
  }
  private rlaM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    const r = this.rol(v);
    this.write(addr, r);
    this.a = this.setZN(this.a & r);
  }
  private sreM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    const r = this.lsr(v);
    this.write(addr, r);
    this.a = this.setZN(this.a ^ r);
  }
  private rraM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    const r = this.ror(v);
    this.write(addr, r);
    this.adc(r);
  }
  private dcpM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    const r = (v - 1) & 0xff;
    this.write(addr, r);
    this.compare(this.a, r);
  }
  private iscM(addr: number): void {
    const v = this.read(addr);
    this.write(addr, v);
    const r = (v + 1) & 0xff;
    this.write(addr, r);
    this.sbc(r);
  }
  private laxM(addr: number): void {
    this.a = this.x = this.setZN(this.read(addr));
  }
  /** NOP with an operand: performs the read, discards it.
   *  オペランドのある NOP: 読み込みはするが、値は捨てる。 */
  private nopRead(addr: number): void {
    this.read(addr);
  }

  private execute(op: number): void {
    switch (op) {
      // ---- BRK, interrupts, jumps / BRK、割り込み、ジャンプ -------------
      case 0x00: {
        // BRK: 7 cycles. Pushes PC+2 (the padding byte is fetched and
        // skipped) and P with B set; vulnerable to NMI hijacking until
        // the vector fetch.
        // BRK: 7 サイクル。PC+2（間の 1 バイトは読み飛ばす）と、B を立てた P を
        // スタックに積む。ベクタを読むまでは、NMI に乗っ取られることがある。
        this.fetch(); // padding byte / 読み飛ばすバイト
        this.push(this.pc >> 8);
        this.push(this.pc & 0xff);
        this.push(this.composeP(1));
        // The same window for hijacking as in interruptSequence(), with the
        // same delayed view of the NMI. 2-nmi_and_brk counts how many
        // alignments lead to a hijack.
        // 乗っ取りの判定は interruptSequence()と同じで、1 サイクル遅れた NMI の
        // 状態を使う。2-nmi_and_brk は、乗っ取りが起きるタイミングがいくつある
        // かを数える。
        const useNmi = this.pollPrevNmi;
        if (useNmi) this.nmiPending = false;
        this.fI = 1;
        const vector = useNmi ? NMI_VECTOR : IRQ_VECTOR;
        const lo = this.read(vector);
        const hi = this.read(vector + 1);
        this.pc = (hi << 8) | lo;
        this.suppressPoll = true; // sequences don't poll / 割り込みの手順はポーリングしない
        break;
      }
      case 0x4c: {
        // JMP abs: 3 cycles.
        // JMP abs: 3 サイクル。
        const lo = this.fetch();
        this.pc = ((this.read(this.pc) << 8) | lo) & 0xffff;
        break;
      }
      case 0x6c: {
        // JMP (ind): 5 cycles. It has a well-known bug at the end of a page:
        // the high byte of the target is fetched from the same page, so a
        // pointer at $02FF reads $02FF and $0200 instead of $0300.
        // JMP (ind): 5 サイクル。ページの端に有名なバグがある。飛び先の上位
        // バイトも同じページから読むので、ポインタが $02FF にあると、$02FF と、
        // $0300 ではなく $0200 を読む。
        const ptrLo = this.fetch();
        const ptrHi = this.fetch();
        const ptr = (ptrHi << 8) | ptrLo;
        const lo = this.read(ptr);
        const hi = this.read((ptr & 0xff00) | ((ptr + 1) & 0xff));
        this.pc = (hi << 8) | lo;
        break;
      }
      case 0x20: {
        // JSR: 6 cycles. It pushes the address of its own last byte (RTS adds
        // one). Cycle 3 is internal: it reads the stack, but the value isn't
        // used.
        // JSR: 6 サイクル。自分自身の最後のバイトのアドレスを積む（RTS が 1 を
        // 足す）。サイクル 3 は内部処理で、スタックを読むが、値は使わない。
        const lo = this.fetch();
        this.read(0x100 | this.sp);
        this.push(this.pc >> 8);
        this.push(this.pc & 0xff);
        const hi = this.read(this.pc);
        this.pc = (hi << 8) | lo;
        break;
      }
      case 0x60: {
        // RTS: 6 cycles.
        // RTS: 6 サイクル。
        this.read(this.pc);
        this.read(0x100 | this.sp);
        const lo = this.pull();
        const hi = this.pull();
        this.pc = (hi << 8) | lo;
        this.read(this.pc);
        this.pc = (this.pc + 1) & 0xffff;
        break;
      }
      case 0x40: {
        // RTI: 6 cycles. P is restored in the middle of the instruction (cycle
        // 4). That is why its change of the I flag isn't delayed, unlike with
        // CLI and PLP.
        // RTI: 6 サイクル。P は命令の途中（サイクル 4）で元に戻る。CLI や PLP
        // と違って、I フラグの変化が遅れないのはこのため。
        this.read(this.pc);
        this.read(0x100 | this.sp);
        this.applyP(this.pull());
        const lo = this.pull();
        const hi = this.pull();
        this.pc = (hi << 8) | lo;
        break;
      }

      // ---- branches (relative) / 分岐（相対） ----------------------------
      case 0x10: this.branch(this.fN === 0); break; // BPL
      case 0x30: this.branch(this.fN === 1); break; // BMI
      case 0x50: this.branch(this.fV === 0); break; // BVC
      case 0x70: this.branch(this.fV === 1); break; // BVS
      case 0x90: this.branch(this.fC === 0); break; // BCC
      case 0xb0: this.branch(this.fC === 1); break; // BCS
      case 0xd0: this.branch(this.fZ === 0); break; // BNE
      case 0xf0: this.branch(this.fZ === 1); break; // BEQ

      // ---- stack / スタック -----------------------------------------------
      case 0x48: this.read(this.pc); this.push(this.a); break; // PHA
      case 0x08: this.read(this.pc); this.push(this.composeP(1)); break; // PHP (B is set) / B は 1
      case 0x68: // PLA
        this.read(this.pc);
        this.read(0x100 | this.sp);
        this.a = this.setZN(this.pull());
        break;
      case 0x28: // PLP: the poll pipeline delays the change of the I flag
                 // I フラグの変化は、ポーリングのパイプラインで遅れる
        this.read(this.pc);
        this.read(0x100 | this.sp);
        this.applyP(this.pull());
        break;

      // ---- loads / ロード ---------------------------------------------------
      case 0xa9: this.ldA(this.imm()); break;
      case 0xa5: this.ldA(this.zp()); break;
      case 0xb5: this.ldA(this.zpIndexed(this.x)); break;
      case 0xad: this.ldA(this.abs()); break;
      case 0xbd: this.ldA(this.absIndexed(this.x, false)); break;
      case 0xb9: this.ldA(this.absIndexed(this.y, false)); break;
      case 0xa1: this.ldA(this.izx()); break;
      case 0xb1: this.ldA(this.izy(false)); break;

      case 0xa2: this.ldX(this.imm()); break;
      case 0xa6: this.ldX(this.zp()); break;
      case 0xb6: this.ldX(this.zpIndexed(this.y)); break;
      case 0xae: this.ldX(this.abs()); break;
      case 0xbe: this.ldX(this.absIndexed(this.y, false)); break;

      case 0xa0: this.ldY(this.imm()); break;
      case 0xa4: this.ldY(this.zp()); break;
      case 0xb4: this.ldY(this.zpIndexed(this.x)); break;
      case 0xac: this.ldY(this.abs()); break;
      case 0xbc: this.ldY(this.absIndexed(this.x, false)); break;

      // ---- stores / ストア --------------------------------------------------
      case 0x85: this.write(this.zp(), this.a); break;
      case 0x95: this.write(this.zpIndexed(this.x), this.a); break;
      case 0x8d: this.write(this.abs(), this.a); break;
      case 0x9d: this.write(this.absIndexed(this.x, true), this.a); break;
      case 0x99: this.write(this.absIndexed(this.y, true), this.a); break;
      case 0x81: this.write(this.izx(), this.a); break;
      case 0x91: this.write(this.izy(true), this.a); break;

      case 0x86: this.write(this.zp(), this.x); break;
      case 0x96: this.write(this.zpIndexed(this.y), this.x); break;
      case 0x8e: this.write(this.abs(), this.x); break;

      case 0x84: this.write(this.zp(), this.y); break;
      case 0x94: this.write(this.zpIndexed(this.x), this.y); break;
      case 0x8c: this.write(this.abs(), this.y); break;

      // ---- transfers (2 cycles: dummy read of next byte) / 転送（2 サイクル: 次のバイトをダミーリード） ---
      case 0xaa: this.read(this.pc); this.x = this.setZN(this.a); break; // TAX
      case 0xa8: this.read(this.pc); this.y = this.setZN(this.a); break; // TAY
      case 0x8a: this.read(this.pc); this.a = this.setZN(this.x); break; // TXA
      case 0x98: this.read(this.pc); this.a = this.setZN(this.y); break; // TYA
      case 0xba: this.read(this.pc); this.x = this.setZN(this.sp); break; // TSX
      case 0x9a: this.read(this.pc); this.sp = this.x; break; // TXS (no flags) / フラグは変わらない

      // ---- ALU: ORA/AND/EOR/ADC/SBC/CMP / 算術・論理演算 ----------------------
      case 0x09: this.oraM(this.imm()); break;
      case 0x05: this.oraM(this.zp()); break;
      case 0x15: this.oraM(this.zpIndexed(this.x)); break;
      case 0x0d: this.oraM(this.abs()); break;
      case 0x1d: this.oraM(this.absIndexed(this.x, false)); break;
      case 0x19: this.oraM(this.absIndexed(this.y, false)); break;
      case 0x01: this.oraM(this.izx()); break;
      case 0x11: this.oraM(this.izy(false)); break;

      case 0x29: this.andM(this.imm()); break;
      case 0x25: this.andM(this.zp()); break;
      case 0x35: this.andM(this.zpIndexed(this.x)); break;
      case 0x2d: this.andM(this.abs()); break;
      case 0x3d: this.andM(this.absIndexed(this.x, false)); break;
      case 0x39: this.andM(this.absIndexed(this.y, false)); break;
      case 0x21: this.andM(this.izx()); break;
      case 0x31: this.andM(this.izy(false)); break;

      case 0x49: this.eorM(this.imm()); break;
      case 0x45: this.eorM(this.zp()); break;
      case 0x55: this.eorM(this.zpIndexed(this.x)); break;
      case 0x4d: this.eorM(this.abs()); break;
      case 0x5d: this.eorM(this.absIndexed(this.x, false)); break;
      case 0x59: this.eorM(this.absIndexed(this.y, false)); break;
      case 0x41: this.eorM(this.izx()); break;
      case 0x51: this.eorM(this.izy(false)); break;

      case 0x69: this.adcM(this.imm()); break;
      case 0x65: this.adcM(this.zp()); break;
      case 0x75: this.adcM(this.zpIndexed(this.x)); break;
      case 0x6d: this.adcM(this.abs()); break;
      case 0x7d: this.adcM(this.absIndexed(this.x, false)); break;
      case 0x79: this.adcM(this.absIndexed(this.y, false)); break;
      case 0x61: this.adcM(this.izx()); break;
      case 0x71: this.adcM(this.izy(false)); break;

      case 0xe9: this.sbcM(this.imm()); break;
      case 0xeb: this.sbcM(this.imm()); break; // unofficial USBC, same as SBC / 非公式の USBC。SBC と同じ
      case 0xe5: this.sbcM(this.zp()); break;
      case 0xf5: this.sbcM(this.zpIndexed(this.x)); break;
      case 0xed: this.sbcM(this.abs()); break;
      case 0xfd: this.sbcM(this.absIndexed(this.x, false)); break;
      case 0xf9: this.sbcM(this.absIndexed(this.y, false)); break;
      case 0xe1: this.sbcM(this.izx()); break;
      case 0xf1: this.sbcM(this.izy(false)); break;

      case 0xc9: this.cmpM(this.imm()); break;
      case 0xc5: this.cmpM(this.zp()); break;
      case 0xd5: this.cmpM(this.zpIndexed(this.x)); break;
      case 0xcd: this.cmpM(this.abs()); break;
      case 0xdd: this.cmpM(this.absIndexed(this.x, false)); break;
      case 0xd9: this.cmpM(this.absIndexed(this.y, false)); break;
      case 0xc1: this.cmpM(this.izx()); break;
      case 0xd1: this.cmpM(this.izy(false)); break;

      case 0xe0: this.compare(this.x, this.read(this.imm())); break; // CPX
      case 0xe4: this.compare(this.x, this.read(this.zp())); break;
      case 0xec: this.compare(this.x, this.read(this.abs())); break;
      case 0xc0: this.compare(this.y, this.read(this.imm())); break; // CPY
      case 0xc4: this.compare(this.y, this.read(this.zp())); break;
      case 0xcc: this.compare(this.y, this.read(this.abs())); break;

      case 0x24: this.bit(this.read(this.zp())); break; // BIT
      case 0x2c: this.bit(this.read(this.abs())); break;

      // ---- shifts/rotates / シフトとローテート ---------------------------------
      case 0x0a: this.read(this.pc); this.a = this.asl(this.a); break;
      case 0x06: this.aslM(this.zp()); break;
      case 0x16: this.aslM(this.zpIndexed(this.x)); break;
      case 0x0e: this.aslM(this.abs()); break;
      case 0x1e: this.aslM(this.absIndexed(this.x, true)); break;

      case 0x4a: this.read(this.pc); this.a = this.lsr(this.a); break;
      case 0x46: this.lsrM(this.zp()); break;
      case 0x56: this.lsrM(this.zpIndexed(this.x)); break;
      case 0x4e: this.lsrM(this.abs()); break;
      case 0x5e: this.lsrM(this.absIndexed(this.x, true)); break;

      case 0x2a: this.read(this.pc); this.a = this.rol(this.a); break;
      case 0x26: this.rolM(this.zp()); break;
      case 0x36: this.rolM(this.zpIndexed(this.x)); break;
      case 0x2e: this.rolM(this.abs()); break;
      case 0x3e: this.rolM(this.absIndexed(this.x, true)); break;

      case 0x6a: this.read(this.pc); this.a = this.ror(this.a); break;
      case 0x66: this.rorM(this.zp()); break;
      case 0x76: this.rorM(this.zpIndexed(this.x)); break;
      case 0x6e: this.rorM(this.abs()); break;
      case 0x7e: this.rorM(this.absIndexed(this.x, true)); break;

      // ---- inc/dec / 1 を足す・引く ----------------------------------------------
      case 0xe6: this.incM(this.zp()); break;
      case 0xf6: this.incM(this.zpIndexed(this.x)); break;
      case 0xee: this.incM(this.abs()); break;
      case 0xfe: this.incM(this.absIndexed(this.x, true)); break;
      case 0xc6: this.decM(this.zp()); break;
      case 0xd6: this.decM(this.zpIndexed(this.x)); break;
      case 0xce: this.decM(this.abs()); break;
      case 0xde: this.decM(this.absIndexed(this.x, true)); break;

      case 0xe8: this.read(this.pc); this.x = this.setZN((this.x + 1) & 0xff); break; // INX
      case 0xc8: this.read(this.pc); this.y = this.setZN((this.y + 1) & 0xff); break; // INY
      case 0xca: this.read(this.pc); this.x = this.setZN((this.x - 1) & 0xff); break; // DEX
      case 0x88: this.read(this.pc); this.y = this.setZN((this.y - 1) & 0xff); break; // DEY

      // ---- flag ops / フラグ操作 -------------------------------------------------
      case 0x18: this.read(this.pc); this.fC = 0; break; // CLC
      case 0x38: this.read(this.pc); this.fC = 1; break; // SEC
      case 0x58: this.read(this.pc); this.fI = 0; break; // CLI (delayed via poll)
                                                         // ポーリングの分だけ遅れて効く
      case 0x78: this.read(this.pc); this.fI = 1; break; // SEI (delayed via poll)
                                                         // ポーリングの分だけ遅れて効く
      case 0xb8: this.read(this.pc); this.fV = 0; break; // CLV
      case 0xd8: this.read(this.pc); this.fD = 0; break; // CLD
      case 0xf8: this.read(this.pc); this.fD = 1; break; // SED

      // ---- NOPs, official and unofficial / NOP（公式と非公式） --------------------
      case 0xea: this.read(this.pc); break;
      case 0x1a: case 0x3a: case 0x5a: case 0x7a: case 0xda: case 0xfa:
        this.read(this.pc);
        break;
      case 0x80: case 0x82: case 0x89: case 0xc2: case 0xe2:
        this.nopRead(this.imm());
        break;
      case 0x04: case 0x44: case 0x64:
        this.nopRead(this.zp());
        break;
      case 0x14: case 0x34: case 0x54: case 0x74: case 0xd4: case 0xf4:
        this.nopRead(this.zpIndexed(this.x));
        break;
      case 0x0c:
        this.nopRead(this.abs());
        break;
      case 0x1c: case 0x3c: case 0x5c: case 0x7c: case 0xdc: case 0xfc:
        this.nopRead(this.absIndexed(this.x, false));
        break;

      // ---- unofficial: LAX/SAX / 非公式: LAX/SAX --------------------------------
      case 0xa7: this.laxM(this.zp()); break;
      case 0xb7: this.laxM(this.zpIndexed(this.y)); break;
      case 0xaf: this.laxM(this.abs()); break;
      case 0xbf: this.laxM(this.absIndexed(this.y, false)); break;
      case 0xa3: this.laxM(this.izx()); break;
      case 0xb3: this.laxM(this.izy(false)); break;

      case 0x87: this.write(this.zp(), this.a & this.x); break;
      case 0x97: this.write(this.zpIndexed(this.y), this.a & this.x); break;
      case 0x8f: this.write(this.abs(), this.a & this.x); break;
      case 0x83: this.write(this.izx(), this.a & this.x); break;

      // ---- unofficial: RMW+ALU combos / 非公式: RMW と ALU の組み合わせ -----------
      case 0x07: this.sloM(this.zp()); break;
      case 0x17: this.sloM(this.zpIndexed(this.x)); break;
      case 0x0f: this.sloM(this.abs()); break;
      case 0x1f: this.sloM(this.absIndexed(this.x, true)); break;
      case 0x1b: this.sloM(this.absIndexed(this.y, true)); break;
      case 0x03: this.sloM(this.izx()); break;
      case 0x13: this.sloM(this.izy(true)); break;

      case 0x27: this.rlaM(this.zp()); break;
      case 0x37: this.rlaM(this.zpIndexed(this.x)); break;
      case 0x2f: this.rlaM(this.abs()); break;
      case 0x3f: this.rlaM(this.absIndexed(this.x, true)); break;
      case 0x3b: this.rlaM(this.absIndexed(this.y, true)); break;
      case 0x23: this.rlaM(this.izx()); break;
      case 0x33: this.rlaM(this.izy(true)); break;

      case 0x47: this.sreM(this.zp()); break;
      case 0x57: this.sreM(this.zpIndexed(this.x)); break;
      case 0x4f: this.sreM(this.abs()); break;
      case 0x5f: this.sreM(this.absIndexed(this.x, true)); break;
      case 0x5b: this.sreM(this.absIndexed(this.y, true)); break;
      case 0x43: this.sreM(this.izx()); break;
      case 0x53: this.sreM(this.izy(true)); break;

      case 0x67: this.rraM(this.zp()); break;
      case 0x77: this.rraM(this.zpIndexed(this.x)); break;
      case 0x6f: this.rraM(this.abs()); break;
      case 0x7f: this.rraM(this.absIndexed(this.x, true)); break;
      case 0x7b: this.rraM(this.absIndexed(this.y, true)); break;
      case 0x63: this.rraM(this.izx()); break;
      case 0x73: this.rraM(this.izy(true)); break;

      case 0xc7: this.dcpM(this.zp()); break;
      case 0xd7: this.dcpM(this.zpIndexed(this.x)); break;
      case 0xcf: this.dcpM(this.abs()); break;
      case 0xdf: this.dcpM(this.absIndexed(this.x, true)); break;
      case 0xdb: this.dcpM(this.absIndexed(this.y, true)); break;
      case 0xc3: this.dcpM(this.izx()); break;
      case 0xd3: this.dcpM(this.izy(true)); break;

      case 0xe7: this.iscM(this.zp()); break;
      case 0xf7: this.iscM(this.zpIndexed(this.x)); break;
      case 0xef: this.iscM(this.abs()); break;
      case 0xff: this.iscM(this.absIndexed(this.x, true)); break;
      case 0xfb: this.iscM(this.absIndexed(this.y, true)); break;
      case 0xe3: this.iscM(this.izx()); break;
      case 0xf3: this.iscM(this.izy(true)); break;

      // ---- unofficial: other immediate-mode instructions / 非公式: そのほかの即値命令 ---
      case 0x0b: case 0x2b: { // ANC: AND, then copy N into C / AND の後、N を C にコピー
        this.a = this.setZN(this.a & this.read(this.imm()));
        this.fC = this.fN;
        break;
      }
      case 0x4b: { // ALR: AND then LSR A / AND の後、LSR A
        this.a = this.a & this.read(this.imm());
        this.a = this.lsr(this.a);
        break;
      }
      case 0x6b: { // ARR: AND then ROR, with C/V from the rotated result
                   // AND の後 ROR。C と V は回転後の値から決まる
        const v = this.a & this.read(this.imm());
        this.a = this.setZN((v >> 1) | (this.fC << 7));
        this.fC = (this.a >> 6) & 1;
        this.fV = ((this.a >> 6) ^ (this.a >> 5)) & 1;
        break;
      }
      case 0xcb: { // SBX (AXS): X = (A AND X) - imm, CMP-style carry / キャリーは CMP と同じ
        const v = this.read(this.imm());
        const t = (this.a & this.x) - v;
        this.fC = t >= 0 ? 1 : 0;
        this.x = this.setZN(t & 0xff);
        break;
      }
      case 0x8b: { // ANE (XAA): unstable. We use the most common magic value, 0xEE
                   // 不安定。最も一般的なマジック値 0xEE を使う
        this.a = this.setZN((this.a | 0xee) & this.x & this.read(this.imm()));
        break;
      }
      case 0xab: { // LXA (ATX): an unstable relative of LAX #imm / LAX #imm に似た不安定な命令
        // The hardware ORs A with a "magic constant" that comes from noise on
        // the bus. Most chips behave as if it were $FF (A=X=imm), which is also
        // what instr_test-v5 expects.
        // ハードウェアでは、バスのノイズで決まる「マジック定数」と A の OR が取
        // られる。ほとんどのチップは、定数が $FF のとき（A=X=imm）と同じ動作を
        // する。instr_test-v5 が想定しているのもこれ。
        this.a = this.x = this.setZN(this.read(this.imm()));
        break;
      }

      // ---- unofficial: the unstable SH* stores / 非公式: 不安定な SH* ストア -----------
      case 0x9f: this.shAbsY(this.a & this.x); break; // SHA abs,Y
      case 0x93: { // SHA (zp),Y
        const p = this.fetch();
        const lo = this.read(p);
        const hi = this.read((p + 1) & 0xff);
        const base = (hi << 8) | lo;
        const ea = (base + this.y) & 0xffff;
        this.read((base & 0xff00) | (ea & 0xff));
        this.shStore(this.a & this.x, base, ea);
        break;
      }
      case 0x9e: this.shAbsY(this.x); break; // SHX abs,Y
      case 0x9b: this.sp = this.a & this.x; this.shAbsY(this.sp); break; // TAS
      case 0x9c: { // SHY abs,X
        const lo = this.fetch();
        const base = (this.fetch() << 8) | lo;
        const ea = (base + this.x) & 0xffff;
        this.read((base & 0xff00) | (ea & 0xff));
        this.shStore(this.y, base, ea);
        break;
      }
      case 0xbb: { // LAS: A = X = SP = mem AND SP
        const v = this.read(this.absIndexed(this.y, false)) & this.sp;
        this.a = this.x = this.sp = this.setZN(v);
        break;
      }

      // ---- JAM/KIL: stop the CPU / CPU を止める ------------------------------------------
      case 0x02: case 0x12: case 0x22: case 0x32: case 0x42: case 0x52:
      case 0x62: case 0x72: case 0x92: case 0xb2: case 0xd2: case 0xf2:
        this.jammed = true;
        this.pc = (this.pc - 1) & 0xffff; // stay on the JAM / JAM の位置にとどまる
        break;

      default:
        // Exhaustive: all 256 opcodes are handled above.
        // 256 個のオペコードは、すべて上で処理している。
        throw new Error(`unreachable opcode ${op.toString(16)}`);
    }
  }

  // ==========================================================================
  // Savestate
  // ステートセーブ
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.u8(this.a);
    w.u8(this.x);
    w.u8(this.y);
    w.u8(this.sp);
    w.u16(this.pc);
    w.u8(this.composeP(0));
    w.bool(this.nmiPending);
    w.bool(this.prevNmiLine);
    w.bool(this.pollNowNmi);
    w.bool(this.pollNowIrq);
    w.bool(this.pollPrevNmi);
    w.bool(this.pollPrevIrq);
    w.bool(this.suppressPoll);
    w.bool(this.jammed);
  }

  loadState(r: StateReader): void {
    this.a = r.u8();
    this.x = r.u8();
    this.y = r.u8();
    this.sp = r.u8();
    this.pc = r.u16();
    this.applyP(r.u8());
    this.nmiPending = r.bool();
    this.prevNmiLine = r.bool();
    this.pollNowNmi = r.bool();
    this.pollNowIrq = r.bool();
    this.pollPrevNmi = r.bool();
    this.pollPrevIrq = r.bool();
    this.suppressPoll = r.bool();
    this.jammed = r.bool();
  }
}
