/**
 * The Thumb instructions: 16 bits each.
 *
 * Everything here is a common ARM instruction with less choice. Most can only
 * name R0-R7, as 3 bits is all there is room for. The result usually replaces
 * one of the operands, constants are small, only jumps are conditional, and
 * arithmetic always sets the flags. In exchange, programs are about a third
 * smaller, and from 16-bit memory they run faster.
 *
 * See arm.ts for what the operations do, and how time passes.
 */

import { addWithCarry, carryOut, overflowOut, Shift, shiftByImmediate, shiftByRegister } from "./alu";
import { finishLoad, loadHalf, loadSignedByte, loadSignedHalf, loadWord } from "./arm";
import { Access, type Arm7tdmi, Mode, Vector } from "./arm7tdmi";
import { buildTable, type Row } from "./decode";
import { multiplyCarry, multiplyCycles } from "./multiplier";

const SP = 13;
const LR = 14;
const PC = 15;

// ---- arithmetic ----------------------------------------------------------------------

/** a + b + carry with all flags, or a - b as a + NOT b + 1. */
function add(cpu: Arm7tdmi, a: number, b: number, carryIn: number): number {
  const result = addWithCarry(a, b, carryIn);
  cpu.setNZ(result);
  cpu.c = carryOut;
  cpu.v = overflowOut;
  return result;
}

/** LSL, LSR, ASR by a constant. */
function shift(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const type = (instruction >>> 11) & 3;
  const result = shiftByImmediate(type, r[(instruction >>> 3) & 7], (instruction >>> 6) & 0x1f, cpu.c);
  r[instruction & 7] = result;
  cpu.setNZ(result);
  cpu.c = carryOut;
}

/** Three registers, or two and a number from 0 to 7. ADD with 0 is what
 *  assemblers make of MOV r0, r1. */
function addSubtract(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const field = (instruction >>> 6) & 7;
  const b = instruction & (1 << 10) ? field : r[field];
  const a = r[(instruction >>> 3) & 7];
  r[instruction & 7] = instruction & (1 << 9) ? add(cpu, a, ~b, 1) : add(cpu, a, b, 0);
}

/** MOV, CMP, ADD, SUB with a number from 0 to 255. */
function immediate(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const d = (instruction >>> 8) & 7;
  const value = instruction & 0xff;
  switch ((instruction >>> 11) & 3) {
    case 0:
      r[d] = value;
      cpu.setNZ(value);
      break;
    case 1: add(cpu, r[d], ~value, 1); break;
    case 2: r[d] = add(cpu, r[d], value, 0); break;
    default: r[d] = add(cpu, r[d], ~value, 1);
  }
}

/** Sixteen operations on two registers. */
function operate(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const d = instruction & 7;
  const a = r[d];
  const b = r[(instruction >>> 3) & 7];
  let result: number;
  switch ((instruction >>> 6) & 0xf) {
    case 0x0: result = a & b; break; // AND
    case 0x1: result = a ^ b; break; // EOR
    case 0x2: result = shiftByAmount(cpu, Shift.LSL, a, b); break;
    case 0x3: result = shiftByAmount(cpu, Shift.LSR, a, b); break;
    case 0x4: result = shiftByAmount(cpu, Shift.ASR, a, b); break;
    case 0x7: result = shiftByAmount(cpu, Shift.ROR, a, b); break;
    case 0x5: r[d] = add(cpu, a, b, cpu.c); return; // ADC
    case 0x6: r[d] = add(cpu, a, ~b, cpu.c); return; // SBC
    case 0x8: cpu.setNZ(a & b); return; // TST
    case 0x9: r[d] = add(cpu, 0, ~b, 1); return; // NEG
    case 0xa: add(cpu, a, ~b, 1); return; // CMP
    case 0xb: add(cpu, a, b, 0); return; // CMN
    case 0xc: result = a | b; break; // ORR
    case 0xd: { // MUL
      const cycles = multiplyCycles(a, true);
      for (let i = 0; i < cycles; i++) cpu.bus.idle();
      cpu.nextFetch = Access.NonSequential;
      cpu.c = multiplyCarry(b, a, 0, cycles);
      result = Math.imul(a, b);
      break;
    }
    case 0xe: result = a & ~b; break; // BIC
    default: result = ~b; // MVN
  }
  r[d] = result;
  cpu.setNZ(result);
}

