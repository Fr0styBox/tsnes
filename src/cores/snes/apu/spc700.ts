/**
 * The SPC700 — the CPU inside the SNES's sound module.
 *
 * Sony's own 8-bit design (not a 6502 clone, though it rhymes): an
 * accumulator machine with a movable direct page (the P flag picks page
 * 0 or 1), a hardware 8x8 multiply and 16/8 divide, 16-bit word ops on
 * direct-page pairs, rich bit-manipulation instructions (single-bit
 * set/clear/test on any address, carry-flag boolean algebra), and
 * decimal adjust. It runs the music engine entirely on its own — the
 * main CPU just mails it bytes through four ports.
 *
 * Cycle model: same philosophy as our other CPUs — every bus.read/
 * write/idle is one SPC cycle (≈1.024 MHz), and the SingleStepTests
 * vectors verify each opcode's exact bus pattern. The memory map
 * (RAM/IPL ROM/timers/DSP/ports) belongs to the APU module; this core
 * only knows the bus.
 */

/**
 * What the CPU core needs from the outside. The tests supply a plain array
 * with a log of accesses; the APU supplies the real memory map.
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
   */
  get ya(): number {
    return (this.y << 8) | this.a;
  }
  set ya(v: number) {
    this.a = v & 0xff;
    this.y = (v >> 8) & 0xff;
  }

  // ---- helpers --------------------------------------------------------------

  private fetch(): number {
    const v = this.bus.read(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return v;
  }

  /** The cycle after an opcode fetch reads the NEXT byte and discards
   *  it (the SPC700 never idles the bus right after an opcode) — the
   *  vectors record it as a read of PC with a don't-care value. */
  private dummyFetch(): void {
    this.bus.read(this.pc);
  }

  /** Direct-page base from the P flag. */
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
    if (~(a ^ b) & (a ^ r) & 0x80) this.psw |= PSW.V;
    // Adding without carries is XOR, so where a ^ b differs from the real sum
    // a carry came in. At bit 4 that is the half carry.
    if (((a ^ b ^ r) & 0x10) !== 0) this.psw |= PSW.H;
    return this.setNZ(r & 0xff);
  }

  /**
   * In two's complement -b is ~b + 1, so a - b is a + ~b + 1. The carry
   * supplies the 1: set means "no borrow", as on the 6502.
   */
  private sbc(a: number, b: number): number {
    return this.adc(a, b ^ 0xff);
  }

  /**
   * A subtraction that only keeps the flags. It returns `a` unchanged so that
   * it fits the same helpers as the other operations.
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

  // ---- addressing snippets (each bus op = 1 cycle) --------------------------------

  /** dp — operand fetch + the address. */
  private amDp(): number {
    return this.dpAddr(this.fetch());
  }

  /** dp+X / dp+Y: one idle for the index add; wraps within the page. */
  private amDpIndexed(reg: number): number {
    const off = this.fetch();
    this.bus.idle();
    return this.dpAddr(off + reg);
  }

  private amAbs(): number {
    const lo = this.fetch();
    return lo | (this.fetch() << 8);
  }

  /** [dp+X]: pointer in direct page (wrapped), 16-bit target. */
  private amIndX(): number {
    const off = this.fetch();
    this.bus.idle();
    const p = this.dpAddr(off + this.x);
    const lo = this.bus.read(p);
    const hi = this.bus.read(this.dpAddr(off + this.x + 1));
    return lo | (hi << 8);
  }

  /** [dp]+Y for loads: the Y-add idle comes BEFORE the pointer reads. */
  private amIndY(): number {
    const off = this.fetch();
    this.bus.idle();
    const lo = this.bus.read(this.dpAddr(off));
    const hi = this.bus.read(this.dpAddr(off + 1));
    return (((hi << 8) | lo) + this.y) & 0xffff;
  }

  /** [dp]+Y for MOV stores: pointer reads first, then the idle. */
  private amIndYStore(): number {
    const off = this.fetch();
    const lo = this.bus.read(this.dpAddr(off));
    const hi = this.bus.read(this.dpAddr(off + 1));
    this.bus.idle();
    return (((hi << 8) | lo) + this.y) & 0xffff;
  }

  /** (X) — no operand byte; the spare cycle re-reads PC. */
  private amX(): number {
    this.dummyFetch();
    return this.dpAddr(this.x);
  }

  // ---- generic op shapes ------------------------------------------------------------

  /** ALU A vs memory at addr. */
  private aluA(fn: (a: number, b: number) => number, addr: number): void {
    this.a = fn.call(this, this.a, this.bus.read(addr)) & 0xff;
  }

  /** dp,dp ALU: src operand, src value, dst operand, dst value, write.
   *  (The interleaving matters — the vectors check the exact order.) */
  private aluDpDp(fn: (a: number, b: number) => number): void {
    const src = this.amDp();
    const b = this.bus.read(src);
    const dst = this.amDp();
    const a = this.bus.read(dst);
    const r = fn.call(this, a, b) & 0xff;
    if (fn === this.cmp) this.bus.idle();
    else this.bus.write(dst, r);
  }

  /** ALU (X),(Y) / dp,# : read both, write result to dst. */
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
   */
  private rmw(addr: number, fn: (v: number) => number): void {
    const v = this.bus.read(addr);
    this.bus.write(addr, fn.call(this, v));
  }

  /**
   * Two cycles more when taken. The offset is signed; shifting left and back
   * right by 24 extends its sign.
   */
  private branch(taken: boolean): void {
    const off = this.fetch();
    if (!taken) return;
    this.bus.idle();
    this.bus.idle();
    this.pc = (this.pc + ((off << 24) >> 24)) & 0xffff;
  }

  /** abs.bit operand decode for the 1-bit ops: 13-bit addr + 3-bit bit. */
  private amAbsBit(): { addr: number; bit: number } {
    const v = this.amAbs();
    return { addr: v & 0x1fff, bit: v >> 13 };
  }

  // ==========================================================================
  // Dispatch
  // ==========================================================================

  /**
   * One instruction. Its cost isn't counted here: the bus methods advance
   * time as they are called.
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

      // ---- status flag ops ----
      case 0x20: this.dummyFetch(); this.psw &= ~PSW.P; break; // CLRP
      case 0x40: this.dummyFetch(); this.psw |= PSW.P; break; // SETP
      case 0x60: this.dummyFetch(); this.psw &= ~PSW.C; break; // CLRC
      case 0x80: this.dummyFetch(); this.psw |= PSW.C; break; // SETC
      case 0xe0: this.dummyFetch(); this.psw &= ~(PSW.V | PSW.H); break; // CLRV
      case 0xed: this.dummyFetch(); this.bus.idle(); this.psw ^= PSW.C; break; // NOTC
      case 0xa0: this.dummyFetch(); this.bus.idle(); this.psw |= PSW.I; break; // EI
      case 0xc0: this.dummyFetch(); this.bus.idle(); this.psw &= ~PSW.I; break; // DI

      // ---- branches ----
      // Conditional jumps, one pair for each of N, V, C and Z.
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

      // ---- shifts / inc / dec ----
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

      // ---- MOV: register loads ----
      // Loads set N and Z; stores and MOV SP,X do not.
      case 0xe8: this.a = this.setNZ(this.fetch()); break; // MOV A,#
      case 0xe4: this.a = this.setNZ(this.bus.read(this.amDp())); break;
      case 0xf4: this.a = this.setNZ(this.bus.read(this.amDpIndexed(this.x))); break;
      case 0xe5: this.a = this.setNZ(this.bus.read(this.amAbs())); break;
      case 0xf5: this.a = this.setNZ(this.bus.read(this.amAbsIndexed(this.x))); break;
      case 0xf6: this.a = this.setNZ(this.bus.read(this.amAbsIndexed(this.y))); break;
      case 0xe6: this.a = this.setNZ(this.bus.read(this.amX())); break;
      case 0xe7: this.a = this.setNZ(this.bus.read(this.amIndX())); break;
      case 0xf7: this.a = this.setNZ(this.bus.read(this.amIndY())); break;
      case 0xbf: { // MOV A,(X)+ — read, then the post-increment idle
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

      // ---- MOV: register-to-register ----
      case 0x7d: this.dummyFetch(); this.a = this.setNZ(this.x); break; // MOV A,X
      case 0xdd: this.dummyFetch(); this.a = this.setNZ(this.y); break; // MOV A,Y
      case 0x5d: this.dummyFetch(); this.x = this.setNZ(this.a); break; // MOV X,A
      case 0xfd: this.dummyFetch(); this.y = this.setNZ(this.a); break; // MOV Y,A
      case 0x9d: this.dummyFetch(); this.x = this.setNZ(this.sp); break; // MOV X,SP
      case 0xbd: this.dummyFetch(); this.sp = this.x; break; // MOV SP,X (no flags)

      // ---- MOV: stores (read target first — the SPC700's RMW-ish store) ----
      case 0xc4: this.store(this.amDp(), this.a); break;
      case 0xd4: this.store(this.amDpIndexed(this.x), this.a); break;
      case 0xc5: this.store(this.amAbs(), this.a); break;
      case 0xd5: this.store(this.amAbsIndexed(this.x), this.a); break;
      case 0xd6: this.store(this.amAbsIndexed(this.y), this.a); break;
      case 0xc6: this.store(this.amX(), this.a); break;
      case 0xc7: this.store(this.amIndX(), this.a); break;
      case 0xd7: this.store(this.amIndYStore(), this.a); break;
      case 0xaf: { // MOV (X)+,A — idle, then write (no target read)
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

      // ---- MOV memory-to-memory ----
      case 0xfa: { // MOV dp,dp — no flags
        const src = this.amDp();
        const v = this.bus.read(src);
        const dst = this.amDp();
        this.bus.write(dst, v);
        break;
      }
      case 0x8f: { // MOV dp,# — reads target first
        const imm = this.fetch();
        const dst = this.amDp();
        this.bus.read(dst);
        this.bus.write(dst, imm);
        break;
      }

      // ---- 16-bit word ops on dp pairs ----
      // Low byte first, at two neighbouring addresses that wrap within the
      // direct page.
      case 0xba: { // MOVW YA,dp
        const addr = this.amDp();
        const lo = this.bus.read(addr);
        this.bus.idle();
        const hi = this.bus.read(this.dpAddr(addr + 1));
        this.ya = this.setNZ16((hi << 8) | lo);
        break;
      }
      case 0xda: { // MOVW dp,YA — reads low byte first (no flags)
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

      // ---- MUL / DIV / decimal / XCN ----
      case 0xcf: { // MUL YA = Y * A (flags from Y)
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
      case 0x9f: { // XCN — swap A's nibbles
        this.dummyFetch();
        for (let i = 0; i < 3; i++) this.bus.idle();
        this.a = this.setNZ(((this.a << 4) | (this.a >> 4)) & 0xff);
        break;
      }

      // ---- single-bit ops ----
      // Boolean algebra on single bits anywhere in the first 8 KiB, with the
      // carry as accumulator. "/m.b" uses the inverted bit.
      case 0x0e: { // TSET1 abs: mem |= A, flags from A - mem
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

      // ---- stack ----
      case 0x2d: this.dummyFetch(); this.push(this.a); this.bus.idle(); break;
      case 0x4d: this.dummyFetch(); this.push(this.x); this.bus.idle(); break;
      case 0x6d: this.dummyFetch(); this.push(this.y); this.bus.idle(); break;
      case 0x0d: this.dummyFetch(); this.push(this.psw); this.bus.idle(); break;
      case 0xae: this.dummyFetch(); this.bus.idle(); this.a = this.pull(); break;
      case 0xce: this.dummyFetch(); this.bus.idle(); this.x = this.pull(); break;
      case 0xee: this.dummyFetch(); this.bus.idle(); this.y = this.pull(); break;
      case 0x8e: this.dummyFetch(); this.bus.idle(); this.psw = this.pull(); break;

      // ---- calls & jumps ----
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
      case 0xff: // STOP — both halt; each subsequent step burns a
        // dummy-read + idle pair, exactly the loop the vectors record.
        this.dummyFetch();
        this.bus.idle();
        this.stopped = true;
        break;

      default:
        throw new Error(`unimplemented SPC700 opcode ${op.toString(16)}`);
    }
  }

  // ---- op bodies referenced above ------------------------------------------------

  private or(a: number, b: number): number {
    return this.setNZ(a | b);
  }

  private and(a: number, b: number): number {
    return this.setNZ(a & b);
  }

  private eor(a: number, b: number): number {
    return this.setNZ(a ^ b);
  }

  /** dp,# ALU form: read dst, combine with imm, write (or idle for CMP). */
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

  /** MOV store: the SPC700 reads the target before writing. */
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
   * DIV YA,X — the odd one. 9 hardware division steps; quotient → A,
   * remainder → Y. H compares the low nibbles of Y and X; V flags
   * quotient overflow (Y >= X). Overflow results follow the silicon's
   * shift-register behavior, captured by the vectors.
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
