/**
 * The CPU: a Sharp SM83, somewhere between Intel's 8080 and Zilog's Z80.
 *
 * It isn't a chip of its own. Processor, picture, sound and timers share one
 * piece of silicon, which kept the Game Boy small and its batteries alive.
 *
 * == Registers ==
 *
 *   A F   accumulator, and the flags
 *   B C   \
 *   D E    > eight bits each, or sixteen as a pair: BC, DE, HL
 *   H L   /
 *   SP    stack pointer; the stack grows downwards
 *   PC    address of the next instruction
 *
 * HL is the favourite: wherever an instruction can name a register, it can
 * also say "(HL)", the byte in memory that HL points to. Next to a 6502, which
 * has three registers and lives in its zero page, programs here keep far more
 * in the CPU.
 *
 * Four flags live in the upper half of F. The lower half is always 0.
 *
 *   Z $80  the result was zero
 *   N $40  the last operation was a subtraction  \ only DAA looks
 *   H $20  carry out of bit 3                    / at these two
 *   C $10  carry out of bit 7
 *
 * == How opcodes are built ==
 *
 * Seen in octal, the table of opcodes has a plan. $40-$7F is "copy register to
 * register", with three bits for the target and three for the source.
 * $80-$BF is "calculate with A", three bits for the operation, three for the
 * operand. The three bits always mean the same:
 *
 *   0 B   1 C   2 D   3 E   4 H   5 L   6 (HL)   7 A
 *
 * So half of the table takes two lines below. $CB is a prefix for 256
 * more (shifts and single bits), all of which follow a plan like that.
 *
 * == Timing ==
 *
 * Everything takes a multiple of four clocks: a machine cycle, "M-cycle",
 * about a microsecond. In each one the CPU either reads a byte, writes a byte,
 * or is busy with itself. This file makes exactly the same sequence of
 * read(), write() and idle() calls as the hardware, one call per M-cycle, and
 * the bus moves the rest of the console along in each. That is all there is
 * to timing: no table of durations is needed anywhere.
 *
 * The real chip overlaps instructions. It fetches the next opcode while the
 * current instruction does its last bit of work inside the CPU. The sequence
 * on the bus is the same if we say that each instruction begins with its own
 * fetch, and that is easier to follow. The overlap only shows in a few odd
 * places (interrupts, HALT), where the comments mention it.
 *
 * Tests: SingleStepTests (every opcode, 1,000 cases each, with bus activity),
 * blargg's cpu_instrs, instr_timing and mem_timing, mooneye's acceptance tests.
 *
 * CPU。シャープの SM83。インテルの 8080 とザイログの Z80 の中間のようなもの。
 *
 * 独立したチップではない。CPU、映像、音声、タイマーが 1 枚のシリコンに載って
 * いる。これでゲームボーイは小さくなり、電池も長持ちした。
 *
 * == レジスタ ==
 *
 *   A F   アキュムレータと、フラグ
 *   B C   \
 *   D E    > それぞれ 8 ビット。組にして 16 ビットでも使える: BC、DE、HL
 *   H L   /
 *   SP    スタックポインタ。スタックは下に向かって伸びる
 *   PC    次の命令のアドレス
 *
 * 中心になるのは HL。レジスタを指定できる命令なら、どこでも代わりに"(HL)"、
 * つまり HL が指すメモリのバイトを指定できる。レジスタが 3 つしかなく、
 * ゼロページを使って動く 6502 と比べると、プログラムはずっと多くのものを CPU の
 * 中に置いておける。
 *
 * F の上位 4 ビットに、4 つのフラグがある。下位 4 ビットは常に 0。
 *
 *   Z $80  結果が 0 だった
 *   N $40  最後の演算が引き算だった        \ この 2 つを見るのは
 *   H $20  ビット 3 からの桁上がり         / DAA だけ
 *   C $10  ビット 7 からの桁上がり
 *
 * == オペコードの組み立て ==
 *
 * オペコードの表は、8 進数で見ると規則がわかる。$40〜$7F は「レジスタから
 * レジスタへのコピー」で、コピー先が 3 ビット、コピー元が 3 ビット。$80〜$BF は
 * 「A を使う計算」で、演算の種類が 3 ビット、オペランドが 3 ビット。この 3
 * ビットの意味は、いつも同じ。
 *
 *   0 B   1 C   2 D   3 E   4 H   5 L   6 (HL)   7 A
 *
 * そのため、下のコードでは、表の半分が 2 行で済む。$CB は
 * プレフィックスで、さらに 256 個の命令（シフトと、ビット単位の操作）が続く。
 * こちらも、すべてが同じような規則でできている。
 *
 * == タイミング ==
 *
 * どの処理も、4 クロックの倍数の時間がかかる。この 4 クロックをマシンサイクル、
 * 「M サイクル」といい、およそ 1 マイクロ秒にあたる。1 回の M サイクルに、CPU
 * は 1 バイト読むか、1 バイト書くか、内部の処理をする。このファイルは、実機と
 * まったく同じ順番で read()、write()、idle()を呼ぶ。M サイクル 1 回が呼び出し 1
 * 回で、そのたびにバスがゲーム機のほかの部分を進める。タイミングについては、
 * これがすべて。命令の長さの表は、どこにも必要ない。
 *
 * 本物のチップは、命令を重ねて実行する。今の命令が CPU の内部で最後の処理をして
 * いる間に、次のオペコードをフェッチする。各命令が自分のフェッチから始まると
 * 考えても、バスに現れる順番は同じで、そのほうがわかりやすい。重なりが表に出る
 * のは、いくつかの特殊な場面（割り込みと HALT）だけで、そこではコメントで説明
 * する。
 *
 * テスト: SingleStepTests（全オペコード、各 1,000 通り、バスの動作も含む）、
 * blargg の cpu_instrs、instr_timing、mem_timing、mooneye の acceptance。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** What the CPU sees of the console. Each call down to stop() is at least one
 *  M-cycle.
 *  CPU から見たゲーム機。stop()までの呼び出しは、どれも M サイクル 1 回以上
 *  かかる。 */
