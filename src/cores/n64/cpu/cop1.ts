/**
 * COP1 — the VR4300's IEEE-754 FPU.
 *
 * JS numbers ARE doubles, so .D arithmetic is native; .S goes through
 * Math.fround at every step (compute in double, round to single —
 * exactly what fround exists for). Register storage is raw bytes
 * (ArrayBuffer + views) so W/L (integer) and S/D (float) interpretations
 * of the same register are bit-exact, like hardware.
 *
 * FR=0 (Status.FR clear): 16 double registers on even indices; odd
 * MTC1/MFC1 access the high word of the even pair — the reason the
 * layout below is word-addressed.
 *
 * Rounding: FCR31.RM is honored for float→int conversions (CVT.W/L and
 * the explicit ROUND/TRUNC/CEIL/FLOOR forms). For float arithmetic we
 * always round to nearest-even (the JS/hardware default); directed-
 * rounding arithmetic is a documented approximation — games leave RM=0.
 * NaN: every operation that produces one produces the VR4300's own
 * (MIPS of that age has "quiet" the other way round from everyone else).
 * It must not be left to the host, where the bits differ between
 * processors, or a movie could replay differently on another machine.
 *
 * FP exceptions (FCR31 enables) are not raised in v1 — libultra runs
 * with them masked; the unimplemented-operation quirk is deferred and
 * noted in docs/N64-PLAN.md.
 */

import { CODE_TABLE_SIZE, CPU_FCR31, CPU_FPR } from "../memory";
import { EXC_CPU, type VR4300 } from "./cpu";

/** The VR4300's NaN: single, and the two halves of the double. */
export const NAN_S = 0x7fbfffff;
export const NAN_D_HI = 0x7ff7ffff;
export const NAN_D_LO = 0xffffffff;

export class Cop1 {
  private readonly f64: Float64Array; // 32 doubles
  private readonly f32: Float32Array; // 64 singles
  private readonly u32: Uint32Array; //  64 words
  private readonly i32: Int32Array;

  /** FCR31, then Status.FR in the form compiled code wants (memory.ts). */
  private readonly control: Uint32Array;
  /** Status.FR — 32 independent 64-bit regs when set. */
  get fr(): boolean {
    return this.control[1] !== 0;
  }
  set fr(on: boolean) {
    this.control[1] = on ? CODE_TABLE_SIZE / 2 : 0;
  }
  /** FCR31 (control/status): RM, flags/enables/cause, C (bit 23). */
  get fcr31(): number {
    return this.control[0];
  }
  set fcr31(v: number) {
    this.control[0] = v;
  }

  constructor(private readonly cpu: VR4300, private readonly buf: ArrayBuffer) {
    this.f64 = new Float64Array(buf, CPU_FPR, 32);
    this.f32 = new Float32Array(buf, CPU_FPR, 64);
    this.u32 = new Uint32Array(buf, CPU_FPR, 64);
    this.i32 = new Int32Array(buf, CPU_FPR, 64);
    this.control = new Uint32Array(buf, CPU_FCR31, 2);
  }

  // ---- register addressing ---------------------------------------------------

  /** u32-view index of FPR i's 32-bit word (MTC1/MFC1/LWC1/SWC1). */
  private wordIndex(i: number): number {
    // Little-endian views: u32[2i] is the LOW word of f64[i].
    return this.fr ? 2 * i : 2 * (i & ~1) + (i & 1);
  }

  /** f64-view index for FPR i as a double. */
  private dblIndex(i: number): number {
    return this.fr ? i : i & ~1;
  }

  /** f32-view index for FPR i as a single (the register's LOW word). */
  private sIdx(i: number): number {
    return this.fr ? 2 * i : 2 * (i & ~1);
  }

  /**
   * Reading and writing by format. The register file is one block of memory
   * with typed arrays of four kinds on it, so reinterpreting bits is just
   * using another view.
   */
  getD(i: number): number {
    return this.f64[this.dblIndex(i)];
  }

  setD(i: number, v: number): void {
    if (v === v) this.f64[this.dblIndex(i)] = v;
    else this.setL(i, NAN_D_LO, NAN_D_HI);
  }

