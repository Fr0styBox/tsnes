/**
 * Gekko, the GameCube's CPU: a PowerPC 750 at 486 MHz with additions for
 * games. This is the interpreter. It is written to be read, defines what is
 * correct, and is what the recompiler (../jit/) is tested against.
 *
 * == PowerPC in a few lines ==
 *
 * 32 general registers of 32 bits, and every instruction is 32 bits long.
 * The top six bits are the major opcode; 19, 31, 59, 63 and 4 have a second
 * opcode at the other end. Fields are called D (destination, or source for
 * stores), A, B and C. As a base address or in addi, A = 0 means the number
 * zero, not register 0.
 *
 * Unlike MIPS there are no delay slots. There is a link register for return
 * addresses, a count register that a branch can decrement and test, and a
 * condition register with eight fields (cr.ts).
 *
 * == Paired singles ==
 *
 * The addition for games: each floating point register holds TWO numbers,
 * ps0 and ps1, and there are instructions that calculate with both at once.
 * Ordinary double instructions use ps0 only. Ordinary single instructions
 * put their result in both.
 *
 * == Known gaps ==
 *
 *  - FPSCR isn't updated by arithmetic: no "inexact" and the like. Rounding
 *    is always to nearest.
 *  - Multiply-add rounds the product and then the sum. The hardware rounds
 *    once. Of singles the product is exact here, so what remains is a rare
 *    difference in the last bit; with doubles it is less rare.
 *  - All NaNs are the same one, except in lfd and stfd, which copy bits.
 *    Hardware keeps the bits of a NaN that lfs or psq_l load.
 *  - Numbers too small for an ordinary single (below 2^-126) are kept. In
 *    "non-IEEE mode" (FPSCR bit NI), which games switch on, results like
 *    that are zero on hardware; psq_st stores zero for them in any mode.
 *  - Addresses are translated the fixed way games set up; no page tables.
 *    0x80000000 and 0xC0000000 are RAM, and so is 0: with translation off,
 *    as in exception handlers, programs use the real addresses.
 *
 * == Time ==
 *
 * One cycle per instruction for now. `LEFT` counts down, and running stops
 * when it is used up, but only at a CHECKPOINT: after a call, a return, any
 * other jump through a register, or a jump backwards. Every loop has one, so
 * it can't take long, and code between them needs no tests. What matters is
 * that this is a property of the instructions, so that the interpreter and
 * compiled code stop at exactly the same place.
 */

import {
  CR, CTR, FPR, FPSCR, GPR, GQR0, LEFT, LOCKED_CACHE, LOCKED_CACHE_ADDRESS, LOCKED_CACHE_SIZE, LR, MSR, PC, PENDING,
  RAM, RAM_BASE, RAM_MASK, RAM_TEST, RESERVED, SEGMENTS, SKIPPED, SPR, TOUCHED, XER_CA, XER_COUNT, XER_OV, XER_SO, type GameCubeMemory,
} from "../memory";
import { decode, encodeHigh, encodeLow, EQ, GT, LT, SO } from "./cr";
import { fres, frsqrte } from "./estimate";
import { IDLE_LENGTH, isIdleLoop } from "./idle";
import { singleBits } from "./single";

/** Everything outside RAM. Sizes are 1, 2 and 4 bytes. */
export interface Hardware {
  read(addr: number, size: number): number;
  write(addr: number, size: number, value: number): void;
  /** Special registers that are connected to something: the clocks and the
   *  locked cache's DMA. `undefined`: just a register. */
  readSpr?(n: number): number | undefined;
  writeSpr?(n: number, value: number): void;
  /** Interrupts have been allowed, and one is waiting. */
  interruptible?(): void;
  /** The graphics pipe is nearly full. */
  drain?(): void;
}

const NOTHING_THERE: Hardware = {
  read: () => 0,
  write: () => {},
};

/**
 * MSR, the machine state register, has the processor's modes. Of interest:
 * EE, interrupts are allowed; FP, floating point instructions are allowed;
 * IR and DR, addresses of instructions and of data are translated.
 */
export const MSR_EE = 0x8000;
export const MSR_FP = 0x2000;
const MSR_ME = 0x1000;
/** What an exception remembers of MSR. */
const MSR_SAVED = 0x87c0ffff;

/**
 * == Exceptions ==
 *
 * Something happened that the operating system has to deal with: an
 * instruction asked for it, can't be executed, or hardware wants attention.
 * The processor saves where it was in SRR0 and its mode in SRR1, turns
 * interrupts and address translation off, and goes on at a fixed address,
 * one per reason. `rfi` puts both registers back.
 */
export const enum Vector { External = 0x500, Program = 0x700, NoFloat = 0x800, Decrementer = 0x900, SystemCall = 0xc00 }
const SRR0 = 26;
const SRR1 = 27;

/** Does an instruction use floating point registers? */
export function usesFloats(op: number): boolean {
  const major = op >>> 26;
  if (major === 4) return ((op >>> 1) & 0x3ff) !== 1014; // all but dcbz_l
  if (major >= 48) return major !== 58 && major !== 62;
  if (major !== 31) return false;
  const x = (op >>> 1) & 0x3ff;
  return x === 983 || ((x & 31) === 23 && x >> 5 >= 16 && x >> 5 < 24);
}

const fround = Math.fround;

/** The bytes in reverse order. */
const swap = (v: number): number => (v << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24);

/** Scale factors for quantized numbers: a signed 6-bit power of two. */
const power = (scale: number): number => 2 ** ((scale << 26) >> 26);

