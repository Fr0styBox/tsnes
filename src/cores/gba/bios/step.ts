/** What all functions of the BIOS have in common. bios.ts explains it.
 *  BIOS のすべての関数に共通するもの。説明は bios.ts にある。 */

import { Access, type Arm7tdmi } from "../cpu/arm7tdmi";

/** One step of a function. True: finished.
 *  関数を 1 回分進める。true なら終わり。 */
export type BiosFunction = (cpu: Arm7tdmi) => boolean;

/** The register in which a function keeps track of where it is. It begins
 *  with 0.
 *  関数が、どこまで進んだかを入れておくレジスタ。最初は 0。 */
export const PROGRESS = 11;

/**
 * Cycles in which the original does something that nobody can see. It would be
 * fetching instructions in that time, so we fetch something as well. That is not
 * the same as doing nothing: if a DMA wants the bus, it has to be waited for.
 * (Test ROM: alyosha's timing/dma_from_bios.)
 *
 * 本物が、外からは見えない何かをしている時間。本物はその間も命令を
 * 読んでいるので、ここでも読む。何もしないのとは違う。DMA がバスを
 * 求めていれば、待たなければならないため。（テスト ROM: alyosha の
 * timing/dma_from_bios）
 */
export function spend(cpu: Arm7tdmi, cycles: number): void {
  for (let i = 0; i < cycles; i++) cpu.bus.fetch32(cpu.r[15], Access.Sequential);
}
