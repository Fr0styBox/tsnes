/**
 * VR4300 — the N64's main CPU. MIPS III (64-bit) with COP0 (system
 * control: exceptions, TLB, Count/Compare timer) built in; the FPU
 * (COP1) lives in cop1.ts.
 *
 * == 64 bits without BigInt ==
 *
 * GPRs are pairs of 32-bit halves (lo/hi). The overwhelmingly
 * common 32-bit ops write `lo` and sign-extend into `hi` (hi = lo>>31,
 * one shift); true 64-bit ops (DADD, DSLL32, LD...) compose the halves
 * manually. Only DMULT/DDIV drop to BigInt — they're rare and their
 * 128-/64-bit exact results aren't worth hand-rolling.
 *
 * == Timing model (documented approximation, see docs/N64-PLAN.md) ==
 *
 * Each instruction costs a fixed number of PCLK cycles: one for most,
 * more for multiplying, dividing and floating point (cyclesOf() in
 * blocks.ts). Load interlocks and cache misses are not modeled.
 * COP0 Count increments every OTHER PCLK (hardware behavior), so the
 * timer sees ~46.875 MHz. Games rely on Count/Compare for scheduling;
 * they don't generally rely on exact per-instruction stalls.
 * Interrupts are taken between basic blocks, not between instructions
 * (see blocks.ts for the rule and the reason).
 *
 * == Addressing ==
 *
 * 32-bit mode only (KX/SX/UX ignored): every commercial game runs with
 * 32-bit addressing. KSEG0/KSEG1 map directly; KUSEG/KSSEG/KSEG3 go
 * through the 32-entry TLB. Many games never use that (Super Mario 64
 * doesn't in any scene we test), but some run their code through it.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { CPU_COP0, CPU_GPR, CPU_HILO, CPU_LEFT, type N64Memory, RDRAM_SIZE } from "../memory";
import { BLOCK_SPAN, cyclesOf, isIdleLoop, MAX_CHAIN } from "./blocks";
import type { CpuJit } from "../jit/cpu";
import { Cop1 } from "./cop1";

/** The physical-address side of the CPU. The real machine's bus (RCP
 *  registers, RDRAM, PI...) implements this; test harnesses can inject
 *  a recorder, same pattern as Bus65816/BusSpc700. */
export interface BusVR4300 {
  read32(paddr: number): number;
  write32(paddr: number, value: number): void;
  read16(paddr: number): number;
  write16(paddr: number, value: number): void;
  read8(paddr: number): number;
  write8(paddr: number, value: number): void;
  /** PCLK cycles since power-on, exact to the current instruction. */
  readonly cycles: number;
  /** Return to the event loop at the end of the current block. */
  stop(): void;
  /** Call the CPU's timerFired() at this absolute cycle. */
  setTimer(cycle: number): void;
  /** The cycle until which loads from paddr are certain to keep
   *  returning what they have returned since cycle `since`; 0 if there
   *  is no such promise. */
  constantUntil(paddr: number, since: number): number;
}

// COP0 register indices (the architectural names, used throughout).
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

// Status register bits.
const SR_IE = 1 << 0;
const SR_EXL = 1 << 1;
const SR_ERL = 1 << 2;
const SR_BEV = 1 << 22;
const SR_FR = 1 << 26;
const SR_CU1 = 1 << 29;

// Exception codes (Cause.ExcCode).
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

/** One TLB entry, pre-decoded for fast lookup. */
interface TlbEntry {
  pageMask: number; // raw PageMask register value
  entryHi: number; //  VPN2 | ASID
  entryLo0: number;
  entryLo1: number;
  global: boolean;
}

/** Thrown internally when translation/alignment raises an exception —
 *  the step() driver catches it; state was already set by exception(). */
class MemFault {}
const MEM_FAULT = new MemFault(); // singleton: hot-path throw allocates nothing

export class VR4300 {
  // GPRs as little-endian 64-bit pairs: register r's low half is
  // gpr[2r], its high half gpr[2r+1]. They live in the shared linear
  // memory, where compiled code reads each pair as one i64. Register 0
  // is architecturally zero — writes go through and are re-cleared,
  // cheaper than branching on every writeback.
  readonly gpr: Int32Array;
  /** Multiply/divide registers, same pairing: HI is md[0..1], LO md[2..3]. */
  readonly md: Int32Array;

  pc = 0xbfc00000 >>> 0;
  nextPc = 0xbfc00004 >>> 0;
  /** True while the instruction being executed sits in a branch delay
   *  slot (drives Cause.BD / EPC adjustment). The slot is architectural
   *  whether or not the branch was taken — a faulting slot must set
   *  EPC to the BRANCH so ERET re-executes both. */
  private inDelaySlot = false;
  /** Set by executing any branch/jump: the NEXT instruction is a slot. */
  private branchNext = false;

  readonly cop0: Uint32Array;
  readonly cop1: Cop1;
  // The TLB maps pairs of pages (4KB to 16MB each) anywhere in physical
  // memory. Unlike on a PC there are no page tables that the hardware knows
  // about: on a miss it raises an exception, and the operating system writes
  // the entry that was missing.
  private readonly tlb: TlbEntry[] = [];
  /**
   * Set by LL, cleared by anything that interrupts; SC only stores if it is
   * still set. That is how to build a lock without turning interrupts off.
   */
  llBit = false;

