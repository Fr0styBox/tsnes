/**
 * The 2A03's CPU core — a Ricoh-licensed MOS 6502 with the BCD (decimal
 * arithmetic) circuitry disconnected.
 *
 * == How cycle accuracy works here ==
 *
 * A real 6502 touches the bus on *every single cycle* — there is no such
 * thing as an idle cycle, only reads nobody cares about ("dummy" reads)
 * and the occasional dummy write. We exploit that: every call to read()/
 * write() below costs exactly one CPU cycle, and the Bus advances the
 * rest of the machine (3 PPU dots, 1 APU cycle) inside each access. Get
 * the *sequence of bus accesses* right and the timing is right by
 * construction — including the weird stuff test ROMs probe:
 *
 *   - indexed reads that cross a page do a dummy read at the un-carried
 *     address first (LDA $80FF,X reads $8004 before $8104);
 *   - indexed *writes* and read-modify-writes always do that dummy read,
 *     page cross or not;
 *   - RMW instructions write the unmodified value back before the new
 *     one (INC $2000 writes the old byte to the PPU first!);
 *   - implied-mode instructions burn their second cycle on a read of the
 *     next opcode byte that gets thrown away.
 *
 * == Interrupts ==
 *
 * The 6502 decides whether to service an interrupt by *polling* internal
 * signals at the end of each instruction — but the signals it examines
 * are one cycle stale. We model that with a tiny pipeline: the Bus calls
 * pollInterrupts() at the end of every cycle; the value computed one
 * cycle before the instruction's final cycle (`pollPrev`) is what the
 * instruction-end check consults. That single mechanism reproduces a
 * whole family of documented behaviors without special cases:
 *
 *   - CLI/SEI/PLP change the I flag *after* the poll point, so their
 *     effect on IRQs is delayed by one instruction;
 *   - RTI restores P two cycles before it finishes, so it is NOT delayed;
 *   - a taken branch ignores an IRQ that asserts during its final cycle
 *     (blargg's 5-branch_delays_irq);
 *   - NMIs are recognized at the same boundary, edge-triggered.
 *
 * BRK and hardware interrupts share the same 7-cycle sequence, which is
 * how an NMI can "hijack" a BRK: if the NMI edge lands before the vector
 * fetch, the sequence reads $FFFA instead of $FFFE — with the B flag
 * already pushed as if it were a BRK. Test 2-nmi_and_brk checks this.
 *
 * References: https://www.nesdev.org/wiki/CPU_interrupts,
 * the "64doc" cycle-by-cycle guide, and Visual6502 traces.
 */

import type { Bus } from "../bus";
import type { StateReader, StateWriter, Serializable } from "../../shared/serialize";

const NMI_VECTOR = 0xfffa;
const RESET_VECTOR = 0xfffc;
const IRQ_VECTOR = 0xfffe;

export class Cpu implements Serializable {
  // ---- architectural registers ----
  // Accumulator and two index registers, 8 bits each: all the CPU has. Page
  // zero (addresses $00-$FF) has short, fast instructions and serves as extra
  // registers.
  a = 0;
  x = 0;
  y = 0;
  /** Stack pointer (low byte; the stack lives at $0100-$01FF). */
  sp = 0;
  pc = 0;

  // Flags kept unpacked (0/1) — composed into P only for push/pull.
  fC = 0;
  fZ = 0;
  fI = 0;
  /** Decimal flag: storable & pushable, but ADC/SBC ignore it (2A03!). */
  fD = 0;
  fV = 0;
  fN = 0;

  // ---- interrupt pipeline ----
  /** NMI is edge-triggered: latched here until serviced. */
  private nmiPending = false;
  private prevNmiLine = false;
  /** Poll results at end of the latest cycle / the cycle before it,
   *  kept per-source so the $2002 race can retract just the NMI. */
  private pollNowNmi = false;
  private pollNowIrq = false;
  private pollPrevNmi = false;
  private pollPrevIrq = false;
  /** Set by BRK so the post-instruction poll is skipped (the sequence
   *  itself never polls; NMIs wait for the handler's first instruction). */
  private suppressPoll = false;

