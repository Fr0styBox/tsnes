/**
 * The SPC700, the CPU inside the SNES's sound module.
 *
 * This is Sony's own 8-bit design. It isn't a 6502 clone, although the two have
 * much in common. It has one accumulator, a direct page that can be moved (the
 * P flag picks page 0 or 1), an 8x8 multiply and a 16/8 divide in hardware,
 * 16-bit operations on pairs of direct-page bytes, many bit instructions (set,
 * clear or test a single bit at any address, and boolean algebra with the carry
 * flag), and decimal adjust. It runs the music engine on its own. The main CPU
 * only sends it bytes through four ports.
 *
 * Cycle model: as in our other CPUs, every bus.read/write/idle is one SPC cycle
 * (≈1.024 MHz), and the SingleStepTests vectors verify the exact bus pattern of
 * each opcode. The memory map (RAM, IPL ROM, timers, DSP, ports) belongs to the
 * APU module; this core only knows the bus.
 *
 * SPC700。SNES（スーパーファミコン）のサウンドモジュールに入っている CPU。
 *
 * ソニーが独自に設計した 8 ビット CPU で、6502 の互換品ではないが、似ている
 * ところは多い。アキュムレータは 1 つ。ダイレクトページは移動でき（P フラグで
 * ページ 0 か 1 を選ぶ）、8x8 の乗算と 16/8 の除算をハードウェアで計算する。
 * ダイレクトページの 2 バイトを組にした 16 ビット演算、豊富なビット操作命令
 * （任意のアドレスの 1 ビットのセット、クリア、テストや、キャリーフラグを使った
 * 論理演算）、10 進補正もある。音楽の処理はすべてこの CPU が単独で受け持ち、
 * メイン CPU は 4 つのポートからバイトを送るだけである。
 *
 * サイクルのモデル: このエミュレーターの他の CPU と同じく、bus.read/write/idle
 * の 1 回が 1 SPC サイクル（≈1.024 MHz）にあたる。命令ごとのバスの動きは、
 * SingleStepTests のテストベクタで正確に確かめている。メモリマップ（RAM、IPL
 * ROM、タイマー、DSP、ポート）は APU モジュールの担当で、このコアが知っているの
 * はバスだけ。
 */

/**
 * What the CPU core needs from the outside. The tests supply a plain array
 * with a log of accesses; the APU supplies the real memory map.
 *
 * CPU コアが外部に求めるもの。テストでは、アクセスの記録が付いた単純な配列を
 * 渡す。APU は実際のメモリマップを渡す。
 */
export interface BusSpc700 {
  read(addr: number): number;
  write(addr: number, value: number): void;
  idle(): void;
}

/**
 * Program status word. C carry, Z zero, V overflow and N negative are as on
 * the 6502. H is the carry out of bit 3, needed for decimal adjust. P chooses
 * the direct page. I exists but nothing in the SNES interrupts this CPU:
 * drivers poll the timers instead.
 *
 * プログラムステータスワード。C のキャリー、Z のゼロ、V のオーバーフロー、N の
 * 負は 6502 と同じ。H はビット 3 からのキャリーで、10 進補正に必要になる。P は
 * ダイレクトページを選ぶ。I もあるが、SNES にはこの CPU に割り込みをかけるもの
 * がない。ドライバは割り込みの代わりにタイマーをポーリングする。
 */
export const enum PSW {
  C = 0x01,
  Z = 0x02,
  I = 0x04,
  H = 0x08,
  B = 0x10,
  P = 0x20,
  V = 0x40,
  N = 0x80,
}

export class Spc700 {
  // Accumulator, two index registers, stack pointer (always within page 1),
  // program counter.
  // アキュムレータ、2 つのインデックスレジスタ、スタックポインタ（常にページ 1
  // の中）、プログラムカウンタ。
  a = 0;
  x = 0;
  y = 0;
  sp = 0xff;
  pc = 0;
  psw = 0;
  stopped = false; // SLEEP/STOP

  constructor(private bus: BusSpc700) {}

  /**
   * Y and A joined into a 16-bit accumulator, for the word instructions, MUL
   * and DIV.
   *
   * Y と A をつないだ 16 ビットのアキュムレータ。ワード命令、MUL、DIV で使う。
   */
  get ya(): number {
    return (this.y << 8) | this.a;
  }
  set ya(v: number) {
    this.a = v & 0xff;
    this.y = (v >> 8) & 0xff;
  }

  // ---- helpers / 補助関数 ---------------------------------------------------

