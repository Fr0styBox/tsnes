/**
 * Random programs for the N64's CPU (tests/n64-cpu-jit.spec.ts).
 *
 * Purely random bits would be mostly invalid instructions and wild
 * addresses. These programs use the whole instruction set evenly instead,
 * keep some registers pointing at memory, and favor the values where
 * behavior changes: sign boundaries, NaN, infinity, numbers just too big
 * for an integer.
 */

import { CPU_FPR } from "../src/cores/n64/memory";
import type { N64 } from "../src/cores/n64/n64";

/** Where programs are: in KSEG0, so not through the TLB, and across the
 *  border between two 4KB pages. */
export const ENTRY = 0x80001d00;
const CODE_WORDS = 320;
/** Data the programs work on. */
const DATA = 0x00100000;
const DATA_SIZE = 0x10000;

/** Small deterministic generator (no Math.random: failures must repeat). */
export class Rng {
  constructor(private s: number) {}
  next(): number {
    this.s = (Math.imul(this.s, 1664525) + 1013904223) >>> 0;
    return this.s >>> 8;
  }
  below(n: number): number {
    return this.next() % n;
  }
  pick<T>(a: readonly T[]): T {
    return a[this.below(a.length)];
  }
  word(): number {
    if (this.below(3) === 0) return this.pick([0, 1, 2, 0x7fffffff, 0x80000000, 0xffffffff, 0xfffffffe, 0x7fff, 0x8000, 0xffff]);
    return ((this.next() << 16) ^ this.next()) >>> 0;
  }
}

export interface Options {
  /** Percentage of FPU instructions. */
  readonly float: number;
  /** Percentage that reads or writes COP0, or the TLB. */
  readonly system: number;
  /** Lets some stores hit the program. */
  readonly selfModifying: boolean;
  /** Turns on MI repeat mode now and then, for whatever is stored next. */
  readonly repeat?: boolean;
}

/** Registers 16-23 hold addresses and are rarely overwritten. */
const pointer = (r: Rng): number => 16 + r.below(8);
const register = (r: Rng): number => (r.below(12) ? r.below(16) : r.below(32));

export const itype = (op: number, rs: number, rt: number, imm: number): number =>
  ((op << 26) | (rs << 21) | (rt << 16) | (imm & 0xffff)) >>> 0;
export const rtype = (fn: number, rs: number, rt: number, rd: number, sa = 0): number =>
  ((rs << 21) | (rt << 16) | (rd << 11) | (sa << 6) | fn) >>> 0;
export const cop = (unit: number, rs: number, rt: number, rd: number, low = 0): number =>
  (((0x10 | unit) << 26) | (rs << 21) | (rt << 16) | (rd << 11) | low) >>> 0;

const ALU = [0x00, 0x02, 0x03, 0x04, 0x06, 0x07, 0x14, 0x16, 0x17, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27,
  0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f, 0x38, 0x3a, 0x3b, 0x3c, 0x3e, 0x3f];
const MULTIPLY = [0x10, 0x11, 0x12, 0x13, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f];
const TRAPS = [0x0c, 0x0d, 0x0f, 0x30, 0x31, 0x32, 0x33, 0x34, 0x36];
const LOADS = [0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x37, 0x1a, 0x1b, 0x30, 0x34];
const STORES = [0x28, 0x29, 0x2a, 0x2b, 0x2e, 0x3f, 0x2c, 0x2d, 0x38, 0x3c];

function memoryOp(r: Rng, op: number, rt: number): number {
  const size = [0x37, 0x3f, 0x35, 0x3d, 0x34, 0x3c].includes(op) ? 8 : [0x20, 0x24, 0x28, 0x22, 0x26, 0x2a, 0x2e, 0x1a, 0x1b, 0x2c, 0x2d].includes(op) ? 1 : [0x21, 0x25, 0x29].includes(op) ? 2 : 4;
  const offset = (r.below(0x400) - 0x200) * 8 + (r.below(40) ? r.below(8 / size) * size : r.below(8));
  return itype(op, r.below(30) ? pointer(r) : r.below(32), rt, offset);
}

