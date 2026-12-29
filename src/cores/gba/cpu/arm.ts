/**
 * The ARM instructions: 32 bits each.
 *
 * ARM_ROWS at the end is the table of contents. It has the instructions as the
 * data sheet prints them, bit by bit, and decode.ts turns it into the table
 * that the CPU looks instructions up in.
 *
 * When a function here runs, the CPU has already fetched the next instruction
 * but one, which is the first cycle of every instruction. So a function only
 * has to make the other cycles: loads, stores, and `idle()` for those in which
 * the CPU is busy with itself. After any of these, the next fetch no longer
 * follows the last access, and counts as non-sequential.
 */

import {
  addWithCarry, carryOut, overflowOut, Shift, shiftByImmediate, shiftByRegister,
} from "./alu";
import { Access, type Arm7tdmi, Mode, Vector } from "./arm7tdmi";
import { buildTable, type Row } from "./decode";
import { multiplyCarry, multiplyCycles, multiplyLongCarry } from "./multiplier";

const PC = 15;
/** R15 while the last instruction of the BIOS is executed, and a bit. */
const BIOS_END = 0x4008;
const LR = 14;

// ---- arithmetic and logic ------------------------------------------------------------

/**
 * The 16 operations of the ALU. `a` comes from a register, `b` from the
 * shifter. The ones without a destination only set flags.
 *
 * With `setFlags` (an S behind the name, as in ADDS), arithmetic sets all four
 * flags, while logic sets N and Z, takes C from the shifter, and leaves V.
 */
export const enum Operation {
  AND, EOR, SUB, RSB, ADD, ADC, SBC, RSC, TST, TEQ, CMP, CMN, ORR, MOV, BIC, MVN,
}

function operate(cpu: Arm7tdmi, instruction: number, a: number, b: number): void {
  const operation = (instruction >>> 21) & 0xf;
  const setFlags = (instruction & (1 << 20)) !== 0;
  const d = (instruction >>> 12) & 0xf;
  const shifterCarry = carryOut;
  let result: number;
  let arithmetic = true;
  switch (operation) {
    // Subtracting is adding the inverse plus one (see alu.ts), so all of these
    // are the same addition with different inputs.
    case Operation.SUB:
    case Operation.CMP: result = addWithCarry(a, ~b, 1); break;
    case Operation.RSB: result = addWithCarry(b, ~a, 1); break;
    case Operation.ADD:
    case Operation.CMN: result = addWithCarry(a, b, 0); break;
    // With carry: for numbers longer than 32 bits, continue where the last
    // addition or subtraction left off.
    case Operation.ADC: result = addWithCarry(a, b, cpu.c); break;
    case Operation.SBC: result = addWithCarry(a, ~b, cpu.c); break;
    case Operation.RSC: result = addWithCarry(b, ~a, cpu.c); break;
    default:
      arithmetic = false;
      switch (operation) {
        case Operation.AND:
        case Operation.TST: result = a & b; break;
        case Operation.EOR:
        case Operation.TEQ: result = a ^ b; break;
        case Operation.ORR: result = a | b; break;
        case Operation.BIC: result = a & ~b; break; // bit clear
        case Operation.MVN: result = ~b; break;
        default: result = b; // MOV
      }
  }
  const hasDestination = operation < Operation.TST || operation > Operation.CMN;

  if (setFlags) {
    cpu.setNZ(result);
    cpu.c = arithmetic ? carryOut : shifterCarry;
    if (arithmetic) cpu.v = overflowOut;
    // With R15 as the destination, S means something else: return from an
    // exception, and restore the status along with the program counter.
    if (d === PC) cpu.cpsr = cpu.savedStatus;
  }
  if (!hasDestination) return;
  cpu.r[d] = result;
  if (d === PC) cpu.jump(result);
}

/** `ADD r0, r1, #0xff00`: 8 bits, rotated right by an even number. An odd
 *  format, but it covers most constants that programs need. */
function dataImmediate(cpu: Arm7tdmi, instruction: number): void {
  const a = cpu.r[(instruction >>> 16) & 0xf];
  const rotation = (instruction >>> 7) & 0x1e;
  // (Without a rotation the shifter isn't involved, and the carry stays.)
  const b = shiftByRegister(Shift.ROR, instruction & 0xff, rotation, cpu.c);
  operate(cpu, instruction, a, b);
}