  /** `v` need not be rounded yet: storing it does that. */
  private setS(i: number, v: number): void {
    if (v === v) this.f32[this.sIdx(i)] = v;
    else this.u32[this.sIdx(i)] = NAN_S;
  }

  /** MOV, ABS and NEG only copy bits, apart from the sign. */
  private copyBits(from: number, to: number, single: boolean, keep: number, flip: number): void {
    const { i32 } = this;
    if (single) {
      i32[this.sIdx(to)] = (i32[this.sIdx(from)] & keep) ^ flip;
    } else {
      const a = 2 * this.dblIndex(from);
      const b = 2 * this.dblIndex(to);
      i32[b] = i32[a];
      i32[b + 1] = (i32[a + 1] & keep) ^ flip;
    }
  }

  /**
   * A 32-bit integer in an FPU register. Conversions leave their results
   * there, and MFC1 brings them to the CPU.
   */
  getW(i: number): number {
    return this.i32[this.wordIndex(i)];
  }

  setW(i: number, v: number): void {
    this.i32[this.wordIndex(i)] = v;
  }

  /** 64-bit integer view as [lo, hi] halves. */
  private getL(i: number): [number, number] {
    const d = this.dblIndex(i);
    return [this.u32[2 * d] | 0, this.u32[2 * d + 1] | 0];
  }

  private setL(i: number, lo: number, hi: number): void {
    const d = this.dblIndex(i);
    this.u32[2 * d] = lo >>> 0;
    this.u32[2 * d + 1] = hi >>> 0;
  }

  // ---- CPU-facing loads/stores/moves ------------------------------------------

  private cu1Check(faultPc: number): boolean {
    // Status.CU1 gates every COP1 touch (OSes lazy-save FPU via this).
    if (this.cpu.cop0[12] & (1 << 29)) return true;
    this.cpu.cop0[13] = ((this.cpu.cop0[13] & ~0x30000000) | (1 << 28)) >>> 0;
    this.cpu.exception(EXC_CPU, faultPc);
    return false;
  }

  /**
   * Loads and stores go directly between memory and the FPU's registers,
   * without converting anything.
   */
  lwc1(ft: number, vaddr: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    this.setW(ft, this.cpu.readV32(vaddr, faultPc) | 0);
  }

  swc1(ft: number, vaddr: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    this.cpu.writeV32(vaddr, this.getW(ft) >>> 0, faultPc);
  }

  ldc1(ft: number, vaddr: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    const hi = this.cpu.readV32(vaddr, faultPc);
    const lo = this.cpu.readV32((vaddr + 4) >>> 0, faultPc);
    this.setL(ft, lo, hi);
  }

  sdc1(ft: number, vaddr: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    const [lo, hi] = this.getL(ft);
    this.cpu.writeV32(vaddr, hi >>> 0, faultPc);
    this.cpu.writeV32((vaddr + 4) >>> 0, lo >>> 0, faultPc);
  }

  // ---- COP1 major opcode ------------------------------------------------------