function shiftByAmount(cpu: Arm7tdmi, type: Shift, value: number, amount: number): number {
  cpu.bus.idle(); // to read the amount, as in ARM
  cpu.nextFetch = Access.NonSequential;
  const result = shiftByRegister(type, value, amount & 0xff, cpu.c);
  cpu.c = carryOut;
  return result;
}

/** ADD, CMP, MOV for all 16 registers. Of these, only CMP sets flags. With PC
 *  as the destination, ADD and MOV are jumps. */
function highRegisters(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const d = (instruction & 7) | ((instruction >>> 4) & 8);
  const b = r[(instruction >>> 3) & 0xf];
  const operation = (instruction >>> 8) & 3;
  if (operation === 1) {
    add(cpu, r[d], ~b, 1);
    return;
  }
  const result = operation === 0 ? (r[d] + b) | 0 : b;
  if (d === PC) cpu.jump(result);
  else r[d] = result;
}

/** BX: how to get back to ARM code (lowest bit 0). */
function branchExchange(cpu: Arm7tdmi, instruction: number): void {
  const target = cpu.r[(instruction >>> 3) & 0xf];
  cpu.thumb = target & 1;
  cpu.jump(target);
}

/** ADD Rd, PC, #n or ADD Rd, SP, #n: the address of a constant or of a local
 *  variable. (PC counts as a multiple of 4 here.) */
function addressOf(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const base = instruction & (1 << 11) ? r[SP] : r[PC] & ~3;
  r[(instruction >>> 8) & 7] = base + (instruction & 0xff) * 4;
}

/** Make room on the stack, or give it back. */
function moveStack(cpu: Arm7tdmi, instruction: number): void {
  const bytes = (instruction & 0x7f) * 4;
  cpu.r[SP] += instruction & (1 << 7) ? -bytes : bytes;
}

// ---- loads and stores ----------------------------------------------------------------

/** What is loaded or stored. */
const enum Kind {
  Word,
  Half,
  Byte,
  SignedByte,
  SignedHalf,
}

function load(cpu: Arm7tdmi, kind: Kind, d: number, address: number): void {
  let value: number;
  cpu.nextFetch = Access.NonSequential;
  switch (kind) {
    case Kind.Word: value = loadWord(cpu, address, Access.NonSequential); break;
    case Kind.Half: value = loadHalf(cpu, address); break;
    case Kind.Byte: value = cpu.bus.read8(address, Access.NonSequential); break;
    case Kind.SignedByte: value = loadSignedByte(cpu, address); break;
    default: value = loadSignedHalf(cpu, address);
  }
  finishLoad(cpu, d, value);
}

function store(cpu: Arm7tdmi, kind: Kind, d: number, address: number): void {
  const value = cpu.r[d];
  cpu.nextFetch = Access.NonSequential;
  if (kind === Kind.Word) cpu.bus.write32(address, value, Access.NonSequential);
  else if (kind === Kind.Half) cpu.bus.write16(address, value & 0xffff, Access.NonSequential);
  else cpu.bus.write8(address, value & 0xff, Access.NonSequential);
}

/** LDR Rd, [PC, #n]: 32-bit constants don't fit into instructions, so they
 *  are stored behind the function that uses them. */
function loadConstant(cpu: Arm7tdmi, instruction: number): void {
  load(cpu, Kind.Word, (instruction >>> 8) & 7, (cpu.r[PC] & ~3) + (instruction & 0xff) * 4);
}