  private fetch(): number {
    const v = this.bus.read(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return v;
  }

  /** The cycle after an opcode fetch reads the next byte and discards it,
   *  because the SPC700 never leaves the bus idle right after an opcode. The
   *  vectors record it as a read of PC with a don't-care value.
   *  オペコードの読み込みの次のサイクルでは、続くバイトを読んで捨てる。SPC700
   *  はオペコードの直後にバスを休ませることがないからである。テストベクタには、
   *  値を問わない PC の読み込みとして記録されている。 */
  private dummyFetch(): void {
    this.bus.read(this.pc);
  }

  /** Direct-page base from the P flag. / P フラグで決まるダイレクトページの先頭。 */
  private dpBase(): number {
    return (this.psw & PSW.P) !== 0 ? 0x100 : 0;
  }

  private dpAddr(off: number): number {
    return this.dpBase() | (off & 0xff);
  }

  private setNZ(v: number): number {
    this.psw =
      (this.psw & ~(PSW.N | PSW.Z)) | (v & 0x80) | ((v & 0xff) === 0 ? PSW.Z : 0);
    return v & 0xff;
  }

  private setNZ16(v: number): number {
    this.psw =
      (this.psw & ~(PSW.N | PSW.Z)) |
      ((v >> 8) & 0x80) |
      ((v & 0xffff) === 0 ? PSW.Z : 0);
    return v & 0xffff;
  }

  private push(v: number): void {
    this.bus.write(0x100 | this.sp, v & 0xff);
    this.sp = (this.sp - 1) & 0xff;
  }

  private pull(): number {
    this.sp = (this.sp + 1) & 0xff;
    return this.bus.read(0x100 | this.sp);
  }

  // ---- ALU ---------------------------------------------------------------------

  private adc(a: number, b: number): number {
    const c = this.psw & PSW.C;
    const r = a + b + c;
    this.psw &= ~(PSW.C | PSW.V | PSW.H);
    if (r > 0xff) this.psw |= PSW.C;
    // Signed overflow: both inputs have the same sign and the result has the
    // other one.
    // 符号付きのオーバーフロー: 2 つの入力の符号が同じで、結果の符号だけが違う
    // 場合。
    if (~(a ^ b) & (a ^ r) & 0x80) this.psw |= PSW.V;
    // Adding without carries is XOR, so where a ^ b differs from the real sum
    // a carry came in. At bit 4 that is the half carry.
    // キャリーのない加算は XOR と同じ。したがって、a ^ b が実際の和と違うビット
    // には、下からキャリーが入っている。ビット 4 で見れば、それがハーフキャリー
    // になる。
    if (((a ^ b ^ r) & 0x10) !== 0) this.psw |= PSW.H;
    return this.setNZ(r & 0xff);
  }

  /**
   * In two's complement -b is ~b + 1, so a - b is a + ~b + 1. The carry
   * supplies the 1: set means "no borrow", as on the 6502.
   *
   * 2 の補数では、-b は ~b + 1 なので、a - b は a + ~b + 1 になる。この 1 を
   * キャリーが受け持つ。6502 と同じく、キャリーが立っていれば「借りがない」こと
   * を表す。
   */
  private sbc(a: number, b: number): number {
    return this.adc(a, b ^ 0xff);
  }

  /**
   * A subtraction that only keeps the flags. It returns `a` unchanged so that
   * it fits the same helpers as the other operations.
   *
   * フラグだけを残す減算。他の演算と同じ補助関数で使えるように、`a` をそのまま
   * 返す。
   */
  private cmp(a: number, b: number): number {
    const r = a - b;
    this.psw = (this.psw & ~PSW.C) | (r >= 0 ? PSW.C : 0);
    this.setNZ(r & 0xff);
    return a;
  }

  private asl(v: number): number {
    this.psw = (this.psw & ~PSW.C) | ((v >> 7) & 1);
    return this.setNZ((v << 1) & 0xff);
  }

  private lsr(v: number): number {
    this.psw = (this.psw & ~PSW.C) | (v & 1);
    return this.setNZ(v >> 1);
  }

  private rol(v: number): number {
    const c = this.psw & PSW.C;
    this.psw = (this.psw & ~PSW.C) | ((v >> 7) & 1);
    return this.setNZ(((v << 1) | c) & 0xff);
  }

  private ror(v: number): number {
    const c = (this.psw & PSW.C) << 7;
    this.psw = (this.psw & ~PSW.C) | (v & 1);
    return this.setNZ((v >> 1) | c);
  }

  // ---- addressing snippets (each bus op = 1 cycle) / アドレッシングの部品（バス操作 1 回 = 1 サイクル） ---

  /** dp: operand fetch + the address. / dp: オペランドを読み、アドレスを求める。 */
  private amDp(): number {
    return this.dpAddr(this.fetch());
  }

  /** dp+X / dp+Y: one idle for the index add; wraps within the page.
   *  dp+X / dp+Y: インデックスの加算に空きサイクルが 1 つ要る。ページ内で
   *  折り返す。 */
  private amDpIndexed(reg: number): number {
    const off = this.fetch();
    this.bus.idle();
    return this.dpAddr(off + reg);
  }

  private amAbs(): number {
    const lo = this.fetch();
    return lo | (this.fetch() << 8);
  }

  /** [dp+X]: pointer in direct page (wrapped), 16-bit target.
   *  [dp+X]: ポインタはダイレクトページ内にあり（折り返す）、指す先は 16
   *  ビット。 */
  private amIndX(): number {
    const off = this.fetch();
    this.bus.idle();
    const p = this.dpAddr(off + this.x);
    const lo = this.bus.read(p);
    const hi = this.bus.read(this.dpAddr(off + this.x + 1));
    return lo | (hi << 8);
  }

  /** [dp]+Y for loads: the idle cycle for adding Y comes before the pointer
   *  reads.
   *  ロード用の[dp]+Y: Y を足すための空きサイクルは、ポインタの読み込みより先に
   *  入る。 */
  private amIndY(): number {
    const off = this.fetch();
    this.bus.idle();
    const lo = this.bus.read(this.dpAddr(off));
    const hi = this.bus.read(this.dpAddr(off + 1));
    return (((hi << 8) | lo) + this.y) & 0xffff;
  }

  /** [dp]+Y for MOV stores: pointer reads first, then the idle.
   *  MOV のストア用の[dp]+Y: ポインタを先に読み、そのあとに空きサイクルが入る。 */
  private amIndYStore(): number {
    const off = this.fetch();
    const lo = this.bus.read(this.dpAddr(off));
    const hi = this.bus.read(this.dpAddr(off + 1));
    this.bus.idle();
    return (((hi << 8) | lo) + this.y) & 0xffff;
  }

  /** (X): there is no operand byte, so the spare cycle reads at PC again.
   *  (X): オペランドのバイトがないので、余ったサイクルで PC の位置を読む。 */
  private amX(): number {
    this.dummyFetch();
    return this.dpAddr(this.x);
  }

  // ---- generic op shapes / 命令に共通の形 -------------------------------------------

  /** ALU A vs memory at addr. / A と addr のメモリの間の ALU 演算。 */
  private aluA(fn: (a: number, b: number) => number, addr: number): void {
    this.a = fn.call(this, this.a, this.bus.read(addr)) & 0xff;
  }

  /** ALU dp,dp: source operand, source value, destination operand, destination
   *  value, write. The vectors check this order.
   *  ALU dp,dp: 転送元のオペランド、転送元の値、転送先のオペランド、転送先の
   *  値、書き込みの順に進む。テストベクタはこの順序も調べる。 */
  private aluDpDp(fn: (a: number, b: number) => number): void {
    const src = this.amDp();
    const b = this.bus.read(src);
    const dst = this.amDp();
    const a = this.bus.read(dst);
    const r = fn.call(this, a, b) & 0xff;
    if (fn === this.cmp) this.bus.idle();
    else this.bus.write(dst, r);
  }

  /** ALU (X),(Y) / dp,# : read both, write result to dst.
   *  ALU (X),(Y) / dp,#: 両方を読み、結果を dst に書く。 */
  private aluMem(
    fn: (a: number, b: number) => number,
    dst: number,
    src: number,
  ): void {
    const b = this.bus.read(src);
    const a = this.bus.read(dst);
    const r = fn.call(this, a, b) & 0xff;
    if (fn === this.cmp) this.bus.idle();
    else this.bus.write(dst, r);
  }

  /**
   * Read, modify, write back: shifts, INC/DEC and the bit operations on
   * memory.
   *
   * 読み、変更し、書き戻す: シフト、INC/DEC、メモリへのビット操作。
   */
  private rmw(addr: number, fn: (v: number) => number): void {
    const v = this.bus.read(addr);
    this.bus.write(addr, fn.call(this, v));
  }

  /**
   * Two cycles more when taken. The offset is signed; shifting left and back
   * right by 24 extends its sign.
   *
   * 分岐するときは 2 サイクル余分にかかる。オフセットは符号付きで、左に 24
   * ビットシフトしてから右に戻すと符号拡張される。
   */
  private branch(taken: boolean): void {
    const off = this.fetch();
    if (!taken) return;
    this.bus.idle();
    this.bus.idle();
    this.pc = (this.pc + ((off << 24) >> 24)) & 0xffff;
  }

  /** abs.bit operand decode for the 1-bit ops: 13-bit addr + 3-bit bit.
   *  1 ビット命令の abs.bit 形式のオペランドを分解する: アドレス 13 ビット +
   *  ビット番号 3 ビット。 */
  private amAbsBit(): { addr: number; bit: number } {
    const v = this.amAbs();
    return { addr: v & 0x1fff, bit: v >> 13 };
  }

  // ==========================================================================
  // Dispatch
  // 命令の振り分け
  // ==========================================================================

  /**
   * One instruction. Its cost isn't counted here: the bus methods advance
   * time as they are called.
   *
   * 1 命令を実行する。かかるサイクル数はここでは数えない。バスのメソッドが、
   * 呼ばれるたびに時間を進める。
   */
  step(): void {
    if (this.stopped) {
      this.dummyFetch();
      this.bus.idle();
      return;
    }
    this.execute(this.fetch());
  }

  private execute(op: number): void {
    switch (op) {
      case 0x00: this.dummyFetch(); break; // NOP

      // ---- status flag ops / ステータスフラグの操作 ---
      case 0x20: this.dummyFetch(); this.psw &= ~PSW.P; break; // CLRP
      case 0x40: this.dummyFetch(); this.psw |= PSW.P; break; // SETP
      case 0x60: this.dummyFetch(); this.psw &= ~PSW.C; break; // CLRC
      case 0x80: this.dummyFetch(); this.psw |= PSW.C; break; // SETC
      case 0xe0: this.dummyFetch(); this.psw &= ~(PSW.V | PSW.H); break; // CLRV
      case 0xed: this.dummyFetch(); this.bus.idle(); this.psw ^= PSW.C; break; // NOTC
      case 0xa0: this.dummyFetch(); this.bus.idle(); this.psw |= PSW.I; break; // EI
      case 0xc0: this.dummyFetch(); this.bus.idle(); this.psw &= ~PSW.I; break; // DI

      // ---- branches / 分岐 ---
      // Conditional jumps, one pair for each of N, V, C and Z.
      // 条件分岐。N、V、C、Z のそれぞれに 1 組ずつある。
      case 0x10: this.branch((this.psw & PSW.N) === 0); break; // BPL
      case 0x30: this.branch((this.psw & PSW.N) !== 0); break; // BMI
      case 0x50: this.branch((this.psw & PSW.V) === 0); break; // BVC
      case 0x70: this.branch((this.psw & PSW.V) !== 0); break; // BVS
      case 0x90: this.branch((this.psw & PSW.C) === 0); break; // BCC
      case 0xb0: this.branch((this.psw & PSW.C) !== 0); break; // BCS
      case 0xd0: this.branch((this.psw & PSW.Z) === 0); break; // BNE
      case 0xf0: this.branch((this.psw & PSW.Z) !== 0); break; // BEQ
      case 0x2f: this.branch(true); break; // BRA

      // CBNE / DBNZ
      // Compare-and-branch and decrement-and-branch: a whole loop tail in one
      // instruction.
      // CBNE は比較して分岐、DBNZ は 1 減らして分岐する。ループの末尾の処理が 1
      // 命令で済む。
      case 0x2e: { // CBNE dp,rel
        const addr = this.amDp();
        const v = this.bus.read(addr);
        this.bus.idle();
        this.branch(this.a !== v);
        break;
      }
      case 0xde: { // CBNE dp+X,rel
        const addr = this.amDpIndexed(this.x);
        const v = this.bus.read(addr);
        this.bus.idle();
        this.branch(this.a !== v);
        break;
      }
      case 0x6e: { // DBNZ dp,rel
        const addr = this.amDp();
        const v = (this.bus.read(addr) - 1) & 0xff;
        this.bus.write(addr, v);
        this.branch(v !== 0);
        break;
      }
      case 0xfe: { // DBNZ Y,rel
        this.dummyFetch();
        this.bus.idle();
        this.y = (this.y - 1) & 0xff;
        this.branch(this.y !== 0);
        break;
      }

      // BBS/BBC dp.bit,rel
      // Branch if a bit is set / clear. The bit number is part of the opcode
      // (bits 5-7), so each takes eight opcodes.
      // ビットが立っていれば分岐（BBS）、立っていなければ分岐（BBC）する。
      // ビット番号はオペコードの一部（ビット 5〜7）なので、それぞれ 8 個の
      // オペコードを使う。
      case 0x03: case 0x23: case 0x43: case 0x63:
      case 0x83: case 0xa3: case 0xc3: case 0xe3: {
        const bit = op >> 5;
        const v = this.bus.read(this.amDp());
        this.bus.idle();
        this.branch((v & (1 << bit)) !== 0);
        break;
      }
      case 0x13: case 0x33: case 0x53: case 0x73:
      case 0x93: case 0xb3: case 0xd3: case 0xf3: {
        const bit = op >> 5;
        const v = this.bus.read(this.amDp());
        this.bus.idle();
        this.branch((v & (1 << bit)) === 0);
        break;
      }

      // SET1/CLR1 dp.bit
      case 0x02: case 0x22: case 0x42: case 0x62:
      case 0x82: case 0xa2: case 0xc2: case 0xe2: {
        const bit = op >> 5;
        this.rmw(this.amDp(), (v) => v | (1 << bit));
        break;
      }
      case 0x12: case 0x32: case 0x52: case 0x72:
      case 0x92: case 0xb2: case 0xd2: case 0xf2: {
        const bit = op >> 5;
        this.rmw(this.amDp(), (v) => v & ~(1 << bit));
        break;
      }

      // ---- OR ----
      // The ALU operations share one layout: the upper three bits of the
      // opcode select the operation and the lower five the addressing mode,
      // so the blocks below repeat the same twelve lines. Where two operands
      // are in memory (the last forms of each block) the result goes to
      // memory too, without passing through A.
      // ALU 演算はどれも同じ並び方をしている。オペコードの上位 3 ビットが演算
      // を、下位 5 ビットがアドレッシングモードを選ぶので、以下の各ブロックは
      // 同じ 12 行の繰り返しになる。オペランドが 2 つともメモリにある場合（各
      // ブロックの最後のほうの形式）は、結果も A を通らずにメモリへ書かれる。
      case 0x04: this.aluA(this.or, this.amDp()); break;
      case 0x05: this.aluA(this.or, this.amAbs()); break;
      case 0x06: this.aluA(this.or, this.amX()); break;
      case 0x07: this.aluA(this.or, this.amIndX()); break;
      case 0x08: this.a = this.or(this.a, this.fetch()); break;
      case 0x09: this.aluDpDp(this.or); break;
      case 0x14: this.aluA(this.or, this.amDpIndexed(this.x)); break;
      case 0x15: this.aluA(this.or, this.amAbsIndexed(this.x)); break;
      case 0x16: this.aluA(this.or, this.amAbsIndexed(this.y)); break;
      case 0x17: this.aluA(this.or, this.amIndY()); break;
      case 0x18: { const imm = this.fetch(); this.aluImm(this.or, this.amDp(), imm); break; }
      case 0x19: this.aluMem(this.or, this.amX(), this.dpAddr(this.y)); break;

      // ---- AND ----
      case 0x24: this.aluA(this.and, this.amDp()); break;
      case 0x25: this.aluA(this.and, this.amAbs()); break;
      case 0x26: this.aluA(this.and, this.amX()); break;
      case 0x27: this.aluA(this.and, this.amIndX()); break;
      case 0x28: this.a = this.and(this.a, this.fetch()); break;
      case 0x29: this.aluDpDp(this.and); break;
      case 0x34: this.aluA(this.and, this.amDpIndexed(this.x)); break;
      case 0x35: this.aluA(this.and, this.amAbsIndexed(this.x)); break;
      case 0x36: this.aluA(this.and, this.amAbsIndexed(this.y)); break;
      case 0x37: this.aluA(this.and, this.amIndY()); break;
      case 0x38: { const imm = this.fetch(); this.aluImm(this.and, this.amDp(), imm); break; }
      case 0x39: this.aluMem(this.and, this.amX(), this.dpAddr(this.y)); break;

      // ---- EOR ----
      case 0x44: this.aluA(this.eor, this.amDp()); break;
      case 0x45: this.aluA(this.eor, this.amAbs()); break;
      case 0x46: this.aluA(this.eor, this.amX()); break;
      case 0x47: this.aluA(this.eor, this.amIndX()); break;
      case 0x48: this.a = this.eor(this.a, this.fetch()); break;
      case 0x49: this.aluDpDp(this.eor); break;
      case 0x54: this.aluA(this.eor, this.amDpIndexed(this.x)); break;
      case 0x55: this.aluA(this.eor, this.amAbsIndexed(this.x)); break;
      case 0x56: this.aluA(this.eor, this.amAbsIndexed(this.y)); break;
      case 0x57: this.aluA(this.eor, this.amIndY()); break;
      case 0x58: { const imm = this.fetch(); this.aluImm(this.eor, this.amDp(), imm); break; }
      case 0x59: this.aluMem(this.eor, this.amX(), this.dpAddr(this.y)); break;

      // ---- CMP ----
      case 0x64: this.aluA(this.cmp, this.amDp()); break;
      case 0x65: this.aluA(this.cmp, this.amAbs()); break;
      case 0x66: this.aluA(this.cmp, this.amX()); break;
      case 0x67: this.aluA(this.cmp, this.amIndX()); break;
      case 0x68: this.cmp(this.a, this.fetch()); break;
      case 0x69: this.aluDpDp(this.cmp); break;
      case 0x74: this.aluA(this.cmp, this.amDpIndexed(this.x)); break;
      case 0x75: this.aluA(this.cmp, this.amAbsIndexed(this.x)); break;
      case 0x76: this.aluA(this.cmp, this.amAbsIndexed(this.y)); break;
      case 0x77: this.aluA(this.cmp, this.amIndY()); break;
      case 0x78: { const imm = this.fetch(); this.aluImm(this.cmp, this.amDp(), imm); break; }
      case 0x79: this.aluMem(this.cmp, this.amX(), this.dpAddr(this.y)); break;
      case 0xc8: this.cmp(this.x, this.fetch()); break; // CMP X,#
      case 0x3e: this.cmp(this.x, this.bus.read(this.amDp())); break;
      case 0x1e: this.cmp(this.x, this.bus.read(this.amAbs())); break;
      case 0xad: this.cmp(this.y, this.fetch()); break; // CMP Y,#
      case 0x7e: this.cmp(this.y, this.bus.read(this.amDp())); break;
      case 0x5e: this.cmp(this.y, this.bus.read(this.amAbs())); break;

      // ---- ADC / SBC ----
      case 0x84: this.aluA(this.adc, this.amDp()); break;
      case 0x85: this.aluA(this.adc, this.amAbs()); break;
      case 0x86: this.aluA(this.adc, this.amX()); break;
      case 0x87: this.aluA(this.adc, this.amIndX()); break;
      case 0x88: this.a = this.adc(this.a, this.fetch()); break;
      case 0x89: this.aluDpDp(this.adc); break;
      case 0x94: this.aluA(this.adc, this.amDpIndexed(this.x)); break;
      case 0x95: this.aluA(this.adc, this.amAbsIndexed(this.x)); break;
      case 0x96: this.aluA(this.adc, this.amAbsIndexed(this.y)); break;
      case 0x97: this.aluA(this.adc, this.amIndY()); break;
      case 0x98: { const imm = this.fetch(); this.aluImm(this.adc, this.amDp(), imm); break; }
      case 0x99: this.aluMem(this.adc, this.amX(), this.dpAddr(this.y)); break;

      case 0xa4: this.aluA(this.sbc, this.amDp()); break;
      case 0xa5: this.aluA(this.sbc, this.amAbs()); break;
      case 0xa6: this.aluA(this.sbc, this.amX()); break;
      case 0xa7: this.aluA(this.sbc, this.amIndX()); break;
      case 0xa8: this.a = this.sbc(this.a, this.fetch()); break;
      case 0xa9: this.aluDpDp(this.sbc); break;
      case 0xb4: this.aluA(this.sbc, this.amDpIndexed(this.x)); break;
      case 0xb5: this.aluA(this.sbc, this.amAbsIndexed(this.x)); break;
      case 0xb6: this.aluA(this.sbc, this.amAbsIndexed(this.y)); break;
      case 0xb7: this.aluA(this.sbc, this.amIndY()); break;
      case 0xb8: { const imm = this.fetch(); this.aluImm(this.sbc, this.amDp(), imm); break; }
      case 0xb9: this.aluMem(this.sbc, this.amX(), this.dpAddr(this.y)); break;

      // ---- shifts / inc / dec / シフトと増減 ---
      case 0x0b: this.rmw(this.amDp(), this.asl); break;
      case 0x0c: this.rmw(this.amAbs(), this.asl); break;
      case 0x1b: this.rmw(this.amDpIndexed(this.x), this.asl); break;
      case 0x1c: this.dummyFetch(); this.a = this.asl(this.a); break;
      case 0x2b: this.rmw(this.amDp(), this.rol); break;
      case 0x2c: this.rmw(this.amAbs(), this.rol); break;
      case 0x3b: this.rmw(this.amDpIndexed(this.x), this.rol); break;
      case 0x3c: this.dummyFetch(); this.a = this.rol(this.a); break;
      case 0x4b: this.rmw(this.amDp(), this.lsr); break;
      case 0x4c: this.rmw(this.amAbs(), this.lsr); break;
      case 0x5b: this.rmw(this.amDpIndexed(this.x), this.lsr); break;
      case 0x5c: this.dummyFetch(); this.a = this.lsr(this.a); break;
      case 0x6b: this.rmw(this.amDp(), this.ror); break;
      case 0x6c: this.rmw(this.amAbs(), this.ror); break;
      case 0x7b: this.rmw(this.amDpIndexed(this.x), this.ror); break;
      case 0x7c: this.dummyFetch(); this.a = this.ror(this.a); break;

      case 0x8b: this.rmw(this.amDp(), (v) => this.setNZ(v - 1)); break; // DEC
      case 0x8c: this.rmw(this.amAbs(), (v) => this.setNZ(v - 1)); break;
      case 0x9b: this.rmw(this.amDpIndexed(this.x), (v) => this.setNZ(v - 1)); break;
      case 0x9c: this.dummyFetch(); this.a = this.setNZ(this.a - 1); break;
      case 0xab: this.rmw(this.amDp(), (v) => this.setNZ(v + 1)); break; // INC
      case 0xac: this.rmw(this.amAbs(), (v) => this.setNZ(v + 1)); break;
      case 0xbb: this.rmw(this.amDpIndexed(this.x), (v) => this.setNZ(v + 1)); break;
      case 0xbc: this.dummyFetch(); this.a = this.setNZ(this.a + 1); break;
      case 0x1d: this.dummyFetch(); this.x = this.setNZ(this.x - 1); break; // DEC X
      case 0x3d: this.dummyFetch(); this.x = this.setNZ(this.x + 1); break; // INC X
      case 0xdc: this.dummyFetch(); this.y = this.setNZ(this.y - 1); break; // DEC Y
      case 0xfc: this.dummyFetch(); this.y = this.setNZ(this.y + 1); break; // INC Y

      // ---- MOV: register loads / MOV: レジスタへのロード ---
      // Loads set N and Z; stores and MOV SP,X do not.
      // ロードは N と Z を変える。ストアと MOV SP,X は変えない。
      case 0xe8: this.a = this.setNZ(this.fetch()); break; // MOV A,#
      case 0xe4: this.a = this.setNZ(this.bus.read(this.amDp())); break;
      case 0xf4: this.a = this.setNZ(this.bus.read(this.amDpIndexed(this.x))); break;
      case 0xe5: this.a = this.setNZ(this.bus.read(this.amAbs())); break;
      case 0xf5: this.a = this.setNZ(this.bus.read(this.amAbsIndexed(this.x))); break;
      case 0xf6: this.a = this.setNZ(this.bus.read(this.amAbsIndexed(this.y))); break;
      case 0xe6: this.a = this.setNZ(this.bus.read(this.amX())); break;
      case 0xe7: this.a = this.setNZ(this.bus.read(this.amIndX())); break;
      case 0xf7: this.a = this.setNZ(this.bus.read(this.amIndY())); break;
      case 0xbf: { // MOV A,(X)+: read, then an idle cycle for the post-increment
                   // 読み込みのあとに、X を増やすための空きサイクルが入る
        this.dummyFetch();
        this.a = this.setNZ(this.bus.read(this.dpAddr(this.x)));
        this.bus.idle();
        this.x = (this.x + 1) & 0xff;
        break;
      }
      case 0xcd: this.x = this.setNZ(this.fetch()); break; // MOV X,#
      case 0xf8: this.x = this.setNZ(this.bus.read(this.amDp())); break;
      case 0xf9: this.x = this.setNZ(this.bus.read(this.amDpIndexed(this.y))); break;
      case 0xe9: this.x = this.setNZ(this.bus.read(this.amAbs())); break;
      case 0x8d: this.y = this.setNZ(this.fetch()); break; // MOV Y,#
      case 0xeb: this.y = this.setNZ(this.bus.read(this.amDp())); break;
      case 0xfb: this.y = this.setNZ(this.bus.read(this.amDpIndexed(this.x))); break;
      case 0xec: this.y = this.setNZ(this.bus.read(this.amAbs())); break;

      // ---- MOV: register-to-register / MOV: レジスタ間 ---
      case 0x7d: this.dummyFetch(); this.a = this.setNZ(this.x); break; // MOV A,X
      case 0xdd: this.dummyFetch(); this.a = this.setNZ(this.y); break; // MOV A,Y
      case 0x5d: this.dummyFetch(); this.x = this.setNZ(this.a); break; // MOV X,A
      case 0xfd: this.dummyFetch(); this.y = this.setNZ(this.a); break; // MOV Y,A
      case 0x9d: this.dummyFetch(); this.x = this.setNZ(this.sp); break; // MOV X,SP
      case 0xbd: this.dummyFetch(); this.sp = this.x; break; // MOV SP,X (no flags) / フラグは変わらない

      // ---- MOV: stores (they read the target first) / MOV: ストア（書き込む前に、書き込み先を読む） ---
      case 0xc4: this.store(this.amDp(), this.a); break;
      case 0xd4: this.store(this.amDpIndexed(this.x), this.a); break;
      case 0xc5: this.store(this.amAbs(), this.a); break;
      case 0xd5: this.store(this.amAbsIndexed(this.x), this.a); break;
      case 0xd6: this.store(this.amAbsIndexed(this.y), this.a); break;
      case 0xc6: this.store(this.amX(), this.a); break;
      case 0xc7: this.store(this.amIndX(), this.a); break;
      case 0xd7: this.store(this.amIndYStore(), this.a); break;
      case 0xaf: { // MOV (X)+,A: idle, then write (no target read)
                   // 空きサイクルのあとに書く（書き込み先は読まない）
        this.dummyFetch();
        this.bus.idle();
        this.bus.write(this.dpAddr(this.x), this.a);
        this.x = (this.x + 1) & 0xff;
        break;
      }
      case 0xd8: this.store(this.amDp(), this.x); break;
      case 0xd9: this.store(this.amDpIndexed(this.y), this.x); break;
      case 0xc9: this.store(this.amAbs(), this.x); break;
      case 0xcb: this.store(this.amDp(), this.y); break;
      case 0xdb: this.store(this.amDpIndexed(this.x), this.y); break;
      case 0xcc: this.store(this.amAbs(), this.y); break;

      // ---- MOV memory-to-memory / MOV: メモリ間 ---
      case 0xfa: { // MOV dp,dp: no flags / フラグは変わらない
        const src = this.amDp();
        const v = this.bus.read(src);
        const dst = this.amDp();
        this.bus.write(dst, v);
        break;
      }
      case 0x8f: { // MOV dp,#: reads target first / 書き込み先を先に読む
        const imm = this.fetch();
        const dst = this.amDp();
        this.bus.read(dst);
        this.bus.write(dst, imm);
        break;
      }

      // ---- 16-bit word ops on dp pairs / ダイレクトページの 2 バイトを使う 16 ビット演算 ---
      // Low byte first, at two neighbouring addresses that wrap within the
      // direct page.
      // 下位バイトが先。隣り合う 2 つのアドレスを使い、ダイレクトページの中で
      // 折り返す。
      case 0xba: { // MOVW YA,dp
        const addr = this.amDp();
        const lo = this.bus.read(addr);
        this.bus.idle();
        const hi = this.bus.read(this.dpAddr(addr + 1));
        this.ya = this.setNZ16((hi << 8) | lo);
        break;
      }
      case 0xda: { // MOVW dp,YA: reads low byte first (no flags) / 先に下位バイトを読む（フラグは変わらない）
        const addr = this.amDp();
        this.bus.read(addr);
        this.bus.write(addr, this.a);
        this.bus.write(this.dpAddr(addr + 1), this.y);
        break;
      }
      case 0x3a: { // INCW dp
        const addr = this.amDp();
        let lo = this.bus.read(addr);
        lo = (lo + 1) & 0xff;
        this.bus.write(addr, lo);
        const hiAddr = this.dpAddr(addr + 1);
        let hi = this.bus.read(hiAddr);
        if (lo === 0) hi = (hi + 1) & 0xff;
        this.bus.write(hiAddr, hi);
        this.setNZ16((hi << 8) | lo);
        break;
      }
      case 0x1a: { // DECW dp
        const addr = this.amDp();
        let lo = this.bus.read(addr);
        lo = (lo - 1) & 0xff;
        this.bus.write(addr, lo);
        const hiAddr = this.dpAddr(addr + 1);
        let hi = this.bus.read(hiAddr);
        if (lo === 0xff) hi = (hi - 1) & 0xff;
        this.bus.write(hiAddr, hi);
        this.setNZ16((hi << 8) | lo);
        break;
      }
      case 0x7a: { // ADDW YA,dp
        const addr = this.amDp();
        const lo = this.bus.read(addr);
        this.bus.idle();
        const hi = this.bus.read(this.dpAddr(addr + 1));
        const w = (hi << 8) | lo;
        const ya = this.ya;
        const r = ya + w;
        this.psw &= ~(PSW.C | PSW.V | PSW.H);
        if (r > 0xffff) this.psw |= PSW.C;
        if (~(ya ^ w) & (ya ^ r) & 0x8000) this.psw |= PSW.V;
        if (((ya ^ w ^ r) & 0x1000) !== 0) this.psw |= PSW.H;
        this.ya = this.setNZ16(r & 0xffff);
        break;
      }
      case 0x9a: { // SUBW YA,dp
        const addr = this.amDp();
        const lo = this.bus.read(addr);
        this.bus.idle();
        const hi = this.bus.read(this.dpAddr(addr + 1));
        const w = ((hi << 8) | lo) ^ 0xffff;
        const ya = this.ya;
        const r = ya + w + 1;
        this.psw &= ~(PSW.C | PSW.V | PSW.H);
        if (r > 0xffff) this.psw |= PSW.C;
        if (~(ya ^ w) & (ya ^ r) & 0x8000) this.psw |= PSW.V;
        if (((ya ^ w ^ r) & 0x1000) !== 0) this.psw |= PSW.H;
        this.ya = this.setNZ16(r & 0xffff);
        break;
      }
      // A comparison doesn't take the extra internal cycle of ADDW and SUBW.
      // 比較には、ADDW や SUBW にある余分な内部サイクルがない。
      case 0x5a: { // CMPW YA,dp
        const addr = this.amDp();
        const lo = this.bus.read(addr);
        const hi = this.bus.read(this.dpAddr(addr + 1));
        const w = (hi << 8) | lo;
        const r = this.ya - w;
        this.psw = (this.psw & ~PSW.C) | (r >= 0 ? PSW.C : 0);
        this.setNZ16(r & 0xffff);
        break;
      }

      // ---- MUL / DIV / decimal / XCN / MUL、DIV、10 進補正、XCN ---
      case 0xcf: { // MUL YA = Y * A (flags from Y) / フラグは Y で決まる
        this.dummyFetch();
        for (let i = 0; i < 7; i++) this.bus.idle();
        this.ya = this.y * this.a;
        this.setNZ(this.y);
        break;
      }
      case 0x9e: this.div(); break;
      // Decimal adjust. In BCD each half byte is a digit 0-9. After a binary
      // addition, a digit that went past 9 (or carried) needs another 6 to
      // skip the codes A-F.
      // 10 進補正。BCD では 4 ビットごとに 0〜9 の 1 桁を表す。2 進数として足
      // したあと、9 を超えた桁（またはキャリーが出た桁）には、使わない A〜F の
      // 値を飛ばすためにさらに 6 を足す。
      case 0xdf: { // DAA
        this.dummyFetch();
        this.bus.idle();
        if ((this.psw & PSW.C) !== 0 || this.a > 0x99) {
          this.a = (this.a + 0x60) & 0xff;
          this.psw |= PSW.C;
        }
        if ((this.psw & PSW.H) !== 0 || (this.a & 0x0f) > 0x09) {
          this.a = (this.a + 0x06) & 0xff;
        }
        this.setNZ(this.a);
        break;
      }
      case 0xbe: { // DAS
        this.dummyFetch();
        this.bus.idle();
        if ((this.psw & PSW.C) === 0 || this.a > 0x99) {
          this.a = (this.a - 0x60) & 0xff;
          this.psw &= ~PSW.C;
        }
        if ((this.psw & PSW.H) === 0 || (this.a & 0x0f) > 0x09) {
          this.a = (this.a - 0x06) & 0xff;
        }
        this.setNZ(this.a);
        break;
      }
      case 0x9f: { // XCN: swap A's nibbles / A の上位と下位の 4 ビットを入れ替える
        this.dummyFetch();
        for (let i = 0; i < 3; i++) this.bus.idle();
        this.a = this.setNZ(((this.a << 4) | (this.a >> 4)) & 0xff);
        break;
      }

      // ---- single-bit ops / 1 ビットの操作 ---
      // Boolean algebra on single bits anywhere in the first 8 KiB, with the
      // carry as accumulator. "/m.b" uses the inverted bit.
      // 先頭の 8 KiB にある任意の 1 ビットに対する論理演算。キャリーを
      // アキュムレータのように使う。"/m.b"はビットを反転して使う。
      case 0x0e: { // TSET1 abs: mem |= A, flags from A - mem / フラグは A - mem で決まる
        const addr = this.amAbs();
        const v = this.bus.read(addr);
        this.setNZ((this.a - v) & 0xff);
        this.bus.read(addr);
        this.bus.write(addr, v | this.a);
        break;
      }
      case 0x4e: { // TCLR1 abs
        const addr = this.amAbs();
        const v = this.bus.read(addr);
        this.setNZ((this.a - v) & 0xff);
        this.bus.read(addr);
        this.bus.write(addr, v & ~this.a);
        break;
      }
      case 0x0a: { // OR1 C,m.b
        const { addr, bit } = this.amAbsBit();
        const v = this.bus.read(addr);
        this.bus.idle();
        if ((v >> bit) & 1) this.psw |= PSW.C;
        break;
      }
      case 0x2a: { // OR1 C,/m.b
        const { addr, bit } = this.amAbsBit();
        const v = this.bus.read(addr);
        this.bus.idle();
        if (((v >> bit) & 1) === 0) this.psw |= PSW.C;
        break;
      }
      case 0x4a: { // AND1 C,m.b
        const { addr, bit } = this.amAbsBit();
        const v = this.bus.read(addr);
        if (((v >> bit) & 1) === 0) this.psw &= ~PSW.C;
        break;
      }
      case 0x6a: { // AND1 C,/m.b
        const { addr, bit } = this.amAbsBit();
        const v = this.bus.read(addr);
        if (((v >> bit) & 1) !== 0) this.psw &= ~PSW.C;
        break;
      }
      case 0x8a: { // EOR1 C,m.b
        const { addr, bit } = this.amAbsBit();
        const v = this.bus.read(addr);
        this.bus.idle();
        this.psw ^= ((v >> bit) & 1) !== 0 ? PSW.C : 0;
        break;
      }
      case 0xaa: { // MOV1 C,m.b
        const { addr, bit } = this.amAbsBit();
        const v = this.bus.read(addr);
        this.psw = (this.psw & ~PSW.C) | (((v >> bit) & 1) !== 0 ? PSW.C : 0);
        break;
      }
      case 0xca: { // MOV1 m.b,C
        const { addr, bit } = this.amAbsBit();
        const v = this.bus.read(addr);
        this.bus.idle();
        const r =
          (this.psw & PSW.C) !== 0 ? v | (1 << bit) : v & ~(1 << bit);
        this.bus.write(addr, r);
        break;
      }
      case 0xea: { // NOT1 m.b
        const { addr, bit } = this.amAbsBit();
        const v = this.bus.read(addr);
        this.bus.write(addr, v ^ (1 << bit));
        break;
      }

      // ---- stack / スタック ---
      case 0x2d: this.dummyFetch(); this.push(this.a); this.bus.idle(); break;
      case 0x4d: this.dummyFetch(); this.push(this.x); this.bus.idle(); break;
      case 0x6d: this.dummyFetch(); this.push(this.y); this.bus.idle(); break;
      case 0x0d: this.dummyFetch(); this.push(this.psw); this.bus.idle(); break;
      case 0xae: this.dummyFetch(); this.bus.idle(); this.a = this.pull(); break;
      case 0xce: this.dummyFetch(); this.bus.idle(); this.x = this.pull(); break;
      case 0xee: this.dummyFetch(); this.bus.idle(); this.y = this.pull(); break;
      case 0x8e: this.dummyFetch(); this.bus.idle(); this.psw = this.pull(); break;

      // ---- calls & jumps / 呼び出しとジャンプ ---
      case 0x5f: this.pc = this.amAbs(); break; // JMP abs
      case 0x1f: { // JMP [abs+X]
        const base = this.amAbs();
        this.bus.idle();
        const p = (base + this.x) & 0xffff;
        const lo = this.bus.read(p);
        const hi = this.bus.read((p + 1) & 0xffff);
        this.pc = (hi << 8) | lo;
        break;
      }
      case 0x3f: { // CALL abs
        const target = this.amAbs();
        this.bus.idle();
        this.push(this.pc >> 8);
        this.push(this.pc & 0xff);
        this.bus.idle();
        this.bus.idle();
        this.pc = target;
        break;
      }
      // A two-byte call into the last page of memory.
      // メモリの最後のページを呼び出す、2 バイトの呼び出し命令。
      case 0x4f: { // PCALL $FF00+u
        const u = this.fetch();
        this.bus.idle();
        this.push(this.pc >> 8);
        this.push(this.pc & 0xff);
        this.bus.idle();
        this.pc = 0xff00 | u;
        break;
      }
      // TCALL: sixteen one-byte calls through a table of addresses, for a
      // driver's most used routines. Number 0 uses the last entry ($FFDE),
      // and higher numbers go down from there.
      // TCALL: アドレスの表を通して呼び出す 1 バイトの命令で、16 個ある。
      // ドライバが最もよく使うルーチンのためのもの。0 番は表の最後の項目
      // （$FFDE）を使い、番号が大きくなるほど下のアドレスになる。
      case 0x01: case 0x11: case 0x21: case 0x31:
      case 0x41: case 0x51: case 0x61: case 0x71:
      case 0x81: case 0x91: case 0xa1: case 0xb1:
      case 0xc1: case 0xd1: case 0xe1: case 0xf1: { // TCALL n
        this.dummyFetch();
        this.bus.idle();
        this.push(this.pc >> 8);
        this.push(this.pc & 0xff);
        this.bus.idle();
        const vec = 0xffde - ((op >> 4) << 1);
        const lo = this.bus.read(vec);
        const hi = this.bus.read((vec + 1) & 0xffff);
        this.pc = (hi << 8) | lo;
        break;
      }
      case 0x6f: { // RET
        this.dummyFetch();
        this.bus.idle();
        const lo = this.pull();
        const hi = this.pull();
        this.pc = (hi << 8) | lo;
        break;
      }
      case 0x7f: { // RETI
        this.dummyFetch();
        this.bus.idle();
        this.psw = this.pull();
        const lo = this.pull();
        const hi = this.pull();
        this.pc = (hi << 8) | lo;
        break;
      }
      // Software interrupt, through the vector it shares with TCALL 0.
      // ソフトウェア割り込み。ベクタは TCALL 0 と共用。
      case 0x0f: { // BRK
        this.dummyFetch();
        this.push(this.pc >> 8);
        this.push(this.pc & 0xff);
        this.push(this.psw);
        this.bus.idle();
        const lo = this.bus.read(0xffde);
        const hi = this.bus.read(0xffdf);
        this.pc = (hi << 8) | lo;
        this.psw = (this.psw | PSW.B) & ~PSW.I;
        break;
      }

      case 0xef: // SLEEP
      case 0xff: // STOP: both of them halt the CPU / SLEEP も STOP も CPU を停止させる
        // Each further step is a dummy read and an idle cycle, the loop that
        // the vectors record.
        // 停止中は、1 ステップごとにダミーリードと空きサイクルを繰り返す。
        // テストベクタに記録されている動作と同じ。
        this.dummyFetch();
        this.bus.idle();
        this.stopped = true;
        break;

      default:
        throw new Error(`unimplemented SPC700 opcode ${op.toString(16)}`);
    }
  }

  // ---- op bodies referenced above / 上で使っている演算の本体 ---------------------

  private or(a: number, b: number): number {
    return this.setNZ(a | b);
  }

  private and(a: number, b: number): number {
    return this.setNZ(a & b);
  }

  private eor(a: number, b: number): number {
    return this.setNZ(a ^ b);
  }

  /** dp,# ALU form: read dst, combine with imm, write (or idle for CMP).
   *  ALU の dp,#形式: dst を読み、imm と演算し、書き込む（CMP では書かずに空き
   *  サイクル）。 */
  private aluImm(
    fn: (a: number, b: number) => number,
    dst: number,
    imm: number,
  ): void {
    const a = this.bus.read(dst);
    const r = fn.call(this, a, imm) & 0xff;
    if (fn === this.cmp) this.bus.idle();
    else this.bus.write(dst, r);
  }

  /** MOV store: the SPC700 reads the target before writing.
   *  MOV のストア: SPC700 は書き込む前に書き込み先を読む。 */
  private store(addr: number, v: number): void {
    this.bus.read(addr);
    this.bus.write(addr, v);
  }

  private amAbsIndexed(reg: number): number {
    const base = this.amAbs();
    this.bus.idle();
    return (base + reg) & 0xffff;
  }

  /**
   * DIV YA,X. The hardware takes 9 division steps; the quotient goes to A and
   * the remainder to Y. H compares the low nibbles of Y and X, and V says that
   * the quotient overflowed (Y >= X). The results on overflow follow from the
   * chip's shift register and are recorded in the vectors.
   *
   * DIV YA,X。ハードウェアは 9 段階で割り算をし、商を A に、余りを Y に入れる。
   * H は Y と X の下位 4 ビットを比べた結果で、V は商があふれたこと（Y >= X）を
   * 表す。あふれたときの結果はチップのシフトレジスタの動きで決まり、
   * テストベクタに記録されている。
   */
  private div(): void {
    this.dummyFetch();
    for (let i = 0; i < 10; i++) this.bus.idle();
    this.psw &= ~(PSW.H | PSW.V);
    if ((this.y & 15) >= (this.x & 15)) this.psw |= PSW.H;
    if (this.y >= this.x) this.psw |= PSW.V;

    const ya = this.ya;
    if (this.y < this.x << 1) {
      this.a = Math.floor(ya / this.x) & 0xff;
      this.y = ya % this.x & 0xff;
    } else {
      this.a = (255 - Math.floor((ya - (this.x << 9)) / (256 - this.x))) & 0xff;
      this.y = (this.x + ((ya - (this.x << 9)) % (256 - this.x))) & 0xff;
    }
    this.setNZ(this.a);
  }
}