export interface CpuBus {
  read(addr: number): number;
  write(addr: number, value: number): void;
  /** A cycle without a transfer. `addr` is what the CPU puts on the address
   *  lines meanwhile, which matters to one bug of the first Game Boy
   *  (ppu/oam-bug.ts).
   *  転送のないサイクル。`addr` は、その間に CPU がアドレス線に出している値。
   *  初代ゲームボーイの不具合の 1 つに関係する（ppu/oam-bug.ts）。 */
  idle(addr: number): void;
  /** Like read(), but the CPU also adds 1 to the address or subtracts it in
   *  the same cycle. Only the same bug cares.
   *  read()と同じだが、CPU が同じサイクルでアドレスに 1 を足すか、1 を引く。
   *  これも、同じ不具合にだけ関係する。 */
  readAndCount(addr: number): number;
  /** A cycle in which the CPU sleeps. Says whether something has woken it.
   *  CPU が眠っているサイクル。起こすものがあったかどうかを返す。 */
  sleep(): boolean;
  /** STOP was executed. Returns Stop.SkipByte, Stop.Sleep, both or 0.
   *  STOP が実行された。Stop.SkipByte、Stop.Sleep、その両方、または 0 を
   *  返す。 */
  stop(): number;
  /** An opcode has been fetched. This is where the Color's DMA can take the bus
   *  away from the CPU, which then stands still.
   *  オペコードをフェッチした。カラーの DMA は、ここで CPU からバスを取り上げる
   *  ことができる。その間、CPU は止まる。 */
  fetched(): void;
  /** Interrupts that have been requested (IF). This and the next two take no
   *  time.
   *  要求されている割り込み（IF）。これと次の 2 つには時間がかからない。 */
  requested(): number;
  /** ...that the program wants to hear of (IE)...
   *  プログラムが受け付ける割り込み（IE）。 */
  enabled(): number;
  /** ...and that are both. / その両方に当てはまるもの。 */
  pending(): number;
  /** Tell the hardware that the CPU has reacted to this one.
   *  この割り込みに CPU が応答したことを、ハードウェアに伝える。 */
  acknowledge(bit: number): void;
}

/** What becomes of the CPU after STOP. / STOP の後、CPU がどうなるか。 */
export const enum Stop {
  /** The byte after the opcode is ignored.
   *  オペコードの次のバイトを無視する。 */
  SkipByte = 1,
  /** It sleeps, as after HALT. / HALT の後と同じように眠る。 */
  Sleep = 2,
}

const Z = 0x80;
const N = 0x40;
const H = 0x20;
const C = 0x10;

export const NOTHING = -1;

export class Cpu {
  a = 0;
  f = 0;
  b = 0;
  c = 0;
  d = 0;
  e = 0;
  h = 0;
  l = 0;
  sp = 0;
  pc = 0;

  /** "Interrupt master enable". Not a register: only EI, DI, RETI and taking
   *  an interrupt change it.
   *  「割り込みマスター許可」（interrupt master enable）。レジスタではない。
   *  EI、DI、RETI と、割り込みの受け付けだけがこれを変える。 */
  ime = false;
  /** EI works with a delay of one instruction. So "EI, RET" returns before the
   *  next interrupt comes, and interrupts can't pile up on the stack.
   *  EI は 1 命令遅れて効く。そのため、"EI, RET"なら、次の割り込みが来る前に
   *  戻れる。割り込みがスタックにたまっていくことはない。 */
  imeSoon = false;
  /** HALT: asleep until an interrupt is requested.
   *  HALT: 割り込みが要求されるまで眠る。 */
  halted = false;
  /** The next opcode fetch forgets to move on (see halt()).
   *  次のオペコードのフェッチで、PC が進まない（halt()を参照）。 */
  haltBug = false;
  /** An opcode that was fetched ahead of time, or NOTHING.
   *  先にフェッチしてあるオペコード。なければ NOTHING。 */
  early = NOTHING;
  /** One of eleven opcodes that don't exist. The CPU hangs until the console
   *  is switched off.
   *  存在しない 11 個のオペコードの 1 つを実行した。電源を切るまで、CPU は止
   *  まったままになる。 */
  locked = false;