/** [Rb, Ro]: STR, STRH, STRB, LDRSB, LDR, LDRH, LDRB, LDRSH. */
function transferRegister(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const address = (r[(instruction >>> 3) & 7] + r[(instruction >>> 6) & 7]) | 0;
  const d = instruction & 7;
  switch ((instruction >>> 9) & 7) {
    case 0: store(cpu, Kind.Word, d, address); break;
    case 1: store(cpu, Kind.Half, d, address); break;
    case 2: store(cpu, Kind.Byte, d, address); break;
    case 3: load(cpu, Kind.SignedByte, d, address); break;
    case 4: load(cpu, Kind.Word, d, address); break;
    case 5: load(cpu, Kind.Half, d, address); break;
    case 6: load(cpu, Kind.Byte, d, address); break;
    default: load(cpu, Kind.SignedHalf, d, address);
  }
}

/** [Rb, #n]. The offset counts in units of what is transferred, so that 5
 *  bits reach further. */
function transferWord(cpu: Arm7tdmi, instruction: number): void {
  transferAt(cpu, instruction, Kind.Word, 4);
}

function transferByte(cpu: Arm7tdmi, instruction: number): void {
  transferAt(cpu, instruction, Kind.Byte, 1);
}

function transferHalf(cpu: Arm7tdmi, instruction: number): void {
  transferAt(cpu, instruction, Kind.Half, 2);
}

function transferAt(cpu: Arm7tdmi, instruction: number, kind: Kind, unit: number): void {
  const address = (cpu.r[(instruction >>> 3) & 7] + ((instruction >>> 6) & 0x1f) * unit) | 0;
  if (instruction & (1 << 11)) load(cpu, kind, instruction & 7, address);
  else store(cpu, kind, instruction & 7, address);
}

/** [SP, #n]: local variables. */
function transferStack(cpu: Arm7tdmi, instruction: number): void {
  const address = (cpu.r[SP] + (instruction & 0xff) * 4) | 0;
  const d = (instruction >>> 8) & 7;
  if (instruction & (1 << 11)) load(cpu, Kind.Word, d, address);
  else store(cpu, Kind.Word, d, address);
}

/**
 * PUSH and POP: save registers on the stack at the start of a function, and
 * restore them at its end. PUSH can include LR, the address to return to, and
 * POP can take that straight into PC, which returns.
 *
 * As in ARM, an empty list transfers R15 and moves the base by 64 bytes.
 */
function pushPop(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  let list = instruction & 0xff;
  if (instruction & (1 << 11)) {
    if (instruction & (1 << 8)) list |= 1 << PC;
    const base = r[SP];
    r[SP] = base + size(list);
    loadBlock(cpu, list || 1 << PC, base);
  } else {
    if (instruction & (1 << 8)) list |= 1 << LR;
    r[SP] -= size(list);
    storeBlock(cpu, list || 1 << PC, r[SP]);
  }
}

/** LDMIA and STMIA Rb!, {...}: for copying. */
function transferBlock(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const n = (instruction >>> 8) & 7;
  const list = instruction & 0xff;
  const base = r[n];
  const after = base + size(list);
  if (instruction & (1 << 11)) {
    r[n] = after; // unless it is in the list, which then overwrites it
    loadBlock(cpu, list || 1 << PC, base);
  } else {
    // The base is stored unchanged if it is the first in the list. Otherwise
    // it has moved by the time its turn comes.
    const first = list & -list;
    if (first !== 1 << n) r[n] = after;
    storeBlock(cpu, list || 1 << PC, base);
    r[n] = after;
  }
}

function size(list: number): number {
  if (list === 0) return 0x40;
  let bytes = 0;
  for (; list; list &= list - 1) bytes += 4;
  return bytes;
}

function loadBlock(cpu: Arm7tdmi, list: number, address: number): void {
  let access = Access.NonSequential;
  for (let i = 0; i < 16; i++) {
    if (!(list & (1 << i))) continue;
    cpu.r[i] = cpu.bus.read32(address, access);
    address += 4;
    access = Access.Sequential;
  }
  cpu.bus.idle();
  cpu.nextFetch = Access.NonSequential;
  if (list & (1 << PC)) cpu.jump(cpu.r[PC]);
}