/** `ADD r0, r1, r2, LSL #2` */
function dataShiftImmediate(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const a = r[(instruction >>> 16) & 0xf];
  operate(cpu, instruction, a, shiftedRegister(cpu, instruction));
}

/**
 * `ADD r0, r1, r2, LSL r3`: three registers are more than can be read in one
 * cycle, so this takes a second one. The amount comes first. Then the program
 * counter moves on, and as an operand, R15 reads as 12 bytes ahead.
 */
function dataShiftRegister(cpu: Arm7tdmi, instruction: number): void {
  const amount = cpu.r[(instruction >>> 8) & 0xf] & 0xff;
  cpu.bus.idle();
  cpu.nextFetch = Access.NonSequential;
  const a = readLate(cpu, (instruction >>> 16) & 0xf);
  const b = shiftByRegister((instruction >>> 5) & 3, readLate(cpu, instruction & 0xf), amount, cpu.c);
  operate(cpu, instruction, a, b);
}

/** A register as it is in the second cycle of an instruction. */
function readLate(cpu: Arm7tdmi, i: number): number {
  if (cpu.mixed) cpu.unmix();
  return i === PC ? (cpu.r[PC] + 4) | 0 : cpu.r[i];
}

/** Rm, shifted by a constant: an operand of arithmetic and of addresses. */
function shiftedRegister(cpu: Arm7tdmi, instruction: number): number {
  return shiftByImmediate((instruction >>> 5) & 3, cpu.r[instruction & 0xf], (instruction >>> 7) & 0x1f, cpu.c);
}

// ---- status register -----------------------------------------------------------------

/** MRS: read the status register, or the saved one (R = 1). */
function readStatus(cpu: Arm7tdmi, instruction: number): void {
  const saved = (instruction & (1 << 22)) !== 0;
  cpu.r[(instruction >>> 12) & 0xf] = saved ? cpu.savedStatus : cpu.cpsr;
}

/** MSR: write it, or a part of it: bit 19 selects the flags, bit 16 the
 *  control bits with the mode. User mode may only change the flags. */
function writeStatus(cpu: Arm7tdmi, instruction: number, value: number): void {
  let mask = 0;
  if (instruction & (1 << 19)) mask |= 0xf0000000;
  if (instruction & (1 << 16)) mask |= 0x000000ff;
  if (instruction & (1 << 22)) {
    cpu.savedStatus = (cpu.savedStatus & ~mask) | (value & mask);
    return;
  }
  if (cpu.mode === Mode.User) mask &= 0xf0000000;
  cpu.cpsr = (cpu.cpsr & ~mask) | (value & mask);
}

function writeStatusRegister(cpu: Arm7tdmi, instruction: number): void {
  writeStatus(cpu, instruction, cpu.r[instruction & 0xf]);
}

function writeStatusImmediate(cpu: Arm7tdmi, instruction: number): void {
  const rotation = (instruction >>> 7) & 0x1e;
  writeStatus(cpu, instruction, shiftByRegister(Shift.ROR, instruction & 0xff, rotation, 0));
}

// ---- multiplication ------------------------------------------------------------------

/** MUL and MLA: Rd = Rm * Rs, plus Rn for MLA (A = 1). The lower 32 bits are
 *  the same for signed and unsigned numbers, so one kind is enough.
 *  (R15 makes no sense in a multiplication, but if somebody insists, it reads
 *  as 12 bytes ahead, as in every instruction that is still busy in its
 *  second cycle.) */
function multiply(cpu: Arm7tdmi, instruction: number): void {
  const { r, bus } = cpu;
  r[PC] += 4;
  // Three registers are too many for one cycle. The one to add comes first.
  const accumulate = instruction & (1 << 21) ? r[(instruction >>> 12) & 0xf] : 0;
  if (cpu.mixed && instruction & (1 << 21)) cpu.unmix();
  const multiplicand = r[instruction & 0xf];
  const multiplier = r[(instruction >>> 8) & 0xf];
  const result = (Math.imul(multiplicand, multiplier) + accumulate) | 0;

  const cycles = multiplyCycles(multiplier, true);
  for (let i = 0; i < cycles; i++) bus.idle();
  if (instruction & (1 << 21)) bus.idle(); // reading a third register
  cpu.nextFetch = Access.NonSequential;

  if (instruction & (1 << 20)) {
    cpu.setNZ(result);
    cpu.c = multiplyCarry(multiplicand, multiplier, accumulate, cycles);
  }
  r[PC] -= 4;
  const d = (instruction >>> 16) & 0xf;
  r[d] = result;
  if (d === PC) cpu.jump(result);
}

