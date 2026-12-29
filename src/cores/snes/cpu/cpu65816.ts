/**
 * The W65C816 — the SNES's CPU (inside the Ricoh 5A22).
 *
 * It's the 6502's ambitious child: the same programming model stretched
 * to 16 bits and 24-bit addressing, switchable at runtime.
 *
 *  - The M and X flags choose whether the accumulator and the index
 *    registers are 8 or 16 bits wide *right now*; REP/SEP flip them
 *    mid-program, so every load/store/ALU op has two widths.
 *  - The E (emulation) flag makes the chip impersonate a 6502: M/X
 *    forced to 1, the stack pinned to page 1, plus a couple of
 *    page-wrap quirks in direct-page pointer fetches.
 *  - New address spaces: D (direct page register — the zero page can
 *    live anywhere in bank 0), DBR (data bank), PBR (program bank),
 *    and "long" 24-bit addressing modes that cross banks.
 *  - Unlike the NES's 2A03, DECIMAL MODE WORKS — in both widths.
 *
 * == Cycle model ==
 *
 * Exactly like our 6502: the instruction is a sequence of bus events —
 * read(), write(), or idle() (internal operation) — each one CPU cycle.
 * How many MASTER clocks a cycle costs (6/8/12, by address region) is
 * the bus's business, not ours; that separation is what lets this core
 * be verified standalone against the SingleStepTests vectors, which
 * specify every instruction's bus activity cycle by cycle. Wrap rules
 * are half the difficulty and all documented at the helpers:
 * program/stack/direct-page accesses live in bank 0 with 16-bit (or
 * E-mode 8-bit) wraps; data accesses through DBR cross banks linearly.
 *
 * Interrupt lines (NMI/IRQ/ABORT) are wired by the S-bus in milestone
 * S2; this file implements the service sequences.
 */

export interface Bus65816 {
  /** One read cycle at a 24-bit address. */
  read(addr: number): number;
  /** One write cycle. */
  write(addr: number, value: number): void;
  /** One internal-operation cycle (no bus transfer). */
  idle(): void;
}

// P register bits. In native mode bits 4/5 are the X and M width flags;
// in emulation mode bit 5 reads 1 and bit 4 is BRK's B on pushes.
/**
 * Carry, zero, interrupt disable, decimal, index width, accumulator width,
 * overflow, negative.
 */
export const enum P {
  C = 0x01,
  Z = 0x02,
  I = 0x04,
  D = 0x08,
  X = 0x10,
  M = 0x20,
  V = 0x40,
  N = 0x80,
}

export class W65816 {
  /** Accumulator C (B:A). 8-bit ops preserve the high byte. */
  a = 0;
  x = 0;
  y = 0;
  /** Stack pointer (16-bit; emulation mode pins the high byte to $01). */
  s = 0x01ff;
  /** Direct page base. */
  d = 0;
  /** Data bank (high 8 of 24-bit data addresses). */
  dbr = 0;
  /** Program bank. */
  pbr = 0;
  pc = 0;
  p = P.M | P.X | P.I;
  /** Emulation mode flag (the hidden E bit, swapped with carry by XCE). */
  e = true;

  /** WAI/STP latches (cleared by interrupts / reset respectively). */
  waiting = false;
  stopped = false;

  // Interrupt lines, driven by the system bus (S2).
  nmiPending = false;
  irqLine = false;

  constructor(private bus: Bus65816) {}

  // ==========================================================================
  // Width & flag plumbing
  // ==========================================================================

  /**
   * Accumulator/memory ops are 8-bit?
   *
   * Accumulator/memory width, consulted at run time: the same opcode bytes
   * mean different things depending on these flags. (That is also why a 65816
   * disassembler has to follow REP and SEP.)
   */
  private m8(): boolean {
    return this.e || (this.p & P.M) !== 0;
  }

  /** Index ops are 8-bit? */
  private x8(): boolean {
    return this.e || (this.p & P.X) !== 0;
  }

  /** Set N from the sign bit and Z for zero, as nearly every instruction does. */
  private setNZ8(v: number): number {
    this.p = (this.p & ~(P.N | P.Z)) | (v & 0x80) | (v === 0 ? P.Z : 0);
    return v;
  }

  private setNZ16(v: number): number {
    this.p =
      (this.p & ~(P.N | P.Z)) | ((v >> 8) & 0x80) | (v === 0 ? P.Z : 0);
    return v;
  }

  /** Enforce the architectural invariants after P or E changes. */
  private applyWidthConstraints(): void {
    if (this.e) {
      this.p |= P.M | P.X;
      this.s = 0x0100 | (this.s & 0xff);
    }
    // Narrow index registers really lose their high bytes. The accumulator
    // keeps its own; it is just hidden.
    if ((this.p & P.X) !== 0) {
      this.x &= 0xff;
      this.y &= 0xff;
    }
  }

  // ==========================================================================
  // Bus access helpers — every call is one CPU cycle
  // ==========================================================================