  /**
   * Decode by format: moves to and from the CPU, branches, then arithmetic on
   * singles, doubles, and 32- or 64-bit integers.
   */
  execute(op: number, faultPc: number): void {
    if (!this.cu1Check(faultPc)) return;
    const fmt = (op >>> 21) & 31;
    const ft = (op >>> 16) & 31;
    const fs = (op >>> 11) & 31;
    const fd = (op >>> 6) & 31;

    switch (fmt) {
      case 0x00: { // MFC1
        const v = this.getW(fs);
        this.cpu.gpr[2 * ft] = v;
        this.cpu.gpr[2 * ft + 1] = v >> 31;
        this.cpu.gpr[0] = 0; this.cpu.gpr[1] = 0;
        return;
      }
      case 0x01: { // DMFC1
        const [lo, hi] = this.getL(fs);
        this.cpu.gpr[2 * ft] = lo;
        this.cpu.gpr[2 * ft + 1] = hi;
        this.cpu.gpr[0] = 0; this.cpu.gpr[1] = 0;
        return;
      }
      // Control registers: 31 has the rounding mode, exception flags and the
      // result of the last comparison; 0 identifies the chip.
      case 0x02: { // CFC1
        const v = fs === 31 ? this.fcr31 : fs === 0 ? 0x00000b00 : 0;
        this.cpu.gpr[2 * ft] = v | 0;
        this.cpu.gpr[2 * ft + 1] = this.cpu.gpr[2 * ft] >> 31;
        this.cpu.gpr[0] = 0; this.cpu.gpr[1] = 0;
        return;
      }
      case 0x04: this.setW(fs, this.cpu.gpr[2 * ft]); return; // MTC1
      case 0x05: this.setL(fs, this.cpu.gpr[2 * ft], this.cpu.gpr[2 * ft + 1]); return; // DMTC1
      case 0x06: if (fs === 31) this.fcr31 = this.cpu.gpr[2 * ft] >>> 0; return; // CTC1
      // Branches test a flag that an earlier C.cond has set: comparing and
      // branching are separate instructions.
      case 0x08: { // BC1
        const c = !!(this.fcr31 & (1 << 23));
        const imm = (op << 16) >> 16;
        const target = faultPc + 4 + (imm << 2);
        const nd = (op >>> 17) & 1; // likely
        const tf = (op >>> 16) & 1; // branch on true
        this.cpuBranch(tf ? c : !c, target, !!nd);
        return;
      }
      case 0x10: this.arith(op, fs, ft, fd, faultPc, true); return; // fmt=S
      case 0x11: this.arith(op, fs, ft, fd, faultPc, false); return; // fmt=D
      case 0x14: this.fromW(op, fs, fd, true, faultPc); return; // fmt=W
      case 0x15: this.fromW(op, fs, fd, false, faultPc); return; // fmt=L
      default:
        this.cpu.exception(10 /* RI */, faultPc);
    }
  }

  private cpuBranch(taken: boolean, target: number, likely: boolean): void {
    // Mirrors VR4300.branch(); reproduced here to keep that private.
    this.cpu.applyBranch(taken, target, likely);
  }

  // ---- arithmetic (fmt = S or D) -----------------------------------------------

  /**
   * Arithmetic. JavaScript only has doubles, but for these five operations
   * computing in double precision and then rounding to single (Math.fround)
   * gives exactly the result of computing in single precision. That is a
   * theorem, not luck: a double has more than twice as many digits.
   */
  private arith(op: number, fs: number, ft: number, fd: number, faultPc: number, single: boolean): void {
    const fn = op & 0x3f;
    const a = single ? this.f32[this.sIdx(fs)] : this.getD(fs);
    const b = single ? this.f32[this.sIdx(ft)] : this.getD(ft);
    const out = (v: number) => {
      if (single) this.setS(fd, v);
      else this.setD(fd, v);
    };
    switch (fn) {
      case 0x00: out(single ? Math.fround(a + b) : a + b); return; // ADD
      case 0x01: out(single ? Math.fround(a - b) : a - b); return; // SUB
      case 0x02: out(single ? Math.fround(a * b) : a * b); return; // MUL
      case 0x03: out(single ? Math.fround(a / b) : a / b); return; // DIV
      case 0x04: out(single ? Math.fround(Math.sqrt(a)) : Math.sqrt(a)); return; // SQRT
      case 0x05: this.copyBits(fs, fd, single, 0x7fffffff, 0); return; // ABS
      case 0x06: this.copyBits(fs, fd, single, -1, 0); return; // MOV
      case 0x07: this.copyBits(fs, fd, single, -1, 0x80000000); return; // NEG
      case 0x08: this.toL(fd, this.roundDir(a, 0)); return; // ROUND.L
      case 0x09: this.toL(fd, Math.trunc(a)); return; // TRUNC.L
      case 0x0a: this.toL(fd, Math.ceil(a)); return; // CEIL.L
      case 0x0b: this.toL(fd, Math.floor(a)); return; // FLOOR.L
      case 0x0c: this.setW(fd, this.clampW(this.roundDir(a, 0))); return; // ROUND.W
      case 0x0d: this.setW(fd, this.clampW(Math.trunc(a))); return; // TRUNC.W
      case 0x0e: this.setW(fd, this.clampW(Math.ceil(a))); return; // CEIL.W
      case 0x0f: this.setW(fd, this.clampW(Math.floor(a))); return; // FLOOR.W
      case 0x20: // CVT.S
        if (single) { this.cpu.exception(10, faultPc); return; }
        this.setS(fd, a);
        return;
      case 0x21: // CVT.D
        if (!single) { this.cpu.exception(10, faultPc); return; }
        this.setD(fd, a);
        return;
      case 0x24: this.setW(fd, this.clampW(this.roundRM(a))); return; // CVT.W
      case 0x25: this.toL(fd, this.roundRM(a)); return; // CVT.L
      default:
        // Sixteen comparisons from three questions: less, equal, or
        // "unordered", which is what any comparison with NaN is. (The upper
        // eight should also raise an exception for NaN; not modeled.)
        if (fn >= 0x30) { // C.cond
          const less = a < b;
          const equal = a === b;
          const unordered = Number.isNaN(a) || Number.isNaN(b);
          const cond = fn & 0x0f;
          const c =
            (!!(cond & 4) && less) ||
            (!!(cond & 2) && equal) ||
            (!!(cond & 1) && unordered);
          this.fcr31 = c ? this.fcr31 | (1 << 23) : this.fcr31 & ~(1 << 23);
          return;
        }
        this.cpu.exception(10, faultPc);
    }
  }