/** UMULL, UMLAL, SMULL, SMLAL: the full 64-bit product, in two registers. */
function multiplyLong(cpu: Arm7tdmi, instruction: number): void {
  const { r, bus } = cpu;
  r[PC] += 4;
  const signed = (instruction & (1 << 22)) !== 0;
  const accumulates = (instruction & (1 << 21)) !== 0;
  const dLow = (instruction >>> 12) & 0xf;
  const dHigh = (instruction >>> 16) & 0xf;
  // As above, the number to add comes first.
  const addLow = accumulates ? r[dLow] : 0;
  const addHigh = accumulates ? r[dHigh] : 0;
  if (cpu.mixed && accumulates) cpu.unmix();
  const multiplicand = r[instruction & 0xf];
  const multiplier = r[(instruction >>> 8) & 0xf];

  // The upper half. JavaScript's numbers aren't exact beyond 53 bits, so add
  // up products of 16-bit halves, as unsigned numbers.
  const low = Math.imul(multiplicand, multiplier);
  const mLow = multiplicand & 0xffff;
  const mHigh = multiplicand >>> 16;
  const sLow = multiplier & 0xffff;
  const sHigh = multiplier >>> 16;
  const middle = mHigh * sLow + ((mLow * sLow) >>> 16);
  const middle2 = mLow * sHigh + (middle & 0xffff);
  let high = (mHigh * sHigh + Math.floor(middle / 0x10000) + (middle2 >>> 16)) | 0;
  // As a signed number, one with the top bit set is 2^32 less.
  if (signed) {
    if (multiplicand < 0) high = (high - multiplier) | 0;
    if (multiplier < 0) high = (high - multiplicand) | 0;
  }

  const resultLow = addWithCarry(low, addLow, 0);
  const resultHigh = (high + addHigh + carryOut) | 0;

  const cycles = multiplyCycles(multiplier, signed);
  for (let i = 0; i <= cycles; i++) bus.idle();
  if (accumulates) bus.idle();
  cpu.nextFetch = Access.NonSequential;

  if (instruction & (1 << 20)) {
    cpu.n = resultHigh >>> 31;
    cpu.z = resultLow === 0 && resultHigh === 0 ? 1 : 0;
    cpu.c =
      cycles < 4
        ? multiplyCarry(multiplicand, multiplier, addLow, cycles)
        : multiplyLongCarry(multiplicand, multiplier, addLow, addHigh, signed);
  }
  r[PC] -= 4;
  r[dLow] = resultLow;
  r[dHigh] = resultHigh;
  if (dLow === PC || dHigh === PC) cpu.jump(r[PC]);
}

// ---- loads and stores ----------------------------------------------------------------

/**
 * Read a 32-bit number. Memory only delivers words from addresses that are
 * divisible by 4. For others, it delivers the word around the address, and the
 * CPU rotates it so that the addressed byte is the lowest. Some games use
 * that on purpose.
 */
export function loadWord(cpu: Arm7tdmi, address: number, access: Access): number {
  const value = cpu.bus.read32(address, access);
  const turn = (address & 3) * 8;
  return turn ? (value >>> turn) | (value << (32 - turn)) : value;
}

/** The same for 16 bits, in a 32-bit register. */
export function loadHalf(cpu: Arm7tdmi, address: number): number {
  const value = cpu.bus.read16(address, Access.NonSequential);
  return address & 1 ? (value >>> 8) | (value << 24) : value;
}

export function loadSignedByte(cpu: Arm7tdmi, address: number): number {
  return (cpu.bus.read8(address, Access.NonSequential) << 24) >> 24;
}

/** From an odd address, this one loads only the upper byte, sign and all. */
export function loadSignedHalf(cpu: Arm7tdmi, address: number): number {
  const value = cpu.bus.read16(address, Access.NonSequential);
  return address & 1 ? (value << 16) >> 24 : (value << 16) >> 16;
}

/** The end of every load: one more cycle to bring the value to its register. */
export function finishLoad(cpu: Arm7tdmi, d: number, value: number, jump = false): void {
  cpu.bus.idle();
  cpu.r[d] = value;
  if (jump || d === PC) cpu.jump(cpu.r[PC]);
}