function floatOp(r: Rng): number {
  // Few registers, so that they meet again soon, and mostly even ones:
  // with FR=0 an odd one is just the upper half of its neighbor.
  const f = (): number => 2 * r.below(4) + (r.below(3) ? 0 : 1);
  const format = r.pick([0x10, 0x10, 0x11]);
  switch (r.below(8)) {
    case 0: return memoryOp(r, r.pick([0x31, 0x35, 0x39, 0x3d]), f());
    case 1: return cop(1, r.pick([0, 1, 2, 4, 5]), register(r), f());
    case 2: return r.below(3) ? cop(1, format, f(), f(), (f() << 6) | r.below(4)) : cop(1, r.pick([2, 2, 6]), r.below(4) ? 28 : register(r), 31); // FCR31
    case 3: return cop(1, r.pick([0x14, 0x15]), 0, f(), (f() << 6) | r.pick([0x20, 0x21]));
    case 4: return cop(1, format, f(), f(), 0x30 | r.below(16));
    case 5: return cop(1, format, 0, f(), (f() << 6) | r.pick([8, 9, 10, 11, 12, 13, 14, 15, 0x20, 0x21, 0x24, 0x25]));
    default: return cop(1, format, f(), f(), (f() << 6) | r.below(8));
  }
}

function systemOp(r: Rng): number {
  switch (r.below(6)) {
    case 0: return cop(0, 0x10, 0, 0, r.pick([1, 2, 6, 8])); // TLB
    case 1: case 2: // (D)MTC0: EntryLo0/1, PageMask, EntryHi, Index, Count, Compare, Cause, Status...
      return cop(0, r.pick([4, 4, 5]), r.below(2) ? 24 + r.below(4) : register(r), r.pick([2, 3, 5, 10, 0, 9, 11, 13, 12, 6, 4, 20, 21]));
    default: return cop(0, r.below(2), register(r), r.below(32));
  }
}

function plainOp(r: Rng, o: Options): number {
  if (o.repeat && r.below(12) === 0) return itype(0x2b, 23, 24 + r.below(4), 0); // sw to MI_MODE
  const roll = r.below(100);
  if (roll < o.float) return floatOp(r);
  if (roll < o.float + o.system) return systemOp(r);
  switch (r.below(12)) {
    case 0: case 1: return memoryOp(r, r.pick(LOADS), register(r));
    case 2: case 3: return memoryOp(r, r.pick(STORES), register(r));
    case 4: return rtype(r.pick(MULTIPLY), register(r), register(r), register(r));
    case 5: return r.below(6) ? 0 : rtype(r.pick(TRAPS), register(r), register(r), 0);
    case 6: return itype(0x0f, 0, register(r), r.word()); // LUI
    case 7: case 8: return itype(r.pick([8, 9, 10, 11, 12, 13, 14, 0x18, 0x19]), register(r), register(r), r.word());
    case 9: return itype(0x2f, pointer(r), 0, 0); // CACHE
    default: return rtype(r.pick(ALU), register(r), register(r), register(r), r.below(32));
  }
}

function branchOp(r: Rng, at: number): number {
  const target = Math.max(0, Math.min(CODE_WORDS - 1, at + 1 + (r.below(5) ? r.below(48) - 24 : r.below(300) - 150)));
  const offset = target - at - 1;
  switch (r.below(12)) {
    case 0: return ((2 << 26) | (((ENTRY & 0xfffffff) >>> 2) + target)) >>> 0; // J
    case 1: return ((3 << 26) | (((ENTRY & 0xfffffff) >>> 2) + target)) >>> 0; // JAL
    case 2: return rtype(0x08, 31, 0, 0); // JR ra
    case 3: return rtype(0x09, r.below(4) ? 31 : pointer(r), 0, 31); // JALR
    case 4: case 5: return itype(1, register(r), r.pick([0, 1, 2, 3, 0, 1, 2, 3, 0x10, 0x11, 0x12, 0x13, 0x08, 0x0e]), offset);
    case 6: return cop(1, 8, r.below(4), 0) | (offset & 0xffff); // BC1
    case 7: return itype(r.pick([4, 5]), 0, 0, offset); // always, never
    default: return itype(r.pick([4, 5, 6, 7, 0x14, 0x15, 0x16, 0x17]), register(r), r.below(3) ? 0 : register(r), offset);
  }
}

/** FCR31. Usually as games have it: arithmetic is compiled only then. */
function fpuControl(r: Rng): number {
  const common = 0x01000004 | (r.below(2) ? 0x800 : 0); // tiny → 0, was inexact, trap on "invalid"
  if (r.below(4)) return common;
  return r.below(2) ? common ^ (1 << r.below(25)) & ~0x3f000 : r.next() & 0x01800fff;
}

/** Floats as bits, including all the special ones. */
function floatBits(r: Rng): number {
  if (r.below(3) === 0) {
    return r.pick([0, 0x80000000, 0x3f800000, 0xbf800000, 0x7f800000, 0xff800000, 0x7fc00000, 0x7f800001, 0xffc00000,
      0x00000001, 0x4f000000, 0xcf000000, 0x4effffff, 0x7f7fffff, 0x3f000000, 0x3fc00000, 0x40200000,
      0x00800000, 0x00800001, 0x01000000, 0x007fffff, 0x80800000, 0x3f7fffff, 0x20000000, 0x1f800000, 0x5f800000]);
  }
  const small = new Uint32Array(new Float32Array([(r.next() - 0x800000) / 1024]).buffer);
  return r.below(3) ? small[0] : r.word();
}