  /** CVT/MOV from integer formats (fmt = W or L). */
  private fromW(op: number, fs: number, fd: number, word: boolean, faultPc: number): void {
    const fn = op & 0x3f;
    let v: number;
    if (word) v = this.getW(fs);
    else {
      const [lo, hi] = this.getL(fs);
      v = hi * 0x100000000 + (lo >>> 0);
    }
    switch (fn) {
      case 0x20: this.f32[this.sIdx(fd)] = Math.fround(v); return; // CVT.S
      case 0x21: this.setD(fd, v); return; // CVT.D
      default: this.cpu.exception(10, faultPc);
    }
  }

  // ---- rounding helpers --------------------------------------------------------

  /** Round per FCR31.RM (0 nearest-even, 1 trunc, 2 ceil, 3 floor). */
  private roundRM(x: number): number {
    switch (this.fcr31 & 3) {
      case 1: return Math.trunc(x);
      case 2: return Math.ceil(x);
      case 3: return Math.floor(x);
      default: return this.roundDir(x, 0);
    }
  }

  /** Round to nearest, ties to even (Math.round sends them up). */
  private roundDir(x: number, _mode: number): number {
    const f = Math.floor(x);
    const diff = x - f;
    if (diff < 0.5) return f;
    if (diff > 0.5) return f + 1;
    return f % 2 === 0 ? f : f + 1;
  }

  private clampW(v: number): number {
    // Out-of-range float→int is the "unimplemented" case on hardware;
    // v1 saturates like most emulators' fast paths.
    if (!Number.isFinite(v)) return 0x7fffffff;
    if (v > 0x7fffffff) return 0x7fffffff;
    if (v < -0x80000000) return -0x80000000;
    return v | 0;
  }

  /** Store a float as a 64-bit integer. */
  private toL(i: number, v: number): void {
    // Saturate like clampW; exactness past 2^53 is lost either way
    // (hardware calls that range "unimplemented" — documented approx).
    if (!Number.isFinite(v)) v = 0x7fffffffffffffff;
    v = Math.max(-0x8000000000000000, Math.min(v, 0x7fffffffffffffff));
    // floor-division decomposes negatives into valid two's complement.
    const hi = Math.floor(v / 0x100000000);
    const lo = v - hi * 0x100000000;
    this.setL(i, lo | 0, hi | 0);
  }

  // ---- savestate -----------------------------------------------------------------

  regsBytes(): Uint8Array {
    return new Uint8Array(this.buf, CPU_FPR, 32 * 8);
  }
}