  /** A JAM/KIL opcode wedges the CPU until reset. */
  jammed = false;

  constructor(private bus: Bus) {}

  // ==========================================================================
  // Bus access — THE timing primitive (1 cycle each).
  // ==========================================================================

  private read(addr: number): number {
    return this.bus.read(addr);
  }

  private write(addr: number, value: number): void {
    this.bus.write(addr, value);
  }

  /** Read the byte at PC and advance it. */
  private fetch(): number {
    const v = this.bus.read(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return v;
  }

  /**
   * Called by the Bus at the end of EVERY cpu cycle (including DMA
   * stalls) with the current level of the NMI and IRQ lines.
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
  // Top-level stepping
  // ==========================================================================

  /** Execute one instruction (or interrupt sequence). */
  step(): void {
    if (this.jammed) {
      // Wedged: keep the rest of the machine ticking, go nowhere.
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
    if (this.pollPrevNmi || this.pollPrevIrq) {
      this.interruptSequence();
    }
  }

  /**
   * The shared 7-cycle NMI/IRQ entry. The vector is chosen *late* (after
   * the pushes), so an NMI edge arriving during the first ~4 cycles
   * hijacks what started as an IRQ.
   */
  private interruptSequence(): void {
    this.read(this.pc); // dummy opcode fetch
    this.read(this.pc); // dummy operand fetch
    this.push(this.pc >> 8);
    this.push(this.pc & 0xff);
    this.push(this.composeP(0)); // B clear: hardware interrupt
    // Hijack check: the vector is chosen from the one-cycle-delayed NMI
    // view (the internal signal lags the edge), so an edge landing in
    // the last pre-vector cycle is too late and waits for the handler's
    // first instruction. blargg's 3-nmi_and_irq measures the window.
    const useNmi = this.pollPrevNmi;
    if (useNmi) this.nmiPending = false;
    this.fI = 1;
    const vector = useNmi ? NMI_VECTOR : IRQ_VECTOR;
    const lo = this.read(vector);
    const hi = this.read(vector + 1);
    this.pc = (hi << 8) | lo;
    // No trailing poll bookkeeping needed: the sequence's own cycles ran
    // through pollInterrupts() with I=1 from the P push onward.
  }

  /**
   * RESET: internally the same sequence as an interrupt, but with the
   * stack writes converted to reads (SP still decrements 3 times — this
   * is why SP lands at $FD from its power-on $00). Takes 7 cycles, which
   * is why nestest's first trace line says CYC:7.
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
  // Flag plumbing
  // ==========================================================================

  /** Set Z and N from a result; nearly every instruction does this. */
  private setZN(v: number): number {
    this.fZ = v === 0 ? 1 : 0;
    this.fN = (v >> 7) & 1;
    return v;
  }

  /** Compose P for a push. B (bit 4) only exists on the pushed copy:
   *  1 for BRK/PHP, 0 for NMI/IRQ. Bit 5 always reads 1. */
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
  // Addressing modes — each returns an effective address, paying its
  // exact cycle cost in bus reads along the way.
  // ==========================================================================

  /** Immediate: the operand's address IS the current PC. */
  private imm(): number {
    const addr = this.pc;
    this.pc = (this.pc + 1) & 0xffff;
    return addr;
  }

  // Zero page: a one-byte address.
  private zp(): number {
    return this.fetch();
  }

  /** zp,X / zp,Y: dummy read at the unindexed address while the adder
   *  works; the result wraps WITHIN page zero ($FF+1 → $00). */
  private zpIndexed(reg: number): number {
    const base = this.fetch();
    this.read(base);
    return (base + reg) & 0xff;
  }

  // Absolute: a two-byte address, low byte first.
  private abs(): number {
    const lo = this.fetch();
    return (this.fetch() << 8) | lo;
  }

  /**
   * abs,X / abs,Y. The 6502 adds the index to the low byte first and
   * speculatively reads from that possibly-wrong address. Reads only pay
   * the fix-up cycle when the page actually crossed; writes and RMWs
   * always pay it (the dummy read can have side effects — cpu_dummy_reads
   * checks both).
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

  /** (zp,X): dummy read at the pointer, index, then both pointer bytes —
   *  all of it confined to page zero with wraparound. */
  private izx(): number {
    let p = this.fetch();
    this.read(p);
    p = (p + this.x) & 0xff;
    const lo = this.read(p);
    const hi = this.read((p + 1) & 0xff);
    return (hi << 8) | lo;
  }

  /** (zp),Y: pointer fetch (page-zero wrapped), then indexed like abs,Y. */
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
  // Operation primitives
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
    // No decimal mode on the 2A03 — fD is storage only.
    const sum = this.a + v + this.fC;
    this.fC = sum > 0xff ? 1 : 0;
    // Overflow: both operands same sign, result different sign.
    this.fV = (~(this.a ^ v) & (this.a ^ sum) & 0x80) !== 0 ? 1 : 0;
    this.a = this.setZN(sum & 0xff);
  }

  private sbc(v: number): void {
    this.adc(v ^ 0xff); // A - M - !C  ==  A + ~M + C
  }

  // A subtraction that only sets flags. Carry set means reg >= v.
  private compare(reg: number, v: number): void {
    this.fC = reg >= v ? 1 : 0;
    this.setZN((reg - v) & 0xff);
  }

  // Z: do A and memory have a bit in common? V and N are simply bits 6 and 7
  // of memory, so status registers like $2002 can be tested without
  // disturbing A.
  private bit(v: number): void {
    this.fZ = (this.a & v) === 0 ? 1 : 0;
    this.fV = (v >> 6) & 1;
    this.fN = (v >> 7) & 1;
  }

  // Shift/rotate value transforms (used for both A and memory forms).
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
   * Conditional branch: 2 cycles untaken, 3 taken, 4 taken-with-page-
   * cross. (The RMW instructions' read/dummy-write/write pattern lives
   * inline in the *M methods below — kept closure-free for the hot path.)
   */
  private branch(taken: boolean): void {
    const off = this.fetch();
    if (!taken) return;
    const target = (this.pc + ((off << 24) >> 24)) & 0xffff;
    const crossed = (target & 0xff00) !== (this.pc & 0xff00);

    if (!crossed) {
      // THE branch quirk (blargg 5-branch_delays_irq): a taken branch
      // that stays in-page suppresses the interrupt poll of its final
      // cycle. Operationally: an interrupt whose first positive sample
      // was the end of cycle 2 gets erased from the poll pipeline here,
      // between cycle 2 and the final cycle — so the next instruction
      // runs first. (An NMI isn't lost: its edge latch stays set and
      // re-enters the pipeline on the next cycle's poll.)
      if (this.pollNowIrq && !this.pollPrevIrq) this.pollNowIrq = false;
      if (this.pollNowNmi && !this.pollPrevNmi) this.pollNowNmi = false;
    }

    // Cycle 3: dummy read at the not-yet-redirected PC while the adder
    // computes the new low byte.
    this.read(this.pc);
    if (crossed) {
      // Cycle 4 (page cross only): read at the half-fixed address.
      // Page-crossing branches poll normally — no quirk.
      this.read((this.pc & 0xff00) | (target & 0xff));
    }
    this.pc = target;
  }

  // ---- unofficial-opcode helpers ----

  /**
   * The SHA/SHX/SHY/TAS family stores (register AND high-byte-plus-one).
   * When the index crosses a page, the corrupted value also replaces the
   * address high byte. Unstable on silicon; we implement the dominant
   * documented behavior.
   *
   * The AND isn't deliberate: both values drive the same internal bus in
   * the same cycle, and a 0 wins over a 1. If a DMA halts the CPU on the
   * read right before the store, the high byte has left that bus by the
   * time the store happens, and the register is stored unmasked.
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

  /** abs,Y address for SH* ops — needs the pre-index base kept around. */
  private shAbsY(regs: number): void {
    const lo = this.fetch();
    const base = (this.fetch() << 8) | lo;
    const ea = (base + this.y) & 0xffff;
    this.read((base & 0xff00) | (ea & 0xff));
    this.shStore(regs, base, ea);
  }

  // ==========================================================================
  // The big dispatch. One case per opcode, grouped by operation; each
  // case spells out its bus traffic via the helpers above.
  // ==========================================================================

  // Convenience wrappers keep cases one-liners.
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
  /** NOP with an operand: performs the read, discards it. */
  private nopRead(addr: number): void {
    this.read(addr);
  }

  private execute(op: number): void {
    switch (op) {
      // ---- BRK / interrupts / jumps -------------------------------------
      case 0x00: {
        // BRK: 7 cycles. Pushes PC+2 (the padding byte is fetched and
        // skipped) and P with B set; vulnerable to NMI hijacking until
        // the vector fetch.
        this.fetch(); // padding byte
        this.push(this.pc >> 8);
        this.push(this.pc & 0xff);
        this.push(this.composeP(1));
        // Same delayed-view hijack window as interruptSequence() —
        // 2-nmi_and_brk counts exactly how many alignments hijack.
        const useNmi = this.pollPrevNmi;
        if (useNmi) this.nmiPending = false;
        this.fI = 1;
        const vector = useNmi ? NMI_VECTOR : IRQ_VECTOR;
        const lo = this.read(vector);
        const hi = this.read(vector + 1);
        this.pc = (hi << 8) | lo;
        this.suppressPoll = true; // sequences don't poll
        break;
      }
      case 0x4c: {
        // JMP abs: 3 cycles.
        const lo = this.fetch();
        this.pc = ((this.read(this.pc) << 8) | lo) & 0xffff;
        break;
      }
      case 0x6c: {
        // JMP (ind): 5 cycles, with the legendary page-wrap bug — the
        // pointer's high byte is fetched from the SAME page: a pointer
        // at $02FF reads $02FF and $0200, not $0300.
        const ptrLo = this.fetch();
        const ptrHi = this.fetch();
        const ptr = (ptrHi << 8) | ptrLo;
        const lo = this.read(ptr);
        const hi = this.read((ptr & 0xff00) | ((ptr + 1) & 0xff));
        this.pc = (hi << 8) | lo;
        break;
      }
      case 0x20: {
        // JSR: 6 cycles; pushes the address of its OWN last byte (RTS
        // adds one). The internal cycle 3 reads the stack pointlessly.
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
        // RTI: 6 cycles. P is restored mid-instruction (cycle 4) — this
        // is why RTI's I-flag change is NOT delayed like CLI/PLP's.
        this.read(this.pc);
        this.read(0x100 | this.sp);
        this.applyP(this.pull());
        const lo = this.pull();
        const hi = this.pull();
        this.pc = (hi << 8) | lo;
        break;
      }

      // ---- branches (relative) -------------------------------------------
      case 0x10: this.branch(this.fN === 0); break; // BPL
      case 0x30: this.branch(this.fN === 1); break; // BMI
      case 0x50: this.branch(this.fV === 0); break; // BVC
      case 0x70: this.branch(this.fV === 1); break; // BVS
      case 0x90: this.branch(this.fC === 0); break; // BCC
      case 0xb0: this.branch(this.fC === 1); break; // BCS
      case 0xd0: this.branch(this.fZ === 0); break; // BNE
      case 0xf0: this.branch(this.fZ === 1); break; // BEQ

      // ---- stack ----------------------------------------------------------
      case 0x48: this.read(this.pc); this.push(this.a); break; // PHA
      case 0x08: this.read(this.pc); this.push(this.composeP(1)); break; // PHP (B set!)
      case 0x68: // PLA
        this.read(this.pc);
        this.read(0x100 | this.sp);
        this.a = this.setZN(this.pull());
        break;
      case 0x28: // PLP — I-flag change delayed via the poll pipeline
        this.read(this.pc);
        this.read(0x100 | this.sp);
        this.applyP(this.pull());
        break;

      // ---- loads ------------------------------------------------------------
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

      // ---- stores -----------------------------------------------------------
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

      // ---- transfers (2 cycles: dummy read of next byte) ---------------------
      case 0xaa: this.read(this.pc); this.x = this.setZN(this.a); break; // TAX
      case 0xa8: this.read(this.pc); this.y = this.setZN(this.a); break; // TAY
      case 0x8a: this.read(this.pc); this.a = this.setZN(this.x); break; // TXA
      case 0x98: this.read(this.pc); this.a = this.setZN(this.y); break; // TYA
      case 0xba: this.read(this.pc); this.x = this.setZN(this.sp); break; // TSX
      case 0x9a: this.read(this.pc); this.sp = this.x; break; // TXS (no flags!)

      // ---- ALU: ORA/AND/EOR/ADC/SBC/CMP ---------------------------------------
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
      case 0xeb: this.sbcM(this.imm()); break; // unofficial USBC = SBC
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

      // ---- shifts/rotates ------------------------------------------------------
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

      // ---- inc/dec ---------------------------------------------------------------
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

      // ---- flag ops --------------------------------------------------------------
      case 0x18: this.read(this.pc); this.fC = 0; break; // CLC
      case 0x38: this.read(this.pc); this.fC = 1; break; // SEC
      case 0x58: this.read(this.pc); this.fI = 0; break; // CLI (delayed via poll)
      case 0x78: this.read(this.pc); this.fI = 1; break; // SEI (delayed via poll)
      case 0xb8: this.read(this.pc); this.fV = 0; break; // CLV
      case 0xd8: this.read(this.pc); this.fD = 0; break; // CLD
      case 0xf8: this.read(this.pc); this.fD = 1; break; // SED

      // ---- NOPs, official and otherwise -------------------------------------------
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

      // ---- unofficial: LAX/SAX --------------------------------------------------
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

      // ---- unofficial: RMW+ALU combos ---------------------------------------------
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

      // ---- unofficial: immediate-mode oddities ---------------------------------------
      case 0x0b: case 0x2b: { // ANC: AND, then copy N into C
        this.a = this.setZN(this.a & this.read(this.imm()));
        this.fC = this.fN;
        break;
      }
      case 0x4b: { // ALR: AND then LSR A
        this.a = this.a & this.read(this.imm());
        this.a = this.lsr(this.a);
        break;
      }
      case 0x6b: { // ARR: AND then ROR, with C/V from the rotated result
        const v = this.a & this.read(this.imm());
        this.a = this.setZN((v >> 1) | (this.fC << 7));
        this.fC = (this.a >> 6) & 1;
        this.fV = ((this.a >> 6) ^ (this.a >> 5)) & 1;
        break;
      }
      case 0xcb: { // SBX (AXS): X = (A AND X) - imm, CMP-style carry
        const v = this.read(this.imm());
        const t = (this.a & this.x) - v;
        this.fC = t >= 0 ? 1 : 0;
        this.x = this.setZN(t & 0xff);
        break;
      }
      case 0x8b: { // ANE (XAA): unstable — uses the dominant magic 0xEE
        this.a = this.setZN((this.a | 0xee) & this.x & this.read(this.imm()));
        break;
      }
      case 0xab: { // LXA (ATX): unstable cousin of LAX #imm. Hardware
        // ORs A with a bus-noise "magic constant"; most chips behave as
        // magic=$FF (A=X=imm), which is also what instr_test-v5 expects.
        this.a = this.x = this.setZN(this.read(this.imm()));
        break;
      }

      // ---- unofficial: the unstable SH* stores -----------------------------------------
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

      // ---- JAM/KIL: wedge the CPU --------------------------------------------------------
      case 0x02: case 0x12: case 0x22: case 0x32: case 0x42: case 0x52:
      case 0x62: case 0x72: case 0x92: case 0xb2: case 0xd2: case 0xf2:
        this.jammed = true;
        this.pc = (this.pc - 1) & 0xffff; // stay parked on the JAM
        break;

      default:
        // Exhaustive: all 256 opcodes are handled above.
        throw new Error(`unreachable opcode ${op.toString(16)}`);
    }
  }

  // ==========================================================================
  // Savestate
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
