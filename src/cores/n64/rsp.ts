/**
 * RSP — the Reality Signal Processor (LLE). A MIPS scalar core minus
 * multiply/divide/exceptions, plus the 8-lane 16-bit vector unit that
 * all N64 microcode (graphics AND audio) actually runs on. Executing
 * it faithfully is what makes every ucode variant work without
 * per-game hacks (docs/N64-PLAN.md, "LLE, not HLE").
 *
 * Semantics for the vector unit — accumulator wrapping, saturation
 * rules, the VCO/VCC/VCE flag dances in VCH/VCL/VCR, the reciprocal
 * ROM generation, and the odd load/store shuffles (LTV/SFV/SWV...) —
 * follow the hardware behavior documented by the n64brew community and
 * pinned by ares' verified implementation; krom's RSPTest ROMs certify
 * them here. Reserved compute opcodes execute as VZERO (ACC lo = s+t,
 * vd = 0) — real hardware does this and krom's RESERVED suite checks.
 *
 * Scheduling: the RSP runs at 62.5 MHz alongside the CPU. The bus's
 * event loop gives it bounded slices, charging one RCP clock (1.5 PCLK)
 * per instruction — real code dual-issues but also stalls, and lands
 * near one per clock. A slice executes in one go at its start; the
 * effects of BREAK (halt, interrupt) are held back until the slice's
 * time is up, so the CPU never sees a task finish early.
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

/** Broadcast patterns for the vector-op element field. */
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
for (let e = 0; e < 16; e++) {
  const row: number[] = [];
  for (let n = 0; n < 8; n++) {
    if (e < 2) row.push(n);
    else if (e < 4) row.push((n & ~1) | (e & 1)); //         0q/1q
    else if (e < 8) row.push((n & ~3) | (e & 3)); //         0h..3h
    else row.push(e & 7); //                                 single
  }
  ELEM.push(row);
}

/** VRCP reciprocal ROM (512 entries) — generation per hardware dumps. */
const RCP_ROM = new Uint16Array(512);
RCP_ROM[0] = 0xffff;
for (let i = 1; i < 512; i++) {
  RCP_ROM[i] = Math.floor((Math.floor(2 ** 34 / (i + 512)) + 1) / 256) & 0xffff;
}

/** VRSQ inverse-square-root ROM (512 entries). */
const RSQ_ROM = new Uint16Array(512);
for (let i = 0; i < 512; i++) {
  const a = (i + 512) >> (i % 2 === 1 ? 1 : 0);
  let b = 1 << 17;
  // Largest b with a*(b+1)^2 < 2^44 (exact in doubles: < 2^53).
  while (a * (b + 1) * (b + 1) < 2 ** 44) b++;
  RSQ_ROM[i] = (b >> 1) & 0xffff;
}

// Saturation: a result too large for 16 bits becomes the largest there is,
// rather than wrapping around to a negative one. For sound that is the
// difference between slight distortion and a loud crack.
const clamp16 = (v: number): number => (v < -32768 ? -32768 : v > 32767 ? 32767 : v) & 0xffff;

/** What the two bits for a flag in SP_STATUS, from `bit` up, ask for. */
const enum Command { None, Clear, Set }
function command(status: number, bit: number): Command {
  const both = (status >>> bit) & 3;
  return both === 3 ? Command.None : both;
}

export class Rsp {
  /** Scalar GPRs (r0 pinned zero like the VR4300). */
  readonly r: Int32Array;
  pc = 0;
  nextPc = 4;
  private branchNext = false;

  halted = true;
  broke = false;
  /** BREAK has executed; finishBreak() makes it visible to the CPU. */
  breakPending = false;
  /** Ends the current run(): BREAK, a halt, or single-step. */
  stopped = false;
  sstep = false;
  intrOnBreak = false;
  signals = 0; // 8 bits
  semaphore = 0;

  // DMA registers.
  memAddr = 0; // bit 12 selects IMEM
  dramAddr = 0;

  // Vector unit state.
  readonly vpr: Uint16Array;
  /**
   * The accumulator: 48 bits per lane, in three slices. Sums of many products
   * are built up here at full precision, and only what is copied to a
   * register gets rounded and clamped. VSAR reads the slices.
   */
  readonly accHi: Uint16Array;
  readonly accMd: Uint16Array;
  readonly accLo: Uint16Array;
  /** The current op's vt operand after element broadcast (two views). */
  private readonly vtU = new Uint16Array(8);
  private readonly vtS = new Int16Array(this.vtU.buffer);
  /** Flag and divider registers, in shared memory like the rest. */
  private readonly fl: Int32Array;
  /** VCO: 8 bits of carry per lane, 8 of not-equal. */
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
   *  is the reference the compiler has to match bit for bit. */
  jit: RspJit | null = null;
  /** IMEM has been written: compiled code must be looked up again. */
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