  /** Next instruction byte. The program counter wraps within its bank. */
  private fetch(): number {
    const v = this.bus.read((this.pbr << 16) | this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return v;
  }

  private fetch16(): number {
    const lo = this.fetch();
    return lo | (this.fetch() << 8);
  }

  /** Data read confined to bank 0 with 16-bit wrap (direct page,
   *  stack-relative data, indirect pointers, vectors). */
  private readBank0_16(addr: number): number {
    const lo = this.bus.read(addr & 0xffff);
    return lo | (this.bus.read((addr + 1) & 0xffff) << 8);
  }

  // ---- stack ----------------------------------------------------------------

  private push8(v: number): void {
    this.bus.write(this.s, v & 0xff);
    this.s = this.e ? 0x0100 | ((this.s - 1) & 0xff) : (this.s - 1) & 0xffff;
  }

  private pull8(): number {
    this.s = this.e ? 0x0100 | ((this.s + 1) & 0xff) : (this.s + 1) & 0xffff;
    return this.bus.read(this.s);
  }

  private push16(v: number): void {
    this.push8(v >> 8);
    this.push8(v & 0xff);
  }

  private pull16(): number {
    const lo = this.pull8();
    return lo | (this.pull8() << 8);
  }

  /**
   * The 65816's NEW stack instructions (PEA/PEI/PER/PHD/PLD/JSL/RTL)
   * ignore emulation mode's page-1 confinement WHILE executing: S
   * moves linearly through bank 0 (a push at S=$0100 really writes
   * $00FF next), and the high byte snaps back to $01 only when the
   * instruction finishes. The "old" 6502 instructions wrap. The
   * SingleStepTests boundary cases encode exactly this split.
   */
  private push8Linear(v: number): void {
    this.bus.write(this.s, v & 0xff);
    this.s = (this.s - 1) & 0xffff;
  }

  private pull8Linear(): number {
    this.s = (this.s + 1) & 0xffff;
    return this.bus.read(this.s);
  }

  private push16Linear(v: number): void {
    this.push8Linear(v >> 8);
    this.push8Linear(v & 0xff);
  }

  private pull16Linear(): number {
    const lo = this.pull8Linear();
    return lo | (this.pull8Linear() << 8);
  }

  /** End-of-instruction stack repin for the linear ops. */
  private repinStack(): void {
    if (this.e) this.s = 0x0100 | (this.s & 0xff);
  }

  // ==========================================================================
  // Addressing modes — each returns a 24-bit effective address, paying
  // its exact bus-cycle cost on the way. `WrapKind` tells data accessors
  // how a 16-bit value's second byte wraps at this address.
  // ==========================================================================

  /** Extra cycle all direct-page modes pay when DL != 0. */
  private dpExtra(): void {
    if ((this.d & 0xff) !== 0) this.bus.idle();
  }

  /** d — direct page (bank 0, 16-bit wrap). */
  private amDirect(): number {
    const off = this.fetch();
    this.dpExtra();
    return (this.d + off) & 0xffff;
  }

  /** d,x / d,y. In emulation mode with DL==0 the index add wraps within
   *  the page (the 6502 zero-page behavior games depend on). */
  private amDirectIndexed(reg: number): number {
    const off = this.fetch();
    this.dpExtra();
    this.bus.idle(); // index add
    if (this.e && (this.d & 0xff) === 0) {
      return (this.d & 0xff00) | ((off + reg) & 0xff);
    }
    return (this.d + off + reg) & 0xffff;
  }

  /**
   * Direct-page pointer fetch. Note what does NOT happen here: the
   * E-mode/DL==0 page wrap applies to the INDEX ADDITION (see
   * amDirectIndexed) but pointer bytes are fetched with plain 16-bit
   * bank-0 arithmetic — a pointer at $xxFF reads its high byte from
   * $xx+1:00. The SingleStepTests edge cases (e.g. "e1 e 8669",
   * "d4 e 232") pin this down against the folklore.
   */
  private dpPointer16(base: number): number {
    return this.readBank0_16(base);
  }

  /** (d) — pointer in direct page, data through DBR. */
  private amIndirect(): number {
    const off = this.fetch();
    this.dpExtra();
    const ptr = this.dpPointer16((this.d + off) & 0xffff);
    return ((this.dbr << 16) + ptr) & 0xffffff;
  }

  /** (d,x) */
  private amIndexedIndirect(): number {
    const off = this.fetch();
    this.dpExtra();
    this.bus.idle(); // index add
    let base: number;
    if (this.e && (this.d & 0xff) === 0) {
      base = (this.d & 0xff00) | ((off + this.x) & 0xff);
    } else {
      base = (this.d + off + this.x) & 0xffff;
    }
    const ptr = this.dpPointer16(base);
    return ((this.dbr << 16) + ptr) & 0xffffff;
  }

  /** (d),y — the page-cross/index-width penalty applies on reads;
   *  writes always pay it. */
  private amIndirectY(write: boolean): number {
    const off = this.fetch();
    this.dpExtra();
    const ptr = this.dpPointer16((this.d + off) & 0xffff);
    const base = ((this.dbr << 16) + ptr) & 0xffffff;
    const ea = (base + this.y) & 0xffffff;
    if (write || !this.x8() || (base & 0xff00) !== (ea & 0xff00)) {
      this.bus.idle();
    }
    return ea;
  }

  /** [d] — 24-bit pointer in direct page (no E-mode wrap quirk). */
  private amIndirectLong(): number {
    const off = this.fetch();
    this.dpExtra();
    const base = (this.d + off) & 0xffff;
    const lo = this.bus.read(base);
    const mid = this.bus.read((base + 1) & 0xffff);
    const hi = this.bus.read((base + 2) & 0xffff);
    return lo | (mid << 8) | (hi << 16);
  }

  /** [d],y */
  private amIndirectLongY(): number {
    return (this.amIndirectLong() + this.y) & 0xffffff;
  }

  /** a — absolute through DBR. */
  private amAbsolute(): number {
    return ((this.dbr << 16) | this.fetch16()) & 0xffffff;
  }

  /** a,x / a,y */
  private amAbsoluteIndexed(reg: number, write: boolean): number {
    const base = ((this.dbr << 16) | this.fetch16()) & 0xffffff;
    const ea = (base + reg) & 0xffffff;
    if (write || !this.x8() || (base & 0xff00) !== (ea & 0xff00)) {
      this.bus.idle();
    }
    return ea;
  }

  /** al — absolute long. */
  private amLong(): number {
    const lo = this.fetch16();
    return ((this.fetch() << 16) | lo) & 0xffffff;
  }

  /** al,x */
  private amLongX(): number {
    return (this.amLong() + this.x) & 0xffffff;
  }

  /** d,s — stack relative (bank 0). */
  private amStackRel(): number {
    const off = this.fetch();
    this.bus.idle();
    return (this.s + off) & 0xffff;
  }

  /** (d,s),y */
  private amStackRelY(): number {
    const off = this.fetch();
    this.bus.idle();
    const ptr = this.readBank0_16((this.s + off) & 0xffff);
    this.bus.idle();
    return (((this.dbr << 16) + ptr) + this.y) & 0xffffff;
  }

  // ==========================================================================
  // Generic memory operations in the current width
  // ==========================================================================

  /** Wrap style for a 16-bit access's second byte. */
  private static linear(addr: number): number {
    return (addr + 1) & 0xffffff;
  }
  private static bank0(addr: number): number {
    return (addr & 0xff0000) | ((addr + 1) & 0xffff);
  }

  /** Read in M width. `wrap` chooses the +1 rule (bank-crossing for DBR
   *  data, bank 0 wrap for direct/stack addresses). */
  private readM(addr: number, wrap: (a: number) => number): number {
    const lo = this.bus.read(addr);
    if (this.m8()) return lo;
    return lo | (this.bus.read(wrap(addr)) << 8);
  }

  private writeM(addr: number, v: number, wrap: (a: number) => number): void {
    this.bus.write(addr, v & 0xff);
    if (!this.m8()) this.bus.write(wrap(addr), (v >> 8) & 0xff);
  }

  private readX(addr: number, wrap: (a: number) => number): number {
    const lo = this.bus.read(addr);
    if (this.x8()) return lo;
    return lo | (this.bus.read(wrap(addr)) << 8);
  }

  private writeX(addr: number, v: number, wrap: (a: number) => number): void {
    this.bus.write(addr, v & 0xff);
    if (!this.x8()) this.bus.write(wrap(addr), (v >> 8) & 0xff);
  }

  // ==========================================================================
  // ALU in both widths
  // ==========================================================================

  /** Store into A in the current width. */
  private setA_M(v: number): void {
    if (this.m8()) this.a = (this.a & 0xff00) | (v & 0xff);
    else this.a = v & 0xffff;
  }

  private getA_M(): number {
    return this.m8() ? this.a & 0xff : this.a;
  }

  private nzM(v: number): number {
    return this.m8() ? this.setNZ8(v & 0xff) : this.setNZ16(v & 0xffff);
  }

  private nzX(v: number): number {
    return this.x8() ? this.setNZ8(v & 0xff) : this.setNZ16(v & 0xffff);
  }

  /**
   * ADC with working decimal mode (per-nibble correction, V computed on
   * the pre-final-correction sum — the measured 65C816 behavior).
   */
  private adc(data: number): void {
    const d = (this.p & P.D) !== 0;
    const c = this.p & P.C;
    if (this.m8()) {
      const a = this.a & 0xff;
      let r: number;
      if (!d) {
        r = a + data + c;
      } else {
        r = (a & 0x0f) + (data & 0x0f) + c;
        // BCD: each half byte holds a digit 0-9, so a digit past 9 needs 6
        // more to skip the codes A-F and carry into the next.
        if (r > 0x09) r += 0x06;
        const ch = r > 0x0f ? 1 : 0;
        r = (a & 0xf0) + (data & 0xf0) + (ch << 4) + (r & 0x0f);
      }
      this.p = (this.p & ~P.V) | (((~(a ^ data) & (a ^ r)) >> 1) & P.V);
      if (d && r > 0x9f) r += 0x60;
      this.p = (this.p & ~P.C) | (r > 0xff ? P.C : 0);
      this.setA_M(this.setNZ8(r & 0xff));
    } else {
      const a = this.a;
      let r: number;
      if (!d) {
        r = a + data + c;
      } else {
        r = (a & 0x000f) + (data & 0x000f) + c;
        if (r > 0x0009) r += 0x0006;
        let cn = r > 0x000f ? 1 : 0;
        r = (a & 0x00f0) + (data & 0x00f0) + (cn << 4) + (r & 0x000f);
        if (r > 0x009f) r += 0x0060;
        cn = r > 0x00ff ? 1 : 0;
        r = (a & 0x0f00) + (data & 0x0f00) + (cn << 8) + (r & 0x00ff);
        if (r > 0x09ff) r += 0x0600;
        cn = r > 0x0fff ? 1 : 0;
        r = (a & 0xf000) + (data & 0xf000) + (cn << 12) + (r & 0x0fff);
      }
      this.p =
        (this.p & ~P.V) | (((~(a ^ data) & (a ^ r)) >> 9) & P.V);
      if (d && r > 0x9fff) r += 0x6000;
      this.p = (this.p & ~P.C) | (r > 0xffff ? P.C : 0);
      this.setA_M(this.setNZ16(r & 0xffff));
    }
  }

  /** SBC = ADC of the complement, with per-nibble borrow correction. */
  private sbc(dataIn: number): void {
    const d = (this.p & P.D) !== 0;
    const c = this.p & P.C;
    if (this.m8()) {
      const a = this.a & 0xff;
      const data = ~dataIn & 0xff;
      let r: number;
      if (!d) {
        r = a + data + c;
      } else {
        r = (a & 0x0f) + (data & 0x0f) + c;
        if (r <= 0x0f) r -= 0x06;
        const ch = r > 0x0f ? 1 : 0;
        r = (a & 0xf0) + (data & 0xf0) + (ch << 4) + (r & 0x0f);
      }
      this.p = (this.p & ~P.V) | (((~(a ^ data) & (a ^ r)) >> 1) & P.V);
      if (d && r <= 0xff) r -= 0x60;
      this.p = (this.p & ~P.C) | (r > 0xff ? P.C : 0);
      this.setA_M(this.setNZ8(r & 0xff));
    } else {
      const a = this.a;
      const data = ~dataIn & 0xffff;
      let r: number;
      if (!d) {
        r = a + data + c;
      } else {
        r = (a & 0x000f) + (data & 0x000f) + c;
        if (r <= 0x000f) r -= 0x0006;
        let cn = r > 0x000f ? 1 : 0;
        r = (a & 0x00f0) + (data & 0x00f0) + (cn << 4) + (r & 0x000f);
        if (r <= 0x00ff) r -= 0x0060;
        cn = r > 0x00ff ? 1 : 0;
        r = (a & 0x0f00) + (data & 0x0f00) + (cn << 8) + (r & 0x00ff);
        if (r <= 0x0fff) r -= 0x0600;
        cn = r > 0x0fff ? 1 : 0;
        r = (a & 0xf000) + (data & 0xf000) + (cn << 12) + (r & 0x0fff);
      }
      this.p = (this.p & ~P.V) | (((~(a ^ data) & (a ^ r)) >> 9) & P.V);
      if (d && r <= 0xffff) r -= 0x6000;
      this.p = (this.p & ~P.C) | (r > 0xffff ? P.C : 0);
      this.setA_M(this.setNZ16(r & 0xffff));
    }
  }

  /** A subtraction that only sets flags. Carry set means reg >= data. */
  private compare(reg: number, data: number, eight: boolean): void {
    const mask = eight ? 0xff : 0xffff;
    const r = (reg & mask) - (data & mask);
    this.p = (this.p & ~P.C) | (r >= 0 ? P.C : 0);
    if (eight) this.setNZ8(r & 0xff);
    else this.setNZ16(r & 0xffff);
  }

  // Shifts/rotates in M width, used by both accumulator and memory forms.
  private aslV(v: number): number {
    const top = this.m8() ? 0x80 : 0x8000;
    this.p = (this.p & ~P.C) | (v & top ? P.C : 0);
    return this.nzM(v << 1);
  }

  private lsrV(v: number): number {
    this.p = (this.p & ~P.C) | (v & 1 ? P.C : 0);
    return this.nzM(v >> 1);
  }

  private rolV(v: number): number {
    const c = this.p & P.C;
    const top = this.m8() ? 0x80 : 0x8000;
    this.p = (this.p & ~P.C) | (v & top ? P.C : 0);
    return this.nzM((v << 1) | c);
  }

  private rorV(v: number): number {
    const c = this.p & P.C ? (this.m8() ? 0x80 : 0x8000) : 0;
    this.p = (this.p & ~P.C) | (v & 1 ? P.C : 0);
    return this.nzM((v >> 1) | c);
  }

  /** Read-modify-write: read, internal cycle, write back high-to-low
   *  (the 65C816's CMOS pattern — no NMOS double-write). */
  private rmw(
    addr: number,
    wrap: (a: number) => number,
    fn: (v: number) => number,
  ): void {
    const v = this.readM(addr, wrap);
    this.bus.idle();
    const r = fn(v);
    if (this.m8()) {
      this.bus.write(addr, r & 0xff);
    } else {
      this.bus.write(wrap(addr), (r >> 8) & 0xff);
      this.bus.write(addr, r & 0xff);
    }
  }

  /**
   * BIT: Z says whether A and memory share any set bit; N and V copy the top
   * two bits of memory, so a flag there can be tested without loading it.
   */
  private bitOp(v: number): void {
    const a = this.getA_M();
    if (this.m8()) {
      this.p =
        (this.p & ~(P.N | P.V | P.Z)) |
        (v & 0xc0) |
        ((a & v & 0xff) === 0 ? P.Z : 0);
    } else {
      this.p =
        (this.p & ~(P.N | P.V | P.Z)) |
        ((v >> 8) & 0xc0) |
        ((a & v & 0xffff) === 0 ? P.Z : 0);
    }
  }

  /** Conditional jumps within -128..127 bytes. */
  private branch(taken: boolean): void {
    const off = this.fetch();
    if (!taken) return;
    this.bus.idle();
    const target = (this.pc + ((off << 24) >> 24)) & 0xffff;
    // Only the 6502-impersonator pays for page crossings.
    if (this.e && (target & 0xff00) !== (this.pc & 0xff00)) this.bus.idle();
    this.pc = target;
  }

  // ==========================================================================
  // Interrupts (sequences here; the lines are wired by the S-bus in S2)
  // ==========================================================================

  /** Shared BRK/COP/IRQ/NMI entry. */
  private interrupt(vector: number, software: boolean, brkBit: boolean): void {
    if (!software) {
      this.bus.read((this.pbr << 16) | this.pc); // dummy opcode fetch
      this.bus.idle();
    }
    // Native mode has a whole address to come back to, so it saves the bank
    // as well.
    if (!this.e) this.push8(this.pbr);
    this.push16(this.pc);
    let flags = this.p;
    if (this.e) {
      // Bit 5 reads 1; bit 4 is B: set for BRK/COP, clear for hardware.
      flags = (flags & ~0x30) | 0x20 | (brkBit ? 0x10 : 0);
    }
    this.push8(flags);
    this.p = (this.p | P.I) & ~P.D; // the 65C816 clears D on interrupts
    this.pbr = 0;
    this.pc = this.readBank0_16(vector);
  }

  /** Hardware interrupt service (called between instructions by step()). */
  serviceInterrupts(): boolean {
    if (this.stopped) return false;
    if (this.nmiPending) {
      // NMI is an edge: each v-blank triggers it once, and it can't be
      // disabled in the CPU. IRQ is a level: it stays active until the game
      // acknowledges the timer.
      this.nmiPending = false;
      this.waiting = false;
      this.interrupt(this.e ? 0xfffa : 0xffea, false, false);
      return true;
    }
    if (this.irqLine && (this.waiting || (this.p & P.I) === 0)) {
      this.waiting = false;
      if ((this.p & P.I) === 0) {
        this.interrupt(this.e ? 0xfffe : 0xffee, false, false);
      }
      return true;
    }
    return false;
  }

  /** RESET: enters emulation mode with the documented register state. */
  reset(): void {
    this.e = true;
    this.p = P.M | P.X | P.I;
    this.d = 0;
    this.dbr = 0;
    this.pbr = 0;
    this.s = 0x01ff;
    this.x &= 0xff;
    this.y &= 0xff;
    this.stopped = false;
    this.waiting = false;
    this.pc = this.readBank0_16(0xfffc);
  }

  // ==========================================================================
  // The dispatch
  // ==========================================================================

  /** Execute one instruction. */
  step(): void {
    // The E-mode invariants are pinned in silicon, not merely set on
    // transitions: S's high byte reads $01 and M/X read 1 no matter how
    // state was poked (the SingleStepTests vectors check exactly this).
    this.applyWidthConstraints();
    if (this.stopped) {
      this.bus.idle();
      return;
    }
    if (this.waiting) {
      // WAI parks until an interrupt line asserts (even with I set —
      // that's WAI's documented escape hatch; step resumes after).
      this.bus.idle();
      return;
    }
    const op = this.fetch();
    this.execute(op);
  }

  /**
   * All 256 opcodes. A line reads from the inside out: compute the address,
   * read there, operate. The last argument says what follows the last
   * address: `L` runs on into the next bank, `B0` wraps around within bank 0.
   */
  private execute(op: number): void {
    const L = W65816.linear;
    const B0 = W65816.bank0;
    switch (op) {
      // ---- ORA -------------------------------------------------------------
      case 0x01: this.ora(this.readM(this.amIndexedIndirect(), L)); break;
      case 0x03: this.ora(this.readM(this.amStackRel(), B0)); break;
      case 0x05: this.ora(this.readM(this.amDirect(), B0)); break;
      case 0x07: this.ora(this.readM(this.amIndirectLong(), L)); break;
      case 0x09: this.ora(this.immM()); break;
      case 0x0d: this.ora(this.readM(this.amAbsolute(), L)); break;
      case 0x0f: this.ora(this.readM(this.amLong(), L)); break;
      case 0x11: this.ora(this.readM(this.amIndirectY(false), L)); break;
      case 0x12: this.ora(this.readM(this.amIndirect(), L)); break;
      case 0x13: this.ora(this.readM(this.amStackRelY(), L)); break;
      case 0x15: this.ora(this.readM(this.amDirectIndexed(this.x), B0)); break;
      case 0x17: this.ora(this.readM(this.amIndirectLongY(), L)); break;
      case 0x19: this.ora(this.readM(this.amAbsoluteIndexed(this.y, false), L)); break;
      case 0x1d: this.ora(this.readM(this.amAbsoluteIndexed(this.x, false), L)); break;
      case 0x1f: this.ora(this.readM(this.amLongX(), L)); break;

      // ---- AND -------------------------------------------------------------
      case 0x21: this.and(this.readM(this.amIndexedIndirect(), L)); break;
      case 0x23: this.and(this.readM(this.amStackRel(), B0)); break;
      case 0x25: this.and(this.readM(this.amDirect(), B0)); break;
      case 0x27: this.and(this.readM(this.amIndirectLong(), L)); break;
      case 0x29: this.and(this.immM()); break;
      case 0x2d: this.and(this.readM(this.amAbsolute(), L)); break;
      case 0x2f: this.and(this.readM(this.amLong(), L)); break;
      case 0x31: this.and(this.readM(this.amIndirectY(false), L)); break;
      case 0x32: this.and(this.readM(this.amIndirect(), L)); break;
      case 0x33: this.and(this.readM(this.amStackRelY(), L)); break;
      case 0x35: this.and(this.readM(this.amDirectIndexed(this.x), B0)); break;
      case 0x37: this.and(this.readM(this.amIndirectLongY(), L)); break;
      case 0x39: this.and(this.readM(this.amAbsoluteIndexed(this.y, false), L)); break;
      case 0x3d: this.and(this.readM(this.amAbsoluteIndexed(this.x, false), L)); break;
      case 0x3f: this.and(this.readM(this.amLongX(), L)); break;

      // ---- EOR -------------------------------------------------------------
      case 0x41: this.eor(this.readM(this.amIndexedIndirect(), L)); break;
      case 0x43: this.eor(this.readM(this.amStackRel(), B0)); break;
      case 0x45: this.eor(this.readM(this.amDirect(), B0)); break;
      case 0x47: this.eor(this.readM(this.amIndirectLong(), L)); break;
      case 0x49: this.eor(this.immM()); break;
      case 0x4d: this.eor(this.readM(this.amAbsolute(), L)); break;
      case 0x4f: this.eor(this.readM(this.amLong(), L)); break;
      case 0x51: this.eor(this.readM(this.amIndirectY(false), L)); break;
      case 0x52: this.eor(this.readM(this.amIndirect(), L)); break;
      case 0x53: this.eor(this.readM(this.amStackRelY(), L)); break;
      case 0x55: this.eor(this.readM(this.amDirectIndexed(this.x), B0)); break;
      case 0x57: this.eor(this.readM(this.amIndirectLongY(), L)); break;
      case 0x59: this.eor(this.readM(this.amAbsoluteIndexed(this.y, false), L)); break;
      case 0x5d: this.eor(this.readM(this.amAbsoluteIndexed(this.x, false), L)); break;
      case 0x5f: this.eor(this.readM(this.amLongX(), L)); break;

      // ---- ADC -------------------------------------------------------------
      case 0x61: this.adc(this.readM(this.amIndexedIndirect(), L)); break;
      case 0x63: this.adc(this.readM(this.amStackRel(), B0)); break;
      case 0x65: this.adc(this.readM(this.amDirect(), B0)); break;
      case 0x67: this.adc(this.readM(this.amIndirectLong(), L)); break;
      case 0x69: this.adc(this.immM()); break;
      case 0x6d: this.adc(this.readM(this.amAbsolute(), L)); break;
      case 0x6f: this.adc(this.readM(this.amLong(), L)); break;
      case 0x71: this.adc(this.readM(this.amIndirectY(false), L)); break;
      case 0x72: this.adc(this.readM(this.amIndirect(), L)); break;
      case 0x73: this.adc(this.readM(this.amStackRelY(), L)); break;
      case 0x75: this.adc(this.readM(this.amDirectIndexed(this.x), B0)); break;
      case 0x77: this.adc(this.readM(this.amIndirectLongY(), L)); break;
      case 0x79: this.adc(this.readM(this.amAbsoluteIndexed(this.y, false), L)); break;
      case 0x7d: this.adc(this.readM(this.amAbsoluteIndexed(this.x, false), L)); break;
      case 0x7f: this.adc(this.readM(this.amLongX(), L)); break;

      // ---- SBC -------------------------------------------------------------
      case 0xe1: this.sbc(this.readM(this.amIndexedIndirect(), L)); break;
      case 0xe3: this.sbc(this.readM(this.amStackRel(), B0)); break;
      case 0xe5: this.sbc(this.readM(this.amDirect(), B0)); break;
      case 0xe7: this.sbc(this.readM(this.amIndirectLong(), L)); break;
      case 0xe9: this.sbc(this.immM()); break;
      case 0xed: this.sbc(this.readM(this.amAbsolute(), L)); break;
      case 0xef: this.sbc(this.readM(this.amLong(), L)); break;
      case 0xf1: this.sbc(this.readM(this.amIndirectY(false), L)); break;
      case 0xf2: this.sbc(this.readM(this.amIndirect(), L)); break;
      case 0xf3: this.sbc(this.readM(this.amStackRelY(), L)); break;
      case 0xf5: this.sbc(this.readM(this.amDirectIndexed(this.x), B0)); break;
      case 0xf7: this.sbc(this.readM(this.amIndirectLongY(), L)); break;
      case 0xf9: this.sbc(this.readM(this.amAbsoluteIndexed(this.y, false), L)); break;
      case 0xfd: this.sbc(this.readM(this.amAbsoluteIndexed(this.x, false), L)); break;
      case 0xff: this.sbc(this.readM(this.amLongX(), L)); break;

      // ---- CMP -------------------------------------------------------------
      case 0xc1: this.compare(this.a, this.readM(this.amIndexedIndirect(), L), this.m8()); break;
      case 0xc3: this.compare(this.a, this.readM(this.amStackRel(), B0), this.m8()); break;
      case 0xc5: this.compare(this.a, this.readM(this.amDirect(), B0), this.m8()); break;
      case 0xc7: this.compare(this.a, this.readM(this.amIndirectLong(), L), this.m8()); break;
      case 0xc9: this.compare(this.a, this.immM(), this.m8()); break;
      case 0xcd: this.compare(this.a, this.readM(this.amAbsolute(), L), this.m8()); break;
      case 0xcf: this.compare(this.a, this.readM(this.amLong(), L), this.m8()); break;
      case 0xd1: this.compare(this.a, this.readM(this.amIndirectY(false), L), this.m8()); break;
      case 0xd2: this.compare(this.a, this.readM(this.amIndirect(), L), this.m8()); break;
      case 0xd3: this.compare(this.a, this.readM(this.amStackRelY(), L), this.m8()); break;
      case 0xd5: this.compare(this.a, this.readM(this.amDirectIndexed(this.x), B0), this.m8()); break;
      case 0xd7: this.compare(this.a, this.readM(this.amIndirectLongY(), L), this.m8()); break;
      case 0xd9: this.compare(this.a, this.readM(this.amAbsoluteIndexed(this.y, false), L), this.m8()); break;
      case 0xdd: this.compare(this.a, this.readM(this.amAbsoluteIndexed(this.x, false), L), this.m8()); break;
      case 0xdf: this.compare(this.a, this.readM(this.amLongX(), L), this.m8()); break;

      case 0xe0: this.compare(this.x, this.immX(), this.x8()); break; // CPX
      case 0xe4: this.compare(this.x, this.readX(this.amDirect(), B0), this.x8()); break;
      case 0xec: this.compare(this.x, this.readX(this.amAbsolute(), L), this.x8()); break;
      case 0xc0: this.compare(this.y, this.immX(), this.x8()); break; // CPY
      case 0xc4: this.compare(this.y, this.readX(this.amDirect(), B0), this.x8()); break;
      case 0xcc: this.compare(this.y, this.readX(this.amAbsolute(), L), this.x8()); break;

      // ---- BIT / TSB / TRB ---------------------------------------------------
      case 0x24: this.bitOp(this.readM(this.amDirect(), B0)); break;
      case 0x2c: this.bitOp(this.readM(this.amAbsolute(), L)); break;
      case 0x34: this.bitOp(this.readM(this.amDirectIndexed(this.x), B0)); break;
      case 0x3c: this.bitOp(this.readM(this.amAbsoluteIndexed(this.x, false), L)); break;
      case 0x89: {
        // BIT #imm only touches Z.
        const v = this.immM();
        const z = (this.getA_M() & v) === 0;
        this.p = (this.p & ~P.Z) | (z ? P.Z : 0);
        break;
      }
      case 0x04: this.rmw(this.amDirect(), B0, (v) => this.tsb(v)); break;
      case 0x0c: this.rmw(this.amAbsolute(), L, (v) => this.tsb(v)); break;
      case 0x14: this.rmw(this.amDirect(), B0, (v) => this.trb(v)); break;
      case 0x1c: this.rmw(this.amAbsolute(), L, (v) => this.trb(v)); break;

      // ---- loads ---------------------------------------------------------------
      case 0xa1: this.lda(this.readM(this.amIndexedIndirect(), L)); break;
      case 0xa3: this.lda(this.readM(this.amStackRel(), B0)); break;
      case 0xa5: this.lda(this.readM(this.amDirect(), B0)); break;
      case 0xa7: this.lda(this.readM(this.amIndirectLong(), L)); break;
      case 0xa9: this.lda(this.immM()); break;
      case 0xad: this.lda(this.readM(this.amAbsolute(), L)); break;
      case 0xaf: this.lda(this.readM(this.amLong(), L)); break;
      case 0xb1: this.lda(this.readM(this.amIndirectY(false), L)); break;
      case 0xb2: this.lda(this.readM(this.amIndirect(), L)); break;
      case 0xb3: this.lda(this.readM(this.amStackRelY(), L)); break;
      case 0xb5: this.lda(this.readM(this.amDirectIndexed(this.x), B0)); break;
      case 0xb7: this.lda(this.readM(this.amIndirectLongY(), L)); break;
      case 0xb9: this.lda(this.readM(this.amAbsoluteIndexed(this.y, false), L)); break;
      case 0xbd: this.lda(this.readM(this.amAbsoluteIndexed(this.x, false), L)); break;
      case 0xbf: this.lda(this.readM(this.amLongX(), L)); break;

      case 0xa2: this.x = this.nzX(this.immX()); break; // LDX
      case 0xa6: this.x = this.nzX(this.readX(this.amDirect(), B0)); break;
      case 0xb6: this.x = this.nzX(this.readX(this.amDirectIndexed(this.y), B0)); break;
      case 0xae: this.x = this.nzX(this.readX(this.amAbsolute(), L)); break;
      case 0xbe: this.x = this.nzX(this.readX(this.amAbsoluteIndexed(this.y, false), L)); break;

      case 0xa0: this.y = this.nzX(this.immX()); break; // LDY
      case 0xa4: this.y = this.nzX(this.readX(this.amDirect(), B0)); break;
      case 0xb4: this.y = this.nzX(this.readX(this.amDirectIndexed(this.x), B0)); break;
      case 0xac: this.y = this.nzX(this.readX(this.amAbsolute(), L)); break;
      case 0xbc: this.y = this.nzX(this.readX(this.amAbsoluteIndexed(this.x, false), L)); break;

      // ---- stores ----------------------------------------------------------------
      case 0x81: this.writeM(this.amIndexedIndirect(), this.getA_M(), L); break;
      case 0x83: this.writeM(this.amStackRel(), this.getA_M(), B0); break;
      case 0x85: this.writeM(this.amDirect(), this.getA_M(), B0); break;
      case 0x87: this.writeM(this.amIndirectLong(), this.getA_M(), L); break;
      case 0x8d: this.writeM(this.amAbsolute(), this.getA_M(), L); break;
      case 0x8f: this.writeM(this.amLong(), this.getA_M(), L); break;
      case 0x91: this.writeM(this.amIndirectY(true), this.getA_M(), L); break;
      case 0x92: this.writeM(this.amIndirect(), this.getA_M(), L); break;
      case 0x93: this.writeM(this.amStackRelY(), this.getA_M(), L); break;
      case 0x95: this.writeM(this.amDirectIndexed(this.x), this.getA_M(), B0); break;
      case 0x97: this.writeM(this.amIndirectLongY(), this.getA_M(), L); break;
      case 0x99: this.writeM(this.amAbsoluteIndexed(this.y, true), this.getA_M(), L); break;
      case 0x9d: this.writeM(this.amAbsoluteIndexed(this.x, true), this.getA_M(), L); break;
      case 0x9f: this.writeM(this.amLongX(), this.getA_M(), L); break;

      case 0x86: this.writeX(this.amDirect(), this.x, B0); break; // STX
      case 0x96: this.writeX(this.amDirectIndexed(this.y), this.x, B0); break;
      case 0x8e: this.writeX(this.amAbsolute(), this.x, L); break;
      case 0x84: this.writeX(this.amDirect(), this.y, B0); break; // STY
      case 0x94: this.writeX(this.amDirectIndexed(this.x), this.y, B0); break;
      case 0x8c: this.writeX(this.amAbsolute(), this.y, L); break;

      case 0x64: this.writeM(this.amDirect(), 0, B0); break; // STZ
      case 0x74: this.writeM(this.amDirectIndexed(this.x), 0, B0); break;
      case 0x9c: this.writeM(this.amAbsolute(), 0, L); break;
      case 0x9e: this.writeM(this.amAbsoluteIndexed(this.x, true), 0, L); break;

      // ---- RMW shifts/inc/dec ------------------------------------------------------
      case 0x06: this.rmw(this.amDirect(), B0, (v) => this.aslV(v)); break;
      case 0x0e: this.rmw(this.amAbsolute(), L, (v) => this.aslV(v)); break;
      case 0x16: this.rmw(this.amDirectIndexed(this.x), B0, (v) => this.aslV(v)); break;
      case 0x1e: this.rmw(this.amAbsoluteIndexed(this.x, true), L, (v) => this.aslV(v)); break;
      case 0x0a: this.bus.idle(); this.setA_M(this.aslV(this.getA_M())); break;

      case 0x46: this.rmw(this.amDirect(), B0, (v) => this.lsrV(v)); break;
      case 0x4e: this.rmw(this.amAbsolute(), L, (v) => this.lsrV(v)); break;
      case 0x56: this.rmw(this.amDirectIndexed(this.x), B0, (v) => this.lsrV(v)); break;
      case 0x5e: this.rmw(this.amAbsoluteIndexed(this.x, true), L, (v) => this.lsrV(v)); break;
      case 0x4a: this.bus.idle(); this.setA_M(this.lsrV(this.getA_M())); break;

      case 0x26: this.rmw(this.amDirect(), B0, (v) => this.rolV(v)); break;
      case 0x2e: this.rmw(this.amAbsolute(), L, (v) => this.rolV(v)); break;
      case 0x36: this.rmw(this.amDirectIndexed(this.x), B0, (v) => this.rolV(v)); break;
      case 0x3e: this.rmw(this.amAbsoluteIndexed(this.x, true), L, (v) => this.rolV(v)); break;
      case 0x2a: this.bus.idle(); this.setA_M(this.rolV(this.getA_M())); break;

      case 0x66: this.rmw(this.amDirect(), B0, (v) => this.rorV(v)); break;
      case 0x6e: this.rmw(this.amAbsolute(), L, (v) => this.rorV(v)); break;
      case 0x76: this.rmw(this.amDirectIndexed(this.x), B0, (v) => this.rorV(v)); break;
      case 0x7e: this.rmw(this.amAbsoluteIndexed(this.x, true), L, (v) => this.rorV(v)); break;
      case 0x6a: this.bus.idle(); this.setA_M(this.rorV(this.getA_M())); break;

      case 0xc6: this.rmw(this.amDirect(), B0, (v) => this.nzM(v - 1)); break;
      case 0xce: this.rmw(this.amAbsolute(), L, (v) => this.nzM(v - 1)); break;
      case 0xd6: this.rmw(this.amDirectIndexed(this.x), B0, (v) => this.nzM(v - 1)); break;
      case 0xde: this.rmw(this.amAbsoluteIndexed(this.x, true), L, (v) => this.nzM(v - 1)); break;
      case 0x3a: this.bus.idle(); this.setA_M(this.nzM(this.getA_M() - 1)); break;

      case 0xe6: this.rmw(this.amDirect(), B0, (v) => this.nzM(v + 1)); break;
      case 0xee: this.rmw(this.amAbsolute(), L, (v) => this.nzM(v + 1)); break;
      case 0xf6: this.rmw(this.amDirectIndexed(this.x), B0, (v) => this.nzM(v + 1)); break;
      case 0xfe: this.rmw(this.amAbsoluteIndexed(this.x, true), L, (v) => this.nzM(v + 1)); break;
      case 0x1a: this.bus.idle(); this.setA_M(this.nzM(this.getA_M() + 1)); break;

      case 0xe8: this.bus.idle(); this.x = this.nzX(this.x + 1); break; // INX
      case 0xc8: this.bus.idle(); this.y = this.nzX(this.y + 1); break; // INY
      case 0xca: this.bus.idle(); this.x = this.nzX(this.x - 1); break; // DEX
      case 0x88: this.bus.idle(); this.y = this.nzX(this.y - 1); break; // DEY

      // ---- flag ops -------------------------------------------------------------------
      case 0x18: this.bus.idle(); this.p &= ~P.C; break; // CLC
      case 0x38: this.bus.idle(); this.p |= P.C; break; // SEC
      case 0x58: this.bus.idle(); this.p &= ~P.I; break; // CLI
      case 0x78: this.bus.idle(); this.p |= P.I; break; // SEI
      case 0xb8: this.bus.idle(); this.p &= ~P.V; break; // CLV
      case 0xd8: this.bus.idle(); this.p &= ~P.D; break; // CLD
      case 0xf8: this.bus.idle(); this.p |= P.D; break; // SED

      // REP and SEP clear and set any flags, but are mostly used to change M
      // and X: REP #$30 makes everything 16 bits wide, SEP #$20 only the
      // accumulator 8.
      case 0xc2: { // REP
        const m = this.fetch();
        this.bus.idle();
        this.p &= ~m;
        this.applyWidthConstraints();
        break;
      }
      case 0xe2: { // SEP
        const m = this.fetch();
        this.bus.idle();
        this.p |= m;
        this.applyWidthConstraints();
        break;
      }
      // The E flag has no instruction of its own. Games start with CLC, XCE:
      // the chip wakes up as a 6502 and this switches it to native mode.
      case 0xfb: { // XCE — swap carry and emulation
        this.bus.idle();
        const c = (this.p & P.C) !== 0;
        this.p = (this.p & ~P.C) | (this.e ? P.C : 0);
        this.e = c;
        this.applyWidthConstraints();
        break;
      }

      // ---- transfers --------------------------------------------------------------------
      case 0xaa: this.bus.idle(); this.x = this.nzX(this.a); break; // TAX
      case 0xa8: this.bus.idle(); this.y = this.nzX(this.a); break; // TAY
      case 0x8a: this.bus.idle(); this.setA_M(this.nzM(this.x)); break; // TXA
      case 0x98: this.bus.idle(); this.setA_M(this.nzM(this.y)); break; // TYA
      case 0x9b: this.bus.idle(); this.y = this.nzX(this.x); break; // TXY
      case 0xbb: this.bus.idle(); this.x = this.nzX(this.y); break; // TYX
      case 0xba: // TSX
        this.bus.idle();
        this.x = this.nzX(this.s);
        break;
      case 0x9a: // TXS — no flags; E pins the high byte
        this.bus.idle();
        this.s = this.e ? 0x0100 | (this.x & 0xff) : this.x;
        break;
      case 0x5b: this.bus.idle(); this.d = this.setNZ16(this.a); break; // TCD
      case 0x7b: this.bus.idle(); this.a = this.setNZ16(this.d); break; // TDC
      case 0x1b: // TCS — no flags
        this.bus.idle();
        this.s = this.e ? 0x0100 | (this.a & 0xff) : this.a;
        break;
      case 0x3b: this.bus.idle(); this.a = this.setNZ16(this.s); break; // TSC
      case 0xeb: { // XBA — swap accumulator bytes; NZ from the new low
        this.bus.idle();
        this.bus.idle();
        this.a = ((this.a & 0xff) << 8) | (this.a >> 8);
        this.setNZ8(this.a & 0xff);
        break;
      }

      // ---- stack ops ----------------------------------------------------------------------
      case 0x48: this.bus.idle(); this.pushM(this.getA_M()); break; // PHA
      case 0xda: this.bus.idle(); this.pushX(this.x); break; // PHX
      case 0x5a: this.bus.idle(); this.pushX(this.y); break; // PHY
      case 0x08: { // PHP
        this.bus.idle();
        let flags = this.p;
        if (this.e) flags = (flags & ~0x30) | 0x30;
        this.push8(flags);
        break;
      }
      case 0x8b: this.bus.idle(); this.push8Linear(this.dbr); this.repinStack(); break; // PHB
      case 0x0b: this.bus.idle(); this.push16Linear(this.d); this.repinStack(); break; // PHD
      case 0x4b: this.bus.idle(); this.push8(this.pbr); break; // PHK

      case 0x68: // PLA
        this.bus.idle();
        this.bus.idle();
        this.setA_M(this.nzM(this.pullM()));
        break;
      case 0xfa: this.bus.idle(); this.bus.idle(); this.x = this.nzX(this.pullX()); break; // PLX
      case 0x7a: this.bus.idle(); this.bus.idle(); this.y = this.nzX(this.pullX()); break; // PLY
      case 0x28: // PLP
        this.bus.idle();
        this.bus.idle();
        this.p = this.pull8();
        this.applyWidthConstraints();
        break;
      case 0xab: // PLB (linear stack even in E mode)
        this.bus.idle();
        this.bus.idle();
        this.dbr = this.setNZ8(this.pull8Linear());
        this.repinStack();
        break;
      case 0x2b: // PLD (linear stack even in E mode)
        this.bus.idle();
        this.bus.idle();
        this.d = this.setNZ16(this.pull16Linear());
        this.repinStack();
        break;

      case 0xf4: { // PEA — push an immediate 16-bit value
        const v = this.fetch16();
        this.push16Linear(v);
        this.repinStack();
        break;
      }
      case 0xd4: { // PEI — push a 16-bit value from the direct page
        const off = this.fetch();
        this.dpExtra();
        const v = this.dpPointer16((this.d + off) & 0xffff);
        this.push16Linear(v);
        this.repinStack();
        break;
      }
      case 0x62: { // PER — push PC-relative address
        const disp = this.fetch16();
        this.bus.idle();
        this.push16Linear((this.pc + disp) & 0xffff);
        this.repinStack();
        break;
      }

      // ---- jumps & calls ---------------------------------------------------------------------
      case 0x4c: this.pc = this.fetch16(); break; // JMP abs
      case 0x5c: { // JMP long
        const target = this.fetch16();
        this.pbr = this.fetch();
        this.pc = target;
        break;
      }
      case 0x6c: { // JMP (abs) — pointer in bank 0, no NMOS page bug
        const ptr = this.fetch16();
        this.pc = this.readBank0_16(ptr);
        break;
      }
      case 0x7c: { // JMP (abs,X) — pointer in the PROGRAM bank
        const base = this.fetch16();
        this.bus.idle();
        const ptr = (base + this.x) & 0xffff;
        const lo = this.bus.read((this.pbr << 16) | ptr);
        const hi = this.bus.read((this.pbr << 16) | ((ptr + 1) & 0xffff));
        this.pc = lo | (hi << 8);
        break;
      }
      case 0xdc: { // JMP [abs] — 24-bit pointer in bank 0
        const ptr = this.fetch16();
        const lo = this.bus.read(ptr);
        const mid = this.bus.read((ptr + 1) & 0xffff);
        const hi = this.bus.read((ptr + 2) & 0xffff);
        this.pc = lo | (mid << 8);
        this.pbr = hi;
        break;
      }
      case 0x20: { // JSR abs — pushes the address of its own last byte
        const target = this.fetch16();
        this.bus.idle();
        this.push16((this.pc - 1) & 0xffff);
        this.pc = target;
        break;
      }
      case 0xfc: { // JSR (abs,X) — the odd one: pushes between fetches
        const lo = this.fetch();
        this.push16(this.pc); // return address = last operand byte
        const hi = this.bus.read((this.pbr << 16) | this.pc);
        this.bus.idle();
        const ptr = ((lo | (hi << 8)) + this.x) & 0xffff;
        const tLo = this.bus.read((this.pbr << 16) | ptr);
        const tHi = this.bus.read((this.pbr << 16) | ((ptr + 1) & 0xffff));
        this.pc = tLo | (tHi << 8);
        break;
      }
      case 0x22: { // JSL — long call (linear stack even in E mode)
        const lo = this.fetch();
        const hi = this.fetch();
        this.push8Linear(this.pbr);
        this.bus.idle();
        const bank = this.fetch();
        this.push16Linear((this.pc - 1) & 0xffff);
        this.repinStack();
        this.pc = lo | (hi << 8);
        this.pbr = bank;
        break;
      }
      case 0x60: { // RTS
        this.bus.idle();
        this.bus.idle();
        this.pc = (this.pull16() + 1) & 0xffff;
        this.bus.idle();
        break;
      }
      case 0x6b: { // RTL (linear stack even in E mode)
        this.bus.idle();
        this.bus.idle();
        this.pc = (this.pull16Linear() + 1) & 0xffff;
        this.pbr = this.pull8Linear();
        this.repinStack();
        break;
      }
      case 0x40: { // RTI
        this.bus.idle();
        this.bus.idle();
        this.p = this.pull8();
        this.pc = this.pull16();
        if (!this.e) this.pbr = this.pull8();
        this.applyWidthConstraints();
        break;
      }

      // ---- branches ------------------------------------------------------------------------------
      case 0x10: this.branch((this.p & P.N) === 0); break; // BPL
      case 0x30: this.branch((this.p & P.N) !== 0); break; // BMI
      case 0x50: this.branch((this.p & P.V) === 0); break; // BVC
      case 0x70: this.branch((this.p & P.V) !== 0); break; // BVS
      case 0x90: this.branch((this.p & P.C) === 0); break; // BCC
      case 0xb0: this.branch((this.p & P.C) !== 0); break; // BCS
      case 0xd0: this.branch((this.p & P.Z) === 0); break; // BNE
      case 0xf0: this.branch((this.p & P.Z) !== 0); break; // BEQ
      case 0x80: this.branch(true); break; // BRA
      case 0x82: { // BRL — 16-bit relative, never pays a cross penalty
        const disp = this.fetch16();
        this.bus.idle();
        this.pc = (this.pc + ((disp << 16) >> 16)) & 0xffff;
        break;
      }

      // ---- block moves ----------------------------------------------------------------------------
      // MVP/MVN move one byte per execution and rewind PC to repeat
      // until A (always 16-bit here) wraps from 0 — interruptible by
      // design, exactly like hardware.
      case 0x54: { // MVN — ascending
        const dstBank = this.fetch();
        const srcBank = this.fetch();
        this.dbr = dstBank;
        const v = this.bus.read((srcBank << 16) | this.x);
        this.bus.write((dstBank << 16) | this.y, v);
        this.bus.idle();
        this.bus.idle();
        this.a = (this.a - 1) & 0xffff;
        this.x = this.x8() ? (this.x + 1) & 0xff : (this.x + 1) & 0xffff;
        this.y = this.x8() ? (this.y + 1) & 0xff : (this.y + 1) & 0xffff;
        if (this.a !== 0xffff) this.pc = (this.pc - 3) & 0xffff;
        break;
      }
      case 0x44: { // MVP — descending
        const dstBank = this.fetch();
        const srcBank = this.fetch();
        this.dbr = dstBank;
        const v = this.bus.read((srcBank << 16) | this.x);
        this.bus.write((dstBank << 16) | this.y, v);
        this.bus.idle();
        this.bus.idle();
        this.a = (this.a - 1) & 0xffff;
        this.x = this.x8() ? (this.x - 1) & 0xff : (this.x - 1) & 0xffff;
        this.y = this.x8() ? (this.y - 1) & 0xff : (this.y - 1) & 0xffff;
        if (this.a !== 0xffff) this.pc = (this.pc - 3) & 0xffff;
        break;
      }

      // ---- software interrupts & misc ----------------------------------------------------------------
      case 0x00: { // BRK
        this.fetch(); // signature byte
        this.interrupt(this.e ? 0xfffe : 0xffe6, true, true);
        break;
      }
      case 0x02: { // COP
        this.fetch();
        this.interrupt(this.e ? 0xfff4 : 0xffe4, true, true);
        break;
      }
      case 0xea: this.bus.idle(); break; // NOP
      case 0x42: // WDM — reserved 2-byte NOP; the operand byte is
        // skipped with an INTERNAL cycle (the bus pins stay idle).
        this.bus.idle();
        this.pc = (this.pc + 1) & 0xffff;
        break;
      case 0xcb: // WAI — 4 cycles, then parked until an interrupt line
        this.bus.idle();
        this.bus.idle();
        this.bus.idle();
        this.waiting = true;
        break;
      case 0xdb: // STP — 4 cycles, then dead until RESET
        this.bus.idle();
        this.bus.idle();
        this.bus.idle();
        this.stopped = true;
        break;

      default:
        // All 256 opcodes are defined on the 65816; getting here is a bug.
        throw new Error(`unimplemented 65816 opcode ${op.toString(16)}`);
    }
  }

  // ---- tiny op helpers (kept after execute for readability) ------------------

  private immM(): number {
    const lo = this.fetch();
    return this.m8() ? lo : lo | (this.fetch() << 8);
  }

  private immX(): number {
    const lo = this.fetch();
    return this.x8() ? lo : lo | (this.fetch() << 8);
  }

  private ora(v: number): void {
    this.setA_M(this.nzM(this.getA_M() | v));
  }

  private and(v: number): void {
    this.setA_M(this.nzM(this.getA_M() & v));
  }

  private eor(v: number): void {
    this.setA_M(this.nzM(this.getA_M() ^ v));
  }

  private lda(v: number): void {
    this.setA_M(this.nzM(v));
  }

  /**
   * Test and set / test and reset bits: change the bits in A's pattern and
   * report through Z whether any were set before.
   */
  private tsb(v: number): number {
    const a = this.getA_M();
    this.p = (this.p & ~P.Z) | ((a & v) === 0 ? P.Z : 0);
    return v | a;
  }

  private trb(v: number): number {
    const a = this.getA_M();
    this.p = (this.p & ~P.Z) | ((a & v) === 0 ? P.Z : 0);
    return v & ~a;
  }

  private pushM(v: number): void {
    if (this.m8()) this.push8(v);
    else this.push16(v);
  }

  private pullM(): number {
    return this.m8() ? this.pull8() : this.pull16();
  }

  private pushX(v: number): void {
    if (this.x8()) this.push8(v);
    else this.push16(v);
  }

  private pullX(): number {
    return this.x8() ? this.pull8() : this.pull16();
  }
}