  /**
   * Called for LD B,B, which does nothing. Test ROMs use it to say "finished",
   * and debuggers as a breakpoint.
   *
   * 何もしない命令 LD B,B で呼ばれる。テスト ROM は「終わった」という合図に、
   * デバッガはブレークポイントに使う。
   */
  onBreakpoint: (() => void) | null = null;

  constructor(private readonly bus: CpuBus) {}

  // ---- register pairs / レジスタの組 ---------------------------------------

  get bc(): number {
    return (this.b << 8) | this.c;
  }
  set bc(v: number) {
    this.b = (v >> 8) & 0xff;
    this.c = v & 0xff;
  }
  get de(): number {
    return (this.d << 8) | this.e;
  }
  set de(v: number) {
    this.d = (v >> 8) & 0xff;
    this.e = v & 0xff;
  }
  get hl(): number {
    return (this.h << 8) | this.l;
  }
  set hl(v: number) {
    this.h = (v >> 8) & 0xff;
    this.l = v & 0xff;
  }

  /** The operand that three bits of an opcode stand for. (HL) costs a read.
   *  オペコードの 3 ビットが表すオペランド。(HL) なら読み込みが 1 回必要。 */
  private get(index: number): number {
    switch (index) {
      case 0: return this.b;
      case 1: return this.c;
      case 2: return this.d;
      case 3: return this.e;
      case 4: return this.h;
      case 5: return this.l;
      case 6: return this.bus.read(this.hl);
      default: return this.a;
    }
  }

  private set(index: number, v: number): void {
    switch (index) {
      case 0: this.b = v; break;
      case 1: this.c = v; break;
      case 2: this.d = v; break;
      case 3: this.e = v; break;
      case 4: this.h = v; break;
      case 5: this.l = v; break;
      case 6: this.bus.write(this.hl, v); break;
      default: this.a = v;
    }
  }

  /** Two bits of an opcode stand for a pair.
   *  オペコードの 2 ビットが、レジスタの組を表す。 */
  private getPair(index: number): number {
    switch (index) {
      case 0: return this.bc;
      case 1: return this.de;
      case 2: return this.hl;
      default: return this.sp;
    }
  }

  private setPair(index: number, v: number): void {
    switch (index) {
      case 0: this.bc = v; break;
      case 1: this.de = v; break;
      case 2: this.hl = v; break;
      default: this.sp = v & 0xffff;
    }
  }

  /** ...and two for a condition: NZ, Z, NC, C.
   *  2 ビットが条件を表すこともある。NZ、Z、NC、C。 */
  private condition(index: number): boolean {
    const flag = this.f & (index & 2 ? C : Z);
    return index & 1 ? flag !== 0 : flag === 0;
  }

  // ---- reading the program, and the stack / プログラムの読み込みとスタック ----