  // ---- CPU-facing registers (0x0404xxxx / 0x04080000) -----------------------

  /**
   * SP_STATUS. Bits 7-14 are "signals", which mean whatever the CPU and the
   * microcode agree on: libultra uses them to ask a task to yield, and to say
   * that it has.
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
   */
  statusWrite(v: number): void {
    const halt = command(v, 0);
    if (halt === Command.Clear) {
      this.halted = false;
      this.bus.rspWoke();
    } else if (halt === Command.Set) this.halted = this.stopped = true;
    if (v & 4) this.broke = false; // no bit to set this one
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
   */
  cpuRead(addr: number): number {
    switch (addr & 0xfffff) {
      case 0x40000: return this.memAddr >>> 0;
      case 0x40004: return this.dramAddr >>> 0;
      case 0x40008: return 0xff8; // RD_LEN reads back as last, approx
      case 0x4000c: return 0xff8;
      case 0x40010: return this.statusRead();
      case 0x40014: return 0; // DMA_FULL
      case 0x40018: return 0; // DMA_BUSY
      // Reading returns the old value and sets it to 1, in one step. Whoever
      // reads 0 has the lock; writing anything releases it. Without that,
      // both processors could read 0 and both think it's theirs.
      case 0x4001c: { // semaphore: read acquires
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
      case 0x40008: this.dma(v, false); return; // DRAM → SP mem
      case 0x4000c: this.dma(v, true); return; //  SP mem → DRAM
      case 0x40010: this.statusWrite(v); return;
      case 0x4001c: this.semaphore = 0; return;
      case 0x80000: this.pc = v & 0xffc; this.nextPc = (this.pc + 4) & 0xfff; return;
    }
  }

  /** SP DMA: length low 12 bits = bytes-1 (rounded to 8), plus
   *  count/skip fields for strided transfers. */
  private dma(lenReg: number, toDram: boolean): void {
    const len = ((lenReg & 0xfff) | 7) + 1;
    const count = ((lenReg >>> 12) & 0xff) + 1;
    const skip = (lenReg >>> 20) & 0xff8; // low 3 bits don't exist: DMA is 8-byte granular
    let mem = this.memAddr & 0x1ff8;
    let dram = this.dramAddr & 0xfffff8;
    // Both sides are 8-byte aligned and store words the same way, so
    // whole words move unchanged.
    const { u32 } = this;
    const half = SPMEM_BASE | (this.memAddr & 0x1000);
    if (!toDram && this.memAddr & 0x1000) this.imemDirty = true;
    for (let c = 0; c < count; c++) {
      for (let i = 0; i < len; i += 4) {
        // SP mem wraps within its half (DMEM or IMEM).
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

  // ---- execution ---------------------------------------------------------------

  /** Run about `budget` instructions, or to a halt/break; returns how
   *  many ran. The budget is only checked between blocks (compiled code
   *  checks at the same places), so it can overshoot. */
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
   *  slot, or to the end of IMEM. Returns the instruction count. */
  runBlock(): number {
    let n = 0;
    do {
      this.step();
      n++;
    } while (!this.branchNext && !this.stopped && this.pc !== 0);
    // The delay slot; a branch inside it chains into another slot. Two
    // of those can feed each other forever, so give up after a while:
    // nextPc remembers the pending jump and the next block takes it.
    for (let k = 0; k < 64 && this.branchNext && !this.stopped; k++) {
      this.step();
      n++;
    }
    return n;
  }

  /** The slice that executed BREAK has used up its time. */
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
   */
  private fetch(addr: number): number {
    return this.u32[(IMEM_BASE | (addr & 0xffc)) >> 2];
  }

  /**
   * DMEM is the only data memory the RSP can address, 4KB of it. Everything
   * else has to be copied in and out by DMA, usually while it computes on
   * something else. Addresses wrap, and may be misaligned.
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
          case 0x20: case 0x21: r[rd] = (r[rs] + r[rt]) | 0; return; // ADD(U) — no overflow trap
          case 0x22: case 0x23: r[rd] = (r[rs] - r[rt]) | 0; return;
          case 0x24: r[rd] = r[rs] & r[rt]; return;
          case 0x25: r[rd] = r[rs] | r[rt]; return;
          case 0x26: r[rd] = r[rs] ^ r[rt]; return;
          case 0x27: r[rd] = ~(r[rs] | r[rt]); return;
          case 0x2a: r[rd] = r[rs] < r[rt] ? 1 : 0; return;
          case 0x2b: r[rd] = (r[rs] >>> 0) < (r[rt] >>> 0) ? 1 : 0; return;
          default: return; // unimplemented scalar ops execute as NOP
        }
      case 0x01: // REGIMM
        switch (rt) {
          case 0x00: this.branch(r[rs] < 0, thisPc + 4 + (imm << 2)); return;
          case 0x01: this.branch(r[rs] >= 0, thisPc + 4 + (imm << 2)); return;
          // BLTZAL, BGEZAL: test first, in case it is r31 they test.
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

  // ---- COP0: the SP/DPC registers from the RSP's side --------------------------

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
   */
  mfc0(reg: number): number {
    switch (reg) {
      case 0: return this.memAddr;
      case 1: return this.dramAddr;
      case 2: case 3: return 0xff8;
      case 4: return this.statusRead();
      case 5: return 0; // DMA_FULL
      case 6: return 0; // DMA_BUSY
      case 7: { // semaphore: read acquires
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
      case 5: case 6: return; // read-only
      case 7: this.semaphore = 0; return;
      default: this.bus.dpcWrite(reg & 7, v); return;
    }
  }

  /** BREAK: takes effect when the slice's time is up. */
  brk(): void {
    this.breakPending = this.stopped = true;
  }

  // ---- vector unit ---------------------------------------------------------------

  /** A lane is 16 bits, signed or unsigned depending on who's asking. */
  private lane(reg: number, n: number): number {
    return this.vpr[reg * 8 + n];
  }

  private laneS(reg: number, n: number): number {
    return (this.vpr[reg * 8 + n] << 16) >> 16;
  }

  private setLane(reg: number, n: number, v: number): void {
    this.vpr[reg * 8 + n] = v & 0xffff;
  }

  /** Loads, stores and moves address registers by byte, high byte first. */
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
   */
  private accGetS(n: number): number {
    const u = this.accHi[n] * 0x100000000 + this.accMd[n] * 0x10000 + this.accLo[n];
    return this.accHi[n] & 0x8000 ? u - 0x1000000000000 : u;
  }

  private accSet(n: number, v: number): void {
    // Wrap into 48 bits (values stay well under 2^53, so this is exact).
    let u = v % 0x1000000000000;
    if (u < 0) u += 0x1000000000000;
    this.accHi[n] = Math.floor(u / 0x100000000) & 0xffff;
    this.accMd[n] = Math.floor(u / 0x10000) & 0xffff;
    this.accLo[n] = u & 0xffff;
  }

  /** The shared post-op saturation (ares accumulatorSaturate). */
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
      case 0x00: { // MFC2: 16 bits from byte offset e (wraps)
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
   *  vt = op[20:16], vs = op[15:11], vd = op[10:6]. */
  vecOp(op: number): void {
    const fn = op & 0x3f;
    const e = (op >>> 21) & 15;
    const vt = (op >>> 16) & 31;
    const vs = (op >>> 11) & 31;
    const vd = (op >>> 6) & 31;
    const accLo = this.accLo;
    // Latch the broadcast operand before any lane is written: with
    // vd == vt (VMADH v21, v29, v21[0] is how F3D scales by the clip
    // ratio) lane 0's result would otherwise feed lanes 1-7.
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
      case 0x02: case 0x0a: { // VRNDP / VRNDN (MPEG rounding)
        const roundPositive = fn === 0x02;
        for (let n = 0; n < 8; n++) {
          let product = ts[n];
          if (vs & 1) product *= 0x10000;
          let acc = this.accGetS(n);
          if (roundPositive ? acc >= 0 : acc < 0) acc += product;
          this.accSet(n, acc);
          // Arithmetic >>16 of the signed 48-bit accumulator (floor
          // division — plain "/ | 0" truncates toward zero and breaks
          // negative accumulators).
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
      case 0x1d: { // VSAR: read an accumulator slice
        const src = e === 8 ? this.accHi : e === 9 ? this.accMd : e === 10 ? this.accLo : null;
        for (let n = 0; n < 8; n++) this.setLane(vd, n, src ? src[n] : 0);
        return;
      }
      // Lane-wise minimum, with a note in VCC of which side won. The flags of
      // a preceding VSUBC on the low halves break ties, for 32-bit
      // comparisons: if the high halves are equal, s < t if the low halves
      // borrowed.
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
      case 0x27: { // VMRG
        for (let n = 0; n < 8; n++) {
          accLo[n] = (this.vccLo >> n) & 1 ? this.lane(vs, n) : tu[n];
          this.setLane(vd, n, accLo[n]);
        }
        this.vcoLo = 0;
        this.vcoHi = 0;
        return;
      }
      case 0x28: case 0x29: case 0x2a: case 0x2b: case 0x2c: case 0x2d: { // logic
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

  /** VRCP/VRCPL/VRSQ/VRSQL — the Newton-seed reciprocal ROM lookups. */
  private vrcp(vd: number, vsField: number, vt: number, e: number, l: boolean, rsq: boolean): void {
    const de = vsField & 7;
    const input = l && this.divDp
      ? ((this.divIn << 16) | this.lane(vt, e & 7)) | 0
      : this.laneS(vt, e & 7);
    let result: number;
    // Work with the absolute value and flip the sign back at the end. (`x ^
    // mask` is x or ~x; subtracting the mask adds the missing 1.)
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
   */
  private vrcpH(vd: number, vsField: number, vt: number, e: number): void {
    const de = vsField & 7;
    const sel = ELEM[e];
    for (let n = 0; n < 8; n++) this.accLo[n] = this.lane(vt, sel[n]);
    this.divDp = 1;
    this.divIn = this.lane(vt, e & 7);
    this.setLane(vd, de, this.divOut);
  }

  // ---- vector loads/stores --------------------------------------------------------

  /**
   * Vector loads. LBV to LDV fill 1 to 8 bytes from byte `e` on. LQV reads up
   * to the next 16-byte boundary and LRV what comes after it, so that the two
   * together load from a misaligned address. The "packed" ones spread bytes
   * over lanes: LPV puts each in the upper byte, LUV one bit lower, so that a
   * color of 0-255 becomes a positive fraction.
   */
  lwc2(op: number, r: number): void {
    const vt = (op >>> 16) & 31;
    const type = (op >>> 11) & 31;
    const e = (op >>> 7) & 15;
    const off = (op << 25) >> 25; // signed 7-bit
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
      case 0x04: { // LQV: to the end of the 16-byte block
        const a = r + off * 16;
        const end = Math.min(16 + e - (a & 15), 16);
        for (let i = e, k = 0; i < end; i++, k++) this.byteSet(vt, i & 15, this.dread8(a + k));
        return;
      }
      case 0x05: { // LRV: the remainder from the block start
        const a = r + off * 16;
        const start = 16 - ((a & 15) - e);
        const aligned = a & ~15;
        for (let i = start, k = 0; i < 16; i++, k++) this.byteSet(vt, i & 15, this.dread8(aligned + k));
        return;
      }
      case 0x06: { // LPV: packed signed bytes → lanes << 8
        const a = r + off * 8;
        const index = (a & 7) - e;
        const aligned = a & ~7;
        for (let n = 0; n < 8; n++) this.setLane(vt, n, this.dread8(aligned + ((index + n) & 15)) << 8);
        return;
      }
      case 0x07: { // LUV: packed unsigned bytes → lanes << 7
        const a = r + off * 8;
        const index = (a & 7) - e;
        const aligned = a & ~7;
        for (let n = 0; n < 8; n++) this.setLane(vt, n, this.dread8(aligned + ((index + n) & 15)) << 7);
        return;
      }
      case 0x08: { // LHV: every other byte << 7
        const a = r + off * 16;
        const index = (a & 7) - e;
        const aligned = a & ~7;
        for (let n = 0; n < 8; n++) this.setLane(vt, n, this.dread8(aligned + ((index + n * 2) & 15)) << 7);
        return;
      }
      case 0x09: { // LFV: fourth bytes << 7 into half the register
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
        // "LWV": load type 10 is a hole in the hardware — no register
        // is written for ANY element/address combination (krom's LWV
        // check tables pin the destination as unchanged; only the
        // store-side SWV exists).
        return;
      case 0x0b: { // LTV: transposed load into a register group's diagonals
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
      case 0x0b: { // STV: transposed store from a register group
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

  // ---- savestates ------------------------------------------------------------------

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