function storeBlock(cpu: Arm7tdmi, list: number, address: number): void {
  let access = Access.NonSequential;
  for (let i = 0; i < 16; i++) {
    if (!(list & (1 << i))) continue;
    cpu.bus.write32(address, i === PC ? cpu.r[PC] + 2 : cpu.r[i], access);
    address += 4;
    access = Access.Sequential;
  }
  cpu.nextFetch = Access.NonSequential;
}

// ---- jumps ---------------------------------------------------------------------------

/** BEQ, BNE and so on, within 256 bytes. */
function branchIf(cpu: Arm7tdmi, instruction: number): void {
  if (cpu.condition((instruction >>> 8) & 0xf)) cpu.jump(cpu.r[PC] + ((instruction << 24) >> 23));
}

/** B, within 2 KB. */
function branch(cpu: Arm7tdmi, instruction: number): void {
  cpu.jump(cpu.r[PC] + ((instruction << 21) >> 20));
}

/**
 * BL, a call within 4 MB. 22 bits of distance don't fit into 16, so this one
 * is made of two instructions. The first puts the upper half of the distance
 * into LR. The second adds the lower half, jumps there, and leaves the
 * address behind itself in LR, with the lowest bit set: a BX LR then returns
 * to Thumb code.
 */
function longBranchStart(cpu: Arm7tdmi, instruction: number): void {
  cpu.r[LR] = cpu.r[PC] + ((instruction << 21) >> 9);
}

function longBranchEnd(cpu: Arm7tdmi, instruction: number): void {
  const { r } = cpu;
  const target = r[LR] + (instruction & 0x7ff) * 2;
  r[LR] = (r[PC] - 2) | 1;
  cpu.jump(target);
}

function softwareInterrupt(cpu: Arm7tdmi): void {
  cpu.exception(Vector.SoftwareInterrupt, Mode.Supervisor, cpu.r[PC] - 2);
}

function undefinedInstruction(cpu: Arm7tdmi): void {
  cpu.exception(Vector.Undefined, Mode.Undefined, cpu.r[PC] - 2);
}

// ---- the table -----------------------------------------------------------------------

const THUMB_ROWS: readonly Row[] = [
  // Fields: d s n b registers (b: base), o operation, i immediate number,
  // L load, B byte, r list of registers, c condition.
  ["0001 1Ioi iiss sddd", addSubtract],
  ["000t taaa aass sddd", shift],
  ["001o oddd iiii iiii", immediate],
  ["0100 00oo ooss sddd", operate],
  ["0100 0111 xsss sxxx", branchExchange],
  ["0100 01oo dsss sddd", highRegisters],
  ["0100 1ddd iiii iiii", loadConstant],
  ["0101 ooon nnbb bddd", transferRegister],
  ["0110 Liii iibb bddd", transferWord],
  ["0111 Liii iibb bddd", transferByte],
  ["1000 Liii iibb bddd", transferHalf],
  ["1001 Lddd iiii iiii", transferStack],
  ["1010 Sddd iiii iiii", addressOf],
  ["1011 0000 Siii iiii", moveStack],
  ["1011 L10R rrrr rrrr", pushPop],
  ["1100 Lbbb rrrr rrrr", transferBlock],
  ["1101 1111 iiii iiii", softwareInterrupt],
  ["1101 cccc iiii iiii", branchIf],
  ["1110 0iii iiii iiii", branch],
  ["1111 0iii iiii iiii", longBranchStart],
  ["1111 1iii iiii iiii", longBranchEnd],
  ["xxxx xxxx xxxx xxxx", undefinedInstruction],
];

/** By bits 15-6. */
export const THUMB_INSTRUCTIONS = buildTable(THUMB_ROWS, 16, [15, 14, 13, 12, 11, 10, 9, 8, 7, 6]);