/**
 * LDR and STR, for words and bytes (B = 1). The address is a base register
 * plus or minus (U) an offset. P and W say what becomes of it:
 *
 *   P = 1, W = 0   [r1, #4]    use the sum; r1 stays as it is
 *   P = 1, W = 1   [r1, #4]!   use the sum, and keep it in r1
 *   P = 0          [r1], #4    use r1, then add: for walking through an array
 */
function transfer(cpu: Arm7tdmi, instruction: number, offset: number): void {
  const { r, bus } = cpu;
  const n = (instruction >>> 16) & 0xf;
  const d = (instruction >>> 12) & 0xf;
  const before = (instruction & (1 << 24)) !== 0; // P
  const byte = (instruction & (1 << 22)) !== 0; // B
  const base = r[n];
  const moved = (instruction & (1 << 23) ? base + offset : base - offset) | 0;
  const address = before ? moved : base;
  const writeBack = !before || (instruction & (1 << 21)) !== 0; // W

  cpu.nextFetch = Access.NonSequential;
  if (instruction & (1 << 20)) {
    const value = byte ? bus.read8(address, Access.NonSequential) : loadWord(cpu, address, Access.NonSequential);
    // Loading into the base register: the loaded value wins.
    if (writeBack) writeBase(cpu, n, moved);
    finishLoad(cpu, d, value, writeBack && n === PC);
  } else {
    const value = readLate(cpu, d);
    if (byte) bus.write8(address, value & 0xff, Access.NonSequential);
    else bus.write32(address, value, Access.NonSequential);
    if (writeBack && writeBase(cpu, n, moved)) cpu.jump(r[PC]);
  }
}

/** Keep the new address in the base register. If that is R15, which makes
 *  little sense, it is a jump; it lands 4 bytes further, as R15 has moved on
 *  in the meantime. */
function writeBase(cpu: Arm7tdmi, n: number, value: number): boolean {
  cpu.r[n] = n === PC ? value + 4 : value;
  return n === PC;
}

function transferImmediate(cpu: Arm7tdmi, instruction: number): void {
  transfer(cpu, instruction, instruction & 0xfff);
}

function transferRegister(cpu: Arm7tdmi, instruction: number): void {
  transfer(cpu, instruction, shiftedRegister(cpu, instruction));
}

/** LDRH, STRH, LDRSB, LDRSH: 16-bit and signed numbers. They came to ARM
 *  later, and had to fit in where there was room: between multiplications. */
function transferHalf(cpu: Arm7tdmi, instruction: number): void {
  const { r, bus } = cpu;
  const n = (instruction >>> 16) & 0xf;
  const d = (instruction >>> 12) & 0xf;
  const immediate = (instruction & (1 << 22)) !== 0;
  const offset = immediate ? ((instruction >>> 4) & 0xf0) | (instruction & 0xf) : r[instruction & 0xf];
  const before = (instruction & (1 << 24)) !== 0;
  const base = r[n];
  const moved = (instruction & (1 << 23) ? base + offset : base - offset) | 0;
  const address = before ? moved : base;
  const writeBack = !before || (instruction & (1 << 21)) !== 0;
  const kind = (instruction >>> 5) & 3; // S and H

  cpu.nextFetch = Access.NonSequential;
  if (instruction & (1 << 20)) {
    let value: number;
    if (kind === 1) value = loadHalf(cpu, address);
    else if (kind === 2) value = loadSignedByte(cpu, address);
    else value = loadSignedHalf(cpu, address);
    if (writeBack) writeBase(cpu, n, moved);
    finishLoad(cpu, d, value, writeBack && n === PC);
  } else {
    // (Storing "signed" is what later ARMs use for 64-bit numbers. This one
    // does nothing.)
    const value = readLate(cpu, d);
    if (kind === 1) bus.write16(address, value & 0xffff, Access.NonSequential);
    if (writeBack && writeBase(cpu, n, moved)) cpu.jump(r[PC]);
  }
}

/** SWP: read a word or byte and write another in its place, with nothing in
 *  between. Two programs can use that to agree on who goes first. */