  /** The byte at PC, which moves on. / PC の場所のバイト。PC は次に進む。 */
  private next(): number {
    const v = this.bus.read(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return v;
  }

  /** Two bytes, the lower one first, as everywhere in this machine.
   *  2 バイト。このゲーム機ではどこでも、下位が先。 */
  private next16(): number {
    const low = this.next();
    return low | (this.next() << 8);
  }

  private push(v: number): void {
    // The stack pointer moves before each write. For the first one, that
    // takes a cycle of its own.
    // スタックポインタは、書き込みの前に動く。1 回目の前だけ、そのための
    // サイクルが必要になる。
    this.bus.idle(this.sp);
    this.sp = (this.sp - 1) & 0xffff;
    this.bus.write(this.sp, v >> 8);
    this.sp = (this.sp - 1) & 0xffff;
    this.bus.write(this.sp, v & 0xff);
  }

  private pop(): number {
    const low = this.bus.readAndCount(this.sp);
    this.sp = (this.sp + 1) & 0xffff;
    const high = this.bus.read(this.sp);
    this.sp = (this.sp + 1) & 0xffff;
    return (high << 8) | low;
  }

  // ==========================================================================
  // One step / 1 ステップ
  // ==========================================================================

  /** Execute one instruction, take an interrupt, or sleep for one cycle.
   *  命令を 1 つ実行するか、割り込みを受け付けるか、1 サイクル眠る。 */
  step(): void {
    if (this.halted) {
      if (this.bus.sleep()) this.halted = false;
      return;
    }
    if (this.locked) {
      this.bus.idle(this.pc);
      return;
    }

    // After HALT, the opcode is here already; see halt().
    // HALT の後は、オペコードがもうここにある。halt()を参照。
    const op = this.early === NOTHING ? this.bus.read(this.pc) : this.early;
    this.early = NOTHING;
    this.bus.fetched();
    // A request that arrives during the fetch is in time. But if EI was the
    // last instruction, its effect comes too late for this one.
    // フェッチの間に届いた要求は間に合う。ただし、直前の命令が EI だった場合、
    // その効果はこの命令には間に合わない。
    const interrupt = this.ime && this.bus.pending() !== 0;
    if (this.imeSoon) {
      this.imeSoon = false;
      this.ime = true;
    }
    if (interrupt) {
      this.interrupt();
      return;
    }
    if (this.haltBug) this.haltBug = false;
    else this.pc = (this.pc + 1) & 0xffff;
    this.execute(op);
  }

  /**
   * Call the handler of the most important interrupt. Five cycles:
   *
   *   1  the next opcode, just fetched by step(), is thrown away
   *   2  PC goes back to that opcode
   *   3  the stack pointer moves          \
   *   4  upper half of PC to the stack     > as in push()
   *   5  lower half of PC to the stack    /
   *
   * Which interrupt it is gets decided at the last moment, in the fifth cycle
   * (Gambatte: irq_precedence/late_m0irq_vs_tima). That has a strange
   * consequence. If SP is $0000, the fourth cycle writes to $FFFF, which is IE.
   * It can switch off the very interrupt that is being taken. If no other one
   * is waiting then, the CPU jumps to $0000. A change of IE in the fifth cycle
   * comes too late (mooneye: acceptance/interrupts/ie_push).
   *
   * 最も優先順位の高い割り込みのハンドラを呼ぶ。5 サイクルかかる。
   *
   *   1  step()がフェッチしたばかりの次のオペコードを捨てる
   *   2  PC を、そのオペコードに戻す
   *   3  スタックポインタが動く             \
   *   4  PC の上位バイトをスタックに書く     > push()と同じ
   *   5  PC の下位バイトをスタックに書く    /
   *
   * どの割り込みになるかは、最後の瞬間、5 サイクル目に決まる（Gambatte:
   * irq_precedence/late_m0irq_vs_tima）。そのため、奇妙なことが起こりうる。SP
   * が $0000 だと、4 サイクル目の書き込み先は $FFFF、つまり IE になる。今
   * 受け付けている割り込みを、ここで禁止してしまうことがある。このとき、ほかに
   * 待っている割り込みがなければ、CPU は $0000 に飛ぶ。5 サイクル目に IE が変
   * わっても、もう間に合わない（mooneye: acceptance/interrupts/ie_push）。
   */
  private interrupt(): void {
    this.ime = false;
    this.bus.idle(this.pc);
    this.bus.idle(this.sp);
    this.sp = (this.sp - 1) & 0xffff;
    this.bus.write(this.sp, this.pc >> 8);
    const enabled = this.bus.enabled();
    this.sp = (this.sp - 1) & 0xffff;
    this.bus.write(this.sp, this.pc & 0xff);
    const pending = this.bus.requested() & enabled;

    if (pending === 0) {
      this.pc = 0;
      return;
    }
    const bit = pending & -pending; // the lowest bit that is set / 1 になっている、最も下のビット
    this.bus.acknowledge(bit);
    this.pc = 0x40 + 8 * (31 - Math.clz32(bit));
  }

  /**
   * HALT stops the CPU's clock until an interrupt is requested. That is how a
   * game waits for the next frame, and why its batteries last: a program that
   * waits in a loop instead uses noticeably more power.
   *
   * It wakes up even with IME off; then no handler is called and the program
   * simply goes on.
   *
   * This is the one instruction where the overlap shows (see "Timing" above):
   * the next opcode is fetched before HALT decides what to do. If an interrupt
   * is waiting by then, the CPU doesn't go to sleep at all, and stumbles. It
   * has the opcode, but PC hasn't moved on, so that byte is used twice (blargg:
   * halt_bug; AGE: halt/halt-m0-interrupt).
   *
   * HALT は、割り込みが要求されるまで CPU のクロックを止める。ゲームはこれで次
   * のフレームを待つ。電池が長持ちするのもこのためで、ループで待つプログラム
   * は、目に見えて多くの電力を使う。
   *
   * IME がオフでも起きる。その場合、ハンドラは呼ばれず、プログラムがそのまま
   * 続く。
   *
   * 命令の重なり（上の「タイミング」を参照）が表に出るのは、この命令だけ。HALT
   * がどうするかを決める前に、次のオペコードがフェッチされる。その時点で
   * 割り込みが待っていると、CPU はまったく眠らず、つまずく。オペコードは手元に
   * あるのに PC が進んでいないので、同じバイトを 2 回使ってしまう（blargg:
   * halt_bug、AGE: halt/halt-m0-interrupt）。
   */
  private halt(): void {
    this.early = this.bus.read(this.pc);
    if (this.bus.pending() === 0) {
      this.halted = true;
    } else if (this.ime) {
      // "EI, HALT" with an interrupt waiting: it is taken before HALT has done
      // its work, so afterwards HALT is executed again (SameSuite:
      // interrupt/ei_delay_halt).
      // 割り込みが待っているときの"EI, HALT"。HALT の処理が終わる前に割り込みが
      // 受け付けられるので、戻ってきた後、HALT がもう一度実行される（SameSuite:
      // interrupt/ei_delay_halt）。
      this.pc = (this.pc - 1) & 0xffff;
    } else {
      this.haltBug = true;
    }
  }

  /** Much like HALT, but the bus decides what it means (see stop() there).
   *  HALT に似ているが、どういう意味になるかはバスが決める（bus.ts の stop()を
   *  参照）。 */
  private stop(): void {
    const result = this.bus.stop();
    if (result & Stop.SkipByte) this.pc = (this.pc + 1) & 0xffff;
    if (result & Stop.Sleep) {
      this.halted = true;
      this.early = this.bus.read(this.pc);
    }
  }

  // ==========================================================================
  // Arithmetic / 算術演算
  // ==========================================================================

  /** The eight operations with A, by the three bits that select them.
   *  A を使う 8 種類の演算。選ぶのは 3 ビット。 */
  private alu(operation: number, v: number): void {
    const { a } = this;
    switch (operation) {
      case 0: this.a = this.add(v, 0); break; //              ADD
      case 1: this.a = this.add(v, (this.f & C) >> 4); break; // ADC, with carry / キャリーも足す
      case 2: this.a = this.subtract(v, 0); break; //         SUB
      case 3: this.a = this.subtract(v, (this.f & C) >> 4); break; // SBC
      case 4: //                                              AND
        this.a = a & v;
        this.f = (this.a ? 0 : Z) | H; // H is always set here, as on the Z80
                                       // Z80 と同じで、ここでは H が必ず 1 になる
        break;
      case 5: //                                              XOR
        this.a = a ^ v;
        this.f = this.a ? 0 : Z;
        break;
      case 6: //                                              OR
        this.a = a | v;
        this.f = this.a ? 0 : Z;
        break;
      default: //                                             CP
        this.subtract(v, 0); // a subtraction whose result nobody keeps / 結果を捨てる引き算
    }
  }

  private add(v: number, carry: number): number {
    const sum = this.a + v + carry;
    this.f =
      ((sum & 0xff) === 0 ? Z : 0) |
      ((this.a & 0xf) + (v & 0xf) + carry > 0xf ? H : 0) |
      (sum > 0xff ? C : 0);
    return sum & 0xff;
  }

  private subtract(v: number, borrow: number): number {
    const difference = this.a - v - borrow;
    this.f =
      ((difference & 0xff) === 0 ? Z : 0) |
      N |
      ((this.a & 0xf) - (v & 0xf) - borrow < 0 ? H : 0) |
      (difference < 0 ? C : 0);
    return difference & 0xff;
  }

  /** INC and DEC leave the carry alone, so that loops over long numbers can
   *  count without losing it.
   *  INC と DEC はキャリーを変えない。長い数を扱うループでも、キャリーを失わず
   *  に回数を数えられる。 */
  private increment(v: number): number {
    const result = (v + 1) & 0xff;
    this.f = (this.f & C) | (result ? 0 : Z) | ((v & 0xf) === 0xf ? H : 0);
    return result;
  }

  private decrement(v: number): number {
    const result = (v - 1) & 0xff;
    this.f = (this.f & C) | (result ? 0 : Z) | N | ((v & 0xf) === 0 ? H : 0);
    return result;
  }

  /** ADD HL,pair. The adder is eight bits wide, so this takes a second cycle
   *  for the upper half. That is also where H and C come from.
   *  ADD HL,組。加算器は 8 ビットなので、上位バイトのためにもう 1 サイクル
   *  かかる。H と C も、上位バイトの計算で決まる。 */
  private addToHl(v: number): void {
    const { hl } = this;
    this.bus.idle(this.pc);
    const sum = hl + v;
    this.f =
      (this.f & Z) |
      ((hl & 0xfff) + (v & 0xfff) > 0xfff ? H : 0) |
      (sum > 0xffff ? C : 0);
    this.hl = sum;
  }

  /** SP plus a signed byte. The flags come from adding the lower halves
   *  without a sign, whichever direction it goes.
   *  SP と、符号付きの 1 バイトの和。フラグは、足すか引くかに関係なく、下位
   *  バイトどうしを符号なしで足した結果で決まる。 */
  private spPlus(offset: number): number {
    const { sp } = this;
    this.f =
      ((sp & 0xf) + (offset & 0xf) > 0xf ? H : 0) |
      ((sp & 0xff) + offset > 0xff ? C : 0);
    return (sp + ((offset << 24) >> 24)) & 0xffff;
  }

  /**
   * DAA, "decimal adjust". Scores are often kept with one decimal digit in
   * each half of a byte, because that is easy to draw. After adding or
   * subtracting such numbers the ordinary way, digits may have run past 9.
   * This repairs them, and is the only use for the N and H flags: they say
   * what happened before.
   *
   * DAA（decimal adjust、10 進補正）。スコアは、1 バイトの上位と下位に 10 進数
   * を 1 桁ずつ入れて持つことが多い。画面に表示しやすいからだ。そういう数を普通
   * に足したり引いたりすると、桁が 9 を超えることがある。それを直すのがこの
   * 命令。N と H のフラグを使うのもここだけで、直前に何をしたかを伝えている。
   */
  private decimalAdjust(): void {
    let correction = 0;
    let carry = this.f & C;
    if (this.f & N) {
      if (this.f & H) correction |= 0x06;
      if (carry) correction |= 0x60;
      this.a = (this.a - correction) & 0xff;
    } else {
      if (this.f & H || (this.a & 0xf) > 9) correction |= 0x06;
      if (carry || this.a > 0x99) {
        correction |= 0x60;
        carry = C;
      }
      this.a = (this.a + correction) & 0xff;
    }
    this.f = (this.a ? 0 : Z) | (this.f & N) | carry;
  }

  /** The eight ways to shift, by the three bits that select them.
   *  8 種類のシフト。選ぶのは 3 ビット。 */
  private shift(operation: number, v: number): number {
    const carry = (this.f & C) >> 4;
    let result: number;
    let out: number; // the bit that falls out goes to the carry / はみ出したビットはキャリーに入る
    switch (operation) {
      case 0: // RLC: around in a circle, to the left / RLC: 左に回転
        out = v >> 7;
        result = (v << 1) | out;
        break;
      case 1: // RRC: the same to the right / RRC: 右に回転
        out = v & 1;
        result = (v >> 1) | (out << 7);
        break;
      case 2: // RL: a circle of nine bits, with the carry as the ninth
              // RL: キャリーを 9 ビット目とした左回転
        out = v >> 7;
        result = (v << 1) | carry;
        break;
      case 3: // RR
        out = v & 1;
        result = (v >> 1) | (carry << 7);
        break;
      case 4: // SLA: times two / SLA: 2 倍
        out = v >> 7;
        result = v << 1;
        break;
      case 5: // SRA: halves a signed number (bit 7 stays)
              // SRA: 符号付きの数を半分にする（ビット 7 は残る）
        out = v & 1;
        result = (v >> 1) | (v & 0x80);
        break;
      case 6: // SWAP: exchange the halves. Sharp's own; the Z80 doesn't have it.
              // SWAP: 上位と下位を入れ替える。シャープ独自の命令で、Z80 にはない
        out = 0;
        result = (v >> 4) | (v << 4);
        break;
      default: // SRL: halves an unsigned number / SRL: 符号なしの数を半分にする
        out = v & 1;
        result = v >> 1;
    }
    result &= 0xff;
    this.f = (result ? 0 : Z) | (out ? C : 0);
    return result;
  }

  // ==========================================================================
  // The instructions / 命令
  // ==========================================================================

  private jumpRelative(): void {
    const offset = (this.next() << 24) >> 24; // signed / 符号付き
    this.bus.idle(this.pc);
    this.pc = (this.pc + offset) & 0xffff;
  }

  private jump(): void {
    const target = this.next16();
    this.bus.idle(this.pc);
    this.pc = target;
  }

  private call(): void {
    const target = this.next16();
    this.push(this.pc);
    this.pc = target;
  }

  private return(): void {
    const target = this.pop();
    this.bus.idle(this.pc);
    this.pc = target;
  }

  private execute(op: number): void {
    const { bus } = this;

    // $40-$7F: LD target,source. Where both would be (HL), there is HALT.
    // $40〜$7F: LD コピー先,コピー元。両方が (HL) になるはずの場所には、HALT が
    // ある。
    if (op >= 0x40 && op < 0x80) {
      if (op === 0x76) this.halt();
      else {
        this.set((op >> 3) & 7, this.get(op & 7));
        if (op === 0x40) this.onBreakpoint?.();
      }
      return;
    }
    // $80-$BF: calculate with A and a register.
    // $80〜$BF: A とレジスタの計算。
    if (op >= 0x80 && op < 0xc0) {
      this.alu((op >> 3) & 7, this.get(op & 7));
      return;
    }

    switch (op) {
      // ---- $00-$3F: loading, counting, short jumps / $00〜$3F: ロード、増減、短いジャンプ ----
      case 0x00: break; // NOP

      case 0x10: this.stop(); break;

      case 0x18: this.jumpRelative(); break; // JR
      case 0x20: case 0x28: case 0x30: case 0x38: // JR condition / JR 条件
        if (this.condition((op >> 3) & 3)) this.jumpRelative();
        else this.next();
        break;

      case 0x01: case 0x11: case 0x21: case 0x31: // LD pair,number / LD 組,数値
        this.setPair(op >> 4, this.next16());
        break;

      case 0x02: bus.write(this.bc, this.a); break; // LD (BC),A
      case 0x12: bus.write(this.de, this.a); break; // LD (DE),A
      case 0x0a: this.a = bus.read(this.bc); break; // LD A,(BC)
      case 0x1a: this.a = bus.read(this.de); break; // LD A,(DE)

      // Copying a block of memory: HL moves on by itself, in the same cycle.
      // メモリのブロックをコピーするための命令。同じサイクルの中で、HL が自動的
      // に進む。
      case 0x22: bus.write(this.hl, this.a); this.hl++; break; // LD (HL+),A
      case 0x32: bus.write(this.hl, this.a); this.hl--; break; // LD (HL-),A
      case 0x2a: this.a = bus.readAndCount(this.hl); this.hl++; break; // LD A,(HL+)
      case 0x3a: this.a = bus.readAndCount(this.hl); this.hl--; break; // LD A,(HL-)

      // INC/DEC of a pair. Not done by the ALU but by the unit that also
      // moves PC and SP, so there are no flags, and the address lines show the
      // number meanwhile.
      // レジスタの組の INC と DEC。ALU ではなく、PC や SP を動かす回路が行う。
      // そのためフラグは変わらず、その間、この値がアドレス線に出る。
      case 0x03: case 0x13: case 0x23: case 0x33: {
        const v = this.getPair(op >> 4);
        bus.idle(v);
        this.setPair(op >> 4, v + 1);
        break;
      }
      case 0x0b: case 0x1b: case 0x2b: case 0x3b: {
        const v = this.getPair(op >> 4);
        bus.idle(v);
        this.setPair(op >> 4, v - 1);
        break;
      }
      case 0x09: case 0x19: case 0x29: case 0x39: // ADD HL,pair / ADD HL,組
        this.addToHl(this.getPair(op >> 4));
        break;

      // INC, DEC and LD with a number, for each of the eight operands.
      // INC、DEC、数値の LD。8 種類のオペランドごとにある。
      case 0x04: case 0x0c: case 0x14: case 0x1c: case 0x24: case 0x2c: case 0x34: case 0x3c:
        this.set(op >> 3, this.increment(this.get(op >> 3)));
        break;
      case 0x05: case 0x0d: case 0x15: case 0x1d: case 0x25: case 0x2d: case 0x35: case 0x3d:
        this.set(op >> 3, this.decrement(this.get(op >> 3)));
        break;
      case 0x06: case 0x0e: case 0x16: case 0x1e: case 0x26: case 0x2e: case 0x36: case 0x3e:
        this.set(op >> 3, this.next());
        break;

      // The four rotations of A from the 8080: a byte shorter than their
      // twins behind $CB, and they always clear Z.
      // 8080 から受け継いだ、A の 4 種類の回転。$CB の後ろにある同じ命令より 1
      // バイト短く、Z は常に 0 になる。
      case 0x07: case 0x0f: case 0x17: case 0x1f:
        this.a = this.shift(op >> 3, this.a);
        this.f &= C;
        break;

      case 0x08: { // LD (number),SP / LD (数値),SP
        const addr = this.next16();
        bus.write(addr, this.sp & 0xff);
        bus.write((addr + 1) & 0xffff, this.sp >> 8);
        break;
      }

      case 0x27: this.decimalAdjust(); break; // DAA
      case 0x2f: // CPL: flip all bits of A / CPL: A の全ビットを反転
        this.a ^= 0xff;
        this.f |= N | H;
        break;
      case 0x37: this.f = (this.f & Z) | C; break; // SCF: set the carry / SCF: キャリーを 1 にする
      case 0x3f: this.f = (this.f & (Z | C)) ^ C; break; // CCF: flip it / CCF: キャリーを反転する

      // ---- $C0-$FF: calls, stack, long jumps, hardware registers / $C0〜$FF: 呼び出し、スタック、長いジャンプ、レジスタ ----
      case 0xc3: this.jump(); break; // JP
      case 0xc2: case 0xca: case 0xd2: case 0xda: // JP condition / JP 条件
        if (this.condition((op >> 3) & 3)) this.jump();
        else this.next16();
        break;
      case 0xe9: this.pc = this.hl; break; // JP HL

      case 0xcd: this.call(); break; // CALL
      case 0xc4: case 0xcc: case 0xd4: case 0xdc: // CALL condition / CALL 条件
        if (this.condition((op >> 3) & 3)) this.call();
        else this.next16();
        break;

      case 0xc9: this.return(); break; // RET
      case 0xc0: case 0xc8: case 0xd0: case 0xd8: // RET condition / RET 条件
        bus.idle(this.pc); // here the decision takes a cycle
                           // ここでは、条件の判定に 1 サイクルかかる
        if (this.condition((op >> 3) & 3)) this.return();
        break;
      case 0xd9: // RETI: return from an interrupt handler, without EI's delay
                 // RETI: 割り込みハンドラから戻る。EI のような遅れはない
        this.return();
        this.ime = true;
        break;

      // RST: a call to one of eight fixed addresses, in one byte. Games put
      // what they call most often there. $FF is one of them, which is why a
      // program that got lost in empty memory ends up at $38.
      // RST: 決まった 8 つのアドレスのどれかを、1 バイトの命令で呼ぶ。ゲーム
      // は、最もよく呼ぶものをそこに置く。$FF もその 1 つなので、空のメモリに
      // 迷い込んだプログラムは $38 にたどり着く。
      case 0xc7: case 0xcf: case 0xd7: case 0xdf: case 0xe7: case 0xef: case 0xf7: case 0xff:
        this.push(this.pc);
        this.pc = op & 0x38;
        break;

      case 0xc1: this.bc = this.pop(); break; // POP
      case 0xd1: this.de = this.pop(); break;
      case 0xe1: this.hl = this.pop(); break;
      case 0xf1: {
        const v = this.pop();
        this.a = v >> 8;
        this.f = v & 0xf0; // the lower half of F doesn't exist / F の下位 4 ビットは存在しない
        break;
      }
      case 0xc5: this.push(this.bc); break; // PUSH
      case 0xd5: this.push(this.de); break;
      case 0xe5: this.push(this.hl); break;
      case 0xf5: this.push((this.a << 8) | this.f); break;

      // Calculate with A and a number. / A と数値の計算。
      case 0xc6: case 0xce: case 0xd6: case 0xde: case 0xe6: case 0xee: case 0xf6: case 0xfe:
        this.alu((op >> 3) & 7, this.next());
        break;

      // The hardware registers are all at $FFxx, so there are short ways to
      // get there. (The Z80 has a separate address space for this.)
      // ハードウェアのレジスタはすべて $FFxx にあるので、短い書き方が用意されて
      // いる。（Z80 では、これに別のアドレス空間を使う。）
      case 0xe0: bus.write(0xff00 | this.next(), this.a); break; // LDH (number),A / LDH (数値),A
      case 0xf0: this.a = bus.read(0xff00 | this.next()); break; // LDH A,(number) / LDH A,(数値)
      case 0xe2: bus.write(0xff00 | this.c, this.a); break; //      LD (C),A
      case 0xf2: this.a = bus.read(0xff00 | this.c); break; //      LD A,(C)
      case 0xea: bus.write(this.next16(), this.a); break; //        LD (number),A / LD (数値),A
      case 0xfa: this.a = bus.read(this.next16()); break; //        LD A,(number) / LD A,(数値)

      case 0xe8: { // ADD SP,signed number / ADD SP,符号付きの数値
        const offset = this.next();
        bus.idle(this.pc);
        bus.idle(this.pc);
        this.sp = this.spPlus(offset);
        break;
      }
      case 0xf8: { // LD HL,SP + signed number / LD HL,SP + 符号付きの数値
        const offset = this.next();
        bus.idle(this.pc);
        this.hl = this.spPlus(offset);
        break;
      }
      case 0xf9: // LD SP,HL
        bus.idle(this.hl);
        this.sp = this.hl;
        break;

      case 0xf3: // DI works at once, and takes back an EI just before it
                 // DI はすぐに効き、直前の EI も取り消す
        this.ime = this.imeSoon = false;
        break;
      case 0xfb: this.imeSoon = true; break; // EI

      case 0xcb: this.executeCb(this.next()); break;

      default: // $D3 $DB $DD $E3 $E4 $EB $EC $ED $F4 $FC $FD
        this.locked = true;
    }
  }

  /** The second table, behind the prefix $CB. The upper two bits select what
   *  to do, the next three which bit or which shift, the last three with what.
   *  プレフィックス $CB の後ろの、2 つ目の表。上位 2 ビットは何をするか、次の 3
   *  ビットはどのビットかどのシフトか、最後の 3 ビットは対象を選ぶ。 */
  private executeCb(op: number): void {
    const what = (op >> 3) & 7;
    const operand = op & 7;
    const v = this.get(operand);
    switch (op >> 6) {
      case 0: this.set(operand, this.shift(what, v)); break;
      case 1: // BIT: is that bit 0? Nothing is written back.
              // BIT: そのビットは 0 か。結果は書き戻さない
        this.f = (this.f & C) | H | (v & (1 << what) ? 0 : Z);
        break;
      case 2: this.set(operand, v & ~(1 << what)); break; // RES: clear it / RES: 0 にする
      default: this.set(operand, v | (1 << what)); //        SET / SET: 1 にする
    }
  }

  // ---- savestate / ステートセーブ --------------------------------------------

  saveState(w: StateWriter): void {
    w.u8(this.a);
    w.u8(this.f);
    w.u16(this.bc);
    w.u16(this.de);
    w.u16(this.hl);
    w.u16(this.sp);
    w.u16(this.pc);
    w.bool(this.ime);
    w.bool(this.imeSoon);
    w.bool(this.halted);
    w.bool(this.haltBug);
    w.bool(this.locked);
    w.i32(this.early);
  }

  loadState(r: StateReader): void {
    this.a = r.u8();
    this.f = r.u8();
    this.bc = r.u16();
    this.de = r.u16();
    this.hl = r.u16();
    this.sp = r.u16();
    this.pc = r.u16();
    this.ime = r.bool();
    this.imeSoon = r.bool();
    this.halted = r.bool();
    this.haltBug = r.bool();
    this.locked = r.bool();
    this.early = r.i32();
  }
}
