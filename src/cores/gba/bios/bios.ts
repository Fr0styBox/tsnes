/**
 * The functions of the BIOS, and how they are called.
 *
 * == In steps ==
 *
 * On the console, a function is ordinary code, and an interrupt can come after
 * each of its instructions. Copying 100 KB takes many lines of the picture,
 * and the handler that changes colors for each line has to run meanwhile. So a
 * function here can't simply do everything at once. It does a small piece, and
 * says whether it is finished. If not, the CPU executes the same instruction
 * again, and between two instructions there may be an interrupt.
 *
 * Where a function is has to be remembered from one step to the next, and it
 * may only be kept in the CPU's registers. The interrupt handler might call the
 * very same function, but whatever it does, it leaves the registers as they
 * were. It also means that savestates need nothing extra. R11 is 0 when a
 * function begins, and it is free to use, along with R0 to R3. R12 is the
 * function's number.
 *
 * == Time ==
 *
 * Accesses to memory cost what they cost. Everything else that the original
 * does in between, its loops and comparisons, is made up for with `spend`. The
 * numbers are chosen so that common functions take as long as the original's.
 * (Test ROM: mGBA's timing suite, "BIOS Division", "CpuSet".)
 */

import { type Arm7tdmi, Mode } from "../cpu/arm7tdmi";
import { divide, divideArm } from "./math";
import { cpuFastSet, cpuSet, registerRamReset } from "./memory";
import { isStart } from "./program";
import type { BiosFunction } from "./step";
import { halt, interruptWait, stop, vblankWait } from "./wait";

/** The register with the function's number. */
const NUMBER = 12;

const FUNCTIONS: Readonly<Record<number, BiosFunction>> = {
  0x00: softReset,
  0x01: registerRamReset,
  0x02: halt,
  0x03: stop,
  0x04: interruptWait,
  0x05: vblankWait,
  0x06: divide,
  0x07: divideArm,
  0x0b: cpuSet,
  0x0c: cpuFastSet,
  0x26: start,
};

/** The CPU has come to one of our special instructions. */
export function runBios(cpu: Arm7tdmi, trap: number): boolean {
  if (isStart(trap)) return start(cpu);
  const run = FUNCTIONS[cpu.r[NUMBER]];
  // Numbers without a function do nothing. (The original jumps to whatever
  // follows its table, and usually crashes.)
  return run === undefined || run(cpu);
}

// ---- starting a game -----------------------------------------------------------------

const ROM = 0x08000000;
const LARGE_RAM = 0x02000000;

/**
 * The console as the BIOS leaves it when a game starts. Without the logo: we
 * go straight to the cartridge.
 */
export function start(cpu: Arm7tdmi): boolean {
  prepareStacks(cpu);
  cpu.jump(ROM);
  return true;
}

/** Each mode needs a stack of its own. They are at the end of the fast RAM, and
 *  there is only a little space: interrupts have 160 bytes. */
function prepareStacks(cpu: Arm7tdmi): void {
  cpu.cpsr = 0xc0 | Mode.Supervisor;
  cpu.r[13] = 0x03007fe0;
  cpu.r[14] = 0;
  cpu.savedStatus = 0;
  cpu.cpsr = 0xc0 | Mode.Irq;
  cpu.r[13] = 0x03007fa0;
  cpu.r[14] = 0;
  cpu.savedStatus = 0;
  cpu.cpsr = Mode.System;
  cpu.r.fill(0, 0, 13);
  cpu.r[13] = 0x03007f00;
}

/** SWI 00h: start the game again, without disturbing the rest of the memory. A
 *  flag says whether it is in the cartridge or was sent into the large RAM. */
function softReset(cpu: Arm7tdmi): boolean {
  const { bus } = cpu;
  const inRam = bus.read8(0x03007ffa, 0) !== 0;
  for (let address = 0x03007e00; address < 0x03008000; address += 4) bus.write32(address, 0, 0);
  prepareStacks(cpu);
  cpu.r[14] = inRam ? LARGE_RAM : ROM;
  cpu.jump(cpu.r[14]);
  return true;
}