function swap(cpu: Arm7tdmi, instruction: number): void {
  const { bus } = cpu;
  const n = (instruction >>> 16) & 0xf;
  const address = n === PC ? readLate(cpu, n) : cpu.r[n];
  const stored = readLate(cpu, instruction & 0xf);
  let value: number;
  cpu.nextFetch = Access.NonSequential;
  bus.lock(true);
  if (instruction & (1 << 22)) {
    value = bus.read8(address, Access.NonSequential);
    bus.write8(address, stored & 0xff, Access.NonSequential);
  } else {
    value = loadWord(cpu, address, Access.NonSequential);
    bus.write32(address, stored, Access.NonSequential);
  }
  bus.lock(false);
  finishLoad(cpu, (instruction >>> 12) & 0xf, value);
}

/**
 * LDM and STM: load or store any set of registers, one bit each in the lower
 * half of the instruction. This is how functions save registers on the stack
 * (PUSH and POP are STMDB SP! and LDMIA SP!), and the fastest way to copy
 * memory, as all accesses after the first are sequential.
 *
 * Whatever the direction, the lowest register goes to the lowest address, and
 * addresses only ever go up. So for the kinds that count down, begin at the
 * bottom of the block.
 */
function transferBlock(cpu: Arm7tdmi, instruction: number): void {
  const { r, bus } = cpu;
  const n = (instruction >>> 16) & 0xf;
  const load = (instruction & (1 << 20)) !== 0;
  const writeBack = (instruction & (1 << 21)) !== 0;
  const up = (instruction & (1 << 23)) !== 0;
  let before = (instruction & (1 << 24)) !== 0;
  let list = instruction & 0xffff;

  // An empty list is an oversight in the design: R15 is transferred, and the
  // base moves as if it were all 16 registers.
  let bytes = 0;
  for (let i = list; i; i &= i - 1) bytes += 4;
  if (list === 0) {
    list = 1 << PC;
    bytes = 0x40;
  }

  const base = r[n];
  if (cpu.mixed) cpu.unmix();
  const after = (up ? base + bytes : base - bytes) | 0;
  let address = up ? base : after;
  // Counting down, "before" and "after" change places.
  if (!up) before = !before;

  // With S (written ^), the instruction is for the operating system, which
  // works with a program's registers rather than its own. Loading R15 along
  // with them means returning to the program.
  const forSystem = (instruction & (1 << 22)) !== 0;
  const returns = forSystem && load && (list & (1 << PC)) !== 0;
  const userRegisters = forSystem && !returns;

  let access = Access.NonSequential;
  let first = true;
  for (let i = 0; i < 16; i++) {
    if (!(list & (1 << i))) continue;
    if (before) address += 4;
    // The base changes during the first transfer. So if it is itself in the
    // list, it is stored unchanged only if it comes first; and if it is
    // loaded, the loaded value stays.
    if (load) {
      const value = bus.read32(address, access);
      if (first && writeBack) cpu.setRegister(n, after, userRegisters);
      cpu.setRegister(i, value, userRegisters);
    } else {
      const value = cpu.register(i, userRegisters);
      const stored = i === PC && (first || !(writeBack && n === PC)) ? value + 4 : value;
      bus.write32(address, stored, access);
      if (first && writeBack) cpu.setRegister(n, after, userRegisters);
    }
    if (!before) address += 4;
    access = Access.Sequential;
    first = false;
  }

  cpu.nextFetch = Access.NonSequential;
  if (load) {
    bus.idle();
    if (list & (1 << PC)) {
      if (returns) cpu.cpsr = cpu.savedStatus;
      cpu.jump(r[PC]);
      return;
    }
  }
  if (writeBack && n === PC) cpu.jump(r[PC]);
  else if (load && userRegisters) cpu.stepWithMixedRegisters();
}

// ---- jumps ---------------------------------------------------------------------------

/** B and BL: jump up to 32 MB forward or back. BL (L = 1) keeps the address of
 *  the next instruction in R14, which makes it a call. */
function branch(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const offset = (instruction << 8) >> 6; // 24 bits with a sign, times 4
  const target = r[PC] + offset;
  if (instruction & (1 << 24)) r[LR] = r[PC] - 4;
  cpu.jump(target);
}

/** BX: jump to an address in a register. Its lowest bit isn't part of the
 *  address, but says what is there: 1 for Thumb, 0 for ARM. */
function branchExchange(cpu: Arm7tdmi, instruction: number): void {
  const target = cpu.r[instruction & 0xf];
  cpu.thumb = target & 1;
  cpu.jump(target);
}

/** SWI: call the operating system, on the GBA the BIOS. The number in the
 *  lower 24 bits is ignored by the CPU. The BIOS reads it from memory. */
