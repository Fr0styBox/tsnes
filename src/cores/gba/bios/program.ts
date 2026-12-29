/**
 * The BIOS: 16 KB of ROM inside the console, at address 0.
 *
 * It does two things. When the console is switched on, it shows the logo,
 * checks the cartridge, and starts the game. After that it is a library: with
 * the instruction SWI, a game can call about 40 functions, such as dividing
 * (the CPU can't), copying memory, unpacking graphics, or sleeping until the
 * next picture.
 *
 * Nintendo's BIOS is under copyright, so we have our own. The functions are
 * written in TypeScript, in the other files here. But the CPU doesn't know
 * TypeScript. When it is interrupted or executes SWI, it jumps to a fixed
 * address and expects ARM instructions. This is that part: a very small ARM
 * program, in which one special instruction hands over to us.
 *
 * Some places are exactly as in the original, because games can notice. They
 * know what is on the stack while an interrupt is handled, and they can read
 * the last instruction that was fetched from here (see `readBios` in
 * ../bus.ts), so there are four addresses where that has to be right. GBATEK
 * documents all of it.
 */

/**
 * "Our turn." ARM has left some patterns undefined, for extra chips the GBA
 * doesn't have. In the BIOS, we give two of them a meaning. (cpu/arm.ts)
 */
const CALL_FUNCTION = 0xe7f000f0;
const START_GAME = 0xe7f001f0;

/** Is this trap for starting the game? Otherwise it is for a function. */
export function isStart(trap: number): boolean {
  return trap >>> 0 === START_GAME;
}

/** What is on the data lines of the BIOS when the game begins: an instruction
 *  of the original's last steps. */
export const LAST_WORD_OF_START = 0xe129f000 | 0;

// prettier-ignore
const PROGRAM: readonly [address: number, instruction: number][] = [
  // -- The vectors: where the CPU goes. Room for one instruction each. --
  [0x000, START_GAME],  // reset: only if a game jumps here itself
  [0x004, 0xe1b0f00e],  // undefined instruction:  movs  pc, lr   ignore it
  [0x008, 0xea00004c],  // SWI:                    b     140h
  [0x00c, 0xe25ef004],  // these two can't happen: subs  pc, lr, #4
  [0x010, 0xe25ef004],
  [0x018, 0xea000042],  // interrupt:              b     128h
  [0x01c, 0xe25ef004],  // fast interrupt: the wire isn't connected

  // -- An interrupt. The handler is the game's. It has left the address in
  //    03007FFC, and may use R0-R3 and R12 freely, as any function in C may. So
  //    those are saved here. --
  [0x128, 0xe92d500f],  // stmfd sp!, {r0-r3, r12, lr}
  // 04000000 minus 4 is 03FFFFFC. The fast RAM repeats every 32 KB, so that is
  // the same place as 03007FFC, and the address fits into one instruction.
  [0x12c, 0xe3a00301],  // mov   r0, #04000000h
  [0x130, 0xe28fe000],  // add   lr, pc, #0      return to 138h (PC is 8 ahead)
  [0x134, 0xe510f004],  // ldr   pc, [r0, #-4]   go to the handler
  [0x138, 0xe8bd500f],  // ldmfd sp!, {r0-r3, r12, lr}
  // LR is 4 too large by design. SUBS with PC as its target also restores the
  // status, and with it the mode, Thumb, and whether interrupts are allowed.
  [0x13c, 0xe25ef004],  // subs  pc, lr, #4

  // -- SWI. The CPU is in Supervisor mode, with interrupts off, and LR points
  //    behind the SWI. The number of the function is part of that instruction,
  //    and the CPU doesn't tell us, so it has to be read from there. In Thumb it
  //    is the lower byte, in ARM the third: both are at LR - 2. --
  [0x140, 0xe92d5800],  // stmfd sp!, {r11, r12, lr}
  [0x144, 0xe55ec002],  // ldrb  r12, [lr, #-2]  the function's number
  // Functions run in System mode, on the game's own stack, and with interrupts
  // on if they were on before: a long copy must not hold up the music.
  [0x148, 0xe14fb000],  // mrs   r11, spsr       the game's status
  [0x14c, 0xe92d0800],  // stmfd sp!, {r11}      in case an interrupt uses SWI, too
  [0x150, 0xe20bb080],  // and   r11, r11, #80h  keep only "interrupts off"
  [0x154, 0xe38bb01f],  // orr   r11, r11, #1Fh  System mode
  [0x158, 0xe129f00b],  // msr   cpsr, r11
  [0x15c, 0xe92d4004],  // stmfd sp!, {r2, lr}   (the game's LR this time)
  [0x160, 0xe3a0b000],  // mov   r11, #0         see bios.ts
  [0x164, 0xe1a00000],  // nop
  [0x168, 0xe28fe000],  // add   lr, pc, #0      return to 170h
  [0x16c, 0xea00000f],  // b     1B0h
  [0x170, 0xe8bd4004],  // ldmfd sp!, {r2, lr}
  [0x174, 0xe3a0c0d3],  // mov   r12, #D3h       back to Supervisor, interrupts off
  [0x178, 0xe129f00c],  // msr   cpsr, r12
  [0x17c, 0xe8bd0800],  // ldmfd sp!, {r11}
  [0x180, 0xe169f00b],  // msr   spsr, r11
  [0x184, 0xe8bd5800],  // ldmfd sp!, {r11, r12, lr}
  [0x188, 0xe1b0f00e],  // movs  pc, lr          return, and restore the status
  // Never executed. But it is fetched before the CPU leaves, so it is what a
  // game finds in the BIOS after a call.
  [0x190, 0xe3a02004],

  // -- All functions. In the original, the one for sleeping is here, and it is the
  //    one where a game can tell: the address is what an interrupt that wakes the
  //    CPU leaves on the stack. (Test ROMs: alyosha's irq/halt_pc_*.) --
  [0x1b0, CALL_FUNCTION],
  [0x1b4, 0xe12fff1e],  // bx    lr
];

/** The BIOS as bytes. */
export function buildBios(): Uint8Array {
  const words = new Uint32Array(0x4000 / 4);
  for (const [address, instruction] of PROGRAM) words[address / 4] = instruction;
  return new Uint8Array(words.buffer);
}
