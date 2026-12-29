/**
 * Copying, filling and clearing memory.
 */

import { Access, type Arm7tdmi } from "../cpu/arm7tdmi";
import { type BiosFunction, PROGRESS, spend } from "./step";

// R2 for the two copying functions:
const COUNT = 0x1fffff;
/** Don't move on in the source: write the same value everywhere. */
const FILL = 1 << 24;
const WORDS = 1 << 26;

/**
 * What the original needs besides the accesses: before the first piece, for each
 * piece, and after the last. For CpuSet, this follows from three measurements on
 * consoles: alyosha's timing/cpy_data_bios (240 pieces) and timing/dma_from_bios
 * (2), and hw-test's haltcnt (1). For CpuFastSet, from mGBA's timing suite,
 * where the test is called "CpuSet". Filling is an estimate.
 */
const SET = { before: 33, copy: 9, fill: 7, after: 15 };
const FAST_SET = { before: 27, copy: 7, fill: 5, after: 18 };
/** One cycle of each step is for fetching our special instruction. */
const FETCH = 1;

/** The functions refuse to read from the BIOS. Otherwise they would be a way
 *  around its protection. */
function readsBios(source: number, bytes: number): boolean {
  return (source & 0x0e000000) === 0 || ((source + bytes) & 0x0e000000) === 0;
}

/**
 * SWI 0Bh, CpuSet: copy from R0 to R1. R2 has the number of units, and whether
 * they are 16 or 32 bits, and whether to copy or to fill.
 *
 * R0 and R1 move along, R2 counts down, and R3 has the value for filling.
 */
export const cpuSet: BiosFunction = (cpu) => {
  const { r, bus } = cpu;
  const words = (r[2] & WORDS) !== 0;
  const fill = (r[2] & FILL) !== 0;
  const size = words ? 4 : 2;
  // Addresses should be multiples of the size, but the original doesn't make
  // sure of it. Mostly the bus ignores the lowest bits. But the 8-bit memory for
  // saves doesn't, and if the CPU loads 16 bits from an odd address, it turns
  // them around. (Test ROM: mGBA's memory suite.)
  const read = (address: number) => {
    if (words) return bus.read32(address, Access.NonSequential);
    const value = bus.read16(address, Access.NonSequential);
    return address & 1 ? (value >>> 8) | (value << 24) : value;
  };

  if (r[PROGRESS] === 0) {
    r[PROGRESS] = 1;
    spend(cpu, SET.before - FETCH);
    if (readsBios(r[0], (r[2] & COUNT) * size)) return true;
    if (fill) r[3] = read(r[0]);
    return false;
  }
  // On the way out, each cycle is a step of its own. The last unit may have
  // started a DMA, and that may put the CPU to sleep. (hw-test's haltcnt does.)
  if ((r[2] & COUNT) === 0) return r[PROGRESS]++ === SET.after;

  // The accesses come last, because they can have consequences: writing to
  // HALTCNT puts the CPU to sleep at once.
  spend(cpu, (fill ? SET.fill : SET.copy) - FETCH);
  if (!fill) {
    r[3] = read(r[0]);
    r[0] += size;
  }
  if (words) bus.write32(r[1], r[3], Access.NonSequential);
  else bus.write16(r[1], r[3] & 0xffff, Access.NonSequential);
  r[1] += size;
  r[2]--;
  return false;
};

const block = new Int32Array(8);

/**
 * SWI 0Ch, CpuFastSet: the same, but always eight words at a time. The original
 * uses LDM and STM, which read and write up to 16 registers with one
 * instruction. After the first word, all are in sequence, and the instruction
 * itself has to be fetched only once. The count is rounded up.
 */
export const cpuFastSet: BiosFunction = (cpu) => {
  const { r, bus } = cpu;
  const fill = (r[2] & FILL) !== 0;

  if (r[PROGRESS] === 0) {
    r[PROGRESS] = 1;
    spend(cpu, FAST_SET.before - FETCH);
    if (readsBios(r[0], (r[2] & COUNT) * 4)) return true;
    if (fill) r[3] = bus.read32(r[0], Access.NonSequential);
    return false;
  }
  const left = r[2] & COUNT;
  if (left === 0) return r[PROGRESS]++ === FAST_SET.after;

  spend(cpu, (fill ? FAST_SET.fill : FAST_SET.copy) - FETCH);
  if (fill) {
    block.fill(r[3]);
  } else {
    for (let i = 0; i < 8; i++) {
      block[i] = bus.read32(r[0] + 4 * i, i === 0 ? Access.NonSequential : Access.Sequential);
    }
    r[0] += 32;
  }
  for (let i = 0; i < 8; i++) {
    bus.write32(r[1] + 4 * i, block[i], i === 0 ? Access.NonSequential : Access.Sequential);
  }
  r[1] += 32;
  r[2] = (r[2] & ~COUNT) | Math.max(left - 8, 0);
  return false;
};

/** What RegisterRamReset can clear, for bits 0 to 4 of R0. The last 512 bytes of
 *  the fast RAM are spared: the stacks are there. */
const AREAS: readonly [start: number, end: number][] = [
  [0x02000000, 0x02040000],
  [0x03000000, 0x03007e00],
  [0x05000000, 0x05000400],
  [0x06000000, 0x06018000],
  [0x07000000, 0x07000400],
];
const REGISTERS = 0x04000000;

/**
 * SWI 01h, RegisterRamReset: clear memory and registers, as chosen by the bits
 * of R0. Most games do this first.
 *
 * R11 is the address that comes next, and goes through the areas in turn.
 */
export const registerRamReset: BiosFunction = (cpu) => {
  const { r, bus } = cpu;
  let address = r[PROGRESS];
  if (address === 0) {
    bus.write16(REGISTERS, 0x0080, Access.NonSequential); // switch off the picture
    address = nextArea(r[0], 0);
  } else {
    for (let i = 0; i < 8; i++) {
      bus.write32(address + 4 * i, 0, i === 0 ? Access.NonSequential : Access.Sequential);
    }
    spend(cpu, FAST_SET.fill - FETCH);
    address += 32;
    const area = AREAS.findIndex(([, end]) => end === address);
    if (area >= 0) address = nextArea(r[0], area + 1);
  }
  r[PROGRESS] = address;
  if (address !== 0) return false;
  resetRegisters(cpu, r[0]);
  return true;
};

/** Start of the first chosen area from a certain one on. 0: there is none. */
function nextArea(chosen: number, from: number): number {
  for (let i = from; i < AREAS.length; i++) if (chosen & (1 << i)) return AREAS[i][0];
  return 0;
}

function resetRegisters(cpu: Arm7tdmi, chosen: number): void {
  const clear = (from: number, to: number) => {
    for (let register = from; register < to; register += 2) set(register, 0);
  };
  const set = (register: number, value: number) => {
    cpu.bus.write16(REGISTERS + register, value, Access.NonSequential);
  };
  if (chosen & 0x20) {
    clear(0x110, 0x130);
    set(0x134, 0x8000); // the link cable's lines, as general inputs
    clear(0x140, 0x15a);
  }
  if (chosen & 0x40) {
    clear(0x60, 0x88);
    set(0x88, 0x0200); // the zero line of the sound
    clear(0x90, 0xa8);
  }
  if (chosen & 0x80) {
    clear(0x04, 0x60);
    // Backgrounds that can be rotated: not rotated, and in their own size.
    for (const scale of [0x20, 0x26, 0x30, 0x36]) set(scale, 0x0100);
    clear(0xb0, 0xe0);
    clear(0x100, 0x110);
    clear(0x130, 0x134);
    clear(0x200, 0x20a);
  }
}