function softwareInterrupt(cpu: Arm7tdmi): void {
  cpu.exception(Vector.SoftwareInterrupt, Mode.Supervisor, cpu.r[PC] - 4);
}

/**
 * MRC and MCR: exchange a register with a coprocessor. That is an extra chip
 * that extends the CPU, and up to 16 are possible. The GBA has none of its own,
 * but the ARM7TDMI comes with number 14, a channel to a debugger. As that isn't
 * connected, writing does nothing, and reading finds what is on the data lines
 * anyway: the instruction that was just fetched. Without a coprocessor to
 * answer, the instruction counts as undefined. (Test ROM: alyosha's
 * arm/Coprocessor_14.)
 */
function transferCoprocessor(cpu: Arm7tdmi, instruction: number): void {
  if (((instruction >>> 8) & 0xf) !== 14) {
    undefinedInstruction(cpu, instruction);
    return;
  }
  cpu.bus.idle();
  if (instruction & (1 << 20)) {
    cpu.bus.idle();
    const d = (instruction >>> 12) & 0xf;
    // Into R15 means: only the flags.
    if (d === PC) cpu.setFlags(cpu.pipeline[1]);
    else cpu.r[d] = cpu.pipeline[1];
  }
  cpu.nextFetch = Access.NonSequential;
}

function undefinedInstruction(cpu: Arm7tdmi, instruction: number): void {
  if (cpu.onTrap !== null && cpu.r[PC] >>> 0 < BIOS_END) {
    if (!cpu.onTrap(instruction)) cpu.repeat(instruction);
    return;
  }
  cpu.exception(Vector.Undefined, Mode.Undefined, cpu.r[PC] - 4);
}

// ---- the table -----------------------------------------------------------------------

const ARM_ROWS: readonly Row[] = [
  // Fields: c condition, n d s m registers, o operation, a amount of a shift,
  // t type of a shift, i immediate number, r rotation, S set flags,
  // P before, U up, B byte, W write back, L load or link.
  ["cccc 0001 0010 1111 1111 1111 0001 nnnn", branchExchange],
  ["cccc 0000 00AS dddd nnnn ssss 1001 mmmm", multiply],
  ["cccc 0000 1UAS hhhh llll ssss 1001 mmmm", multiplyLong],
  ["cccc 0001 0B00 nnnn dddd 0000 1001 mmmm", swap],
  ["cccc 000P UIWL nnnn dddd iiii 1011 mmmm", transferHalf],
  ["cccc 000P UIWL nnnn dddd iiii 1101 mmmm", transferHalf],
  ["cccc 000P UIWL nnnn dddd iiii 1111 mmmm", transferHalf],
  // Operations without a destination would be pointless without setting flags.
  // Those four codes do something else instead:
  ["cccc 0001 0R00 1111 dddd 0000 0000 0000", readStatus],
  ["cccc 0001 0R10 ffff 1111 0000 0000 mmmm", writeStatusRegister],
  ["cccc 0011 0R10 ffff 1111 rrrr iiii iiii", writeStatusImmediate],
  ["cccc 000o oooS nnnn dddd aaaa att0 mmmm", dataShiftImmediate],
  ["cccc 000o oooS nnnn dddd ssss 0tt1 mmmm", dataShiftRegister],
  ["cccc 001o oooS nnnn dddd rrrr iiii iiii", dataImmediate],
  ["cccc 010P UBWL nnnn dddd iiii iiii iiii", transferImmediate],
  ["cccc 011P UBWL nnnn dddd aaaa att0 mmmm", transferRegister],
  ["cccc 100P USWL nnnn llll llll llll llll", transferBlock],
  ["cccc 101L iiii iiii iiii iiii iiii iiii", branch],
  ["cccc 1111 iiii iiii iiii iiii iiii iiii", softwareInterrupt],
  ["cccc 1110 iiiL nnnn dddd pppp iii1 mmmm", transferCoprocessor],
  // What is left doesn't exist, or is for coprocessors that aren't there. The
  // handler at the vector for undefined instructions could then imitate one.
  ["cccc xxxx xxxx xxxx xxxx xxxx xxxx xxxx", undefinedInstruction],
];

/** By bits 27-20 and 7-4. */
export const ARM_INSTRUCTIONS = buildTable(ARM_ROWS, 32, [27, 26, 25, 24, 23, 22, 21, 20, 7, 6, 5, 4]);
