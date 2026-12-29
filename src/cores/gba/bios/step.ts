/** What all functions of the BIOS have in common. bios.ts explains it. */

import { Access, type Arm7tdmi } from "../cpu/arm7tdmi";

/** One step of a function. True: finished. */
export type BiosFunction = (cpu: Arm7tdmi) => boolean;

/** The register in which a function keeps track of where it is. It begins
 *  with 0. */
export const PROGRESS = 11;

/**
 * Cycles in which the original does something that nobody can see. It would be
 * fetching instructions in that time, so we fetch something as well. That is not
 * the same as doing nothing: if a DMA wants the bus, it has to be waited for.
 * (Test ROM: alyosha's timing/dma_from_bios.)
 */
export function spend(cpu: Arm7tdmi, cycles: number): void {
  for (let i = 0; i < cycles; i++) cpu.bus.fetch32(cpu.r[15], Access.Sequential);
}