  /** Count = (bus cycles / 2 + countBase) mod 2^32. Writing Count moves
   *  the base; the machine's own timebase never jumps. */
  private countBase = 0;
  /** Compiled code (jit/cpu.ts); null interprets everything. */
  jit: CpuJit | null = null;
  /** An enabled interrupt is waiting; the event loop takes it. */
  irqPending = false;
  /** Set by anything that ends the current block early. */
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
      this.tlb.push({ pageMask: 0, entryHi: 0, entryLo0: 0, entryLo1: 0, global: false });
    }
    this.powerOn();
  }

  powerOn(): void {
    this.gpr.fill(0);
    this.md.fill(0);
    this.cop0.fill(0);
    // Post-reset architectural state (VR4300 manual §6.4.4/9.2):
    this.cop0[C0_STATUS] = (SR_BEV | SR_ERL | SR_CU1 | 0x04000000) >>> 0; // FPU usable (CU1), with all 32 registers (bit 26, FR)
    this.cop0[C0_PRID] = 0x00000b22; // VR4300 rev 2.2
    this.cop0[C0_CONFIG] = 0x0006e463;
    this.cop0[C0_RANDOM] = 31;
    this.pc = 0xbfc00000 >>> 0;
    this.nextPc = 0xbfc00004 >>> 0;
    this.llBit = false;
    this.inDelaySlot = this.branchNext = false;
    this.countBase = 0;
    this.scheduleTimer();
    this.updateIrq();
  }

  // ---- register helpers ----------------------------------------------------

  /** Write a sign-extended 32-bit result. */
  private set32(r: number, v: number): void {
    this.gpr[2 * r] = v;
    this.gpr[2 * r + 1] = this.gpr[2 * r] >> 31;
    this.gpr[0] = 0;
    this.gpr[1] = 0;
  }

  /** Write all 64 bits. */
  private set64(r: number, loV: number, hiV: number): void {
    this.gpr[2 * r] = loV;
    this.gpr[2 * r + 1] = hiV;
    this.gpr[0] = 0;
    this.gpr[1] = 0;
  }

  // ---- COP0 / exceptions -----------------------------------------------------

  /** Re-evaluate "pending and enabled" after anything that touches
   *  Status or Cause, and leave the current run of blocks if so. */
  updateIrq(): void {
    const sr = this.cop0[C0_STATUS];
    this.irqPending =
      (sr & (SR_IE | SR_EXL | SR_ERL)) === SR_IE &&
      (sr & this.cop0[C0_CAUSE] & 0xff00) !== 0;
    if (this.irqPending) this.bus.stop();
  }

  /** Enter the interrupt vector. Only called between blocks, so there
   *  is never a branch in flight. */
  takeInterrupt(): void {
    this.inDelaySlot = false;
    this.exception(EXC_INT, this.pc);
    this.i32[CPU_LEFT >> 2]--;
  }

  /** External interrupt lines (MI → IP2, timer → IP7). */
  setIrq(bit: number, on: boolean): void {
    const mask = 1 << (8 + bit);
    if (on) this.cop0[C0_CAUSE] |= mask;
    else this.cop0[C0_CAUSE] &= ~mask;
    this.updateIrq();
  }

  /** Enter the general exception vector. `pc` here is the address of
   *  the faulting instruction (already latched by step()). */
  exception(code: number, faultPc: number, tlbRefill = false): void {
    const sr = this.cop0[C0_STATUS];
    if (!(sr & SR_EXL)) {
      if (this.inDelaySlot) {
        this.cop0[C0_CAUSE] |= 0x80000000; // BD
        this.cop0[C0_EPC] = (faultPc - 4) >>> 0;
      } else {
        this.cop0[C0_CAUSE] &= ~0x80000000;
        this.cop0[C0_EPC] = faultPc >>> 0;
      }
    }
    this.cop0[C0_STATUS] = (sr | SR_EXL) >>> 0;
    this.cop0[C0_CAUSE] = ((this.cop0[C0_CAUSE] & ~0x7c) | (code << 2)) >>> 0;
    const base = sr & SR_BEV ? 0xbfc00200 : 0x80000000;
    // TLB refill (miss with EXL clear) uses vector +0x000; everything
    // else +0x180. Inside EXL, refills also use +0x180.
    const off = tlbRefill && !(sr & SR_EXL) ? 0x000 : 0x180;
    this.pc = (base + off) >>> 0;
    this.nextPc = (this.pc + 4) >>> 0;
    this.branchNext = false; // the vector target is not a delay slot
    this.blockEnd = true;
    this.llBit = false;
    this.irqPending = false; // EXL is set now
  }

  /** Coprocessor-unusable, with Cause.CE = which coprocessor. */
  private copUnusable(unit: number, faultPc: number): void {
    this.cop0[C0_CAUSE] = ((this.cop0[C0_CAUSE] & ~0x30000000) | (unit << 28)) >>> 0;
    this.exception(EXC_CPU, faultPc);
  }

  /** TLB exception bookkeeping shared by miss/invalid/modified. */
  private tlbFault(code: number, vaddr: number, faultPc: number, refill: boolean): void {
    this.cop0[C0_BADVADDR] = vaddr >>> 0;
    this.cop0[C0_ENTRYHI] = ((vaddr & 0xffffe000) | (this.cop0[C0_ENTRYHI] & 0xff)) >>> 0;
    this.cop0[C0_CONTEXT] = ((this.cop0[C0_CONTEXT] & 0xff800000) | ((vaddr >>> 13) << 4)) >>> 0;
    this.exception(code, faultPc, refill);
  }

  // ---- TLB -------------------------------------------------------------------

  /**
   * Virtual → physical. KSEG0/1 are direct-mapped; everything else
   * walks the TLB. On fault: raises the exception and throws MEM_FAULT
   * (caught by step(), which simply ends the instruction).
   */
  translate(vaddr: number, write: boolean, faultPc: number): number {
    const va = vaddr >>> 0;
    if (va >= 0x80000000 && va < 0xc0000000) return va & 0x1fffffff;
    // TLB-mapped: KUSEG (<0x80000000), KSSEG/KSEG3 (>=0xC0000000).
    const asid = this.cop0[C0_ENTRYHI] & 0xff;
    for (let i = 0; i < 32; i++) {
      const e = this.tlb[i];
      const mask = e.pageMask | 0x1fff; // bits covered by page+odd/even select
      if ((va & ~mask) >>> 0 !== (e.entryHi & ~mask) >>> 0) continue;
      if (!e.global && (e.entryHi & 0xff) !== asid) continue;
      // Even or odd page: the bit just above the page size selects.
      const odd = va & ((mask + 1) >>> 1);
      const lo = odd ? e.entryLo1 : e.entryLo0;
      if (!(lo & 2)) {
        // V clear → TLB invalid (not refill: the entry matched).
        this.tlbFault(write ? EXC_TLBS : EXC_TLBL, va, faultPc, false);
        throw MEM_FAULT;
      }
      if (write && !(lo & 4)) {
        this.tlbFault(EXC_MOD, va, faultPc, false);
        throw MEM_FAULT;
      }
      const pfn = (lo >>> 6) << 12;
      return (pfn | (va & (mask >>> 1))) >>> 0;
    }
    this.tlbFault(write ? EXC_TLBS : EXC_TLBL, va, faultPc, true);
    throw MEM_FAULT;
  }

  /** Side-effect-free translate: returns -1 instead of faulting. */
  translatePeek(vaddr: number, write = false): number {
    const va = vaddr >>> 0;
    if (va >= 0x80000000 && va < 0xc0000000) return va & 0x1fffffff;
    const asid = this.cop0[C0_ENTRYHI] & 0xff;
    for (let i = 0; i < 32; i++) {
      const e = this.tlb[i];
      const mask = e.pageMask | 0x1fff;
      if ((va & ~mask) >>> 0 !== (e.entryHi & ~mask) >>> 0) continue;
      if (!e.global && (e.entryHi & 0xff) !== asid) continue;
      const odd = va & ((mask + 1) >>> 1);
      const lo = odd ? e.entryLo1 : e.entryLo0;
      if (!(lo & 2) || (write && !(lo & 4))) return -1;
      return (((lo >>> 6) << 12) | (va & (mask >>> 1))) >>> 0;
    }
    return -1;
  }

  /**
   * TLBP: is there an entry for the address in EntryHi? Software has to check
   * before adding one, as two matching entries are not allowed.
   */
  private tlbProbe(): number {
    const hi = this.cop0[C0_ENTRYHI];
    for (let i = 0; i < 32; i++) {
      const e = this.tlb[i];
      const mask = e.pageMask | 0x1fff;
      if ((hi & ~mask) >>> 0 !== (e.entryHi & ~mask) >>> 0) continue;
      if (!e.global && (e.entryHi & 0xff) !== (hi & 0xff)) continue;
      return i;
    }
    return -1;
  }

  /**
   * TLBWI and TLBWR: COP0 registers to a TLB entry. TLBWR picks an entry with
   * Random, the cheapest replacement policy there is; Wired protects the
   * first few from it.
   */
  private tlbWrite(index: number): void {
    const e = this.tlb[index & 31];
    e.pageMask = this.cop0[C0_PAGEMASK] & 0x01ffe000;
    e.entryHi = this.cop0[C0_ENTRYHI] >>> 0;
    e.entryLo0 = this.cop0[C0_ENTRYLO0] >>> 0;
    e.entryLo1 = this.cop0[C0_ENTRYLO1] >>> 0;
    // G is the AND of both EntryLo G bits (hardware quirk).
    e.global = !!(e.entryLo0 & e.entryLo1 & 1);
    this.jit?.tlbChanged();
  }

  // ---- memory access (virtual, alignment-checked) ---------------------------

  /**
   * A 32-bit load by virtual address. Misaligned words are an exception on
   * MIPS; compilers use LWL and LWR where that can happen.
   */
  readV32(vaddr: number, faultPc: number): number {
    if (vaddr & 3) {
      this.cop0[C0_BADVADDR] = vaddr >>> 0;
      this.exception(EXC_ADEL, faultPc);
      throw MEM_FAULT;
    }
    return this.bus.read32(this.translate(vaddr, false, faultPc));
  }

  writeV32(vaddr: number, v: number, faultPc: number): void {
    if (vaddr & 3) {
      this.cop0[C0_BADVADDR] = vaddr >>> 0;
      this.exception(EXC_ADES, faultPc);
      throw MEM_FAULT;
    }
    this.bus.write32(this.translate(vaddr, true, faultPc), v >>> 0);
  }

  // ---- COP0 register access --------------------------------------------------

  /**
   * MFC0. Two registers change by themselves, and are computed from the time
   * when somebody asks.
   */
  readCop0(reg: number): number {
    switch (reg) {
      case C0_COUNT:
        return this.count();
      case C0_RANDOM: {
        // Decrements each cycle from 31 down to Wired, wrapping.
        const wired = this.cop0[C0_WIRED] & 31;
        const range = 32 - wired;
        return 31 - (this.bus.cycles % range);
      }
      default:
        return this.cop0[reg] >>> 0;
    }
  }

  /**
   * MTC0. Several have effects beyond their value, and most of those can make
   * an interrupt due or change what addresses mean, which is why a block ends
   * after it.
   */
  private mtc0(reg: number, v: number): void {
    switch (reg) {
      case C0_COUNT:
        this.countBase = (this.countBase + (v >>> 0) - this.count()) >>> 0;
        this.scheduleTimer();
        break;
      case C0_COMPARE:
        this.cop0[C0_COMPARE] = v >>> 0;
        this.setIrq(7, false); // writing Compare clears the timer IP
        this.scheduleTimer();
        break;
      case C0_CAUSE:
        // Only the two software-interrupt bits are writable.
        this.cop0[C0_CAUSE] = ((this.cop0[C0_CAUSE] & ~0x300) | (v & 0x300)) >>> 0;
        this.updateIrq();
        break;
      case C0_STATUS:
        this.cop0[C0_STATUS] = v >>> 0;
        this.cop1.fr = !!(v & SR_FR);
        this.updateIrq();
        break;
      case C0_ENTRYHI: // holds the current address space's number (ASID)
        this.cop0[C0_ENTRYHI] = v >>> 0;
        this.jit?.tlbChanged();
        break;
      default:
        this.cop0[reg] = v >>> 0;
    }
  }

  /**
   * The CPU's clock, at half its frequency. libultra's timers and osGetTime()
   * are built on it.
   */
  private count(): number {
    return (Math.floor(this.bus.cycles / 2) + this.countBase) >>> 0;
  }

  /** Ask for a call at the cycle when Count reaches Compare. */
  private scheduleTimer(): void {
    // Distance in Count ticks (32-bit wraparound), then ×2 for PCLK.
    const dist = ((this.cop0[C0_COMPARE] - this.count()) >>> 0) || 0x100000000;
    this.bus.setTimer((Math.floor(this.bus.cycles / 2) + dist) * 2);
  }

  /** Count has reached Compare: raise IP7 until Compare is rewritten. */
  timerFired(): void {
    this.setIrq(7, true);
    this.scheduleTimer();
  }

  // ---- the interpreter -------------------------------------------------------

  /** Run whole blocks until the next event is due. */
  run(): void {
    if (this.jit) {
      this.jit.run();
      return;
    }
    do this.runBlock();
    while (this.i32[CPU_LEFT >> 2] > 0);
  }

  /** Execute one basic block (blocks.ts), charging cycles as it goes. */
  runBlock(): void {
    const entry = this.pc;
    const n = this.finishBlock();
    if (this.pc === entry && this.inDelaySlot && n) this.skipIfIdle(entry, n);
  }

  /** Go on from the middle of a block to its end. `slot`: the instruction
   *  at `pc` is a delay slot, with `nextPc` following it. */
  resumeBlock(pc: number, nextPc: number, slot: boolean): void {
    this.pc = pc;
    this.nextPc = nextPc;
    this.branchNext = slot;
    this.finishBlock();
  }

  /** Returns the number of instructions executed, or 0 if a branch sat in
   *  another's delay slot: they weren't executed in order then. */
  private finishBlock(): number {
    const { i32 } = this;
    this.blockEnd = false;
    let n = 0;
    let chain = 0;
    for (;;) {
      // Not `i32[...] -= this.step()`: that reads the old value first, and
      // an instruction can change it, by moving the next event.
      const cycles = this.step();
      i32[CPU_LEFT >> 2] -= cycles;
      n++;
      // A branch still owes its delay slot, whatever else happened.
      if (this.branchNext) {
        if (++chain < MAX_CHAIN) continue;
        // Give up on the last one, so that the block ends like any other:
        // nothing outside of here can represent half a jump.
        this.branchNext = false;
        this.nextPc = (this.pc + 4) >>> 0;
        return 0;
      }
      if (this.blockEnd || this.inDelaySlot || this.pc % BLOCK_SPAN === 0) return chain > 1 ? 0 : n;
    }
  }

  /** The block just run jumped back to its own start. If it is only
   *  waiting for something, wait efficiently: charge the cycles for as
   *  many further passes as are certain to go the same way. */
  skipIfIdle(entry: number, n: number): void {
    if (!this.idleSkipping) return;
    const ops = this.idleOps;
    ops.length = 0;
    const base = this.translatePeek(entry);
    if (base < 0 || base >= RDRAM_SIZE) return;
    for (let i = 0; i < n; i++) ops.push(this.mem.u32[(base >> 2) + i]);
    if (isIdleLoop(ops)) this.skipIdle(ops, n);
  }
  private readonly idleOps: number[] = [];
  /** Off only in tests, which check that it changes nothing. */
  idleSkipping = true;

  /** `ops` is an idle loop of n cycles that has completed a pass. */
  skipIdle(ops: readonly number[], n: number): void {
    // Registers have settled, so load addresses can be recomputed here.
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
    let passes = Math.ceil(left / n);
    if (until !== Infinity) {
      passes = Math.min(passes, Math.floor((until - this.bus.cycles) / n) - 1);
    }
    if (passes > 0) this.i32[CPU_LEFT >> 2] = left - passes * n;
  }

  /** Execute one instruction; returns the cycles it took. */
  private step(): number {
    const faultPc = this.pc;
    this.inDelaySlot = this.branchNext;
    this.branchNext = false;

    let op: number;
    // Fetch fast path: nearly all code runs from KSEG0/KSEG1-mapped
    // RDRAM — skip the general translate/bus dispatch for it.
    if (
      faultPc >= 0x80000000 &&
      faultPc < 0xc0000000 &&
      (faultPc & 0x1fffffff) < RDRAM_SIZE &&
      (faultPc & 3) === 0
    ) {
      op = this.mem.u32[(faultPc & 0x1fffffff) >> 2];
    } else {
      try {
        if (faultPc & 3) {
          this.cop0[C0_BADVADDR] = faultPc >>> 0;
          this.exception(EXC_ADEL, faultPc);
          throw MEM_FAULT;
        }
        op = this.bus.read32(this.translate(faultPc, false, faultPc));
      } catch (e) {
        if (e === MEM_FAULT) return 1;
        throw e;
      }
    }

    // Advance the PC chain BEFORE executing: a branch overwrites
    // nextPc; the delay slot at (old nextPc) runs on the next step.
    this.pc = this.nextPc;
    this.nextPc = (this.pc + 4) >>> 0;

    try {
      this.execute(op, faultPc);
    } catch (e) {
      if (e !== MEM_FAULT) throw e;
    }
    return cyclesOf(op);
  }

  /** Shared branch semantics (also used by COP1's BC1 family). */
  applyBranch(taken: boolean, target: number, likely: boolean): void {
    if (taken) {
      this.nextPc = target >>> 0;
      this.branchNext = true;
    } else if (likely) {
      // Branch-likely annuls the delay slot when not taken: skip it.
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
   * Two rules explain most of the code. A 32-bit result is sign-extended to
   * the register's 64 bits, whether the instruction is "unsigned" or not. And
   * the U in ADDU, ADDIU and SUBU doesn't mean unsigned: it means that
   * overflow is no exception.
   */
  private execute(op: number, faultPc: number): void {
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const sa = (op >>> 6) & 31;
    const imm = (op << 16) >> 16; // sign-extended
    const immU = op & 0xffff;
    const g = this.gpr; // g[2r] low half, g[2r+1] high half

    switch (op >>> 26) {
      case 0x00: // SPECIAL
        switch (op & 0x3f) {
          case 0x00: this.set32(rd, g[2 * rt] << sa); return; // SLL (incl. NOP)
          case 0x02: this.set32(rd, g[2 * rt] >>> sa); return; // SRL
          case 0x03: this.set32(rd, g[2 * rt] >> sa); return; // SRA
          case 0x04: this.set32(rd, g[2 * rt] << (g[2 * rs] & 31)); return; // SLLV
          case 0x06: this.set32(rd, g[2 * rt] >>> (g[2 * rs] & 31)); return; // SRLV
          case 0x07: this.set32(rd, g[2 * rt] >> (g[2 * rs] & 31)); return; // SRAV
          case 0x08: this.nextPc = g[2 * rs] >>> 0; this.branchNext = true; return; // JR
          case 0x09: { const t = g[2 * rs] >>> 0; this.set32(rd, (faultPc + 8) | 0); this.nextPc = t; this.branchNext = true; return; } // JALR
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
          case 0x18: this.mult32(g[2 * rs], g[2 * rt], true); return; // MULT
          case 0x19: this.mult32(g[2 * rs], g[2 * rt], false); return; // MULTU
          case 0x1a: this.div32(g[2 * rs], g[2 * rt], true); return; // DIV
          case 0x1b: this.div32(g[2 * rs] >>> 0, g[2 * rt] >>> 0, false); return; // DIVU
          case 0x1c: this.dmult(rs, rt, true); return; // DMULT
          case 0x1d: this.dmult(rs, rt, false); return; // DMULTU
          case 0x1e: this.ddiv(rs, rt, true); return; // DDIV
          case 0x1f: this.ddiv(rs, rt, false); return; // DDIVU
          case 0x20: { // ADD (overflow-checked)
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
          case 0x00: this.branch(this.isNeg(rs), faultPc + 4 + (imm << 2), false); return; // BLTZ
          case 0x01: this.branch(!this.isNeg(rs), faultPc + 4 + (imm << 2), false); return; // BGEZ
          case 0x02: this.branch(this.isNeg(rs), faultPc + 4 + (imm << 2), true); return; // BLTZL
          case 0x03: this.branch(!this.isNeg(rs), faultPc + 4 + (imm << 2), true); return; // BGEZL
          case 0x08: if (!this.lt64s(g[2 * rs], g[2 * rs + 1], imm, imm >> 31)) this.exception(EXC_TR, faultPc); return; // TGEI
          case 0x09: if (!this.ltu64imm(rs, imm)) this.exception(EXC_TR, faultPc); return; // TGEIU
          case 0x0a: if (this.lt64s(g[2 * rs], g[2 * rs + 1], imm, imm >> 31)) this.exception(EXC_TR, faultPc); return; // TLTI
          case 0x0b: if (this.ltu64imm(rs, imm)) this.exception(EXC_TR, faultPc); return; // TLTIU
          case 0x0c: if (g[2 * rs] === imm && g[2 * rs + 1] === imm >> 31) this.exception(EXC_TR, faultPc); return; // TEQI
          case 0x0e: if (g[2 * rs] !== imm || g[2 * rs + 1] !== imm >> 31) this.exception(EXC_TR, faultPc); return; // TNEI
          case 0x10: this.set32(31, (faultPc + 8) | 0); this.branch(this.isNeg(rs), faultPc + 4 + (imm << 2), false); return; // BLTZAL
          case 0x11: this.set32(31, (faultPc + 8) | 0); this.branch(!this.isNeg(rs), faultPc + 4 + (imm << 2), false); return; // BGEZAL
          case 0x12: this.set32(31, (faultPc + 8) | 0); this.branch(this.isNeg(rs), faultPc + 4 + (imm << 2), true); return; // BLTZALL
          case 0x13: this.set32(31, (faultPc + 8) | 0); this.branch(!this.isNeg(rs), faultPc + 4 + (imm << 2), true); return; // BGEZALL
          default: this.exception(EXC_RI, faultPc); return;
        }
      }

      case 0x02: this.nextPc = (((faultPc + 4) & 0xf0000000) | ((op & 0x3ffffff) << 2)) >>> 0; this.branchNext = true; return; // J
      case 0x03: this.set32(31, (faultPc + 8) | 0); this.nextPc = (((faultPc + 4) & 0xf0000000) | ((op & 0x3ffffff) << 2)) >>> 0; this.branchNext = true; return; // JAL
      case 0x04: this.branch(g[2 * rs] === g[2 * rt] && g[2 * rs + 1] === g[2 * rt + 1], faultPc + 4 + (imm << 2), false); return; // BEQ
      case 0x05: this.branch(g[2 * rs] !== g[2 * rt] || g[2 * rs + 1] !== g[2 * rt + 1], faultPc + 4 + (imm << 2), false); return; // BNE
      case 0x06: this.branch(this.lez(rs), faultPc + 4 + (imm << 2), false); return; // BLEZ
      case 0x07: this.branch(!this.lez(rs), faultPc + 4 + (imm << 2), false); return; // BGTZ
      case 0x08: { // ADDI
        const a = g[2 * rs], r = (a + imm) | 0;
        if (((a ^ r) & (imm ^ r)) < 0) { this.exception(EXC_OV, faultPc); return; }
        this.set32(rt, r); return;
      }
      case 0x09: this.set32(rt, (g[2 * rs] + imm) | 0); return; // ADDIU
      case 0x0a: this.set32(rt, this.lt64s(g[2 * rs], g[2 * rs + 1], imm, imm >> 31) ? 1 : 0); return; // SLTI
      case 0x0b: this.set32(rt, this.ltu64imm(rs, imm) ? 1 : 0); return; // SLTIU
      case 0x0c: this.set64(rt, g[2 * rs] & immU, 0); return; // ANDI (zero-extends)
      case 0x0d: this.set64(rt, g[2 * rs] | immU, g[2 * rs + 1]); return; // ORI
      case 0x0e: this.set64(rt, g[2 * rs] ^ immU, g[2 * rs + 1]); return; // XORI
      case 0x0f: this.set32(rt, imm << 16); return; // LUI

      case 0x10: this.cop0Op(op, rs, rt, rd, faultPc); return; // COP0
      case 0x11: this.cop1.execute(op, faultPc); return; // COP1
      case 0x12: this.copUnusable(2, faultPc); return; // COP2 absent

      case 0x14: this.branch(g[2 * rs] === g[2 * rt] && g[2 * rs + 1] === g[2 * rt + 1], faultPc + 4 + (imm << 2), true); return; // BEQL
      case 0x15: this.branch(g[2 * rs] !== g[2 * rt] || g[2 * rs + 1] !== g[2 * rt + 1], faultPc + 4 + (imm << 2), true); return; // BNEL
      case 0x16: this.branch(this.lez(rs), faultPc + 4 + (imm << 2), true); return; // BLEZL
      case 0x17: this.branch(!this.lez(rs), faultPc + 4 + (imm << 2), true); return; // BGTZL

      case 0x18: case 0x19: { // DADDI/DADDIU (imm sign-extends to 64)
        const addLo = (g[2 * rs] >>> 0) + (imm >>> 0);
        const carry = addLo > 0xffffffff ? 1 : 0;
        const h = (g[2 * rs + 1] + (imm >> 31) + carry) | 0;
        if ((op >>> 26) === 0x18 && ((g[2 * rs + 1] ^ h) & ((imm >> 31) ^ h)) < 0) { this.exception(EXC_OV, faultPc); return; }
        this.set64(rt, addLo | 0, h); return;
      }

      case 0x1a: this.ldSide(op, rs, rt, imm, faultPc, true); return; // LDL
      case 0x1b: this.ldSide(op, rs, rt, imm, faultPc, false); return; // LDR

      case 0x20: { const a = (g[2 * rs] + imm) >>> 0; const v = this.bus.read8(this.translate(a, false, faultPc)); this.set32(rt, (v << 24) >> 24); return; } // LB
      case 0x21: { // LH
        const a = (g[2 * rs] + imm) >>> 0;
        if (a & 1) { this.cop0[C0_BADVADDR] = a; this.exception(EXC_ADEL, faultPc); return; }
        const v = this.bus.read16(this.translate(a, false, faultPc));
        this.set32(rt, (v << 16) >> 16); return;
      }
      case 0x22: this.lwSide(rs, rt, imm, faultPc, true); return; // LWL
      case 0x23: { const a = (g[2 * rs] + imm) >>> 0; this.set32(rt, this.readV32(a, faultPc) | 0); return; } // LW
      case 0x24: { const a = (g[2 * rs] + imm) >>> 0; this.set64(rt, this.bus.read8(this.translate(a, false, faultPc)), 0); return; } // LBU
      case 0x25: { // LHU
        const a = (g[2 * rs] + imm) >>> 0;
        if (a & 1) { this.cop0[C0_BADVADDR] = a; this.exception(EXC_ADEL, faultPc); return; }
        this.set64(rt, this.bus.read16(this.translate(a, false, faultPc)), 0); return;
      }
      case 0x26: this.lwSide(rs, rt, imm, faultPc, false); return; // LWR
      case 0x27: { const a = (g[2 * rs] + imm) >>> 0; this.set64(rt, this.readV32(a, faultPc) | 0, 0); return; } // LWU
      case 0x28: { const a = (g[2 * rs] + imm) >>> 0; this.bus.write8(this.translate(a, true, faultPc), g[2 * rt] & 0xff); return; } // SB
      case 0x29: { // SH
        const a = (g[2 * rs] + imm) >>> 0;
        if (a & 1) { this.cop0[C0_BADVADDR] = a; this.exception(EXC_ADES, faultPc); return; }
        this.bus.write16(this.translate(a, true, faultPc), g[2 * rt] & 0xffff); return;
      }
      case 0x2a: this.swSide(rs, rt, imm, faultPc, true); return; // SWL
      case 0x2b: { const a = (g[2 * rs] + imm) >>> 0; this.writeV32(a, g[2 * rt], faultPc); return; } // SW
      case 0x2c: this.sdSide(rs, rt, imm, faultPc, true); return; // SDL
      case 0x2d: this.sdSide(rs, rt, imm, faultPc, false); return; // SDR
      case 0x2e: this.swSide(rs, rt, imm, faultPc, false); return; // SWR
      case 0x2f: return; // CACHE — no caches modeled

      case 0x30: { const a = (g[2 * rs] + imm) >>> 0; this.set32(rt, this.readV32(a, faultPc) | 0); this.llBit = true; this.cop0[C0_LLADDR] = (this.translatePeek(a) >>> 4) >>> 0; return; } // LL
      case 0x31: this.cop1.lwc1(rt, (g[2 * rs] + imm) >>> 0, faultPc); return; // LWC1
      case 0x34: { const a = (g[2 * rs] + imm) >>> 0; const h = this.readV32(a, faultPc) | 0; const l = this.readV32(a + 4, faultPc) | 0; this.set64(rt, l, h); this.llBit = true; this.cop0[C0_LLADDR] = (this.translatePeek(a) >>> 4) >>> 0; return; } // LLD
      case 0x35: this.cop1.ldc1(rt, (g[2 * rs] + imm) >>> 0, faultPc); return; // LDC1
      case 0x37: { // LD
        const a = (g[2 * rs] + imm) >>> 0;
        if (a & 7) { this.cop0[C0_BADVADDR] = a; this.exception(EXC_ADEL, faultPc); return; }
        const h = this.readV32(a, faultPc) | 0;
        const l = this.readV32(a + 4, faultPc) | 0;
        this.set64(rt, l, h); return;
      }
      case 0x38: { // SC
        const a = (g[2 * rs] + imm) >>> 0;
        if (this.llBit) { this.writeV32(a, g[2 * rt], faultPc); this.set32(rt, 1); }
        else this.set32(rt, 0);
        this.llBit = false; return;
      }
      case 0x39: this.cop1.swc1(rt, (g[2 * rs] + imm) >>> 0, faultPc); return; // SWC1
      case 0x3c: { // SCD
        const a = (g[2 * rs] + imm) >>> 0;
        if (this.llBit) { this.writeV32(a, g[2 * rt + 1], faultPc); this.writeV32(a + 4, g[2 * rt], faultPc); this.set32(rt, 1); }
        else this.set32(rt, 0);
        this.llBit = false; return;
      }
      case 0x3d: this.cop1.sdc1(rt, (g[2 * rs] + imm) >>> 0, faultPc); return; // SDC1
      case 0x3f: { // SD
        const a = (g[2 * rs] + imm) >>> 0;
        if (a & 7) { this.cop0[C0_BADVADDR] = a; this.exception(EXC_ADES, faultPc); return; }
        this.writeV32(a, g[2 * rt + 1], faultPc);
        this.writeV32(a + 4, g[2 * rt], faultPc);
        return;
      }
      default:
        this.exception(EXC_RI, faultPc);
    }
  }

  // ---- comparison helpers (64-bit via halves) --------------------------------

  /** The sign is in the upper half. */
  private isNeg(r: number): boolean {
    return this.gpr[2 * r + 1] < 0;
  }

  private lez(r: number): boolean {
    return this.gpr[2 * r + 1] < 0 || (this.gpr[2 * r + 1] === 0 && this.gpr[2 * r] === 0);
  }

  /**
   * Signed: the upper halves decide, and only if they're equal the lower
   * ones, which are always unsigned.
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
    const ih = (imm >> 31) >>> 0, il = imm >>> 0;
    const ah = this.gpr[2 * r + 1] >>> 0;
    if (ah !== ih) return ah < ih;
    return (this.gpr[2 * r] >>> 0) < il;
  }

  // ---- multiply/divide -------------------------------------------------------

  /** MULT and MULTU. A double is only exact up to 2^53, and this has 64 bits. */
  private mult32(a: number, b: number, signed: boolean): void {
    // 32x32→64 exactly, without BigInt: split into 16-bit limbs.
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
      if (a < 0) hi32 = (hi32 - bu) >>> 0;
      if (b < 0) hi32 = (hi32 - au) >>> 0;
    }
    // Hardware sign-extends both halves of the product into HI/LO.
    this.md[2] = loP | 0;
    this.md[3] = this.md[2] >> 31;
    this.md[0] = hi32 | 0;
    this.md[1] = this.md[0] >> 31;
  }

  /**
   * DIV and DIVU: quotient to LO, remainder to HI. This does fit in a double:
   * both operands are exact, and a quotient of 32-bit numbers can't round up
   * to the next integer.
   */
  private div32(a: number, b: number, signed: boolean): void {
    if (b === 0) {
      // Divide-by-zero (no exception): LO = a<0 ? 1 : -1 signed, -1
      // unsigned; HI = the dividend. Hardware-defined garbage games
      // occasionally rely on.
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

  // ---- 64-bit shifts ---------------------------------------------------------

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

  // ---- unaligned load/store (LWL/LWR family) ---------------------------------

  /**
   * LWL and LWR load a word from any address, together: each reads the
   * aligned word one end of it is in, and replaces only its own part of the
   * register. On a big-endian machine, LWL takes the address of the first
   * byte and LWR that of the last.
   */
  private lwSide(rs: number, rt: number, imm: number, faultPc: number, left: boolean): void {
    const a = (this.gpr[2 * rs] + imm) >>> 0;
    const word = this.bus.read32(this.translate((a & ~3) >>> 0, false, faultPc));
    const shift = (a & 3) << 3; // 0/8/16/24
    const old = this.gpr[2 * rt];
    let v: number;
    if (left) {
      // LWL merges the word's left part into the register's left side.
      // shift=0 → whole word ((1<<0)-1 masks nothing kept).
      v = ((word << shift) | (old & ((1 << shift) - 1))) | 0;
    } else {
      // LWR: right part; s=0 (addr&3 == 3) → whole word, since
      // ~(0xffffffff>>>0) is 0.
      const s = 24 - shift;
      v = ((old & ~(0xffffffff >>> s)) | (word >>> s)) | 0;
    }
    this.set32(rt, v);
  }

  /** SWL and SWR, the same for stores: read, merge, write back. */
  private swSide(rs: number, rt: number, imm: number, faultPc: number, left: boolean): void {
    const a = (this.gpr[2 * rs] + imm) >>> 0;
    const paddr = this.translate(a & ~3, true, faultPc);
    const word = this.bus.read32(paddr);
    const shift = (a & 3) << 3;
    const reg = this.gpr[2 * rt] >>> 0;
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

  private ldSide(op: number, rs: number, rt: number, imm: number, faultPc: number, left: boolean): void {
    // LDL/LDR: same idea over 8 bytes; built byte-wise (cold path —
    // compilers emit these for memcpy, so correctness > speed here).
    void op;
    const a = (this.gpr[2 * rs] + imm) >>> 0;
    const base = a & ~7;
    const off = a & 7;
    const bytes = new Array<number>(8);
    for (let i = 0; i < 8; i++) bytes[i] = this.bus.read8(this.translate(base + i, false, faultPc));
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

  /** SDL and SDR, byte by byte. */
  private sdSide(rs: number, rt: number, imm: number, faultPc: number, left: boolean): void {
    const a = (this.gpr[2 * rs] + imm) >>> 0;
    const base = a & ~7;
    const off = a & 7;
    const l = this.gpr[2 * rt], h = this.gpr[2 * rt + 1];
    const reg = [
      (h >>> 24) & 0xff, (h >>> 16) & 0xff, (h >>> 8) & 0xff, h & 0xff,
      (l >>> 24) & 0xff, (l >>> 16) & 0xff, (l >>> 8) & 0xff, l & 0xff,
    ];
    if (left) {
      for (let i = 0; i + off < 8; i++) this.bus.write8(this.translate(base + off + i, true, faultPc), reg[i]);
    } else {
      for (let i = 0; i <= off; i++) this.bus.write8(this.translate(base + off - i, true, faultPc), reg[7 - i]);
    }
  }

  // ---- COP0 dispatch -----------------------------------------------------------

  /**
   * System control. Everything except reading a register may change what
   * comes next, so the block ends.
   */
  private cop0Op(op: number, rs: number, rt: number, rd: number, faultPc: number): void {
    switch (rs) {
      case 0x00: this.set32(rt, this.readCop0(rd) | 0); return; // MFC0
      case 0x01: this.set64(rt, this.readCop0(rd) | 0, 0); return; // DMFC0 (32-bit regs)
      case 0x04: // MTC0
      case 0x05: // DMTC0
        this.mtc0(rd, this.gpr[2 * rt]);
        this.blockEnd = true;
        return;
      default:
        this.blockEnd = true;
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
            if (sr & SR_ERL) {
              this.pc = this.cop0[C0_ERROREPC] >>> 0;
              this.cop0[C0_STATUS] = (sr & ~SR_ERL) >>> 0;
            } else {
              this.pc = this.cop0[C0_EPC] >>> 0;
              this.cop0[C0_STATUS] = (sr & ~SR_EXL) >>> 0;
            }
            this.nextPc = (this.pc + 4) >>> 0;
            this.llBit = false;
            this.updateIrq();
            return;
          }
          default: this.exception(EXC_RI, faultPc); return;
        }
    }
  }

  /** TLBR: the other way, into the COP0 registers. */
  private tlbRead(): void {
    const e = this.tlb[this.cop0[C0_INDEX] & 31];
    this.cop0[C0_PAGEMASK] = e.pageMask >>> 0;
    this.cop0[C0_ENTRYHI] = e.entryHi >>> 0;
    this.jit?.tlbChanged();
    const g = e.global ? 1 : 0;
    this.cop0[C0_ENTRYLO0] = ((e.entryLo0 & ~1) | g) >>> 0;
    this.cop0[C0_ENTRYLO1] = ((e.entryLo1 & ~1) | g) >>> 0;
  }

  // ---- savestates ------------------------------------------------------------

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
    w.bool(this.llBit);
    for (let i = 0; i < 32; i++) w.u32(this.cop0[i]);
    for (const e of this.tlb) {
      w.u32(e.pageMask);
      w.u32(e.entryHi);
      w.u32(e.entryLo0);
      w.u32(e.entryLo1);
      w.bool(e.global);
    }
    w.u32(this.countBase);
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
    this.llBit = r.bool();
    for (let i = 0; i < 32; i++) this.cop0[i] = r.u32();
    for (const e of this.tlb) {
      e.pageMask = r.u32();
      e.entryHi = r.u32();
      e.entryLo0 = r.u32();
      e.entryLo1 = r.u32();
      e.global = r.bool();
    }
    this.countBase = r.u32();
    r.bytes(this.cop1.regsBytes());
    this.cop1.fcr31 = r.u32();
    this.cop1.fr = r.bool();
    this.jit?.revalidate();
    this.updateIrq();
  }
}