export function randomProgram(m: N64, r: Rng, o: Options): void {
  const { u32 } = m.mem;
  u32.fill(0, 0, 0x200000 >> 2);
  // Exceptions skip the instruction that caused them and go on.
  const handler = [
    cop(0, 0, 26, 14), //        mfc0  k0, EPC
    itype(9, 26, 26, 4), //      addiu k0, k0, 4
    cop(0, 4, 26, 14), //        mtc0  k0, EPC
    cop(0, 4, 0, 11), //         mtc0  zero, Compare (clears the timer interrupt)
    cop(0, 0x10, 0, 0, 0x18), // eret
  ];
  handler.forEach((op, i) => (u32[i] = u32[(0x180 >> 2) + i] = op));
  const base = (ENTRY & 0x1fffffff) >> 2;
  for (let i = 0; i < CODE_WORDS; i++) {
    // A branch in a delay slot now and then: undefined, but both have to
    // agree on it all the same.
    u32[base + i] = r.below(7) ? plainOp(r, o) : branchOp(r, i);
  }
  // Behind the program: back to its start.
  u32[base + CODE_WORDS] = ((2 << 26) | ((ENTRY & 0xfffffff) >>> 2)) >>> 0;
  for (let i = 0; i < DATA_SIZE; i += 4) u32[(DATA + i) >> 2] = r.below(2) ? r.word() : floatBits(r);
  randomRegisters(m, r, o);
}

/** Start at `pc`, with new values everywhere. Random programs soon end up
 *  in some small loop; doing this now and then gets the rest of them run. */
export function randomRegisters(m: N64, r: Rng, o: Options, pc = ENTRY): void {
  const { u32 } = m.mem;
  const { cpu } = m;
  cpu.pc = pc;
  cpu.nextPc = pc + 4;
  for (let i = 1; i < 32; i++) {
    cpu.gpr[2 * i] = r.word();
    // Most code only ever has sign-extended values.
    cpu.gpr[2 * i + 1] = r.below(4) ? cpu.gpr[2 * i] >> 31 : r.word();
  }
  for (let i = 16; i < 24; i++) {
    let address = 0x80000000 + DATA + 0x2000 + r.below(0xc00) * 8;
    if (r.below(4) === 0) address += 0x20000000; //                         KSEG1, uncached
    if (r.below(12) === 0) address += r.below(8); //                        misaligned
    if (o.system && r.below(4) === 0) address = 0x00400000 + r.below(0x800) * 8; // through the TLB
    if (r.below(16) === 0) address = 0xa4300008; //                         a hardware register
    if (o.selfModifying && r.below(3) === 0) address = ENTRY + r.below(CODE_WORDS / 2) * 8;
    cpu.gpr[2 * i] = address;
    cpu.gpr[2 * i + 1] = -1;
  }
  // 24-27: values that make sense in COP0.
  const system = [0x34000001, 0x30008001, 0x34008081, 0x14000000, 0x00400000, 0x00004006 | (DATA >>> 6), 0x00004007 | (DATA >>> 6), 0x1fff];
  for (let i = 24; i < 28; i++) {
    cpu.gpr[2 * i] = r.pick(system);
    cpu.gpr[2 * i + 1] = 0;
  }
  if (o.repeat) {
    cpu.gpr[2 * 23] = 0xa4300000;
    // On with a length, three times out of four; else off, or both at once.
    for (let i = 24; i < 28; i++) cpu.gpr[2 * i] = (i < 27 ? 0x100 : r.pick([0x80, 0x180])) | r.below(0x80);
  }
  cpu.gpr[2 * 28] = fpuControl(r); // and one for the FPU
  cpu.gpr[2 * 31] = ENTRY + 4 * r.below(CODE_WORDS);
  cpu.gpr[2 * 31 + 1] = -1;
  for (let i = 0; i < 64; i++) u32[(CPU_FPR >> 2) + i] = floatBits(r);
  cpu.cop0[12] = (r.below(2) ? 0x34000000 : 0x30000000) | (r.below(2) ? 0x8001 : 0); // CU1, FR, interrupts
  cpu.cop1.fr = (cpu.cop0[12] & 0x04000000) !== 0;
  cpu.cop1.fcr31 = fpuControl(r);
  cpu.llBit = false;
  cpu.updateMode();
  cpu.updateIrq();
}

/** Places to start a program at. Few, so that they become hot. */
export const startingPoints = (r: Rng): number[] =>
  Array.from({ length: 6 }, () => ENTRY + 4 * r.below(CODE_WORDS));