/** To an integer, ties to even, as the hardware does by default. */
function nearest(x: number): number {
  const r = Math.round(x);
  return r - x === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** The mask of rlwinm and relatives: ones from bit `mb` to bit `me`, where
 *  bit 0 is the HIGHEST, as everywhere in PowerPC. It can wrap around. */
export function rotateMask(mb: number, me: number): number {
  const from = 0xffffffff >>> mb;
  const to = me === 31 ? 0 : 0xffffffff >>> (me + 1);
  return mb <= me ? from & ~to : from | ~to;
}

export class Gekko {
  /** Told about cache lines whose code changed. */
  onCodeChange: (addr: number, length: number) => void = () => {};
  /** Told about instructions that use something else than RAM, or addresses
   *  that aren't aligned: the compiler makes different code for them. */
  onUnusual: (pc: number) => void = () => {};
  private unusual = false;

  private readonly gpr: Int32Array;
  private readonly fpr: Float64Array; // ps0 and ps1 in turns
  private readonly cr: Int32Array;

  constructor(readonly mem: GameCubeMemory, readonly hardware: Hardware = NOTHING_THERE) {
    const b = mem.memory.buffer;
    this.gpr = new Int32Array(b, GPR, 32);
    this.fpr = new Float64Array(b, FPR, 64);
    this.cr = new Int32Array(b, CR, 16);
    this.powerOn();
  }

  powerOn(): void {
    this.mem.u8.fill(0, GPR, GPR + 0x2000);
    for (let i = 0; i < 8; i++) this.setCr(i, 0);
    this.mem.i32[MSR >> 2] = MSR_FP;
    this.mem.i32[PC >> 2] = RAM_BASE;
  }

  // ---- registers -----------------------------------------------------------------

  get pc(): number {
    return this.mem.u32[PC >> 2];
  }
  set pc(v: number) {
    this.mem.u32[PC >> 2] = v;
  }

  getCr(field: number): number {
    return decode(this.cr[2 * field], this.cr[2 * field + 1]);
  }
  setCr(field: number, v: number): void {
    this.cr[2 * field] = encodeLow(v);
    this.cr[2 * field + 1] = encodeHigh(v);
  }
  private crBit(bit: number): number {
    return (this.getCr(bit >> 2) >> (3 - (bit & 3))) & 1;
  }
  private setCrBit(bit: number, v: number): void {
    const mask = 8 >> (bit & 3);
    const old = this.getCr(bit >> 2);
    this.setCr(bit >> 2, v ? old | mask : old & ~mask);
  }
  private compare(field: number, a: number, b: number): void {
    this.setCr(field, (a < b ? LT : a > b ? GT : EQ) | this.mem.i32[XER_SO >> 2]);
  }
  private compareFloat(field: number, a: number, b: number): void {
    this.setCr(field, a < b ? LT : a > b ? GT : a === b ? EQ : SO);
  }

  getSpr(n: number): number {
    const { i32 } = this.mem;
    switch (n) {
      case 1:
        return (i32[XER_SO >> 2] << 31) | (i32[XER_OV >> 2] << 30) | (i32[XER_CA >> 2] << 29) | i32[XER_COUNT >> 2];
      case 8: return i32[LR >> 2];
      case 9: return i32[CTR >> 2];
    }
    return this.hardware.readSpr?.(n) ?? i32[(SPR >> 2) + n];
  }
  setSpr(n: number, v: number): void {
    const { i32 } = this.mem;
    switch (n) {
      case 1:
        i32[XER_SO >> 2] = v >>> 31;
        i32[XER_OV >> 2] = (v >>> 30) & 1;
        i32[XER_CA >> 2] = (v >>> 29) & 1;
        i32[XER_COUNT >> 2] = v & 0xff7f; // with a byte that nothing here uses
        return;
      case 8: i32[LR >> 2] = v; return;
      case 9: i32[CTR >> 2] = v; return;
    }
    i32[(SPR >> 2) + n] = v;
    this.hardware.writeSpr?.(n, v);
  }

  // ---- memory --------------------------------------------------------------------

  /** Where a RAM or locked cache address is in linear memory, or -1. */
  private locate(addr: number): number {
    if ((addr ^ RAM_BASE) & RAM_TEST) this.unusual = true;
    // Cached or not makes no difference here.
    if (((addr ^ RAM_BASE) & RAM_TEST & ~0x40000000) === 0 || addr >>> 25 === 0) return RAM + (addr & RAM_MASK);
    const locked = (addr >>> 0) - LOCKED_CACHE_ADDRESS;
    return locked >= 0 && locked < LOCKED_CACHE_SIZE ? LOCKED_CACHE + locked : -1;
  }

  read8(addr: number): number {
    const at = this.locate(addr);
    return at < 0 ? this.hardware.read(addr >>> 0, 1) & 0xff : this.mem.u8[at ^ 3];
  }
  read16(addr: number): number {
    if (addr & 1) {
      this.unusual = true;
      return (this.read8(addr) << 8) | this.read8(addr + 1);
    }
    const at = this.locate(addr);
    return at < 0 ? this.hardware.read(addr >>> 0, 2) & 0xffff : this.mem.u16[(at ^ 2) >> 1];
  }
  /** Unlike a MIPS, a PowerPC doesn't mind if an address isn't aligned. */
  read32(addr: number): number {
    if (addr & 3) {
      this.unusual = true;
      return (this.read16(addr) << 16) | this.read16(addr + 2);
    }
    const at = this.locate(addr);
    return at < 0 ? this.hardware.read(addr >>> 0, 4) | 0 : this.mem.i32[at >> 2];
  }
  write8(addr: number, v: number): void {
    const at = this.locate(addr);
    if (at < 0) this.hardware.write(addr >>> 0, 1, v & 0xff);
    else this.mem.u8[at ^ 3] = v;
  }
  write16(addr: number, v: number): void {
    if (addr & 1) {
      this.unusual = true;
      this.write8(addr, v >> 8);
      this.write8(addr + 1, v);
      return;
    }
    const at = this.locate(addr);
    if (at < 0) this.hardware.write(addr >>> 0, 2, v & 0xffff);
    else this.mem.u16[(at ^ 2) >> 1] = v;
  }
  write32(addr: number, v: number): void {
    if (addr & 3) {
      this.unusual = true;
      this.write16(addr, v >> 16);
      this.write16(addr + 2, v);
      return;
    }
    const at = this.locate(addr);
    if (at < 0) this.hardware.write(addr >>> 0, 4, v >>> 0);
    else this.mem.i32[at >> 2] = v;
  }

  private readonly convert = new DataView(new ArrayBuffer(8));
  private readSingle(addr: number): number {
    this.convert.setInt32(0, this.read32(addr));
    return this.convert.getFloat32(0);
  }
  private writeSingle(addr: number, v: number): void {
    this.write32(addr, singleBits(v));
  }
  private readDouble(addr: number, into: number): void {
    // By its halves: a double that is really something else, being copied,
    // must not be touched by JavaScript's idea of a NaN.
    const at = (FPR >> 2) + 2 * into;
    const high = this.read32(addr);
    this.mem.i32[at] = this.read32(addr + 4);
    this.mem.i32[at + 1] = high;
  }
  private writeDouble(addr: number, from: number): void {
    const at = (FPR >> 2) + 2 * from;
    const low = this.mem.i32[at];
    this.write32(addr, this.mem.i32[at + 1]);
    this.write32(addr + 4, low);
  }

  /** psq_l: load one or two small numbers and make them floats. The type and
   *  a power of two to divide by come from a GQR. */
  private loadQuantized(addr: number, d: number, gqr: number, one: boolean): void {
    const format = this.getSpr(GQR0 + gqr) >>> 16;
    const type = format & 7;
    const size = type < 4 ? 4 : type & 1 ? 2 : 1;
    const scale = 1 / power((format >>> 8) & 0x3f);
    const get = (at: number): number => {
      switch (type) {
        case 4: return this.read8(at) * scale;
        case 5: return this.read16(at) * scale;
        case 6: return ((this.read8(at) << 24) >> 24) * scale;
        case 7: return ((this.read16(at) << 16) >> 16) * scale;
      }
      return this.readSingle(at);
    };
    const first = get(addr);
    const second = one ? 1 : get(addr + size);
    this.put(2 * d, first);
    this.put(2 * d + 1, second);
  }

  /** psq_st: the reverse, with numbers that don't fit cut to size. */
  private storeQuantized(addr: number, s: number, gqr: number, one: boolean): void {
    const format = this.getSpr(GQR0 + gqr);
    const type = format & 7;
    const size = type < 4 ? 4 : type & 1 ? 2 : 1;
    const scale = power((format >>> 8) & 0x3f);
    const put = (at: number, v: number): void => {
      if (type < 4) {
        this.writeSingle(at, v);
        return;
      }
      const [low, high] = [[0, 255], [0, 65535], [-128, 127], [-32768, 32767]][type - 4];
      const n = Math.trunc(Math.min(Math.max(fround(v) * scale, low), high)) || 0; // NaN: 0
      if (size === 1) this.write8(at, n);
      else this.write16(at, n);
    };
    put(addr, this.fpr[2 * s]);
    if (!one) put(addr + size, this.fpr[2 * s + 1]);
  }

  // ---- running -------------------------------------------------------------------

  /**
   * Run up to and including the next jump that is taken, or `most`
   * instructions. True if it stopped at a checkpoint.
   */
  runBlock(most = 0x7fffffff): boolean {
    const { i32 } = this.mem;
    for (let n = 0; n < most; n++) {
      const pc = this.pc;
      this.next = (pc + 4) | 0;
      this.checkpoint = false;
      const op = this.read32(pc);
      this.unusual = false;
      this.step(op, pc | 0);
      if (this.unusual) this.onUnusual(pc);
      this.pc = this.next;
      i32[LEFT >> 2]--;
      if (this.checkpoint) {
        if (this.idle) this.skip();
        i32[TOUCHED >> 2] = 0;
        return true;
      }
      if (this.next !== ((pc + 4) | 0)) {
        i32[TOUCHED >> 2] = 0;
        return false;
      }
    }
    return false;
  }

  /** Interpret until the time is up. */
  run(cycles: number): void {
    const { i32 } = this.mem;
    i32[LEFT >> 2] = cycles;
    while (!(this.runBlock() && i32[LEFT >> 2] <= 0)) { /* go on */ }
  }

  private next = 0;
  private checkpoint = false;
  private idle = false;
  /** Of the game that is running, see idle.ts. */
  idleJumps: ReadonlySet<number> = new Set();

  /** The rest of the turn is spent waiting (idle.ts). */
  private skip(): void {
    const { i32 } = this.mem;
    this.idle = false;
    if (i32[LEFT >> 2] <= 0) return;
    i32[SKIPPED >> 2] += i32[LEFT >> 2];
    i32[LEFT >> 2] = 0;
  }

  /** Go to an exception handler. `resume`: where to go on afterwards. */
  exception(vector: Vector, resume: number, reason = 0): void {
    const { i32 } = this.mem;
    const msr = i32[MSR >> 2];
    i32[(SPR >> 2) + SRR0] = resume;
    i32[(SPR >> 2) + SRR1] = (msr & MSR_SAVED) | reason;
    i32[MSR >> 2] = msr & MSR_ME;
    // The real address is `vector`. This is the same place, and one where
    // compiled code can be.
    this.next = RAM_BASE | vector;
    this.pc = this.next; // for calls from outside; step() will do it again
    this.checkpoint = true;
  }
  /** An interrupt, between two instructions. */
  interrupt(vector: Vector): void {
    this.exception(vector, this.pc);
  }

  private setMsr(v: number): void {
    const { i32 } = this.mem;
    i32[MSR >> 2] = v;
    if (v & MSR_EE && i32[PENDING >> 2]) this.hardware.interruptible?.();
  }

  private branch(target: number, op: number, pc: number): void {
    this.next = target;
    if (op & 1) this.mem.i32[LR >> 2] = pc + 4;
    if (op & 1 || target >>> 0 <= pc >>> 0) this.checkpoint = true;
    if (this.checkpoint && this.idleJumps.has(pc >>> 0)) this.idle = true;
    else if (pc - target >= 0 && pc - target < 4 * IDLE_LENGTH) {
      const touched = this.mem.i32[TOUCHED >> 2];
      this.idle = !(touched >= target && touched < pc) && isIdleLoop(target, pc, (at) => this.read32(at));
    }
  }

  /** The condition of bc, bclr and bcctr. BO says what to test, BI which
   *  bit of CR. It can also count down CTR and test that. */
  private condition(op: number): boolean {
    const bo = (op >>> 21) & 31;
    if (!(bo & 4)) {
      const ctr = --this.mem.i32[CTR >> 2];
      if ((ctr === 0) !== ((bo & 2) !== 0)) return false;
    }
    return (bo & 16) !== 0 || this.crBit((op >>> 16) & 31) === ((bo >> 3) & 1);
  }

  private step(op: number, pc: number): void {
    const { gpr } = this;
    const { i32 } = this.mem;
    const d = (op >>> 21) & 31;
    const a = (op >>> 16) & 31;
    const b = (op >>> 11) & 31;
    const imm = (op << 16) >> 16;
    const base = a ? gpr[a] : 0;
    const major = op >>> 26;
    if (!(i32[MSR >> 2] & MSR_FP) && usesFloats(op)) {
      // Operating systems turn floats off when they switch to another
      // thread, and load its 64 numbers only if it really uses them.
      this.exception(Vector.NoFloat, pc);
      return;
    }
    switch (major) {
      case 3: // twi
        if (this.trap(d, gpr[a], imm)) this.exception(Vector.Program, pc, 0x20000);
        return;
      case 17: this.exception(Vector.SystemCall, pc + 4); return; // sc
      case 4: this.paired(op); return;
      case 7: gpr[d] = Math.imul(gpr[a], imm); return; // mulli
      case 8: // subfic
        i32[XER_CA >> 2] = imm >>> 0 >= gpr[a] >>> 0 ? 1 : 0;
        gpr[d] = imm - gpr[a];
        return;
      case 10: this.compare(d >> 2, gpr[a] >>> 0, op & 0xffff); return; // cmplwi
      case 11: this.compare(d >> 2, gpr[a], imm); return; // cmpwi
      case 12: case 13: { // addic, addic.
        const x = gpr[a];
        gpr[d] = x + imm;
        i32[XER_CA >> 2] = gpr[d] >>> 0 < x >>> 0 ? 1 : 0;
        if (major === 13) this.compare(0, gpr[d], 0);
        return;
      }
      case 14: gpr[d] = base + imm; return; // addi, li
      case 15: gpr[d] = base + (imm << 16); return; // addis, lis
      case 16: { // bc
        const target = ((op << 16) >> 16) & ~3;
        if (this.condition(op)) this.branch((op & 2 ? target : pc + target) | 0, op, pc);
        else if (op & 1) i32[LR >> 2] = pc + 4;
        return;
      }
      case 18: { // b, bl
        const target = ((op << 6) >> 6) & ~3;
        this.branch((op & 2 ? target : pc + target) | 0, op, pc);
        return;
      }
      case 19: this.group19(op, pc); return;
      case 20: case 21: { // rlwimi, rlwinm: rotate and pick bits
        const n = b;
        const mask = rotateMask((op >>> 6) & 31, (op >>> 1) & 31);
        const r = (gpr[d] << n) | (n ? gpr[d] >>> (32 - n) : 0);
        gpr[a] = major === 21 ? r & mask : (r & mask) | (gpr[a] & ~mask);
        if (op & 1) this.compare(0, gpr[a], 0);
        return;
      }
      case 23: { // rlwnm
        const n = gpr[b] & 31;
        const r = (gpr[d] << n) | (n ? gpr[d] >>> (32 - n) : 0);
        gpr[a] = r & rotateMask((op >>> 6) & 31, (op >>> 1) & 31);
        if (op & 1) this.compare(0, gpr[a], 0);
        return;
      }
      // Logical instructions have D as source and A as destination.
      case 24: gpr[a] = gpr[d] | (op & 0xffff); return; // ori, nop
      case 25: gpr[a] = gpr[d] | (op << 16); return;
      case 26: gpr[a] = gpr[d] ^ (op & 0xffff); return;
      case 27: gpr[a] = gpr[d] ^ (op << 16); return;
      case 28: gpr[a] = gpr[d] & (op & 0xffff); this.compare(0, gpr[a], 0); return; // andi.
      case 29: gpr[a] = gpr[d] & (op << 16); this.compare(0, gpr[a], 0); return;
      case 31: this.group31(op); return;
      case 46: for (let r = d, at = base + imm; r < 32; r++, at += 4) gpr[r] = this.read32(at); return; // lmw
      case 47: for (let r = d, at = base + imm; r < 32; r++, at += 4) this.write32(at, gpr[r]); return; // stmw
      case 56: case 57: case 60: case 61: { // psq_l, psq_lu, psq_st, psq_stu
        const at = (base + ((op << 20) >> 20)) | 0;
        const gqr = (op >>> 12) & 7;
        const one = (op & 0x8000) !== 0;
        if (major < 60) this.loadQuantized(at, d, gqr, one);
        else this.storeQuantized(at, d, gqr, one);
        if (major & 1) gpr[a] = at;
        return;
      }
      case 59: this.single(op); return;
      case 63: this.double(op); return;
    }
    if (major >= 32 && major < 56) {
      // Loads and stores; the odd ones also leave the address in A.
      const at = (base + imm) | 0;
      this.loadStore((major - 32) >> 1, d, at);
      if (major & 1) gpr[a] = at;
      return;
    }
    this.unknown(op, pc);
  }

  /** Numbered as the major opcodes and those of group 31 both have them. */
  private loadStore(kind: number, d: number, at: number): void {
    const { gpr, fpr } = this;
    if (kind < 6 && kind !== 2 && kind !== 3) {
      const align = kind === 0 ? 3 : kind === 1 ? 0 : 1;
      if ((at ^ RAM_BASE) & (RAM_TEST | align)) this.mem.i32[TOUCHED >> 2] = this.pc; // see idle.ts
    }
    switch (kind) {
      case 0: gpr[d] = this.read32(at); return; // lwz
      case 1: gpr[d] = this.read8(at); return; // lbz
      case 2: this.write32(at, gpr[d]); return; // stw
      case 3: this.write8(at, gpr[d]); return; // stb
      case 4: gpr[d] = this.read16(at); return; // lhz
      case 5: gpr[d] = (this.read16(at) << 16) >> 16; return; // lha
      case 6: this.write16(at, gpr[d]); return; // sth
      case 8: { // lfs
        const v = this.readSingle(at);
        this.put(2 * d, v);
        this.put(2 * d + 1, v);
        return;
      }
      case 9: this.readDouble(at, 2 * d); return; // lfd
      case 10: this.writeSingle(at, fpr[2 * d]); return; // stfs
      case 11: this.writeDouble(at, 2 * d); return; // stfd
    }
  }

  private unknown(op: number, pc: number): never {
    throw new Error(`gekko: unknown instruction ${(op >>> 0).toString(16)} at ${(pc >>> 0).toString(16)}`);
  }

  /** tw and twi: compare, and make an exception if a chosen result is true. */
  private trap(to: number, a: number, b: number): boolean {
    return ((to & 16) !== 0 && a < b) || ((to & 8) !== 0 && a > b) || ((to & 4) !== 0 && a === b) ||
      ((to & 2) !== 0 && a >>> 0 < b >>> 0) || ((to & 1) !== 0 && a >>> 0 > b >>> 0);
  }

  /** Jumps through registers, and logic on condition bits. */
  private group19(op: number, pc: number): void {
    const { i32 } = this.mem;
    const d = (op >>> 21) & 31;
    const a = (op >>> 16) & 31;
    const b = (op >>> 11) & 31;
    const x = (op >>> 1) & 0x3ff;
    switch (x) {
      case 16: case 528: { // bclr (blr), bcctr (bctr)
        const target = i32[(x === 16 ? LR : CTR) >> 2] & ~3;
        if (this.condition(op)) {
          this.next = target;
          this.checkpoint = true;
        }
        if (op & 1) i32[LR >> 2] = pc + 4;
        return;
      }
      case 0: this.setCr(d >> 2, this.getCr(a >> 2)); return; // mcrf
      case 150: return; // isync
      case 50: { // rfi
        const old = i32[MSR >> 2];
        this.next = i32[(SPR >> 2) + SRR0] & ~3;
        this.checkpoint = true;
        this.setMsr((old & ~MSR_SAVED) | (i32[(SPR >> 2) + SRR1] & MSR_SAVED));
        return;
      }
    }
    const p = this.crBit(a);
    const q = this.crBit(b);
    switch (x) {
      case 33: this.setCrBit(d, (p | q) ^ 1); return; // crnor
      case 129: this.setCrBit(d, p & (q ^ 1)); return; // crandc
      case 193: this.setCrBit(d, p ^ q); return; // crxor
      case 225: this.setCrBit(d, (p & q) ^ 1); return; // crnand
      case 257: this.setCrBit(d, p & q); return; // crand
      case 289: this.setCrBit(d, p ^ q ^ 1); return; // creqv
      case 417: this.setCrBit(d, p | (q ^ 1)); return; // crorc
      case 449: this.setCrBit(d, p | q); return; // cror
    }
    this.unknown(op, pc);
  }

  /** Register to register, and loads and stores with two registers. */
  private group31(op: number): void {
    const { gpr } = this;
    const { i32 } = this.mem;
    const d = (op >>> 21) & 31;
    const a = (op >>> 16) & 31;
    const b = (op >>> 11) & 31;
    const x = (op >>> 1) & 0x3ff;
    const CA = XER_CA >> 2;
    // Low bits 23 and 22: lwzx and so on, odd ones with update.
    if ((x & 31) === 23 && x >> 5 < 24) {
      const at = ((a ? gpr[a] : 0) + gpr[b]) | 0;
      this.loadStore(x >> 6, d, at);
      if (x & 32) gpr[a] = at;
      return;
    }
    /** a + b + carry, into D, with a carry out. */
    const add = (p: number, q: number, carry: number): void => {
      const sum = (p >>> 0) + (q >>> 0) + carry;
      gpr[d] = sum;
      i32[CA] = sum > 0xffffffff ? 1 : 0;
      this.overflow(op, p, q, gpr[d]);
    };
    switch (x) {
      case 0: this.compare(d >> 2, gpr[a], gpr[b]); return; // cmpw
      case 32: this.compare(d >> 2, gpr[a] >>> 0, gpr[b] >>> 0); return; // cmplw
      case 19: { // mfcr
        let v = 0;
        for (let i = 0; i < 8; i++) v = (v << 4) | this.getCr(i);
        gpr[d] = v;
        return;
      }
      case 144: // mtcrf
        for (let i = 0; i < 8; i++) if (op & (0x80000 >> i)) this.setCr(i, (gpr[d] >>> (28 - 4 * i)) & 15);
        return;
      case 83: gpr[d] = i32[MSR >> 2]; return; // mfmsr
      case 146: this.setMsr(gpr[d]); return; // mtmsr
      case 4: // tw
        if (this.trap(d, gpr[a], gpr[b])) this.exception(Vector.Program, this.pc, 0x20000);
        return;
      case 512: // mcrxr
        this.setCr(d >> 2, this.getSpr(1) >>> 28);
        this.setSpr(1, this.getSpr(1) & 0x0fffffff);
        return;
      case 210: i32[(SEGMENTS >> 2) + (a & 15)] = gpr[d]; return; // mtsr
      case 242: i32[(SEGMENTS >> 2) + (gpr[b] >>> 28)] = gpr[d]; return; // mtsrin
      case 595: gpr[d] = i32[(SEGMENTS >> 2) + (a & 15)]; return; // mfsr
      case 659: gpr[d] = i32[(SEGMENTS >> 2) + (gpr[b] >>> 28)]; return; // mfsrin
      case 306: case 566: return; // tlbie, tlbsync: there are no page tables
      case 339: gpr[d] = this.getSpr((b << 5) | a); return; // mfspr
      case 467: this.setSpr((b << 5) | a, gpr[d]); return; // mtspr
      case 371: gpr[d] = this.getSpr((b << 5) | a); return; // mftb
      case 20: { // lwarx
        const at = (a ? gpr[a] : 0) + gpr[b];
        gpr[d] = this.read32(at);
        i32[RESERVED >> 2] = 1;
        return;
      }
      case 150: // stwcx.
        if (i32[RESERVED >> 2]) this.write32((a ? gpr[a] : 0) + gpr[b], gpr[d]);
        this.setCr(0, (i32[RESERVED >> 2] ? EQ : 0) | i32[XER_SO >> 2]);
        i32[RESERVED >> 2] = 0;
        return;
      case 534: { // lwbrx: byte-reversed, for data from PCs
        const v = this.read32((a ? gpr[a] : 0) + gpr[b]);
        gpr[d] = swap(v);
        return;
      }
      case 662: this.write32((a ? gpr[a] : 0) + gpr[b], swap(gpr[d])); return; // stwbrx
      case 790: gpr[d] = swap(this.read16((a ? gpr[a] : 0) + gpr[b])) >>> 16; return; // lhbrx
      case 918: this.write16((a ? gpr[a] : 0) + gpr[b], swap(gpr[d]) >>> 16); return; // sthbrx
      case 597: this.string(op, a ? gpr[a] : 0, b || 32); return; // lswi
      case 725: this.string(op, a ? gpr[a] : 0, b || 32); return; // stswi
      case 533: case 661: this.string(op, (a ? gpr[a] : 0) + gpr[b], i32[XER_COUNT >> 2] & 0x7f); return; // lswx, stswx
      case 982: this.onCodeChange((((a ? gpr[a] : 0) + gpr[b]) & ~31) >>> 0, 32); return; // icbi
      case 1014: { // dcbz: clear a cache line
        const at = ((a ? gpr[a] : 0) + gpr[b]) & ~31;
        const place = this.locate(at);
        if (place >= 0) i32.fill(0, place >> 2, (place >> 2) + 8);
        else for (let i = 0; i < 32; i += 4) this.write32(at + i, 0);
        return;
      }
      // There is no data cache here to flush, touch or wait for.
      case 54: case 86: case 246: case 278: case 470: case 598: case 854: return;

      case 8: case 520: add(~gpr[a], gpr[b], 1); break; // subfc
      case 10: case 522: add(gpr[a], gpr[b], 0); break; // addc
      case 136: case 648: add(~gpr[a], gpr[b], i32[CA]); break; // subfe
      case 138: case 650: add(gpr[a], gpr[b], i32[CA]); break; // adde
      case 200: case 712: add(~gpr[a], 0, i32[CA]); break; // subfze
      case 202: case 714: add(gpr[a], 0, i32[CA]); break; // addze
      case 232: case 744: add(~gpr[a], -1, i32[CA]); break; // subfme
      case 234: case 746: add(gpr[a], -1, i32[CA]); break; // addme
      case 40: case 552: { // subf
        const [p, q] = [gpr[a], gpr[b]];
        gpr[d] = q - p;
        this.overflow(op, ~p, q, gpr[d]);
        break;
      }
      case 266: case 778: { // add
        const [p, q] = [gpr[a], gpr[b]];
        gpr[d] = p + q;
        this.overflow(op, p, q, gpr[d]);
        break;
      }
      case 104: case 616: { // neg
        const p = gpr[a];
        gpr[d] = -p;
        this.overflow(op, ~p, 0, gpr[d]);
        break;
      }
      case 75: gpr[d] = Number((BigInt(gpr[a]) * BigInt(gpr[b])) >> 32n); break; // mulhw
      case 11: gpr[d] = Number((BigInt(gpr[a] >>> 0) * BigInt(gpr[b] >>> 0)) >> 32n); break; // mulhwu
      case 235: case 747: { // mullw
        const wide = op & 0x400 ? BigInt(gpr[a]) * BigInt(gpr[b]) : 0n;
        gpr[d] = Math.imul(gpr[a], gpr[b]);
        if (op & 0x400) this.setOverflow(BigInt(gpr[d]) !== wide);
        break;
      }
      case 491: case 1003: { // divw; without an answer, all sign bits
        const [p, q] = [gpr[a], gpr[b]];
        const bad = q === 0 || (p === -0x80000000 && q === -1);
        gpr[d] = bad ? p >> 31 : (p / q) | 0;
        if (op & 0x400) this.setOverflow(bad);
        break;
      }
      case 459: case 971: { // divwu
        const q = gpr[b] >>> 0;
        gpr[d] = q ? (gpr[a] >>> 0) / q : 0;
        if (op & 0x400) this.setOverflow(q === 0);
        break;
      }
      default: this.logic(op, x, d, a, b); return;
    }
    if (op & 1) this.compare(0, gpr[d], 0);
  }

  /** lsw and stsw: up to 128 bytes, four per register. */
  private string(op: number, addr: number, count: number): void {
    const { gpr } = this;
    const load = !((op >>> 1) & 128);
    let r = (op >>> 21) & 31;
    for (let i = 0; i < count; i++) {
      const shift = 24 - 8 * (i & 3);
      if (load) gpr[r] = (i & 3 ? gpr[r] : 0) | (this.read8(addr + i) << shift);
      else this.write8(addr + i, gpr[r] >>> shift);
      if ((i & 3) === 3) r = (r + 1) & 31;
    }
  }

  /** The rest of group 31, which writes to A. */
  private logic(op: number, x: number, s: number, a: number, b: number): void {
    const { gpr } = this;
    const p = gpr[s];
    const q = gpr[b];
    const CA = XER_CA >> 2;
    switch (x) {
      case 24: gpr[a] = q & 32 ? 0 : p << q; break; // slw: shifts by up to 63
      case 536: gpr[a] = q & 32 ? 0 : p >>> q; break; // srw
      case 792: case 824: { // sraw, srawi. Carry: negative, and lost a one
        const n = x === 824 ? b : Math.min(q & 63, 32);
        const lost = n === 32 ? p : p & ((1 << n) - 1);
        this.mem.i32[CA] = p < 0 && lost !== 0 ? 1 : 0;
        gpr[a] = p >> Math.min(n, 31);
        break;
      }
      case 26: gpr[a] = Math.clz32(p); break; // cntlzw
      case 28: gpr[a] = p & q; break;
      case 60: gpr[a] = p & ~q; break;
      case 124: gpr[a] = ~(p | q); break;
      case 284: gpr[a] = ~(p ^ q); break;
      case 316: gpr[a] = p ^ q; break;
      case 412: gpr[a] = p | ~q; break;
      case 444: gpr[a] = p | q; break; // or, usually mr
      case 476: gpr[a] = ~(p & q); break;
      case 922: gpr[a] = (p << 16) >> 16; break; // extsh
      case 954: gpr[a] = (p << 24) >> 24; break; // extsb
      case 983: this.write32((a ? gpr[a] : 0) + q, this.mem.i32[(FPR >> 2) + 4 * s]); return; // stfiwx
      default: this.unknown(op, this.pc);
    }
    if (op & 1) this.compare(0, gpr[a], 0);
  }

  /** The "o" versions of instructions report signed overflow. */
  private overflow(op: number, p: number, q: number, r: number): void {
    if (op & 0x400) this.setOverflow(((p ^ r) & (q ^ r)) < 0);
  }
  private setOverflow(v: boolean): void {
    this.mem.i32[XER_OV >> 2] = v ? 1 : 0;
    if (v) this.mem.i32[XER_SO >> 2] = 1; // stays until cleared
  }

  // ---- floating point ------------------------------------------------------------

  /**
   * Write one half of a register. JavaScript and WebAssembly don't say which
   * of the many NaNs a calculation returns; it depends on the processor. As
   * programs can see the bits, we always use the same one.
   */
  private put(half: number, v: number): void {
    if (v === v) {
      this.fpr[half] = v;
      return;
    }
    const at = (FPR >> 2) + 2 * half;
    this.mem.i32[at] = 0;
    this.mem.i32[at + 1] = 0x7ff80000;
  }

  /** Group 59: single precision. Results go to both halves. */
  private single(op: number): void {
    const { fpr } = this;
    const d = (op >>> 20) & 62;
    const a = fpr[(op >>> 15) & 62];
    const b = fpr[(op >>> 10) & 62];
    const c = fpr[(op >>> 5) & 62];
    let r: number;
    switch ((op >>> 1) & 31) {
      case 18: r = a / b; break;
      case 20: r = a - b; break;
      case 21: r = a + b; break;
      case 24: r = fres(b); break;
      case 25: r = a * c; break;
      case 28: r = a * c - b; break; // fmsubs
      case 29: r = a * c + b; break; // fmadds
      case 30: r = -fround(a * c - b); break; // fnmsubs
      case 31: r = -fround(a * c + b); break; // fnmadds
      default: return this.unknown(op, this.pc);
    }
    r = fround(r);
    this.put(d, r);
    this.put(d + 1, r);
  }

  /** Group 63: double precision, and everything else about single floats. */
  private double(op: number): void {
    const { fpr } = this;
    const { i32 } = this.mem;
    const d = (op >>> 20) & 62;
    const a = fpr[(op >>> 15) & 62];
    const ib = (op >>> 10) & 62;
    const b = fpr[ib];
    const c = fpr[(op >>> 5) & 62];
    switch ((op >>> 1) & 31) {
      case 18: this.put(d, a / b); return;
      case 20: this.put(d, a - b); return;
      case 21: this.put(d, a + b); return;
      case 23: this.copy(d, a >= 0 ? (op >>> 5) & 62 : ib); return; // fsel
      case 25: this.put(d, a * c); return;
      case 26: this.put(d, frsqrte(b)); return;
      case 28: this.put(d, a * c - b); return;
      case 29: this.put(d, a * c + b); return;
      case 30: this.put(d, -(a * c - b)); return;
      case 31: this.put(d, -(a * c + b)); return;
    }
    const high = (FPR >> 2) + 2 * d + 1;
    switch ((op >>> 1) & 0x3ff) {
      case 0: case 32: this.compareFloat((op >>> 23) & 7, a, b); return; // fcmpu, fcmpo
      case 12: this.put(d, fround(b)); this.put(d + 1, fround(b)); return; // frsp
      case 14: case 15: { // fctiw, fctiwz: the integer goes in the low half
        const n = (op >>> 1) & 1 ? Math.trunc(b) : nearest(b);
        i32[high - 1] = n >= 0x7fffffff ? 0x7fffffff : n >= -0x80000000 ? n : -0x80000000;
        i32[high] = 0xfff80000 | 0;
        return;
      }
      // These only touch the sign, even of a NaN.
      case 72: this.copy(d, ib); return; // fmr
      case 40: this.copy(d, ib); i32[high] ^= 0x80000000; return; // fneg
      case 136: this.copy(d, ib); i32[high] |= 0x80000000; return; // fnabs
      case 264: this.copy(d, ib); i32[high] &= 0x7fffffff; return; // fabs
      case 583: i32[high - 1] = i32[FPSCR >> 2]; i32[high] = 0xfff80000 | 0; return; // mffs
      case 711: i32[FPSCR >> 2] = i32[(FPR >> 2) + 2 * ib]; return; // mtfsf, all of it
      case 134: { // mtfsfi: four bits
        const shift = 28 - 4 * ((op >>> 23) & 7);
        i32[FPSCR >> 2] = (i32[FPSCR >> 2] & ~(15 << shift)) | (((op >>> 12) & 15) << shift);
        return;
      }
      case 64: { // mcrfs
        this.setCr((op >>> 23) & 7, (i32[FPSCR >> 2] >>> (28 - 4 * ((op >>> 18) & 7))) & 15);
        return;
      }
      case 38: i32[FPSCR >> 2] |= 0x80000000 >>> (d >> 1); return; // mtfsb1
      case 70: i32[FPSCR >> 2] &= ~(0x80000000 >>> (d >> 1)); return; // mtfsb0
    }
    this.unknown(op, this.pc);
  }

  /** Copy one half of an FPU register, as bits. */
  private copy(to: number, from: number): void {
    const { i32 } = this.mem;
    i32[(FPR >> 2) + 2 * to] = i32[(FPR >> 2) + 2 * from];
    i32[(FPR >> 2) + 2 * to + 1] = i32[(FPR >> 2) + 2 * from + 1];
  }

  /** Group 4: paired singles. */
  private paired(op: number): void {
    const { fpr, gpr } = this;
    const d = (op >>> 20) & 62;
    const ia = (op >>> 15) & 62;
    const ib = (op >>> 10) & 62;
    const ic = (op >>> 5) & 62;
    const [a0, a1] = [fpr[ia], fpr[ia + 1]];
    const [b0, b1] = [fpr[ib], fpr[ib + 1]];
    const [c0, c1] = [fpr[ic], fpr[ic + 1]];
    const put = (p: number, q: number): void => {
      this.put(d, fround(p));
      this.put(d + 1, fround(q));
    };
    const low = (op >>> 1) & 31;
    switch (low) {
      case 10: put(a0 + b1, c1); return; // ps_sum0
      case 11: put(c0, a0 + b1); return; // ps_sum1
      case 12: put(a0 * c0, a1 * c0); return; // ps_muls0
      case 13: put(a0 * c1, a1 * c1); return; // ps_muls1
      case 14: put(a0 * c0 + b0, a1 * c0 + b1); return; // ps_madds0
      case 15: put(a0 * c1 + b0, a1 * c1 + b1); return; // ps_madds1
      case 18: put(a0 / b0, a1 / b1); return;
      case 20: put(a0 - b0, a1 - b1); return;
      case 21: put(a0 + b0, a1 + b1); return;
      case 23: { // ps_sel
        const p = a0 >= 0 ? ic : ib;
        const q = a1 >= 0 ? ic + 1 : ib + 1;
        this.merge(d, p, q);
        return;
      }
      case 24: put(fres(b0), fres(b1)); return;
      case 25: put(a0 * c0, a1 * c1); return;
      case 26: put(frsqrte(b0), frsqrte(b1)); return;
      case 28: put(a0 * c0 - b0, a1 * c1 - b1); return;
      case 29: put(a0 * c0 + b0, a1 * c1 + b1); return;
      case 30: put(-fround(a0 * c0 - b0), -fround(a1 * c1 - b1)); return;
      case 31: put(-fround(a0 * c0 + b0), -fround(a1 * c1 + b1)); return;
      case 6: case 7: { // psq_lx, psq_stx, and with update
        const at = ((ia ? gpr[ia >> 1] : 0) + gpr[ib >> 1]) | 0;
        const one = (op & 0x400) !== 0;
        if (low === 6) this.loadQuantized(at, d >> 1, (op >>> 7) & 7, one);
        else this.storeQuantized(at, d >> 1, (op >>> 7) & 7, one);
        if (op & 0x40) gpr[ia >> 1] = at;
        return;
      }
    }
    const { i32 } = this.mem;
    const D = (FPR >> 2) + 2 * d;
    switch ((op >>> 1) & 0x3ff) {
      case 0: case 32: this.compareFloat((op >>> 23) & 7, a0, b0); return; // ps_cmpu0, o0
      case 64: case 96: this.compareFloat((op >>> 23) & 7, a1, b1); return; // ps_cmpu1, o1
      case 72: this.merge(d, ib, ib + 1); return; // ps_mr
      case 40: this.merge(d, ib, ib + 1); i32[D + 1] ^= 0x80000000; i32[D + 3] ^= 0x80000000; return;
      case 136: this.merge(d, ib, ib + 1); i32[D + 1] |= 0x80000000; i32[D + 3] |= 0x80000000; return;
      case 264: this.merge(d, ib, ib + 1); i32[D + 1] &= 0x7fffffff; i32[D + 3] &= 0x7fffffff; return;
      case 528: this.merge(d, ia, ib); return; // ps_merge00
      case 560: this.merge(d, ia, ib + 1); return; // ps_merge01
      case 592: this.merge(d, ia + 1, ib); return; // ps_merge10
      case 624: this.merge(d, ia + 1, ib + 1); return; // ps_merge11
      case 1014: { // dcbz_l: clear a line of the locked cache
        const at = ((ia ? gpr[ia >> 1] : 0) + gpr[ib >> 1]) & ~31;
        for (let i = 0; i < 32; i += 4) this.write32(at + i, 0);
        return;
      }
    }
    this.unknown(op, this.pc);
  }

  /** Both halves at once, as either may be where the other comes from. */
  private merge(d: number, p: number, q: number): void {
    const { i32 } = this.mem;
    const [P, Q] = [(FPR >> 2) + 2 * p, (FPR >> 2) + 2 * q];
    const [p0, p1, q0, q1] = [i32[P], i32[P + 1], i32[Q], i32[Q + 1]];
    const D = (FPR >> 2) + 2 * d;
    i32[D] = p0;
    i32[D + 1] = p1;
    i32[D + 2] = q0;
    i32[D + 3] = q1;
  }
}
